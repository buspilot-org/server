-- Scheduler: no planned trip instances for imported timetables, and planned
-- instances that never ran are deleted (server#93).
--
-- private.create_upcoming_trip_instances creates, today and tomorrow, a trip
-- instance and one `upcoming` stop event per stop for every scheduled trip.
-- Planned instances that never start were kept for ever. For the open
-- GTFS-JP feeds of Hyogo and Toyama alone (server#46) that is about 4,200
-- instances and 106,000 stop events, some 19 MB, per weekday.
--
-- (a) Imported operators (operator.source = 'import') get no planned
--     instances. Their riders get timetable-based alerts from the engine's
--     memory (server#94); where a feed has realtime, the engine creates the
--     instance when GTFS-RT matches a trip (server#47).
-- (b) For every operator, a scheduled instance that is still `planned` (never
--     started) is deleted with its stop events once it can no longer run: its
--     service date is three or more days back in the operator's time zone (a
--     trip may start up to 48 h after midnight of its service date). Started,
--     completed and cancelled instances stay, as do planned ones that a shift
--     plan, an alert delivery or a checklist record (e.g. a failed alcohol
--     check before the trip) refers to: history someone may look at. Boarding
--     events of a trip that never started lose only their link to it. Live
--     trips (kind live) are not touched: they end through their own rules.
--
-- Imported operators lose planned instances, so their routes show no trips
-- in the live API until timetable-based alerts and views (server#94) or
-- realtime (server#47) are in: the import goes live together with #94.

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
  runs as (
    select t.operator_id, t.id as trip_id, d.service_date
      from public.trip t
      join public.operator o on o.id = t.operator_id
      join public.service_calendar c on c.id = t.service_calendar_id
      join public.trip_pattern p on p.id = t.pattern_id
      join public.route r on r.id = p.route_id
     cross join days d
     where r.active
       and p.archived_at is null
       and o.source <> 'import'
       and (p_operator_id is null or t.operator_id = p_operator_id)
       and private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, d.service_date)
  ),
  inserted as (
    insert into public.trip_instance (operator_id, service_date, kind, trip_id)
    select operator_id, service_date, 'scheduled', trip_id from runs
    on conflict (service_date, trip_id) do nothing
    returning id, operator_id, trip_id
  ),
  stop_events as (
    insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
    select i.operator_id, i.id, ps.stop_sequence
      from inserted i
      join public.trip t on t.id = i.trip_id
      join public.pattern_stop ps on ps.pattern_id = t.pattern_id
    on conflict do nothing
  )
  select count(*) into created from inserted;
  return created;
end;
$$;

comment on function private.create_trip_instances(date, date, uuid) is
  'Planned trip instances and upcoming stop events for every service date in [p_from, p_to] on which a trip''s calendar runs (national holidays skipped where the calendar says so). Not for imported operators (server#93). Idempotent.';

-- For the purge: planned instances by date, and the checklist link it checks.
create index trip_instance_planned_date_idx on public.trip_instance (service_date) where status = 'planned';
create index checklist_record_trip_instance_idx on public.checklist_record (trip_instance_id) where trip_instance_id is not null;

create function private.purge_unstarted_trip_instances(p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted integer := 0;
  n integer;
begin
  -- In batches, so a first large purge never holds long locks.
  loop
    delete from public.trip_instance
     where id in (
       select ti.id
         from public.trip_instance ti
         join public.operator o on o.id = ti.operator_id
        where ti.status = 'planned'
          and ti.kind = 'scheduled'
          and ti.started_at is null
          and ti.service_date < (p_now at time zone o.timezone)::date - 2
          and not exists (select 1 from public.planned_shift_trip pst where pst.trip_instance_id = ti.id)
          and not exists (select 1 from public.alert_delivery ad where ad.trip_instance_id = ti.id)
          and not exists (select 1 from public.checklist_record cr where cr.trip_instance_id = ti.id)
        limit 5000);
    get diagnostics n = row_count;
    deleted := deleted + n;
    exit when n < 5000;
  end loop;
  return deleted;
end;
$$;

comment on function private.purge_unstarted_trip_instances(timestamptz) is
  'Deletes scheduled trip instances that never started, with their stop events, three or more days after their service date (operator time zone), unless a shift plan, an alert delivery or a checklist record refers to them (server#93). In batches of 5000.';

revoke execute on function private.purge_unstarted_trip_instances(timestamptz) from public, anon, authenticated;

-- Daily at 03:27 JST (18:27 UTC), after the purge of expired data.
select cron.schedule('buspilot-purge-unstarted-trips', '27 18 * * *', 'select private.purge_unstarted_trip_instances()');
