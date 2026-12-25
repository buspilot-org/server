-- Reading trips through the public API: the database part (server#453).
--
-- The engine answers from memory (engine/src/api/trips.ts). Two things it
-- does not have there yet, and reads together with the keys
-- (engine/src/api/keys.ts):
--
-- * The vehicles of operators with a key that may see them (vehicles:read):
--   the name, and an ID made for the API. The ID of public.vehicle never
--   leaves through the API: the vehicle ID in the public GTFS-Realtime feed,
--   which changes every day, can be worked out from it (threat-model.md,
--   `P-API-NO-PEOPLE`). The API's ID is an HMAC with a secret that only this
--   database has, so it stays the same without a table to keep in step.
-- * The route_id of routes in the operator's published GTFS file.
--
-- The channel buspilot_api also says 'vehicle:<operator id>' when a vehicle
-- was added or renamed. A new GTFS file tells it nothing: the engine reads
-- every minute anyway.
--
-- Plain Postgres only (pgcrypto); nothing that only the hosted Supabase has.

-- One row, made here with 256 random bits. A new secret gives every vehicle a
-- new ID in the API.
create table private.api_secret (
  id boolean primary key default true check (id),
  vehicle_id_secret bytea not null default extensions.gen_random_bytes(32) check (octet_length(vehicle_id_secret) >= 32)
);
insert into private.api_secret default values;

comment on table private.api_secret is
  'Secret of the public API (server#453): makes the vehicle IDs that the API shows. One row. Never leaves the database.';

alter table private.api_secret enable row level security;
revoke all on private.api_secret from public, anon, authenticated;

create function private.api_vehicles()
returns table (vehicle_id uuid, api_id text, name text)
language sql
stable
security definer
set search_path = ''
as $$
  select v.id, left(encode(extensions.hmac(convert_to(v.id::text, 'UTF8'), s.vehicle_id_secret, 'sha256'), 'hex'), 32), v.name
    from public.vehicle v
    cross join private.api_secret s
   where v.operator_id in (
     select k.operator_id from private.api_key k
      where private.api_key_open(k) and 'vehicles:read' = any (k.permissions))
$$;

comment on function private.api_vehicles() is
  'For the engine (server#453): the vehicles of operators with a key that may see them (vehicles:read), with the name and the ID that the public API shows instead of the one in the database.';

create function private.api_gtfs_routes()
returns table (route_id uuid, gtfs_route_id text)
language sql
stable
security definer
set search_path = ''
as $$
  select case when pg_input_is_valid(r.key, 'uuid') then r.key::uuid end, r.value
    from public.gtfs_feed f
    -- The form that the engine knows (engine/src/gtfs-rt/feeds.ts).
    -- One operator's malformed file must not take the names from all others.
    cross join lateral jsonb_each_text(
      case when f.realtime ->> 'v' = '1' and jsonb_typeof(f.realtime -> 'routes') = 'object' then f.realtime -> 'routes' else '{}' end) r
   where f.version is not null
     and pg_input_is_valid(r.key, 'uuid')
     and f.operator_id in (
       select k.operator_id from private.api_key k
        where private.api_key_open(k) and 'trips:read' = any (k.permissions))
     and private.gtfs_publishing_on(f.operator_id)
$$;

comment on function private.api_gtfs_routes() is
  'For the engine (server#453): the route_id, in the published GTFS file, of the routes of operators with a key of the public API.';

create function private.notify_api_vehicle_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_api', 'vehicle:' || new.operator_id::text);
  return null;
end;
$$;

create trigger notify_api_vehicle_insert after insert on public.vehicle
  for each row execute function private.notify_api_vehicle_change();
create trigger notify_api_vehicle_update after update on public.vehicle
  for each row
  when (old.name is distinct from new.name or old.operator_id is distinct from new.operator_id)
  execute function private.notify_api_vehicle_change();

revoke execute on function private.api_vehicles(), private.api_gtfs_routes(), private.notify_api_vehicle_change()
  from public, anon, authenticated;
grant execute on function private.api_vehicles(), private.api_gtfs_routes() to service_role;
