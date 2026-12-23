-- Rider data of imported timetables by stable ref (server#174):
-- 20270107100000_imported_refs.sql.
--
-- Fixture
--   Imported operator I with feed F (no feed key at first): public route
--   'R 1/x' with stops 'S:1' and 'S2', trip 'T1'. The demo operator from
--   seed.sql is the Office operator (route 101, stop 203).
--   rider: an anonymous device.
begin;
create extension if not exists pgtap with schema extensions;
select plan(47);

insert into public.operator (id, slug, name, source, default_visibility) values
  ('a4800000-0000-4000-8000-000000000001', 'refs-test-feed', '{"ja": "参照町"}', 'import', 'public');
insert into public.gtfs_source (id, organization_id, feed_id, operator_id) values
  ('a4800000-0000-4000-8000-0000000000f1', 'refstown', 'refsbus', 'a4800000-0000-4000-8000-000000000001');
insert into public.route (id, operator_id, gtfs_id, name, visibility) values
  ('a4810000-0000-4000-8000-000000000001', 'a4800000-0000-4000-8000-000000000001', 'R 1/x', '{"ja": "一号線"}', 'public');
insert into public.stop (id, operator_id, gtfs_id, name, location) values
  ('a4820000-0000-4000-8000-000000000001', 'a4800000-0000-4000-8000-000000000001', 'S:1', '{"ja": "駅"}', 'SRID=4326;POINT(135.2 34.7)'),
  ('a4820000-0000-4000-8000-000000000002', 'a4800000-0000-4000-8000-000000000001', 'S2', '{"ja": "港"}', 'SRID=4326;POINT(135.3 34.7)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a4830000-0000-4000-8000-000000000001', 'a4800000-0000-4000-8000-000000000001', 'a4810000-0000-4000-8000-000000000001', 'R1');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a4800000-0000-4000-8000-000000000001', 'a4830000-0000-4000-8000-000000000001', 1, 'a4820000-0000-4000-8000-000000000001', 0, 0),
  ('a4800000-0000-4000-8000-000000000001', 'a4830000-0000-4000-8000-000000000001', 2, 'a4820000-0000-4000-8000-000000000002', 600, 600);
insert into public.service_calendar (id, operator_id, gtfs_id, name, weekdays, start_date, end_date) values
  ('a4840000-0000-4000-8000-000000000001', 'a4800000-0000-4000-8000-000000000001', 'all', 'All days', 127, '2026-04-01', '2027-03-31');
insert into public.trip (id, operator_id, gtfs_id, pattern_id, service_calendar_id, start_time) values
  ('a4850000-0000-4000-8000-000000000001', 'a4800000-0000-4000-8000-000000000001', 'T1',
   'a4830000-0000-4000-8000-000000000001', 'a4840000-0000-4000-8000-000000000001', 8 * 3600);

create function pg_temp.code_of(p_id uuid) returns text language sql security definer as $$
  select code from public.public_code where (route_id = p_id or stop_id = p_id) and revoked_at is null
$$;

-- An Office code: the demo route 101 becomes public.
update public.route set visibility = 'public' where id = 'd0000000-0000-4000-8000-000000000101';

insert into auth.users (id, is_anonymous) values ('f4800000-0000-4000-8000-00000000000a', true);
insert into public.device (id) values ('f4800000-0000-4000-8000-00000000000a');

-- =============================================================================
-- Refs
-- =============================================================================

select is(private.stable_ref('1234567890123-refs', 'R 1/x'), '1234567890123-refs:R%201%2Fx', 'a ref encodes like encodeURIComponent');
select is(private.stable_ref('k', 'it''s(ok)!~*.-_ 1'), 'k:it''s(ok)!~*.-_%201', 'unreserved characters stay, a space is encoded');
select is(private.stable_ref('k', '路線:1'), 'k:%E8%B7%AF%E7%B7%9A%3A1', 'UTF-8 bytes in upper case, colons encoded');
select is(private.stable_ref(null, 'x'), null, 'no ref without a feed key');
select is(private.ref_gtfs_id('k:%E8%B7%AF%E7%B7%9A%3A1'), '路線:1', 'a ref decodes to its GTFS id');
select is(private.ref_gtfs_id('k:%41'), null, 'a ref that is not canonical names nothing');
select is(private.ref_gtfs_id('k:%e8%b7%af'), null, 'nor one in lower case');
select is(private.ref_gtfs_id('k:%FF'), null, 'nor one that is not UTF-8');
select is(private.import_ref('route', 'd0000000-0000-4000-8000-000000000101'), null, 'Office routes have no ref');
select is(private.import_ref('route', 'a4810000-0000-4000-8000-000000000001'), null, 'nor imported ones while the feed has no key');

-- =============================================================================
-- A follow before the feed has a key, then the key
-- =============================================================================

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f4800000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select lives_ok($$ select public.follow_stop('a4820000-0000-4000-8000-000000000001') $$, 'the rider follows S:1 by id');
reset role;

select is((select feed_key from public.subscription where stop_id = 'a4820000-0000-4000-8000-000000000001'), null,
  'without a feed key the follow has no ref');

update public.gtfs_source set feed_key = '1234567890123-refs' where id = 'a4800000-0000-4000-8000-0000000000f1';

select is(
  (select array[feed_key, stop_ref] from public.subscription where stop_id = 'a4820000-0000-4000-8000-000000000001'),
  array['1234567890123-refs', '1234567890123-refs:S%3A1'],
  'the feed key fills the follow''s refs');
select is(
  (select ref from public.public_code where route_id = 'a4810000-0000-4000-8000-000000000001'),
  '1234567890123-refs:R%201%2Fx', 'and the route''s code');
select is(
  (select ref from public.public_code where stop_id = 'a4820000-0000-4000-8000-000000000002'),
  '1234567890123-refs:S2', 'and the stop''s code');
select is(private.import_row('stop', '1234567890123-refs:S%3A1'), 'a4820000-0000-4000-8000-000000000001'::uuid,
  'a ref names its row');
select is(private.import_row('stop', '1234567890123-refs:S:1'), null, 'a non-canonical ref names none');
select is(private.import_row('route', '1234567890123-refs:S2'), null, 'nor a ref of another kind');

-- =============================================================================
-- follow_stop_ref
-- =============================================================================

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f4800000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);

select is(
  (select stop_ref from public.follow_stop_ref('1234567890123-refs:S2', 'routes', array['1234567890123-refs:R%201%2Fx'])),
  '1234567890123-refs:S2', 'scope routes by ref');
select is(
  (select r.route_ref from public.subscription_route r join public.subscription s on s.id = r.subscription_id
    where s.stop_id = 'a4820000-0000-4000-8000-000000000002' and s.scope = 'routes'),
  '1234567890123-refs:R%201%2Fx', 'the followed route has its ref');
select is(
  (select array[trip_ref, stop_ref] from public.follow_stop_ref('1234567890123-refs:S2', 'trip',
     p_trip_ref => '1234567890123-refs:T1', p_schedule => 'once', p_on_date => '2027-03-03')),
  array['1234567890123-refs:T1', '1234567890123-refs:S2'], 'scope trip by ref');
select throws_ok($$ select public.follow_stop_ref('1234567890123-refs:S9') $$, 'P0002', 'stop not found', 'not an unknown stop');
select throws_ok($$ select public.follow_stop_ref('1234567890123-refs:S2', 'trip', p_trip_ref => '1234567890123-refs:T9') $$,
  'P0002', 'trip not found', 'nor an unknown trip');
select throws_ok($$ select public.follow_stop_ref('1234567890123-refs:S2', 'routes', array['1234567890123-refs:R9']) $$,
  'P0002', 'route not found', 'nor an unknown route');
select throws_ok($$ select public.follow_stop_ref('1234567890123-refs:S2', 'live_trip') $$, '22023', null,
  'live trips are not followed by ref');

-- =============================================================================
-- join_public_route_ref and resolve_public_code_ref
-- =============================================================================

select results_eq(
  $$ select status, route_ref, feed_key from public.join_public_route_ref('1234567890123-refs:R%201%2Fx') $$,
  $$ values ('joined'::text, '1234567890123-refs:R%201%2Fx'::text, '1234567890123-refs'::text) $$,
  'the rider joins the route by ref');
select is(
  (select route_ref from public.public_route_member where device_id = 'f4800000-0000-4000-8000-00000000000a'),
  '1234567890123-refs:R%201%2Fx', 'the membership has the route''s ref');
select is((select status from public.join_public_route_ref('1234567890123-refs:R%201%2Fx')), 'already_joined', 'joining twice');
select is((select status from public.join_public_route_ref('1234567890123-refs:R9')), 'not_found', 'an unknown route is not found');

reset role;
set local role anon;
select results_eq(
  format($$ select kind, ref, feed_key, route_refs from public.resolve_public_code_ref(%L) $$,
    pg_temp.code_of('a4820000-0000-4000-8000-000000000002')),
  $$ values ('stop'::text, '1234567890123-refs:S2'::text, '1234567890123-refs'::text, array['1234567890123-refs:R%201%2Fx']) $$,
  'a stop code resolves to refs, with its routes');
select results_eq(
  format($$ select kind, ref, feed_key from public.resolve_public_code_ref(%L) $$, pg_temp.code_of('a4810000-0000-4000-8000-000000000001')),
  $$ values ('route'::text, '1234567890123-refs:R%201%2Fx'::text, '1234567890123-refs'::text) $$,
  'a route code resolves to its ref');
select results_eq(
  format($$ select ref, feed_key, id from public.resolve_public_code_ref(%L) $$,
    pg_temp.code_of('d0000000-0000-4000-8000-000000000101')),
  $$ values (null::text, null::text, 'd0000000-0000-4000-8000-000000000101'::uuid) $$,
  'an Office code keeps its id and has no ref');
reset role;

select ok(not has_function_privilege('anon', 'public.follow_stop_ref(text, public.follow_scope, text[], text, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean, uuid, uuid)', 'execute'),
  'anon cannot follow by ref');
select ok(not has_function_privilege('anon', 'public.join_public_route_ref(text)', 'execute'), 'nor join by ref');

-- =============================================================================
-- Refs come from the ids, not the writer
-- =============================================================================

update public.subscription set stop_ref = 'forged', feed_key = 'forged'
 where stop_id = 'a4820000-0000-4000-8000-000000000001';
select is(
  (select array[feed_key, stop_ref] from public.subscription where stop_id = 'a4820000-0000-4000-8000-000000000001'),
  array['1234567890123-refs', '1234567890123-refs:S%3A1'], 'a written ref is replaced by the derived one');

insert into public.alert_delivery (operator_id, subscription_id, stop_sequence, kind, trip_id, service_date)
select operator_id, id, 1, 'approaching', 'a4850000-0000-4000-8000-000000000001', '2027-03-03'
  from public.subscription where stop_id = 'a4820000-0000-4000-8000-000000000001';
select is((select trip_ref from public.alert_delivery where trip_id = 'a4850000-0000-4000-8000-000000000001'),
  '1234567890123-refs:T1', 'an alert delivery gets its trip''s ref');

-- =============================================================================
-- Claimed and back; a deleted route
-- =============================================================================

update public.operator set source = 'office' where id = 'a4800000-0000-4000-8000-000000000001';
select is(
  (select count(*)::int from public.subscription where operator_id = 'a4800000-0000-4000-8000-000000000001' and feed_key is not null),
  0, 'a claimed operator''s follows lose their refs');
update public.operator set source = 'import' where id = 'a4800000-0000-4000-8000-000000000001';
select is(
  (select count(*)::int from public.subscription where operator_id = 'a4800000-0000-4000-8000-000000000001' and stop_ref is null),
  0, 'and get them back when it is an import again');

update public.stop set gtfs_id = 'S2b' where id = 'a4820000-0000-4000-8000-000000000002';
select is((select ref from public.public_code where stop_id = 'a4820000-0000-4000-8000-000000000002'),
  '1234567890123-refs:S2b', 'a changed GTFS id changes the refs');
update public.stop set gtfs_id = 'S2' where id = 'a4820000-0000-4000-8000-000000000002';

-- By the importer, not the rider (a rider's own change writes no notice).
select set_config('request.jwt.claims', '', true);
delete from public.route where id = 'a4810000-0000-4000-8000-000000000001';
select is(
  (select ref from public.public_code where kind = 'route' and operator_id = 'a4800000-0000-4000-8000-000000000001'),
  '1234567890123-refs:R%201%2Fx', 'a tombstone keeps its ref');
select ok(
  (select bool_and(array['1234567890123-refs:R%201%2Fx'] <@ route_refs) from public.follow_notice
    where operator_id = 'a4800000-0000-4000-8000-000000000001' and scope = 'routes'),
  'the notice for the ended follow names the route by ref');
select private.refresh_import_refs('a4800000-0000-4000-8000-000000000001');
select is(
  (select ref from public.public_code where kind = 'route' and operator_id = 'a4800000-0000-4000-8000-000000000001'),
  '1234567890123-refs:R%201%2Fx', 'and keeps it when the operator''s refs are filled again');

delete from public.stop where id = 'a4820000-0000-4000-8000-000000000001';
select is(
  (select stop_ref from public.follow_notice where operator_id = 'a4800000-0000-4000-8000-000000000001' and reason = 'stop_removed'),
  '1234567890123-refs:S%3A1', 'the notice for a deleted stop names it by ref');

delete from public.gtfs_source where id = 'a4800000-0000-4000-8000-0000000000f1';
select is(
  (select count(*)::int from public.public_code where operator_id = 'a4800000-0000-4000-8000-000000000001' and route_id is null and stop_id is null and ref is not null),
  2, 'a deleted feed leaves the tombstones'' refs (the route and S:1)');
select is(
  (select ref from public.public_code where stop_id = 'a4820000-0000-4000-8000-000000000002'),
  null, 'but its live rows have no ref');
insert into public.gtfs_source (id, organization_id, feed_id, operator_id, feed_key) values
  ('a4800000-0000-4000-8000-0000000000f1', 'refstown', 'refsbus', 'a4800000-0000-4000-8000-000000000001', '1234567890123-refs');
select is(
  (select ref from public.public_code where stop_id = 'a4820000-0000-4000-8000-000000000002'),
  '1234567890123-refs:S2', 'a feed added with its key fills them');

delete from public.operator where id = 'a4800000-0000-4000-8000-000000000001';
select is(
  (select count(*)::int from public.public_code where feed_key = '1234567890123-refs' and ref like '1234567890123-refs:%'
      and operator_id is null and route_id is null and stop_id is null),
  3, 'a deleted operator''s codes stay tombstones with their refs');

select * from finish();
rollback;
