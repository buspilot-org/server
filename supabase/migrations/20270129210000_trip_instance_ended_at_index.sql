-- An index for the live API's trips part (server#241).
--
-- The engine loads the trip instances the live API holds as a union of one
-- index scan per reason (engine/src/store/live.ts, tripsPartConditions):
-- around today (trip_instance_service_date_trip_id_key), active
-- (trip_instance_active_idx), planned from yesterday on
-- (trip_instance_planned_date_idx), ended within a day (this index) and
-- with a subscription (subscription_trip_instance_stop_idx). Before, one
-- OR'd condition scanned all of trip_instance on every load, and the table
-- grows with every service day until the retention purge.
--
-- Partial: planned trips have no end. No triggers, no change for clients.

create index trip_instance_ended_at_idx on public.trip_instance (ended_at)
  where ended_at is not null;
