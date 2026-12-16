-- SPIKE (server#282), not for merging as is: a publication the engine
-- follows by logical replication (pgoutput) instead of LISTEN/NOTIFY and
-- re-reading whole parts.
--
-- Tables: the live access part (staff_role, bus_account, driver_vehicle,
-- membership, audience_route, trip_instance_audience), the follows part
-- (subscription, subscription_route, followed_stop_log), the trips part
-- (trip_instance, trip_instance_stop, stop_event) and a heartbeat row the
-- engine writes itself, so it knows the stream is alive and how late it is.

create table private.replication_heartbeat (
  id smallint primary key default 1 check (id = 1),
  at timestamptz not null default now()
);
insert into private.replication_heartbeat default values;
revoke all on private.replication_heartbeat from public, anon, authenticated;

-- A table without a primary key cannot publish updates and deletes with the
-- default replica identity: they would fail (55000) once it is published.
alter table public.subscription_route replica identity full;
-- A delete must name its device, so the Engine reloads only that device's follows.
alter table public.subscription replica identity full;

create publication buspilot_engine for table
  public.staff_role, private.bus_account, public.driver_vehicle, public.membership,
  public.audience_route, public.trip_instance_audience,
  public.subscription, public.subscription_route, private.followed_stop_log,
  public.trip_instance, public.trip_instance_stop, public.stop_event,
  private.replication_heartbeat;
