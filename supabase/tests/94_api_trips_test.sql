-- What the engine reads for trips in the public API (server#453,
-- 20270310100000_api_trips.sql): vehicles with an ID of their own, the
-- route_id in the published GTFS file, and the notification.
begin;
create extension if not exists pgtap with schema extensions;
select plan(22);

-- Operator 1: a key with vehicles:read and a published file. Operator 2: only
-- trips:read. Operator 3: no key.
insert into public.operator (id, slug, name, timezone, plan) values
  ('e4530000-0000-4000-8000-000000000001', 'api-trips-one', '{"en": "One"}', 'Asia/Tokyo', 'large'),
  ('e4530000-0000-4000-8000-000000000002', 'api-trips-two', '{"en": "Two"}', 'Asia/Tokyo', 'large'),
  ('e4530000-0000-4000-8000-000000000003', 'api-trips-three', '{"en": "Three"}', 'Asia/Tokyo', 'large');
insert into public.route (id, operator_id, name, visibility) values
  ('e4530000-0000-4000-8000-0000000000b1', 'e4530000-0000-4000-8000-000000000001', '{"en": "R1"}', 'public'),
  ('e4530000-0000-4000-8000-0000000000b3', 'e4530000-0000-4000-8000-000000000003', '{"en": "R3"}', 'public');
insert into public.vehicle (id, operator_id, name) values
  ('e4530000-0000-4000-8000-0000000000c1', 'e4530000-0000-4000-8000-000000000001', 'Bus 1'),
  ('e4530000-0000-4000-8000-0000000000c2', 'e4530000-0000-4000-8000-000000000001', 'Bus 2'),
  ('e4530000-0000-4000-8000-0000000000c3', 'e4530000-0000-4000-8000-000000000002', 'Bus 3'),
  ('e4530000-0000-4000-8000-0000000000c4', 'e4530000-0000-4000-8000-000000000003', 'Bus 4');
insert into private.api_key (id, operator_id, name, prefix, key_hash, permissions, all_routes) values
  ('e4530000-0000-4000-8000-0000000000d1', 'e4530000-0000-4000-8000-000000000001', 'Board', 'bpk_e4530001', repeat('a1', 32), '{trips:read,vehicles:read}', true),
  ('e4530000-0000-4000-8000-0000000000d2', 'e4530000-0000-4000-8000-000000000002', 'Board', 'bpk_e4530002', repeat('a2', 32), '{trips:read,positions:read}', true);

create function pg_temp.vehicles() returns text language sql volatile as $$
  select coalesce(string_agg(name, ',' order by name), '') from private.api_vehicles() where vehicle_id::text like 'e4530000-%'
$$;
create function pg_temp.gtfs_routes() returns text language sql volatile as $$
  select coalesce(string_agg(gtfs_route_id, ',' order by gtfs_route_id), '') from private.api_gtfs_routes() where route_id::text like 'e4530000-%'
$$;

select is(pg_temp.vehicles(), 'Bus 1,Bus 2', 'only vehicles of an operator with a key that may see them');
create temp table before on commit drop as select vehicle_id, api_id from private.api_vehicles() where vehicle_id::text like 'e4530000-%';
select ok((select bool_and(api_id ~ '^[0-9a-f]{32}$') from before), 'the ID has 32 characters');
select is((select count(distinct api_id) from before), 2::bigint, 'one for each vehicle');
select ok((select bool_and(api_id <> replace(vehicle_id::text, '-', '')
                           and api_id <> left(encode(extensions.digest(vehicle_id::text, 'sha256'), 'hex'), 32)) from before),
  'it is not the ID in the database, nor its plain hash');
update public.vehicle set name = 'Bus 1a' where id = 'e4530000-0000-4000-8000-0000000000c1';
select results_eq($$ select v.name, v.api_id = b.api_id from private.api_vehicles() v join before b using (vehicle_id) where vehicle_id = 'e4530000-0000-4000-8000-0000000000c1' $$,
  $$ values ('Bus 1a', true) $$, 'a new name, the same ID');
update private.api_secret set vehicle_id_secret = extensions.gen_random_bytes(32);
select is((select count(*) from private.api_vehicles() v join before b using (vehicle_id, api_id)), 0::bigint, 'another secret, other IDs');
select throws_ok($$ insert into private.api_secret default values $$, '23505', null, 'one secret');

update private.api_key set ended_at = now() where id = 'e4530000-0000-4000-8000-0000000000d1';
select is(pg_temp.vehicles(), '', 'nothing once the key has ended');
update private.api_key set ended_at = null, expires_at = now() - interval '1 second' where id = 'e4530000-0000-4000-8000-0000000000d1';
select is(pg_temp.vehicles(), '', 'nor once it has expired');
update private.api_key set expires_at = null where id = 'e4530000-0000-4000-8000-0000000000d1';

-- The published file.
insert into public.gtfs_feed (feed_code, operator_id, status, version, realtime) values
  ('e453one', 'e4530000-0000-4000-8000-000000000001', 'ok', '1', '{"v": 1, "routes": {"e4530000-0000-4000-8000-0000000000b1": "gtfs-r1"}, "patterns": {}, "calendars": {}, "trips": {}}'),
  ('e453three', 'e4530000-0000-4000-8000-000000000003', 'ok', '1', '{"v": 1, "routes": {"e4530000-0000-4000-8000-0000000000b3": "gtfs-r3"}, "patterns": {}, "calendars": {}, "trips": {}}');
select is(pg_temp.gtfs_routes(), '', 'no route_id while publishing is off');
insert into public.gtfs_publication (operator_id, enabled) values
  ('e4530000-0000-4000-8000-000000000001', true), ('e4530000-0000-4000-8000-000000000003', true)
  on conflict (operator_id) do update set enabled = true;
select is(pg_temp.gtfs_routes(), 'gtfs-r1', 'the route_id in the file, only for an operator with a key');
update public.gtfs_feed set realtime = jsonb_set(realtime, '{v}', '2') where feed_code = 'e453one';
select is(pg_temp.gtfs_routes(), '', 'a form that the engine does not know: none');
update public.gtfs_feed set realtime = '{"v": 1, "routes": ["x"]}' where feed_code = 'e453one';
select is(pg_temp.gtfs_routes(), '', 'routes in another form: none, and no error');
update public.gtfs_feed set realtime = '{"v": 1, "routes": {"x": "gtfs-x", "e4530000-0000-4000-8000-0000000000b1": "gtfs-r1"}}' where feed_code = 'e453one';
select is(pg_temp.gtfs_routes(), 'gtfs-r1', 'a key that is no ID is left out, without an error');
update public.gtfs_feed set realtime = null where feed_code = 'e453one';
select is(pg_temp.gtfs_routes(), '', 'no file: none');

-- The notification (it arrives: engine/test/db/public-api.test.ts).
select has_trigger('public', 'vehicle', 'notify_api_vehicle_insert', 'a new vehicle tells the engine');
select has_trigger('public', 'vehicle', 'notify_api_vehicle_update', 'and a renamed one');

-- Nobody but the engine.
select ok(not has_table_privilege(r, 'private.api_secret', 'select'), r || ' cannot read the secret') from unnest(array['anon', 'authenticated']) r;
select ok(not has_function_privilege(r, 'private.api_vehicles()', 'execute') and not has_function_privilege(r, 'private.api_gtfs_routes()', 'execute'),
  r || ' cannot call the functions for the engine') from unnest(array['anon', 'authenticated']) r;
select ok((select relrowsecurity from pg_class where oid = 'private.api_secret'::regclass), 'row level security is on');

select * from finish();
rollback;
