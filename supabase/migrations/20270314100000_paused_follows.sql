-- Riders are told when a route they follow pauses (server#260).
--
-- An operator whose plan has no scheduled routes (server#182) gets no new
-- trips from its timetable: today's and tomorrow's, already created, still
-- run, then the live times and alerts stop. Riders who follow such a route
-- were not told. Decided 2026-12-25: a note in the app and one push, once the
-- last bus still shown live is over and at least 24 hours after the change,
-- so a short lapse alarms nobody; the push only between 07:00 and 21:00.
--
-- * private.route_pause: since when an operator's scheduled routes are
--   paused. Every change of a plan, an override or the switch
--   private.billing_setting.enforce_limits brings it up to date at once; the
--   job below also sees an override that ran out by date.
-- * subscription.live_paused_at: the follow is paused, and the app says so.
--   Set by the job, cleared in the transaction that lets the routes run
--   again, and by the job while a single trip along the route is shown live.
--   A state of the follow and not a follow_notice row: the follow goes on,
--   the note must go away by itself, and older apps read every follow_notice
--   as a follow that ended.
-- * subscription.pause_push_requested_at: the job asks the engine for the
--   push, in the daytime of the operator's time zone. The change log tells
--   the engine at once. private.claim_pause_push refuses an old request and
--   the night, and says until when the push may still arrive.
-- * private.pause_told: when the engine claimed the push. One push per
--   device and operator for a pause, even when its follows pause at different
--   hours, or the rider changes or makes a follow after it. Kept when the
--   routes run again: if they pause again within 30
--   days, there is the note but no second push.
--
-- Nothing is stopped here: trips, routes, stops and follows stay as they are.
-- Self-hosted installations have no limits, so nothing ever pauses.
-- Plain Postgres and pg_cron only.

-- -----------------------------------------------------------------------------
-- State
-- -----------------------------------------------------------------------------

create table private.route_pause (
  operator_id uuid primary key references public.operator (id) on delete cascade,
  since timestamptz not null default now()
);

comment on table private.route_pause is
  'Operators whose scheduled routes are paused because their plan has none, and since when (server#260). Kept by private.sync_route_pauses().';

create table private.pause_told (
  device_id uuid not null references public.device (id) on delete cascade,
  operator_id uuid not null references public.operator (id) on delete cascade,
  told_at timestamptz not null,
  primary key (device_id, operator_id)
);
create index pause_told_operator_idx on private.pause_told (operator_id);

comment on table private.pause_told is
  'When a device was last pushed that its follows with an operator are paused (server#260). Written by private.claim_pause_push.';

alter table public.subscription
  add column live_paused_at timestamptz,
  add column pause_push_requested_at timestamptz;

comment on column public.subscription.live_paused_at is
  'Live times and alerts of this follow are paused since the last bus shown live was over (server#260); null: not paused. The rider app says so. Written only by the database.';
comment on column public.subscription.pause_push_requested_at is
  'The engine is to push the pause to this device now (server#260). Written only by the database and the engine.';

create index subscription_live_paused_idx on public.subscription (operator_id) where live_paused_at is not null;
create index subscription_pause_push_idx on public.subscription (pause_push_requested_at) where pause_push_requested_at is not null;

-- A client that inserts a follow cannot set these; it has no right to update
-- them (column grants of 20261211100000_stop_follows.sql).
create function private.subscription_pause_columns()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.live_paused_at := null;
  new.pause_push_requested_at := null;
  return new;
end;
$$;

create trigger subscription_pause_columns before insert on public.subscription
  for each row execute function private.subscription_pause_columns();

-- -----------------------------------------------------------------------------
-- Which operators are paused
-- -----------------------------------------------------------------------------

-- Office operators whose plan has no scheduled routes now. The first
-- conditions only keep the full check away from everybody else.
create function private.operators_without_scheduled_routes()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select o.id
    from public.operator o
    join public.plan p on p.key = o.plan
   where exists (select 1 from private.billing_setting s where s.enforce_limits)
     and o.source <> 'import'
     and ((p.entitlements -> 'scheduled_routes') = 'false'::jsonb
          or exists (select 1 from public.operator_entitlement_override x
                      where x.operator_id = o.id and x.key = 'scheduled_routes' and x.value = 'false'::jsonb))
     and not private.entitlement_allows(o.id, 'scheduled_routes')
$$;

create function private.sync_route_pauses(p_now timestamptz default now())
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_paused uuid[] := array(select private.operators_without_scheduled_routes());
begin
  insert into private.route_pause (operator_id, since)
  select u.id, p_now from unnest(v_paused) as u (id)
  on conflict (operator_id) do nothing;

  delete from private.route_pause r where r.operator_id <> all (v_paused);

  -- The routes run again: the note goes away.
  update public.subscription s
     set live_paused_at = null, pause_push_requested_at = null
   where s.live_paused_at is not null
     and s.operator_id <> all (v_paused);
end;
$$;

comment on function private.sync_route_pauses(timestamptz) is
  'Brings private.route_pause in step with the plans, and takes the paused note off follows whose routes run again (server#260).';

-- After a change of plans. Never in the way of it: what fails here, or would
-- wait long for the job, is done by the job a few minutes later.
create function private.route_pauses_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
as $$
begin
  perform private.sync_route_pauses();
  return null;
exception when others then
  raise warning 'route pauses not brought up to date: % (%)', sqlerrm, sqlstate;
  return null;
end;
$$;

create trigger route_pause_operator after update on public.operator
  for each row when (old.plan is distinct from new.plan)
  execute function private.route_pauses_changed();
create trigger route_pause_plan after update on public.plan
  for each row when (old.entitlements is distinct from new.entitlements)
  execute function private.route_pauses_changed();
create trigger route_pause_override after insert or update or delete on public.operator_entitlement_override
  for each statement execute function private.route_pauses_changed();
create trigger route_pause_enforced after update on private.billing_setting
  for each row when (old.enforce_limits is distinct from new.enforce_limits)
  execute function private.route_pauses_changed();

-- -----------------------------------------------------------------------------
-- Which follows are paused
-- -----------------------------------------------------------------------------

-- The follows of an operator that have a timetable to pause, and whether a bus
-- of it is still shown live to the follower. For the whole operator at once:
-- the job runs every 5 minutes.
--
-- A timetable: a route in use that stops there, seen by the device, with a
-- trip whose calendar is not over. Follows of a live trip or a group have
-- none, nor has a one-day follow whose day is over.
--
-- A bus still shown live, today or tomorrow: running (not one left open for
-- more than 12 hours), or planned and not over, with an hour to spare for a
-- late start. Also a single trip along the route, which every plan can have,
-- unless it is for a group.
create function private.timetable_follows(p_operator_id uuid, p_timezone text, p_now timestamptz)
returns table (id uuid, has_bus boolean)
language sql
stable
security definer
set search_path = ''
as $$
  with day as (
    select (p_now at time zone p_timezone)::date as today
  ), patterns as materialized (
    select p.id, p.route_id
      from public.trip_pattern p
      join public.route r on r.id = p.route_id and r.active
     where p.operator_id = p_operator_id
       and p.archived_at is null
       and exists (
         select 1
           from public.trip t
           join public.service_calendar c on c.id = t.service_calendar_id
          where t.pattern_id = p.id
            and (c.end_date is null or c.end_date >= (select today from day)))
  ), served as materialized (
    select distinct ps.stop_id, p.route_id
      from patterns p
      join public.pattern_stop ps on ps.pattern_id = p.id
  ), follows as (
    select s.id, s.device_id, s.scope, s.stop_id, s.trip_id
      from public.subscription s
     where s.operator_id = p_operator_id
       and s.stop_id is not null
       and (s.on_date is null or s.on_date >= (select today from day))
  ), wanted as (
    select f.id, f.device_id, f.stop_id, null::uuid as trip_id, v.route_id
      from follows f
      join served v on v.stop_id = f.stop_id
     where f.scope = 'stop'
    union all
    select f.id, f.device_id, f.stop_id, null, v.route_id
      from follows f
      join public.subscription_route sr on sr.subscription_id = f.id
      join served v on v.stop_id = f.stop_id and v.route_id = sr.route_id
     where f.scope = 'routes'
    union all
    select f.id, f.device_id, f.stop_id, t.id, p.route_id
      from follows f
      join public.trip t on t.id = f.trip_id
      join public.service_calendar c on c.id = t.service_calendar_id
      join patterns p on p.id = t.pattern_id
     where f.scope = 'trip'
       and (c.end_date is null or c.end_date >= (select today from day))
       and exists (select 1 from public.pattern_stop ps where ps.pattern_id = p.id and ps.stop_id = f.stop_id)
  ), seen as materialized (
    select d.device_id, d.route_id
      from (select distinct w.device_id, w.route_id from wanted w) d
     where private.device_can_see_route(d.device_id, d.route_id)
  ), buses as materialized (
    select ti.id, ti.trip_id, ti.pattern_id, coalesce(p.route_id, ti.route_id) as route_id
      from public.trip_instance ti
      left join public.trip_pattern p on p.id = ti.pattern_id
      left join public.trip t on t.id = ti.trip_id
     where ti.operator_id = p_operator_id
       and ti.service_date between (select today from day) - 1 and (select today from day) + 1
       and (ti.kind = 'scheduled'
            or not exists (select 1 from public.trip_instance_audience a where a.trip_instance_id = ti.id))
       and case ti.status
             when 'active' then coalesce(ti.started_at, ti.updated_at) > p_now - interval '12 hours'
             when 'planned' then coalesce(
               coalesce(ti.planned_start, (ti.service_date::timestamp + make_interval(secs => t.start_time)) at time zone p_timezone)
                 + make_interval(secs => 3600 + coalesce(
                     (select max(ps.arrival_offset) from public.pattern_stop ps where ps.pattern_id = ti.pattern_id), 0)) > p_now,
               -- A single trip without a time.
               ti.service_date >= (select today from day))
             else false
           end
  ), bus_stops as materialized (
    select b.trip_id, b.route_id, ps.stop_id from buses b join public.pattern_stop ps on ps.pattern_id = b.pattern_id
    union
    select b.trip_id, b.route_id, tis.stop_id from buses b join public.trip_instance_stop tis on tis.trip_instance_id = b.id
  )
  select w.id, bool_or(any_bus.stop_id is not null or same_bus.stop_id is not null)
    from wanted w
    join seen v on v.device_id = w.device_id and v.route_id = w.route_id
    left join (select distinct b.stop_id, b.route_id from bus_stops b) any_bus
      on w.trip_id is null and any_bus.stop_id = w.stop_id and any_bus.route_id = w.route_id
    left join bus_stops same_bus
      on same_bus.trip_id = w.trip_id and same_bus.stop_id = w.stop_id and same_bus.route_id = w.route_id
   group by w.id
$$;

-- The job. p_now: tests only.
create function private.tell_paused_follows(p_now timestamptz default now())
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  o record;
  v_since timestamptz;
begin
  perform private.sync_route_pauses(p_now);

  for o in
    select r.operator_id as id, op.timezone
      from private.route_pause r
      join public.operator op on op.id = r.operator_id
     where r.since <= p_now - interval '24 hours'
  loop
    begin
      -- A plan chosen meanwhile: skipped. One chosen from now on waits for
      -- this job, then takes off what it marks here.
      select r.since into v_since
        from private.route_pause r
       where r.operator_id = o.id and r.since <= p_now - interval '24 hours'
         for update;
      continue when not found;

      -- The note while the timetable has no bus shown live; off again when a
      -- single trip runs along the route, or the timetable is over.
      update public.subscription s
         set live_paused_at = case when f.paused then p_now end, pause_push_requested_at = null
        from (
          select x.id, coalesce(not t.has_bus, false) as paused
            from public.subscription x
            left join private.timetable_follows(o.id, o.timezone, p_now) t on t.id = x.id
           where x.operator_id = o.id
        ) f
       where s.id = f.id
         and (s.live_paused_at is not null) is distinct from f.paused;

      -- The push, in the daytime, with time left for it to arrive before
      -- 21:00. Alerts the rider has paused stay quiet until they are on again.
      -- Without a push target there is nothing to ask for. Not when the device
      -- was told of this pause, or of one that ended less than 30 days before
      -- it. Asked again when the engine did not take it.
      if extract(hour from p_now at time zone o.timezone) between 7 and 19 then
        update public.subscription s
           set pause_push_requested_at = p_now
          from public.device d
         where s.operator_id = o.id
           and d.id = s.device_id
           and d.push_token is not null and d.push_token <> ''
           and s.live_paused_at is not null
           and (s.pause_push_requested_at is null or s.pause_push_requested_at < p_now - interval '3 hours')
           and (s.muted_until is null or s.muted_until <= p_now)
           and not exists (
             select 1 from private.pause_told x
              where x.device_id = s.device_id and x.operator_id = s.operator_id
                and x.told_at >= v_since - interval '30 days');
      end if;
    exception when others then
      -- One operator never holds up the others.
      raise warning 'paused follows of operator % not told: % (%)', o.id, sqlerrm, sqlstate;
    end;
  end loop;
end;
$$;

comment on function private.tell_paused_follows(timestamptz) is
  'Every 5 minutes (pg_cron): marks the follows whose routes are paused (subscription.live_paused_at) once the last bus shown live is over, 24 hours after the change at the earliest, and asks the engine for one push between 07:00 and 21:00 (server#260).';

-- For the engine: one push for all paused follows of a device with an
-- operator. Returns for how many seconds it may still arrive: until 21:00 in
-- the operator's time zone. Null: nothing to push. Only one caller gets the
-- seconds. p_now: tests only.
create function private.claim_pause_push(p_device_id uuid, p_operator_id uuid, p_now timestamptz default now())
returns integer
language sql
security definer
set search_path = ''
as $$
  with o as (
    select op.id, p_now at time zone op.timezone as local_now
      from public.operator op
     where op.id = p_operator_id
  ), claimed as (
    update public.subscription s
       set pause_push_requested_at = null
      from o
     where s.device_id = p_device_id
       and s.operator_id = o.id
       and s.live_paused_at is not null
       and s.pause_push_requested_at > p_now - interval '30 minutes'
       and o.local_now::time >= '07:00' and o.local_now::time < '20:59'
    returning s.device_id, s.operator_id, extract(epoch from o.local_now::date + time '21:00' - o.local_now)::integer as seconds
  ), told as (
    insert into private.pause_told (device_id, operator_id, told_at)
    select distinct c.device_id, c.operator_id, p_now from claimed c
    on conflict (device_id, operator_id) do update set told_at = excluded.told_at
  )
  select min(seconds) from claimed;
$$;

comment on function private.claim_pause_push(uuid, uuid, timestamptz) is
  'For the engine (server#260): claims the push about a device''s paused follows with an operator, once, and returns for how many seconds it may still arrive (until 21:00 there). Null: nothing to push (claimed already, asked for too long ago, night, or the routes run again).';

revoke execute on function
  private.subscription_pause_columns(),
  private.operators_without_scheduled_routes(),
  private.sync_route_pauses(timestamptz),
  private.route_pauses_changed(),
  private.timetable_follows(uuid, text, timestamptz),
  private.tell_paused_follows(timestamptz),
  private.claim_pause_push(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function private.claim_pause_push(uuid, uuid, timestamptz) to service_role;

select cron.schedule('buspilot-tell-paused-follows', '*/5 * * * *', 'select private.tell_paused_follows()');
