-- Bus screens, part 2 (server#271, vehicle-app#154): today's trips and ending a
-- trip early for the person who tapped their name on the bus's screen.
--
-- Same pattern as 20270126100000_bus_screen.sql: check that the person belongs
-- to this bus, run the existing function as them (private.bus_act_as), and
-- leave every existing rule as it is. The engine's start-of-shift check needs
-- no change: it lets a caller in through driver_vehicle, which the bus
-- account has for its own bus.

-- Today's trips (vehicle_trips_today) as [p_user_id]: someone on today's crew
-- list of the bus, or on the crew of its open shift (who may have left the
-- list, e.g. after their driver_vehicle row was removed mid-shift). Only this
-- bus is kept: its row in `vehicles` (trips left, whether another crew has
-- it) and the person's planned shift if it is on this bus. The count of
-- trips with no bus stays; the bus reads those trips anyway.
create function public.bus_trips_today(p_user_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_open uuid;
  v_claims text;
  v_result jsonb;
begin
  select s.id into v_open from public.shift s where s.vehicle_id = v_screen.vehicle_id and s.ended_at is null;
  if not exists (
    select 1 from public.shift_crew c
     where c.shift_id = v_open and c.user_id = p_user_id and c.left_at is null
  ) then
    perform private.bus_crew_member(v_screen, p_user_id);
  end if;
  v_claims := private.bus_act_as(p_user_id);
  v_result := public.vehicle_trips_today(v_screen.operator_id);
  perform private.bus_act_end(v_claims);
  return v_result
    || jsonb_build_object(
         'vehicles', coalesce((
           select jsonb_agg(v) from jsonb_array_elements(v_result -> 'vehicles') v
            where v ->> 'vehicle_id' = v_screen.vehicle_id::text), '[]'::jsonb),
         'planned_shift', case when v_result -> 'planned_shift' ->> 'vehicle_id' = v_screen.vehicle_id::text
                               then v_result -> 'planned_shift' end);
end;
$$;

comment on function public.bus_trips_today(uuid) is
  'A bus screen (server#271): vehicle_trips_today for its operator, as a person on today''s crew list of the bus or the driver of its open shift.';

revoke execute on function public.bus_trips_today(uuid) from public, anon;
grant execute on function public.bus_trips_today(uuid) to authenticated;

-- Ends a trip early as the driver of the bus's open shift, for a trip on this
-- bus only (trip_instance.vehicle_id, else trip.vehicle_id) that runs now or
-- is today's (or yesterday's past midnight), whoever drives: as an owner or
-- editor, end_trip_early alone would end any trip of the operator on any
-- day. end_trip_early then checks the rest (the shift's crew).
create function public.bus_end_trip_early(p_trip_instance_id uuid, p_reason public.trip_end_reason default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_open uuid;
  v_driver uuid;
  v_claims text;
  v_result jsonb;
begin
  select s.id into v_open from public.shift s where s.vehicle_id = v_screen.vehicle_id and s.ended_at is null;
  if v_open is null then
    raise exception 'this bus has no open shift' using errcode = 'insufficient_privilege';
  end if;
  -- Locked, so Office cannot move the trip to another bus before
  -- end_trip_early locks it again.
  if not exists (
    select 1
      from public.trip_instance ti
      join public.operator o on o.id = ti.operator_id
      left join public.trip t on t.id = ti.trip_id and ti.kind = 'scheduled'
     where ti.id = p_trip_instance_id
       and ti.operator_id = v_screen.operator_id
       and coalesce(ti.vehicle_id, t.vehicle_id) = v_screen.vehicle_id
       and (ti.status = 'active'
            or ti.service_date between (now() at time zone o.timezone)::date - 1 and (now() at time zone o.timezone)::date)
       for update of ti
  ) then
    raise exception 'not a trip of this bus today' using errcode = 'insufficient_privilege';
  end if;
  v_driver := private.bus_shift_driver(v_screen, v_open);
  v_claims := private.bus_act_as(v_driver);
  v_result := public.end_trip_early(p_trip_instance_id, p_reason);
  perform private.bus_act_end(v_claims);
  return v_result;
end;
$$;

comment on function public.bus_end_trip_early(uuid, public.trip_end_reason) is
  'A bus screen (server#271): end_trip_early as the driver of the bus''s open shift.';

revoke execute on function public.bus_end_trip_early(uuid, public.trip_end_reason) from public, anon;
grant execute on function public.bus_end_trip_early(uuid, public.trip_end_reason) to authenticated;

-- One shift of this bus, as Crew reads it on a phone (the shift row and who
-- is on its crew now), so the screen notices when a shift ends elsewhere
-- (Office, a takeover). Null for a shift of another bus or an unknown one.
create function public.bus_shift(p_shift_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_shift public.shift;
begin
  select * into v_shift from public.shift s where s.id = p_shift_id and s.vehicle_id = v_screen.vehicle_id;
  if v_shift.id is null then
    return null;
  end if;
  return private.shift_json(v_shift.id) || jsonb_build_object(
    'ended_by', v_shift.ended_by,
    'crew', coalesce((
      select jsonb_agg(jsonb_build_object('user_id', c.user_id, 'role', c.role) order by c.joined_at, c.user_id)
        from public.shift_crew c
       where c.shift_id = v_shift.id and c.left_at is null), '[]'::jsonb)
  );
end;
$$;

comment on function public.bus_shift(uuid) is
  'A bus screen (server#271): one shift of its bus with its current crew (user IDs and roles); null otherwise.';

revoke execute on function public.bus_shift(uuid) from public, anon;
grant execute on function public.bus_shift(uuid) to authenticated;
