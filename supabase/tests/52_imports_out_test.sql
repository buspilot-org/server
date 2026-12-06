-- Imported timetables leave Postgres (server#175):
-- 20270113100000_imports_out.sql, private.delete_imported_timetable_rows().
--
-- Fixture
--   Operator I (import) with a route, two stops, a shape, a calendar, a
--   pattern, a trip, a trip instance, a stop and a route code, a follow of
--   the stop and a follow of chosen routes (by row).
--   Operator K (import) without a feed key, with a stop code without a ref.
--   Operator J (import) without rows, with a follow by ref: kept.
--   Operator O (Office) with a route and a stop: kept.
begin;
create extension if not exists pgtap with schema extensions;
select plan(16);

insert into public.operator (id, slug, name, source, default_visibility) values
  ('a5200000-0000-4000-8000-00000000000a', 'imports-out-i', '{"ja": "輸入町"}', 'import', 'public'),
  ('a5200000-0000-4000-8000-00000000000b', 'imports-out-o', '{"ja": "自社"}', 'office', 'public'),
  ('a5200000-0000-4000-8000-00000000000c', 'imports-out-j', '{"ja": "参照町"}', 'import', 'public');
insert into public.gtfs_source (id, organization_id, feed_id, operator_id, feed_key) values
  ('a5200000-0000-4000-8000-0000000000fa', 'importsout', 'a', 'a5200000-0000-4000-8000-00000000000a', '1234567890123-io'),
  ('a5200000-0000-4000-8000-0000000000fc', 'importsout', 'c', 'a5200000-0000-4000-8000-00000000000c', '1234567890123-ij');
insert into public.route (id, operator_id, gtfs_id, name, visibility) values
  ('a5210000-0000-4000-8000-000000000001', 'a5200000-0000-4000-8000-00000000000a', 'R', '{"ja": "本線"}', 'public'),
  ('a5210000-0000-4000-8000-000000000002', 'a5200000-0000-4000-8000-00000000000b', null, '{"ja": "自社線"}', 'public');
insert into public.stop (id, operator_id, gtfs_id, name, location) values
  ('a5220000-0000-4000-8000-000000000001', 'a5200000-0000-4000-8000-00000000000a', 'S1', '{"ja": "駅前"}', 'SRID=4326;POINT(135.2 34.7)'),
  ('a5220000-0000-4000-8000-000000000002', 'a5200000-0000-4000-8000-00000000000a', 'S2', '{"ja": "病院"}', 'SRID=4326;POINT(135.21 34.71)'),
  ('a5220000-0000-4000-8000-000000000003', 'a5200000-0000-4000-8000-00000000000b', null, '{"ja": "自社前"}', 'SRID=4326;POINT(135.3 34.8)');
insert into public.shape (id, operator_id, geom, source) values
  ('a5230000-0000-4000-8000-000000000001', 'a5200000-0000-4000-8000-00000000000a', 'SRID=4326;LINESTRING(135.2 34.7, 135.21 34.71)', 'import');
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('a5240000-0000-4000-8000-000000000001', 'a5200000-0000-4000-8000-00000000000a', 'wd', 31, '2027-01-01', '2027-12-31');
insert into public.trip_pattern (id, operator_id, route_id, name, shape_id) values
  ('a5250000-0000-4000-8000-000000000001', 'a5200000-0000-4000-8000-00000000000a', 'a5210000-0000-4000-8000-000000000001', 'p',
   'a5230000-0000-4000-8000-000000000001');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a5200000-0000-4000-8000-00000000000a', 'a5250000-0000-4000-8000-000000000001', 1, 'a5220000-0000-4000-8000-000000000001', 0, 0),
  ('a5200000-0000-4000-8000-00000000000a', 'a5250000-0000-4000-8000-000000000001', 2, 'a5220000-0000-4000-8000-000000000002', 600, 600);
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time) values
  ('a5260000-0000-4000-8000-000000000001', 'a5200000-0000-4000-8000-00000000000a', 'a5250000-0000-4000-8000-000000000001',
   'a5240000-0000-4000-8000-000000000001', 28800);
select private.ensure_public_code('stop', 'a5220000-0000-4000-8000-000000000002');
select private.ensure_public_code('route', 'a5210000-0000-4000-8000-000000000001');
insert into public.trip_instance (operator_id, service_date, kind, trip_id)
values ('a5200000-0000-4000-8000-00000000000a', '2027-01-04', 'scheduled', 'a5260000-0000-4000-8000-000000000001');

insert into auth.users (id, is_anonymous) values ('f5200000-0000-4000-8000-00000000000a', true);
insert into public.device (id) values ('f5200000-0000-4000-8000-00000000000a');
insert into public.subscription (id, device_id, operator_id, scope, stop_id) values
  ('a5270000-0000-4000-8000-000000000001', 'f5200000-0000-4000-8000-00000000000a', 'a5200000-0000-4000-8000-00000000000a', 'stop',
   'a5220000-0000-4000-8000-000000000002');
insert into public.subscription (id, device_id, operator_id, scope, stop_id) values
  ('a5270000-0000-4000-8000-000000000003', 'f5200000-0000-4000-8000-00000000000a', 'a5200000-0000-4000-8000-00000000000a', 'routes',
   'a5220000-0000-4000-8000-000000000001');
insert into public.subscription_route (operator_id, subscription_id, route_id) values
  ('a5200000-0000-4000-8000-00000000000a', 'a5270000-0000-4000-8000-000000000003', 'a5210000-0000-4000-8000-000000000001');
insert into public.subscription (id, device_id, operator_id, scope, feed_key, stop_ref) values
  ('a5270000-0000-4000-8000-000000000002', 'f5200000-0000-4000-8000-00000000000a', 'a5200000-0000-4000-8000-00000000000c', 'stop',
   '1234567890123-ij', '1234567890123-ij:S2');

-- Operator K (import) whose feed has no key: its stop's code has no ref.
insert into public.operator (id, slug, name, source, default_visibility) values
  ('a5200000-0000-4000-8000-00000000000d', 'imports-out-k', '{"ja": "無鍵町"}', 'import', 'public');
insert into public.stop (id, operator_id, gtfs_id, name, location) values
  ('a5220000-0000-4000-8000-000000000009', 'a5200000-0000-4000-8000-00000000000d', 'K1', '{"ja": "無鍵"}', 'SRID=4326;POINT(135.4 34.9)');
create temp table keyless_code as select private.ensure_public_code('stop', 'a5220000-0000-4000-8000-000000000009') as code;
select is((select ref from public.public_code where code = (select code from keyless_code)), null, 'a code without a ref');
select throws_ok($$ select private.delete_imported_timetable_rows() $$, '23514', null, 'refused while such a code is in use');
update public.public_code set revoked_at = now() where code = (select code from keyless_code);

-- The fixture's deferred pattern stop events first (a migration has none
-- pending: the function turns two pattern stop triggers off and on).
set constraints all immediate;

select is(
  (select array[routes, stops, trips] from private.delete_imported_timetable_rows()),
  array[1, 3, 1], 'deletes the imported route, stops (K''s too) and trip');

select is((select count(*)::int from public.route where operator_id = 'a5200000-0000-4000-8000-00000000000a'), 0, 'no imported route');
select is((select count(*)::int from public.stop where operator_id = 'a5200000-0000-4000-8000-00000000000a'), 0, 'no imported stop');
select is((select count(*)::int from public.trip_pattern where operator_id = 'a5200000-0000-4000-8000-00000000000a'), 0, 'no pattern');
select is((select count(*)::int from public.pattern_stop where operator_id = 'a5200000-0000-4000-8000-00000000000a'), 0, 'no pattern stop');
select is((select count(*)::int from public.service_calendar where operator_id = 'a5200000-0000-4000-8000-00000000000a'), 0, 'no calendar');
select is((select count(*)::int from public.shape where operator_id = 'a5200000-0000-4000-8000-00000000000a'), 0, 'no shape');
select is((select count(*)::int from public.trip_instance where operator_id = 'a5200000-0000-4000-8000-00000000000a'), 0, 'no trip instance');
select is(
  (select array_agg(id::text order by id) from public.subscription where device_id = 'f5200000-0000-4000-8000-00000000000a'),
  array['a5270000-0000-4000-8000-000000000002'], 'the follow by row is gone, the follow by ref stays');
select is(
  (select array[ref, (gone_at is not null)::text] from public.public_code where stop_id is null and ref = '1234567890123-io:S2'),
  array['1234567890123-io:S2', 'true'], 'the stop''s code keeps its ref, gone until the next build revives it');
select is(
  (select array[ref, (gone_at is not null)::text] from public.public_code where kind = 'route' and ref = '1234567890123-io:R'),
  array['1234567890123-io:R', 'true'], 'and the route''s');
select is((select count(*)::int from public.operator where id = 'a5200000-0000-4000-8000-00000000000a'), 1, 'the operator stays');
select is(
  (select array[(select count(*) from public.route where operator_id = 'a5200000-0000-4000-8000-00000000000b'),
                (select count(*) from public.stop where operator_id = 'a5200000-0000-4000-8000-00000000000b')]::int[]),
  array[1, 1], 'Office rows stay');
select is(
  (select array_agg(tgname::text || ' ' || tgenabled::text order by tgname) from pg_trigger
    where tgrelid = 'public.pattern_stop'::regclass and tgname in ('reconcile_follows', 'sync_pattern_stop_events')),
  array['reconcile_follows O', 'sync_pattern_stop_events O'], 'the pattern stop triggers are on again');

select * from finish();
rollback;
