-- The Engine follows the database's change log (logical replication,
-- server#283): a publication with only the tables and columns it needs, a
-- role of its own for the replication connection, and a heartbeat row that
-- shows the stream is alive.
--
-- Safety conditions (server#282):
-- 1. Only what the Engine needs is published: no names (staff_role.display_name),
--    no push tokens, email addresses or check answers (their tables are not
--    published), not who ended a trip (trip_instance.ended_by).
-- 2. TLS with certificate verification: enforced by the Engine (REPLICATION_DATABASE_URL).
-- 3. A role of its own: buspilot_engine_replication, LOGIN and REPLICATION,
--    no grants on any table, its own password. The password is not set here:
--    the operator sets it once (\password in psql) and gives it to the
--    Engine only. Limits: Postgres cannot restrict a replication role to one
--    publication (with the password, a client can open its own slot and
--    decode every table's changes), and like every role it keeps PUBLIC's
--    EXECUTE on functions. So its password is as sensitive as the database
--    password for reading (deploy/README.md).
-- 4. No row contents in logs: the Engine logs table names and counts only.
--
-- Row filters: Postgres allows a row filter on a table that publishes
-- updates and deletes only if it uses replica identity columns. The Engine
-- needs every row of these tables (its own windows move with the clock),
-- so the tables are published whole, column lists only.

-- The heartbeat: the Engine updates the row every 30 s; its arrival in the
-- stream proves the stream is alive.
create table private.replication_heartbeat (
  id smallint primary key default 1 check (id = 1),
  at timestamptz not null default now()
);
insert into private.replication_heartbeat (id) values (1);
revoke all on private.replication_heartbeat from public, anon, authenticated;

-- A delete must name the device whose follows changed: a narrow replica
-- identity (the key plus the device), not the whole row, so the column
-- lists below can stay narrow.
create unique index subscription_id_device_key on public.subscription (id, device_id);
alter table public.subscription replica identity using index subscription_id_device_key;
create unique index followed_stop_log_id_device_key on private.followed_stop_log (id, device_id);
alter table private.followed_stop_log replica identity using index followed_stop_log_id_device_key;
-- No primary key: without a replica identity, updates and deletes would
-- fail once the table is published (55000). Its four columns hold no
-- personal data.
alter table public.subscription_route replica identity full;

drop publication if exists buspilot_engine;
create publication buspilot_engine for table
  -- Access (live/access.ts).
  public.staff_role (operator_id, user_id, role),
  private.bus_account (user_id),
  public.driver_vehicle (operator_id, user_id, vehicle_id),
  public.membership (id, operator_id, device_id, audience_id, revoked_at),
  public.audience_route (audience_id, route_id, can_see_map),
  public.trip_instance_audience (trip_instance_id, audience_id, can_see_map),
  -- Follows: which device's follows changed (the Engine reads that device's follows), and a trip follow's instance.
  public.subscription (id, device_id, trip_instance_id),
  public.subscription_route,
  private.followed_stop_log (id, device_id),
  -- Live trips and the Engine's cache.
  public.trip_instance (
    id, operator_id, service_date, kind, trip_id, pattern_id, route_id, vehicle_id, status, started_by,
    progress_m, progress_at, last_confirmed_stop_sequence, off_route_since, title, visible_until,
    started_at, ended_at, created_at, not_before, run
  ),
  public.trip_instance_stop (trip_instance_id, stop_sequence, stop_id, planned_arrival, planned_departure),
  public.stop_event (trip_instance_id, stop_sequence, state, eta, arrived_at, departed_at, passed_at),
  private.replication_heartbeat (id, at)
  with (publish = 'insert, update, delete, truncate');

-- The replication role: created where the migrating role may (it needs
-- CREATEROLE and, from Postgres 16, REPLICATION itself); otherwise the
-- operator creates it by hand (deploy/README.md, "Change log").
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'buspilot_engine_replication') then
    return;
  end if;
  if exists (select 1 from pg_roles where rolname = current_user and (rolsuper or (rolcreaterole and rolreplication))) then
    create role buspilot_engine_replication with login replication noinherit nocreatedb nocreaterole nobypassrls connection limit 3;
    comment on role buspilot_engine_replication is
      'Engine change log (server#283): replication connection only; no table grants. Password set by the operator, not in migrations.';
  else
    raise notice 'buspilot_engine_replication not created: % may not create replication roles; create it by hand (deploy/README.md)', current_user;
  end if;
end
$$;
