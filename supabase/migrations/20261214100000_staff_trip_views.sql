-- Staff-only views of trips with the vehicle and the progress (server#87,
-- step 1 of 3).
--
-- Arrival-time-only riders (visibility invited_eta) must not learn where the
-- bus is, but today they can read trip_instance.progress_m (metres along the
-- route) and the vehicle of a trip (trip_instance.vehicle_id,
-- trip.vehicle_id). Riders and staff share the role `authenticated`, so a
-- column privilege cannot tell them apart. The plan:
--
--   1. (this migration) staff read these columns through the views below;
--      nothing is revoked yet, so every client keeps working.
--   2. The Office reads trips through these views or with explicit columns,
--      never `select *` on trip_instance or trip.
--   3. A later migration revokes select on trip_instance.progress_m,
--      trip_instance.vehicle_id and trip.vehicle_id from anon and
--      authenticated.
--
-- Like public.stop_location, the views run with the view owner's rights
-- (security_invoker off) because, after step 3, the API roles have no column
-- privilege on these columns; the WHERE clause is the access check and gives
-- exactly the rows the table's select policy gives staff (access level 3).
-- security_barrier keeps a caller's filters from running before that check.
-- The column lists are fixed: a column added to trip_instance or trip later
-- must be added here as well if the Office needs it.

create view public.staff_trip_instance
with (security_barrier = true)
as
select
  ti.id, ti.operator_id, ti.service_date, ti.kind, ti.trip_id, ti.pattern_id,
  ti.route_id, ti.vehicle_id, ti.status, ti.started_by, ti.progress_m,
  ti.progress_at, ti.last_confirmed_stop_sequence, ti.off_route_since,
  ti.title, ti.visible_until, ti.started_at, ti.ended_at, ti.created_at,
  ti.updated_at
from public.trip_instance ti
where private.trip_instance_access(ti.id) = 3;

comment on view public.staff_trip_instance is
  'Trip instances with vehicle and progress, for staff only (the rows trip_instance shows them). Riders get no rows.';

create view public.staff_trip
with (security_barrier = true)
as
select
  t.id, t.operator_id, t.pattern_id, t.service_calendar_id, t.gtfs_id,
  t.headsign, t.start_time, t.vehicle_id, t.created_at, t.updated_at
from public.trip t
where private.pattern_access(t.pattern_id) = 3;

comment on view public.staff_trip is
  'Timetable trips with their usual vehicle, for staff only (the rows trip shows them). Riders get no rows.';

revoke all on public.staff_trip_instance, public.staff_trip from public, anon, authenticated;
grant select on public.staff_trip_instance, public.staff_trip to authenticated;
