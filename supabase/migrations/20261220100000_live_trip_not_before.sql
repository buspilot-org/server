-- Live trips: an earliest start (server#121).
--
-- A live trip without a planned time at its first stop may start from when
-- it was saved (not before its service day). A club bus with two live trips
-- on a game day (outbound with planned times, return without) could then
-- start the return with the first position in the morning, before the
-- outbound's window opens, and even complete it there: the return's last
-- stop is where the children board in the morning (engine/README.md, "Live
-- trips"). trip_instance.not_before is when a live trip may start at the
-- earliest ("not before 12:00"); the engine opens its window no earlier.
-- With planned times the window opens at the later of the two.
--
-- save_live_trip gets p_not_before: null keeps the saved value (so clients
-- that don't know it yet leave it alone), '-infinity' removes it, any other
-- time sets it. The old signature is dropped (PostgREST calls by name, so
-- existing calls keep working).
--
-- An earliest start later than the trip's end (its last planned time, or
-- without one the end of its service day, or visible_until) would leave it
-- no window: such a save is refused.
--
-- Staff read it through public.staff_trip_instance; riders may read it too
-- (it tells nothing about the bus), so the column privileges list it. The
-- engine picks a change up with its next cache reload (CACHE_RELOAD_SECONDS);
-- set on a trip that started too early and has reached no stop, the engine
-- sends that trip back to planned.

alter table public.trip_instance
  add column not_before timestamptz,
  add constraint trip_instance_not_before_live check (not_before is null or kind = 'live');

comment on column public.trip_instance.not_before is
  'Live trips: the trip starts no earlier than this (null: from its first planned time, or from when it was saved). Set with save_live_trip(p_not_before).';

grant select (not_before) on public.trip_instance to anon, authenticated;

create or replace view public.staff_trip_instance
with (security_barrier = true)
as
select
  ti.id, ti.operator_id, ti.service_date, ti.kind, ti.trip_id, ti.pattern_id,
  ti.route_id, ti.vehicle_id, ti.status, ti.started_by, ti.progress_m,
  ti.progress_at, ti.last_confirmed_stop_sequence, ti.off_route_since,
  ti.title, ti.visible_until, ti.started_at, ti.ended_at, ti.created_at,
  ti.updated_at, ti.not_before
from public.trip_instance ti
where private.trip_instance_access(ti.id) = 3;


drop function public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb);

-- As in 20261215100000_hide_trip_vehicle_progress.sql, plus p_not_before
-- (see above). Arguments otherwise as documented in
-- 20261127110000_save_live_trip.sql.
create function public.save_live_trip(
  p_trip_id uuid default null,
  p_operator_id uuid default null,
  p_title jsonb default null,
  p_vehicle_id uuid default null,
  p_route_id uuid default null,
  p_visible_until timestamptz default null,
  p_service_date date default null,
  p_stops jsonb default null,
  p_audiences jsonb default null,
  p_not_before timestamptz default null
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  -- The staff view's row type, so `select v.* into v_trip` below matches it
  -- whatever the order of the view's columns.
  v_trip public.staff_trip_instance;
  v_id uuid;
  v_operator_id uuid;
begin
  if (select auth.uid()) is null then
    raise exception 'not signed in' using errcode = 'insufficient_privilege';
  end if;
  if p_title is null then
    raise exception 'a live trip needs a title' using errcode = 'not_null_violation';
  end if;

  -- Input lists: arrays of objects with the required keys, no duplicates.
  if p_stops is not null then
    if jsonb_typeof(p_stops) <> 'array' then
      raise exception 'p_stops must be a JSON array' using errcode = 'invalid_parameter_value';
    end if;
    if exists (
      select 1 from jsonb_to_recordset(p_stops) as x(stop_id uuid, stop_sequence integer)
       where x.stop_id is null or x.stop_sequence is null
    ) then
      raise exception 'every planned stop needs stop_id and stop_sequence' using errcode = 'invalid_parameter_value';
    end if;
    if exists (
      select 1 from jsonb_to_recordset(p_stops) as x(stop_sequence integer)
       group by x.stop_sequence having count(*) > 1
    ) then
      raise exception 'stop_sequence must be unique within the trip' using errcode = 'invalid_parameter_value';
    end if;
  end if;
  if p_audiences is not null then
    if jsonb_typeof(p_audiences) <> 'array' then
      raise exception 'p_audiences must be a JSON array' using errcode = 'invalid_parameter_value';
    end if;
    if exists (
      select 1 from jsonb_to_recordset(p_audiences) as a(audience_id uuid)
       where a.audience_id is null
    ) then
      raise exception 'every audience needs audience_id' using errcode = 'invalid_parameter_value';
    end if;
    if exists (
      select 1 from jsonb_to_recordset(p_audiences) as a(audience_id uuid)
       group by a.audience_id having count(*) > 1
    ) then
      raise exception 'each audience may be given once' using errcode = 'invalid_parameter_value';
    end if;
  end if;

  if p_not_before = 'infinity'::timestamptz then
    raise exception 'p_not_before must be a time (or -infinity to remove it)' using errcode = 'invalid_parameter_value';
  end if;

  if p_trip_id is null then
    if p_operator_id is null then
      raise exception 'p_operator_id is required for a new trip' using errcode = 'not_null_violation';
    end if;
    v_operator_id := p_operator_id;
    -- Made here and inserted without RETURNING: the select policy would not
    -- see the new row within the same statement.
    v_id := gen_random_uuid();
    -- RLS ("staff start trips") checks the caller against operator and
    -- vehicle.
    insert into public.trip_instance (
      id, operator_id, service_date, kind, started_by, title, vehicle_id, route_id, visible_until, not_before
    ) values (
      v_id,
      v_operator_id,
      coalesce(
        p_service_date,
        (select (now() at time zone o.timezone)::date from public.operator o where o.id = v_operator_id),
        current_date
      ),
      'live',
      'driver',
      p_title,
      p_vehicle_id,
      p_route_id,
      p_visible_until,
      nullif(p_not_before, '-infinity'::timestamptz)
    );
  else
    -- Locks the trip against a concurrent save. Only rows the caller may
    -- update are found (RLS "staff update trips"; riders and other drivers
    -- find nothing). The lock names no column: the API roles cannot select
    -- trip_instance.vehicle_id (server#87); the row is then read from the
    -- staff view, which shows it to the same staff.
    perform 1
      from public.trip_instance ti
     where ti.id = p_trip_id
       for update;
    if found then
      select v.* into v_trip
        from public.staff_trip_instance v
       where v.id = p_trip_id;
    end if;
    if v_trip.id is null or not private.staff_trip_access(v_trip.operator_id, v_trip.vehicle_id, v_trip.trip_id) then
      raise exception 'live trip not found or not allowed' using errcode = 'insufficient_privilege';
    end if;
    if v_trip.kind <> 'live' then
      raise exception 'only live trips are saved with save_live_trip' using errcode = 'check_violation';
    end if;
    if p_operator_id is not null and p_operator_id <> v_trip.operator_id then
      raise exception 'the trip belongs to another operator' using errcode = 'invalid_parameter_value';
    end if;
    if v_trip.pattern_id is not null and v_trip.route_id is distinct from p_route_id then
      raise exception 'this live trip follows a pattern; its route comes from the pattern'
        using errcode = 'check_violation';
    end if;
    v_id := p_trip_id;
    v_operator_id := v_trip.operator_id;
  end if;

  -- 1. Audiences added or changed (before anything can take access away).
  -- Statement triggers on these tables (follower re-check over all
  -- subscriptions, engine notification) fire even when no row changes, so
  -- statements with nothing to do are skipped here and below.
  if p_audiences is not null then
    if exists (
      select 1 from jsonb_to_recordset(p_audiences) as a(audience_id uuid)
       where not exists (
         select 1 from public.trip_instance_audience tia
          where tia.trip_instance_id = v_id and tia.audience_id = a.audience_id
       )
    ) then
      insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id, can_see_map)
      select v_operator_id, v_id, a.audience_id, coalesce(a.can_see_map, false)
        from jsonb_to_recordset(p_audiences) as a(audience_id uuid, can_see_map boolean)
       where not exists (
         select 1 from public.trip_instance_audience tia
          where tia.trip_instance_id = v_id and tia.audience_id = a.audience_id
       );
    end if;
    if exists (
      select 1
        from public.trip_instance_audience tia
        join jsonb_to_recordset(p_audiences) as a(audience_id uuid, can_see_map boolean)
          on a.audience_id = tia.audience_id
       where tia.trip_instance_id = v_id
         and tia.can_see_map is distinct from coalesce(a.can_see_map, false)
    ) then
      update public.trip_instance_audience tia
         set can_see_map = coalesce(a.can_see_map, false)
        from jsonb_to_recordset(p_audiences) as a(audience_id uuid, can_see_map boolean)
       where tia.trip_instance_id = v_id
         and tia.audience_id = a.audience_id
         and tia.can_see_map is distinct from coalesce(a.can_see_map, false);
    end if;
  end if;

  -- 2. Planned stops.
  if p_stops is not null then
    -- The stop FK is deferred (checked at commit); check here for a clear,
    -- immediate error.
    if exists (
      select 1 from jsonb_to_recordset(p_stops) as x(stop_id uuid)
       where not exists (
         select 1 from public.stop s where s.id = x.stop_id and s.operator_id = v_operator_id
       )
    ) then
      raise exception 'planned stop is not a stop of this operator' using errcode = 'foreign_key_violation';
    end if;

    -- Removed, or given another stop: delete (their followers go by cascade,
    -- their stop events with them; refused once the bus reached the stop).
    delete from public.trip_instance_stop tis
     where tis.trip_instance_id = v_id
       and not exists (
         select 1 from jsonb_to_recordset(p_stops) as x(stop_id uuid, stop_sequence integer)
          where x.stop_sequence = tis.stop_sequence and x.stop_id = tis.stop_id
       );

    insert into public.trip_instance_stop (
      operator_id, trip_instance_id, stop_sequence, stop_id, planned_arrival, planned_departure
    )
    select v_operator_id, v_id, x.stop_sequence, x.stop_id, x.planned_arrival, x.planned_departure
      from jsonb_to_recordset(p_stops)
        as x(stop_id uuid, stop_sequence integer, planned_arrival timestamptz, planned_departure timestamptz)
     where not exists (
       select 1 from public.trip_instance_stop tis
        where tis.trip_instance_id = v_id and tis.stop_sequence = x.stop_sequence
     );

    update public.trip_instance_stop tis
       set planned_arrival = x.planned_arrival,
           planned_departure = x.planned_departure
      from jsonb_to_recordset(p_stops)
        as x(stop_id uuid, stop_sequence integer, planned_arrival timestamptz, planned_departure timestamptz)
     where tis.trip_instance_id = v_id
       and tis.stop_sequence = x.stop_sequence
       and (tis.planned_arrival is distinct from x.planned_arrival
            or tis.planned_departure is distinct from x.planned_departure);
  end if;

  -- 3. The trip. The route on its own statement and only when it changes:
  -- that update re-checks every live-trip follower (statement trigger).
  if p_trip_id is not null then
    -- Compared with the locked row read above, not in the WHERE clause:
    -- that would need select on vehicle_id.
    if (v_trip.title, v_trip.vehicle_id, v_trip.visible_until, v_trip.service_date, v_trip.not_before)
       is distinct from (
         p_title, p_vehicle_id, p_visible_until, coalesce(p_service_date, v_trip.service_date),
         case when p_not_before is null then v_trip.not_before else nullif(p_not_before, '-infinity'::timestamptz) end
       ) then
      update public.trip_instance ti
         set title = p_title,
             vehicle_id = p_vehicle_id,
             visible_until = p_visible_until,
             service_date = coalesce(p_service_date, v_trip.service_date),
             not_before = case when p_not_before is null then v_trip.not_before
                               else nullif(p_not_before, '-infinity'::timestamptz) end
       where ti.id = v_id;
    end if;
    if v_trip.route_id is distinct from p_route_id then
      update public.trip_instance ti set route_id = p_route_id where ti.id = v_id;
    end if;
  end if;

  -- 3b. The earliest start must leave the trip a window: not after its last
  -- planned stop's time, or without one the end of its service day, nor
  -- after visible_until (as the engine's window, engine/README.md "Live
  -- trips"). Judged on the saved result, so a save that moves the stops
  -- before a kept earliest start is refused too.
  if exists (
    select 1
      from public.trip_instance ti
      join public.operator o on o.id = ti.operator_id
     where ti.id = v_id
       and ti.not_before is not null
       and ti.not_before > least(
             coalesce(
               (select coalesce(tis.planned_arrival, tis.planned_departure)
                  from public.trip_instance_stop tis
                 where tis.trip_instance_id = ti.id
                 order by tis.stop_sequence desc
                 limit 1),
               ((ti.service_date + 1)::timestamp at time zone o.timezone)
             ),
             ti.visible_until
           )
  ) then
    raise exception 'the earliest start is after the end of the trip' using errcode = 'invalid_parameter_value';
  end if;

  -- 4. Audiences removed: riders who lose the trip with them lose their
  -- subscriptions to it (statement trigger), the others keep them.
  if p_audiences is not null and exists (
    select 1 from public.trip_instance_audience tia
     where tia.trip_instance_id = v_id
       and tia.audience_id not in (
         select a.audience_id from jsonb_to_recordset(p_audiences) as a(audience_id uuid)
       )
  ) then
    delete from public.trip_instance_audience tia
     where tia.trip_instance_id = v_id
       and tia.audience_id not in (
         select a.audience_id from jsonb_to_recordset(p_audiences) as a(audience_id uuid)
       );
  end if;

  return jsonb_build_object(
    'id', v_id,
    'trip', (select to_jsonb(v) from public.staff_trip_instance v where v.id = v_id),
    'stops', coalesce((
      select jsonb_agg(
               jsonb_build_object(
                 'stop_sequence', tis.stop_sequence,
                 'stop_id', tis.stop_id,
                 'planned_arrival', tis.planned_arrival,
                 'planned_departure', tis.planned_departure
               ) order by tis.stop_sequence)
        from public.trip_instance_stop tis
       where tis.trip_instance_id = v_id
    ), '[]'::jsonb),
    'audiences', coalesce((
      select jsonb_agg(
               jsonb_build_object('audience_id', tia.audience_id, 'can_see_map', tia.can_see_map)
               order by tia.audience_id)
        from public.trip_instance_audience tia
       where tia.trip_instance_id = v_id
    ), '[]'::jsonb)
  );
end;
$$;

comment on function public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb, timestamptz) is
  'Creates or updates a live trip with its planned stops, audiences and earliest start in one transaction (caller''s rights: editors, drivers of the vehicle). p_not_before: null keeps it, -infinity removes it. Returns the saved trip, stops and audiences.';

revoke execute on function public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb, timestamptz) from public, anon;
grant execute on function public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb, timestamptz) to authenticated;
