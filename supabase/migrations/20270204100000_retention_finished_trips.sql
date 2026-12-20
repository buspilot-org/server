-- Database retention for finished trips, trip tracks and blank stop events
-- (server#246).
--
-- The database grew without bound: stop events of finished trips were never
-- deleted, trip tracks were kept with the shift log (365 days by default),
-- every planned trip got a blank stop event per stop two days ahead, and
-- pg_cron's run log was never purged. Decided 2026-12-21:
--
-- 1. Stop events of completed and cancelled trips are deleted 30 days after
--    the trip ended. The trip instance, its trip track (which keeps each
--    stop's times in trip_track.stops) and everything else stay.
-- 2. Trip tracks get their own retention, operator.trip_track_retention_days
--    (default 180, 30-1830), instead of the shift log's. Existing operators
--    start at 180 as well; owners can raise it.
-- 3. Planned trips get no blank stop events. A missing row reads exactly
--    like a blank one everywhere (server#240). A scheduled trip gets its
--    blank rows when it starts (status planned -> active), because a running
--    trip's rows are the list of stops it started with: the pattern-stop
--    guard and sync (20261212100000_save_pattern_stops.sql) rely on them.
--    Existing blank rows of planned scheduled trips are deleted (live trips
--    without a pattern keep theirs: they come from trip_instance_stop).
-- 4. pg_cron's run log (cron.job_run_details) is kept 14 days.
--
-- The engine side (ETAs written as upserts, recent positions kept at most
-- every RECENT_POSITION_INTERVAL_SECONDS) is in the same change.

-- Existing blank rows of planned scheduled trips, first (before the locks of
-- the statements below). One transaction like the whole migration.
delete from public.stop_event se
 using public.trip_instance ti
 where ti.id = se.trip_instance_id
   and ti.status = 'planned' and ti.kind = 'scheduled'
   and se.state = 'upcoming' and se.eta is null
   and se.arrived_at is null and se.departed_at is null and se.passed_at is null;

-- -----------------------------------------------------------------------------
-- 2. Trip track retention
-- -----------------------------------------------------------------------------

alter table public.operator
  add column trip_track_retention_days integer not null default 180
    check (trip_track_retention_days between 30 and 1830);

comment on column public.operator.trip_track_retention_days is
  'How long trip tracks (the line driven and the stop times per trip) are kept, in days after the trip ended (server#246). 30-1830, default 180.';

-- Owners change it like the shift log retention ("owners update operator"
-- policy decides who).
grant update (trip_track_retention_days) on public.operator to authenticated;

-- Not shown to riders: no new catalog version when it changes (as
-- shift_log_retention_days, 20270121100000_catalog_versions.sql).
drop trigger catalog_version_upd on public.operator;
create trigger catalog_version_upd after update on public.operator
  referencing old table as old_rows new table as new_rows for each statement
  execute function private.catalog_changed('places', 'updated_at', 'created_at', 'plan', 'boarding_check_enabled',
    'shift_log_retention_days', 'shift_end_margin_minutes', 'shift_idle_end_minutes', 'alcohol_check_kind',
    'alcohol_check_hours', 'trip_track_retention_days');

create or replace function private.purge_positions()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_trip record;
begin
  -- Tracks that got positions after they were built (a phone's offline queue
  -- sent after the trip ended): build them again while the positions are here.
  for v_trip in
    select tt.trip_instance_id
      from public.trip_track tt
     where tt.trip_instance_id is not null
       and tt.vehicle_id is not null
       and tt.ended_at > now() - interval '49 hours'
       and exists (select 1 from public.recent_position rp
                    where rp.vehicle_id = tt.vehicle_id
                      and rp.fix_time between tt.started_at and tt.ended_at
                      and rp.received_at > tt.built_at)
  loop
    -- One track that fails must not stop the deletes below (retention).
    begin
      perform private.archive_trip_track(v_trip.trip_instance_id);
    exception when others then
      raise warning 'trip track not rebuilt for trip instance %: %', v_trip.trip_instance_id, sqlerrm;
    end;
  end loop;

  delete from public.recent_position where fix_time < now() - interval '48 hours';

  delete from public.trip_track t
   using public.operator o
   where o.id = t.operator_id
     and t.ended_at < now() - make_interval(days => o.trip_track_retention_days);
end;
$$;

comment on function private.purge_positions() is
  'Hourly: rebuilds trip tracks that got late positions, deletes recent positions after 48 hours and trip tracks after operator.trip_track_retention_days (server#246).';

-- -----------------------------------------------------------------------------
-- 1. Stop events of finished trips, 4. pg_cron's run log
-- -----------------------------------------------------------------------------

create function private.purge_finished_stop_events(p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted integer := 0;
  n integer;
begin
  -- In batches of 5000 rows (the run is still one transaction).
  loop
    delete from public.stop_event se
     where (se.trip_instance_id, se.stop_sequence) in (
       select se2.trip_instance_id, se2.stop_sequence
         from public.trip_instance ti
         join public.stop_event se2 on se2.trip_instance_id = ti.id
        where ti.status in ('completed', 'cancelled')
          -- A cancelled trip that never ran has no end: its service date
          -- (two conditions, so the ended_at and service_date indexes serve).
          and (ti.ended_at < p_now - interval '30 days'
               or (ti.ended_at is null and ti.service_date < (p_now - interval '30 days')::date))
        limit 5000);
    get diagnostics n = row_count;
    deleted := deleted + n;
    exit when n < 5000;
  end loop;

  -- pg_cron's own log of job runs (one row per run, never purged by itself).
  delete from cron.job_run_details where end_time < p_now - interval '14 days';
  return deleted;
end;
$$;

comment on function private.purge_finished_stop_events(timestamptz) is
  'Daily: deletes the stop events of completed and cancelled trips 30 days after they ended (the trip track keeps the stop times), and pg_cron run details after 14 days (server#246). In batches of 5000.';

revoke execute on function private.purge_finished_stop_events(timestamptz) from public, anon, authenticated;

-- Daily at 03:47 JST (18:47 UTC), after the other purges.
select cron.schedule('buspilot-purge-finished-stop-events', '47 18 * * *', 'select private.purge_finished_stop_events()');

-- -----------------------------------------------------------------------------
-- 3. No blank stop events for planned trips
-- -----------------------------------------------------------------------------

create or replace function private.create_trip_instances(p_from date, p_to date, p_operator_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  created integer;
begin
  with days as (
    select d::date as service_date
      from generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') as d
  ),
  -- Once per operator, not per trip.
  allowed as materialized (
    select o.id
      from public.operator o
     where o.source <> 'import'
       and (p_operator_id is null or o.id = p_operator_id)
       and private.entitlement_allows(o.id, 'scheduled_routes')
  ),
  runs as (
    select t.operator_id, t.id as trip_id, d.service_date
      from public.trip t
      join allowed a on a.id = t.operator_id
      join public.service_calendar c on c.id = t.service_calendar_id
      join public.trip_pattern p on p.id = t.pattern_id
      join public.route r on r.id = p.route_id
     cross join days d
     where r.active
       and p.archived_at is null
       and private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, d.service_date)
  ),
  inserted as (
    insert into public.trip_instance (operator_id, service_date, kind, trip_id)
    select operator_id, service_date, 'scheduled', trip_id from runs
    on conflict (service_date, trip_id) do nothing
    returning id
  )
  select count(*) into created from inserted;
  return created;
end;
$$;

comment on function private.create_trip_instances(date, date, uuid) is
  'Planned trip instances for every service date in [p_from, p_to] on which a trip''s calendar runs (national holidays skipped where the calendar says so), without stop events (server#246: they come when the trip starts). Not for imported operators (server#93), nor for operators whose plan has no scheduled routes (server#182). Idempotent.';

-- A trip that starts gets one stop event per stop of its pattern: the list
-- of stops it runs with (the guard and sync of pattern stops count on it).
-- Rows the engine writes in the same transaction stay as they are. Only the
-- planned -> active update: an instance inserted as active, a cancelled trip
-- made active again or a planned trip completed in one write get no full
-- list (rows only for the stops the engine reached). Live trips without a
-- pattern get theirs from trip_instance_stop.
create function private.trip_instance_started_stop_events()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
  select new.operator_id, new.id, ps.stop_sequence
    from public.pattern_stop ps
   where ps.pattern_id = new.pattern_id
  on conflict do nothing;
  return null;
end;
$$;

revoke execute on function private.trip_instance_started_stop_events() from public, anon, authenticated;

create trigger trip_instance_started_stop_events
  after update of status on public.trip_instance
  for each row
  when (old.status = 'planned' and new.status = 'active' and new.pattern_id is not null)
  execute function private.trip_instance_started_stop_events();

-- The pattern sync no longer writes blank rows for planned trips: a planned
-- trip with any stop event (a released live trip, ETAs) or an alert log or
-- a last confirmed stop is reset to none; one without is left alone.
-- Running trips get a row for each added stop, as before.
create or replace function private.sync_pattern_stop_events(p_pattern_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if not exists (select 1 from public.trip_pattern p where p.id = p_pattern_id) then
    return;
  end if;

  for v_id in
    select ti.id
      from public.trip_instance ti
     where ti.pattern_id = p_pattern_id
       and ti.status = 'planned'
       and (
         ti.last_confirmed_stop_sequence is not null
         or exists (select 1 from public.alert_delivery ad where ad.trip_instance_id = ti.id)
         or exists (select 1 from public.stop_event se where se.trip_instance_id = ti.id)
       )
     order by ti.id
     -- The engine starts a trip by updating this row: it waits for this
     -- transaction, and a trip that started meanwhile is skipped (the lock
     -- re-checks the status). Planned trips without rows are not locked: one
     -- that starts while this save commits gets the stops its start
     -- transaction sees (best effort, as before for added stops).
     for update of ti
  loop
    delete from public.stop_event se where se.trip_instance_id = v_id;
    delete from public.alert_delivery ad where ad.trip_instance_id = v_id;
    update public.trip_instance set last_confirmed_stop_sequence = null
     where id = v_id and last_confirmed_stop_sequence is not null;
  end loop;

  insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
  select ti.operator_id, ti.id, ps.stop_sequence
    from public.trip_instance ti
    join public.pattern_stop ps on ps.pattern_id = p_pattern_id
   where ti.pattern_id = p_pattern_id
     and ti.status = 'active'
     and exists (select 1 from public.stop_event se where se.trip_instance_id = ti.id)
  on conflict do nothing;
end;
$$;
