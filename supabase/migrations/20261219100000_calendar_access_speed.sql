-- Faster access checks for calendars, calendar exceptions and stops
-- (server#116).
--
-- Since the GTFS import (server#46: 55 read-only operators, ~190 calendars,
-- ~2,000 calendar exceptions, ~5,000 trips, ~42,000 pattern stops) the rider
-- app's catalogue query
--   service_calendar?select=…,calendar_exception(…)
-- ran into the statement timeout for riders. The checks were:
--
-- - private.calendar_access: max(private.pattern_access(t.pattern_id)) over
--   every trip of the calendar, i.e. one route_access call per trip, and the
--   policy on calendar_exception ran it again for every exception row.
-- - private.stop_access: max(private.route_access(p.route_id)) over every
--   pattern stop of the stop, i.e. one route_access call per pattern that
--   serves the stop (also behind the stop_location view).
--
-- Now each route is checked once: the distinct routes of the calendar's (or
-- stop's) patterns are collected first, then checked. The SELECT policies of
-- service_calendar and calendar_exception use private.calendar_visible, which
-- stops at the first route the caller may see. The lookups use the existing
-- indexes trip (operator_id, service_calendar_id) and pattern_stop
-- (operator_id, stop_id).
--
-- Measured locally with the 55 imported feeds, as an anonymous rider through
-- PostgREST: the catalogue query 3.2 s -> 0.18 s; my_routes for a rider
-- following 20 imported routes 4.2 s -> 0.8 s; service_days over all
-- calendars for 62 days 2.8 s -> 0.7 s.
--
-- Who may see what does not change:
-- - Staff of the operator: 3, as before (calendar_access and stop_access
--   check it first; calendar_visible last, as route_access gives them 3).
-- - Riders: the highest route level over the calendar's trips (or the stop's
--   patterns). Archived patterns count for riders as 0, as in
--   private.pattern_access (20261213100000_archive_pattern.sql): an archived
--   pattern only counts at staff level (route_access 3), which only staff of
--   the route's operator get, and they already got 3 above. Trips, patterns,
--   routes, calendars, exceptions and stops of one row chain always belong to
--   the same operator (composite foreign keys on operator_id).
--
-- The distinct routes are collected in a MATERIALIZED CTE so the planner
-- cannot push the access check below the DISTINCT (it would run per trip
-- again).
--
-- Plain Postgres only: functions and policies, no hosted-only features.

-- -----------------------------------------------------------------------------
-- Calendars
-- -----------------------------------------------------------------------------

-- 0 none, 1 arrival times only, 2 map, 3 staff: the highest level over the
-- routes that run the calendar's trips (archived patterns left out for
-- riders).
create or replace function private.calendar_access(p_calendar_id uuid)
returns smallint
language sql
stable
security definer
set search_path = ''
as $$
  with cal as (
    select c.id, c.operator_id
      from public.service_calendar c
     where c.id = p_calendar_id
  ),
  routes as materialized (
    select distinct p.route_id
      from cal
      join public.trip t on t.operator_id = cal.operator_id and t.service_calendar_id = cal.id
      join public.trip_pattern p on p.operator_id = t.operator_id and p.id = t.pattern_id
     where p.archived_at is null
  )
  select case
    when private.is_staff(cal.operator_id) then 3
    else coalesce((select max(private.route_access(r.route_id)) from routes r), 0)
  end::smallint
  from cal
$$;

comment on function private.calendar_access(uuid) is
  'Access level of the current user to a service calendar: 0 none, 1 arrival times only, 2 map, 3 staff (highest level over the routes of its trips).';

-- Same as private.calendar_access(id) >= 1, but stops at the first route the
-- caller may see. Used by the SELECT policies of service_calendar and
-- calendar_exception.
create function private.calendar_visible(p_calendar_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with cal as (
    select c.id, c.operator_id
      from public.service_calendar c
     where c.id = p_calendar_id
  ),
  routes as materialized (
    select distinct p.route_id
      from cal
      join public.trip t on t.operator_id = cal.operator_id and t.service_calendar_id = cal.id
      join public.trip_pattern p on p.operator_id = t.operator_id and p.id = t.pattern_id
     where p.archived_at is null
  )
  -- Routes first: route_access gives staff of the operator 3 anyway, so
  -- is_staff is only needed for a calendar without trips (one call less per
  -- row for riders).
  select coalesce((
    select exists (select 1 from routes r where private.route_access(r.route_id) >= 1)
        or private.is_staff(cal.operator_id)
      from cal
  ), false)
$$;

comment on function private.calendar_visible(uuid) is
  'Whether the current user may see a service calendar and its exceptions (private.calendar_access >= 1, stopping at the first visible route).';

revoke execute on function private.calendar_visible(uuid) from public;
grant execute on function private.calendar_visible(uuid) to anon, authenticated;

drop policy "calendars of visible trips" on public.service_calendar;
create policy "calendars of visible trips" on public.service_calendar
  for select to anon, authenticated
  using (private.calendar_visible(id));

drop policy "exceptions of visible calendars" on public.calendar_exception;
-- Checked per exception row on purpose: public.service_days calls
-- private.calendar_runs_on (security invoker) once per calendar and day, and
-- each call reads only that calendar's exceptions. A policy that collected
-- all visible calendars in one subquery would make the catalogue query a
-- little faster but redo that subquery in every such call (12.7 s instead
-- of 0.15 s for the largest imported operator over 62 days, measured
-- locally).
create policy "exceptions of visible calendars" on public.calendar_exception
  for select to anon, authenticated
  using (private.calendar_visible(calendar_id));

-- -----------------------------------------------------------------------------
-- Stops (and the stop_location view)
-- -----------------------------------------------------------------------------

-- As in 20261213100000_archive_pattern.sql, with each route of the stop's
-- (non-archived) patterns checked once.
create or replace function private.stop_access(p_stop_id uuid)
returns smallint
language sql
stable
security definer
set search_path = ''
as $$
  with st as (
    select s.id, s.operator_id
      from public.stop s
     where s.id = p_stop_id
  ),
  routes as materialized (
    select distinct p.route_id
      from st
      join public.pattern_stop ps on ps.operator_id = st.operator_id and ps.stop_id = st.id
      join public.trip_pattern p on p.operator_id = ps.operator_id and p.id = ps.pattern_id
     where p.archived_at is null
  )
  select case
    when private.is_staff(st.operator_id) then 3
    else greatest(
      coalesce((select max(private.route_access(r.route_id)) from routes r), 0),
      -- Only live trips that are running, planned (from yesterday on) or
      -- ended within a day, so old tours do not slow down every stop read.
      -- Afterwards a rider may still see an old trip's planned stops but no
      -- longer the stop names and locations.
      coalesce((
        select max(private.trip_instance_access(tis.trip_instance_id))
        from public.trip_instance_stop tis
        join public.trip_instance ti on ti.id = tis.trip_instance_id
        where tis.operator_id = st.operator_id and tis.stop_id = st.id
          and (ti.visible_until is null or ti.visible_until > now())
          and (
            ti.status = 'active'
            or (ti.status = 'planned' and ti.service_date >= current_date - 1)
            or ti.ended_at > now() - interval '1 day'
          )
      ), 0)
    )
  end::smallint
  from st
$$;
