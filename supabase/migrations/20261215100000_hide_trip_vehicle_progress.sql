-- Riders never read a trip's vehicle or progress (server#87, step 3 of 3).
--
-- Arrival-time-only riders (visibility invited_eta) must not learn where the
-- bus is. trip_instance.progress_m (metres along the route) is, with the
-- route, the bus position; the vehicle of a trip (trip_instance.vehicle_id,
-- trip.vehicle_id) ties a trip to a bus. Riders and staff share the role
-- `authenticated`, so the API roles lose select on these columns altogether:
--   - staff read them through public.staff_trip_instance and public.staff_trip
--     (20261214100000_staff_trip_views.sql), which the Office uses;
--   - map-level riders lose them too: no rider client reads them, and their
--     map shows the bus from vehicle_state (or the Engine's live API), which
--     is unchanged;
--   - the Engine reads the tables with its own role and is unaffected.
-- Writes are unchanged: insert and update privileges stay, and the write
-- policies that look at vehicle_id still work without a select privilege.
-- A client that asks for these columns, also through `select *`, an
-- embedded resource or a write that returns the row, gets permission denied.
--
-- Column privileges are listed, so a column added to trip_instance or trip
-- later is hidden from the API roles until a migration grants it
-- (supabase/tests/28_staff_trip_views_test.sql checks the lists).

revoke select on public.trip_instance from anon, authenticated;
grant select (
  id, operator_id, service_date, kind, trip_id, pattern_id, route_id, status,
  started_by, progress_at, last_confirmed_stop_sequence, off_route_since,
  title, visible_until, started_at, ended_at, created_at, updated_at
) on public.trip_instance to anon, authenticated;

revoke select on public.trip from anon, authenticated;
grant select (
  id, operator_id, gtfs_id, pattern_id, service_calendar_id, start_time,
  headsign, created_at, updated_at
) on public.trip to anon, authenticated;

-- save_live_trip runs with the caller's rights and read trip_instance.vehicle_id
-- (the row lock with ti.*, the change check, the returned row). It now locks
-- by id only and reads the row through public.staff_trip_instance; who may
-- save what is unchanged (RLS on trip_instance, staff_trip_access).
create or replace function public.save_live_trip(
  p_trip_id uuid default null,
  p_operator_id uuid default null,
  p_title jsonb default null,
  p_vehicle_id uuid default null,
  p_route_id uuid default null,
  p_visible_until timestamptz default null,
  p_service_date date default null,
  p_stops jsonb default null,
  p_audiences jsonb default null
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
      id, operator_id, service_date, kind, started_by, title, vehicle_id, route_id, visible_until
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
      p_visible_until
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
    if (v_trip.title, v_trip.vehicle_id, v_trip.visible_until, v_trip.service_date)
       is distinct from (p_title, p_vehicle_id, p_visible_until, coalesce(p_service_date, v_trip.service_date)) then
      update public.trip_instance ti
         set title = p_title,
             vehicle_id = p_vehicle_id,
             visible_until = p_visible_until,
             service_date = coalesce(p_service_date, v_trip.service_date)
       where ti.id = v_id;
    end if;
    if v_trip.route_id is distinct from p_route_id then
      update public.trip_instance ti set route_id = p_route_id where ti.id = v_id;
    end if;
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
