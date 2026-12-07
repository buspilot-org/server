-- Faster access checks for trip instances and their stop events (server#221).
--
-- Found with the load test (server#210): the rider app's home read of
-- today's and yesterday's trips with their stop events
--   trip_instance?select=…,stop_event(…)&route_id=in.(…)&service_date=in.(…)
-- took about 1.9 s for one rider with 5 busy routes (950 trips, 11,400 stop
-- events) with no other load, and most of the database time under load.
-- private.trip_instance_access ran once per trip instance and, through the
-- policy on stop_event, once per stop event, at about 0.17 ms each.
--
-- Nearly all of that was the staff check: trip_instance_access and
-- route_access (both plpgsql) called private.is_staff, which calls
-- has_role, staff_has_role, is_support_agent and support_access_open, all
-- SQL functions. A SQL function called from plpgsql costs about 0.1 ms per
-- call here (it is set up again on every call), and is_staff ran twice per
-- check (once in trip_instance_access, once in route_access).
--
-- Now:
-- - route_access and trip_instance_access are plpgsql with the staff check
--   written into their one lookup query (the same rule as
--   private.is_staff: a staff role owner, editor or driver of the operator,
--   or a support agent while the operator's support access is open).
-- - trip_instance_access applies the rider rules of route_access itself
--   instead of calling it (a trip's route always belongs to the trip's
--   operator: composite foreign key (operator_id, route_id), so the staff
--   check of route_access would give the same answer).
-- - The policy on stop_event calls trip_instance_access directly instead of
--   reading trip_instance through its policy (the same check, without the
--   extra index lookup per stop event).
--
-- Measured on the local stack with the load test seed, as the rider through
-- RLS: the home read above 1.9 s -> 0.23 s.
--
-- Who may see what does not change: the rules are the ones of
-- 20261123111629_row_level_security.sql (route_access),
-- 20261126100300_trip_access.sql (trip_instance_access) and the audience
-- rules of later migrations, in the same order. If is_staff, has_role or the
-- route rules change, change these two functions too;
-- supabase/tests/53_trip_access_speed_test.sql compares them.
--
-- Plain Postgres only: functions and policies, no hosted-only features.

-- 0 none, 1 arrival times only, 2 map, 3 staff.
create or replace function private.route_access(p_route_id uuid)
returns smallint
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v record;
  v_can_see_map boolean;
begin
  select r.active,
         coalesce(r.visibility, o.default_visibility) as visibility,
         -- private.is_staff(r.operator_id), written out (see above).
         v_uid is not null and (
           exists (select 1 from public.staff_role sr
                    where sr.operator_id = r.operator_id and sr.user_id = v_uid
                      and sr.role = any ('{owner,editor,driver}'::public.staff_role_kind[]))
           or (exists (select 1 from private.support_agent sa where sa.user_id = v_uid)
               and exists (select 1 from public.support_access a
                            where a.operator_id = r.operator_id and a.ended_at is null and a.valid_until > now()))
         ) as staff
    into v
    from public.route r
    join public.operator o on o.id = r.operator_id
   where r.id = p_route_id;

  if not found then
    return 0;
  end if;
  if v.staff then
    return 3;
  end if;
  if not v.active then
    return 0;
  end if;
  if v.visibility = 'public' then
    return 2;
  end if;
  if v_uid is null then
    return 0;
  end if;

  select bool_or(ar.can_see_map)
    into v_can_see_map
    from public.audience_route ar
    join public.membership m on m.audience_id = ar.audience_id
   where ar.route_id = p_route_id
     and m.device_id = v_uid
     and m.revoked_at is null;

  if v_can_see_map is null then
    return 0;  -- no membership
  end if;
  if v_can_see_map and v.visibility = 'invited_map' then
    return 2;
  end if;
  return 1;
end;
$$;

-- 0 none, 1 arrival times only, 2 map, 3 staff.
create or replace function private.trip_instance_access(p_trip_instance_id uuid)
returns smallint
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v record;
  v_level smallint := 0;
  v_can_see_map boolean;
begin
  select ti.operator_id, ti.kind, ti.trip_id, ti.route_id, ti.vehicle_id, ti.visible_until,
         r.active as route_active,
         coalesce(r.visibility, o.default_visibility) as visibility,
         -- private.is_staff(ti.operator_id), written out (see above).
         v_uid is not null and (
           exists (select 1 from public.staff_role sr
                    where sr.operator_id = ti.operator_id and sr.user_id = v_uid
                      and sr.role = any ('{owner,editor,driver}'::public.staff_role_kind[]))
           or (exists (select 1 from private.support_agent sa where sa.user_id = v_uid)
               and exists (select 1 from public.support_access a
                            where a.operator_id = ti.operator_id and a.ended_at is null and a.valid_until > now()))
         ) as staff,
         -- The device's audiences on the route (route_access), in the same query.
         case when v_uid is not null and ti.route_id is not null then (
           select bool_or(ar.can_see_map)
             from public.audience_route ar
             join public.membership m on m.audience_id = ar.audience_id
            where ar.route_id = ti.route_id and m.device_id = v_uid and m.revoked_at is null)
         end as route_can_see_map
    into v
    from public.trip_instance ti
    left join public.route r on r.id = ti.route_id
    left join public.operator o on o.id = r.operator_id
   where ti.id = p_trip_instance_id;

  if not found then
    return 0;
  end if;

  if v.staff then
    return case when private.staff_trip_access(v.operator_id, v.vehicle_id, v.trip_id) then 3 else 0 end;
  end if;

  if v.visible_until is not null and v.visible_until <= now() then
    return 0;
  end if;

  -- route_access for someone who is not staff of the operator.
  if v.route_id is not null and v.route_active then
    if v.visibility = 'public' then
      v_level := 2;
    elsif v.route_can_see_map is not null then
      v_level := case when v.route_can_see_map and v.visibility = 'invited_map' then 2 else 1 end;
    end if;
  end if;

  if v.kind = 'live' and v_uid is not null then
    select bool_or(tia.can_see_map)
      into v_can_see_map
      from public.trip_instance_audience tia
      join public.membership m on m.audience_id = tia.audience_id
     where tia.trip_instance_id = p_trip_instance_id
       and m.device_id = v_uid
       and m.revoked_at is null;
    if v_can_see_map is not null then
      -- A route with visibility invited_eta never shows the map to riders,
      -- whatever the trip's audiences say (as for audience_route).
      v_level := greatest(v_level, case when v_can_see_map and v.visibility is distinct from 'invited_eta' then 2 else 1 end);
    end if;
  end if;

  return v_level;
end;
$$;

-- The same check as before (stop events of trips the caller may see), without
-- reading trip_instance through its policy for every stop event.
drop policy "stop events of visible trips" on public.stop_event;
create policy "stop events of visible trips" on public.stop_event
  for select to anon, authenticated
  using (private.trip_instance_access(trip_instance_id) >= 1);
