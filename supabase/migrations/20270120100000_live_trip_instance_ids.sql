-- Trip instance changes name the instance (server#241, step 1 of server#251).
--
-- Until now a change of trip_instance or trip_instance_stop notified
-- `buspilot_live` with the table name only, and the engine's live API
-- reloaded every trip instance around today with its stop events and
-- planned stops: about 250 times a day on the demo for 2-3 changes per trip
-- run, most of its database egress. Now the payload is
-- `trip_instance:<trip instance id>`, and the engine reloads only those
-- instances (engine/src/live/hub.ts).
--
-- - trip_instance updates (the columns listed in 20261127100000_live_api.sql):
--   one notification per row, without a limit (a row trigger cannot count
--   the statement's rows; the engine reloads all trips when more than 200
--   ids wait). pg_notify sends one per payload and transaction, so a row
--   updated twice is sent once.
-- - Inserts and deletes of trip_instance, and every write to
--   trip_instance_stop (a live trip's planned stops): one per trip instance
--   the statement touched, from its transition table. A statement that
--   touches more than 100 instances (the scheduler creating a day's trips,
--   the retention purge) sends the table name instead, and the engine
--   reloads all trips as before. A statement that touches no row (the
--   hourly scheduler run when the trips exist already) sends nothing.
-- - Truncate: the table name.
--
-- The engine still reloads all trips on a payload it does not understand, on
-- every LISTEN (re)connect and every LIVE_SLOW_RELOAD_SECONDS. A payload is
-- at most 8000 bytes; one id is 50.

create function private.notify_live_trip_instance()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_live', 'trip_instance:' || new.id::text);
  return null;
end;
$$;

comment on function private.notify_live_trip_instance() is
  'Row trigger on trip_instance updates: notifies buspilot_live with trip_instance:<id> (server#241).';

-- Statement trigger with a transition table (new_rows on insert and update,
-- old_rows on delete). The ids are those of the trip instances: `id` on
-- trip_instance, `trip_instance_id` on trip_instance_stop.
create function private.notify_live_trip_instances()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_max constant integer := 100;
  v_ids uuid[];
  v_id uuid;
begin
  if tg_table_name = 'trip_instance' and tg_op = 'INSERT' then
    select array_agg(x.id) into v_ids from (select distinct r.id from new_rows r limit v_max + 1) x;
  elsif tg_table_name = 'trip_instance' and tg_op = 'DELETE' then
    select array_agg(x.id) into v_ids from (select distinct r.id from old_rows r limit v_max + 1) x;
  elsif tg_table_name = 'trip_instance_stop' and tg_op in ('INSERT', 'UPDATE') then
    select array_agg(x.id) into v_ids from (select distinct r.trip_instance_id as id from new_rows r limit v_max + 1) x;
  elsif tg_table_name = 'trip_instance_stop' and tg_op = 'DELETE' then
    select array_agg(x.id) into v_ids from (select distinct r.trip_instance_id as id from old_rows r limit v_max + 1) x;
  else
    perform pg_notify('buspilot_live', tg_table_name);
    return null;
  end if;
  if v_ids is null then
    return null;
  end if;
  if cardinality(v_ids) > v_max then
    perform pg_notify('buspilot_live', tg_table_name);
    return null;
  end if;
  foreach v_id in array v_ids loop
    perform pg_notify('buspilot_live', 'trip_instance:' || v_id::text);
  end loop;
  return null;
end;
$$;

comment on function private.notify_live_trip_instances() is
  'Statement trigger on trip_instance and trip_instance_stop: notifies buspilot_live with trip_instance:<id> per trip instance touched, or the table name for more than 100 (server#241).';

-- trip_instance: replaces the triggers of 20261127100000_live_api.sql.
drop trigger notify_live_change_insert_delete on public.trip_instance;
drop trigger notify_live_change_update on public.trip_instance;

create trigger notify_live_change_insert
  after insert on public.trip_instance
  referencing new table as new_rows
  for each statement execute function private.notify_live_trip_instances();

create trigger notify_live_change_delete
  after delete on public.trip_instance
  referencing old table as old_rows
  for each statement execute function private.notify_live_trip_instances();

create trigger notify_live_change_truncate
  after truncate on public.trip_instance
  for each statement execute function private.notify_live_change();

-- Same columns as before: not the engine's progress writes (progress_m,
-- progress_at, off_route_since, last confirmed stop), which the live API
-- takes from the engine's memory.
create trigger notify_live_change_update
  after update on public.trip_instance
  for each row
  when (
    old.status is distinct from new.status
    or old.visible_until is distinct from new.visible_until
    or old.vehicle_id is distinct from new.vehicle_id
    or old.trip_id is distinct from new.trip_id
    or old.started_at is distinct from new.started_at
    or old.service_date is distinct from new.service_date
    or old.ended_at is distinct from new.ended_at
    or old.route_id is distinct from new.route_id
    or old.pattern_id is distinct from new.pattern_id
    or old.title is distinct from new.title
    or old.kind is distinct from new.kind
  )
  execute function private.notify_live_trip_instance();

-- trip_instance_stop: replaces the statement trigger of 20261127100000_live_api.sql.
drop trigger notify_live_change on public.trip_instance_stop;

create trigger notify_live_change_insert
  after insert on public.trip_instance_stop
  referencing new table as new_rows
  for each statement execute function private.notify_live_trip_instances();

create trigger notify_live_change_update
  after update on public.trip_instance_stop
  referencing new table as new_rows
  for each statement execute function private.notify_live_trip_instances();

create trigger notify_live_change_delete
  after delete on public.trip_instance_stop
  referencing old table as old_rows
  for each statement execute function private.notify_live_trip_instances();

create trigger notify_live_change_truncate
  after truncate on public.trip_instance_stop
  for each statement execute function private.notify_live_change();

revoke execute on function private.notify_live_trip_instance() from public, anon, authenticated;
revoke execute on function private.notify_live_trip_instances() from public, anon, authenticated;
