-- The apps can no longer read vehicle.traccar_device_id (server#52, step 2).
--
-- A bus phone's ID is the credential for that bus's position on the engine's
-- unauthenticated /v1/positions route. Every staff member of the operator
-- could read it, drivers included, and use it later, for example after leaving.
--
-- Column privileges, as on public.stop: every other column stays readable. A
-- column added to public.vehicle later needs its own grant (tests/72). Owners
-- and editors get what they need from issue_vehicle_phone_id (the QR code)
-- and vehicle_trackers (the list). The engine and the service role read the
-- column as before.
--
-- IDs that somebody read before this stay valid until the code is replaced in
-- Office (issue_vehicle_phone_id with p_replace).
revoke select on public.vehicle from anon, authenticated;
grant select (id, operator_id, name, capacity, active, sign_in_required, created_at, updated_at)
  on public.vehicle to anon, authenticated;
