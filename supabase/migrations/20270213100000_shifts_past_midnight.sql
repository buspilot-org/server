-- Planned shifts and trips past midnight (server#368), as Crew finds them
-- (vehicle-app#195): a shift or trip that runs past midnight belongs to the
-- day before, so "today" is the operator's local date, plus what is not over
-- yet of the day before. Two functions looked at today's date only:
--
-- 1. private.bus_crew: after midnight a driver planned 22:00-25:10 or
--    24:30-28:00 lost their planned time on the bus screen, and an owner or
--    editor planned that way was no longer on the list.
-- 2. public.vehicle_trips_today: the caller's planned shift and yesterday's
--    trips that still run or have yet to start were missing.
--
-- Only the bodies change: same arguments, result, settings and grants.

-- Today's crew of the bus: staff (not bus accounts) who may drive it
-- (private.can_drive for them): drivers who drive this bus, and owners and
-- editors planned on it now: today, or yesterday while that shift is not
-- over. Someone with both has yesterday's shown until it ends. Names only.
create or replace function private.bus_crew(p_screen public.bus_screen)
returns table (user_id uuid, name text, planned_shift_id uuid, starts_at timestamptz, ends_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  with today as (
    select (now() at time zone o.timezone)::date as d from public.operator o where o.id = p_screen.operator_id
  ),
  planned as (
    select distinct on (ps.user_id) ps.user_id, ps.id, ps.starts_at, ps.ends_at
      from public.planned_shift ps, today
     where ps.operator_id = p_screen.operator_id and ps.vehicle_id = p_screen.vehicle_id
       and (ps.service_date = today.d or (ps.service_date = today.d - 1 and ps.ends_at > now()))
       and ps.user_id is not null
     order by ps.user_id, ps.starts_at, ps.id
  ),
  crew as (
    select sr.user_id
      from public.staff_role sr
     where sr.operator_id = p_screen.operator_id
       and not exists (select 1 from private.bus_account b where b.user_id = sr.user_id)
       and (
         (sr.role = 'driver' and exists (
            select 1 from public.driver_vehicle dv
             where dv.operator_id = sr.operator_id and dv.user_id = sr.user_id and dv.vehicle_id = p_screen.vehicle_id))
         or (sr.role in ('owner', 'editor') and exists (select 1 from planned p where p.user_id = sr.user_id))
       )
  )
  select c.user_id, private.staff_display_name(c.user_id), p.id, p.starts_at, p.ends_at
    from crew c
    left join planned p on p.user_id = c.user_id
$$;

-- Which vehicles of the operator have trips left today, for the crew app's
-- question before the checks (vehicle-app#43). Any staff member of the
-- operator; counts and times only (no routes, no riders).
--
-- A trip's vehicle is the engine's (engine/README.md, "How a position is
-- processed", step 3): trip_instance.vehicle_id if staff set one for the
-- day, else the trip's usual vehicle (trip.vehicle_id); trips with neither
-- may run on any vehicle and are only counted (unassigned_trips).
-- "Left" = running trip instances of today or yesterday (the operator's
-- local date), and planned ones whose window has not closed, as the engine
-- sees it: the last planned time (a live trip without times: the end of its
-- service day) + 30 minutes (TRIP_WINDOW_AFTER_MINUTES), and not after
-- visible_until.
--
-- Returns {
--   "service_date": "YYYY-MM-DD",                -- today's date
--   "vehicles": [{"vehicle_id", "vehicle_name", "trips", "next_start",
--                 "in_shift", "can_drive"}],   -- active vehicles with trips
--                                              -- left, earliest first
--   "unassigned_trips": n,
--   "planned_shift": {"id", "vehicle_id", "vehicle_name", "starts_at",
--                     "ends_at"} | null        -- the caller's, not yet over
--                                              -- (today's or yesterday's)
-- }
-- in_shift: another person's shift is open on the vehicle (taking it needs
-- the takeover question). can_drive: the caller may start a shift on it.
-- next_start: the first planned time of the earliest trip left (null when
-- none is known).
-- Errors: 42501 not staff of the operator.
create or replace function public.vehicle_trips_today(p_operator_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_tz text;
  v_today date;
  v_vehicles jsonb;
  v_unassigned integer;
  v_plan jsonb;
begin
  if v_uid is null or not private.is_staff(p_operator_id) then
    raise exception 'not allowed to see this operator''s trips' using errcode = 'insufficient_privilege';
  end if;
  select o.timezone into v_tz from public.operator o where o.id = p_operator_id;
  v_today := (now() at time zone v_tz)::date;

  with trips as (
    select coalesce(ti.vehicle_id, t.vehicle_id) as vehicle_id,
           ti.status,
           ti.visible_until,
           case when ti.kind = 'scheduled'
             then (ti.service_date::timestamp + make_interval(secs => t.start_time)) at time zone v_tz
             else (select min(coalesce(st.planned_departure, st.planned_arrival))
                     from public.trip_instance_stop st where st.trip_instance_id = ti.id)
           end as starts_at,
           case when ti.kind = 'scheduled'
             then (ti.service_date::timestamp + make_interval(secs => t.start_time + coalesce(
                    (select max(ps.arrival_offset) from public.pattern_stop ps where ps.pattern_id = t.pattern_id), 0)))
                  at time zone v_tz
             else coalesce(
                    (select max(coalesce(st.planned_arrival, st.planned_departure))
                       from public.trip_instance_stop st where st.trip_instance_id = ti.id),
                    (ti.service_date + 1)::timestamp at time zone v_tz)
           end as ends_at
      from public.trip_instance ti
      left join public.trip t on t.id = ti.trip_id
     where ti.operator_id = p_operator_id
       and ti.service_date between v_today - 1 and v_today
       and ti.status in ('planned', 'active')
  ),
  left_today as (
    select *
      from trips
     where status = 'active'
        or (ends_at + interval '30 minutes' > now()
            and (visible_until is null or visible_until > now()))
  ),
  per_vehicle as (
    select v.id, v.name, count(*) as trips, min(lt.starts_at) as next_start
      from left_today lt
      join public.vehicle v on v.id = lt.vehicle_id and v.operator_id = p_operator_id and v.active
     group by v.id, v.name
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'vehicle_id', pv.id,
           'vehicle_name', pv.name,
           'trips', pv.trips,
           'next_start', pv.next_start,
           'in_shift', exists (
             select 1 from public.shift s
              where s.vehicle_id = pv.id and s.ended_at is null
                and not exists (select 1 from public.shift_crew c
                                 where c.shift_id = s.id and c.user_id = v_uid and c.left_at is null)
           ),
           'can_drive', private.can_drive(p_operator_id, pv.id)
         ) order by pv.next_start nulls last, pv.name), '[]'::jsonb),
         (select count(*) from left_today lt where lt.vehicle_id is null)
    into v_vehicles, v_unassigned
    from per_vehicle pv;

  select jsonb_build_object(
           'id', ps.id,
           'vehicle_id', v.id,
           'vehicle_name', v.name,
           'starts_at', ps.starts_at,
           'ends_at', ps.ends_at
         )
    into v_plan
    from public.planned_shift ps
    -- An inactive vehicle is no suggestion.
    left join public.vehicle v on v.id = ps.vehicle_id and v.active
   where ps.operator_id = p_operator_id
     and ps.user_id = v_uid
     and ps.service_date between v_today - 1 and v_today
     and ps.ends_at > now()
   order by ps.starts_at, ps.id
   limit 1;

  return jsonb_build_object(
    'service_date', v_today,
    'vehicles', v_vehicles,
    'unassigned_trips', v_unassigned,
    'planned_shift', v_plan
  );
end;
$$;
