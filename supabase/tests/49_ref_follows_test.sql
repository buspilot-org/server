-- Follows and public routes of imported timetables by ref alone (server#174
-- step 3a): 20270109100000_ref_follows.sql.
--
-- Fixture
--   Operator A, feed key KA, still with rows (route 'R', stop 'S'): follows
--   and joins by row, as before.
--   Operator B, feed key KB, without rows (as after server#175): follows
--   and joins by ref.
--   rider and other: anonymous devices.
begin;
create extension if not exists pgtap with schema extensions;
select plan(53);

insert into public.operator (id, slug, name, source, default_visibility) values
  ('a4900000-0000-4000-8000-00000000000a', 'ref-follows-a', '{"ja": "甲町"}', 'import', 'public'),
  ('a4900000-0000-4000-8000-00000000000b', 'ref-follows-b', '{"ja": "乙町"}', 'import', 'public');
insert into public.gtfs_source (id, organization_id, feed_id, operator_id, feed_key) values
  ('a4900000-0000-4000-8000-0000000000fa', 'reffollows', 'a', 'a4900000-0000-4000-8000-00000000000a', '1234567890123-ka'),
  ('a4900000-0000-4000-8000-0000000000fb', 'reffollows', 'b', 'a4900000-0000-4000-8000-00000000000b', '1234567890123-kb');
insert into public.route (id, operator_id, gtfs_id, name, visibility) values
  ('a4910000-0000-4000-8000-000000000001', 'a4900000-0000-4000-8000-00000000000a', 'R', '{"ja": "甲線"}', 'public');
insert into public.stop (id, operator_id, gtfs_id, name, location) values
  ('a4920000-0000-4000-8000-000000000001', 'a4900000-0000-4000-8000-00000000000a', 'S', '{"ja": "甲駅"}', 'SRID=4326;POINT(135.2 34.7)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a4930000-0000-4000-8000-000000000001', 'a4900000-0000-4000-8000-00000000000a', 'a4910000-0000-4000-8000-000000000001', 'R');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a4900000-0000-4000-8000-00000000000a', 'a4930000-0000-4000-8000-000000000001', 1, 'a4920000-0000-4000-8000-000000000001', 0, 0);

insert into auth.users (id, is_anonymous) values
  ('f4900000-0000-4000-8000-00000000000a', true),
  ('f4900000-0000-4000-8000-00000000000b', true);
insert into public.device (id) values
  ('f4900000-0000-4000-8000-00000000000a'),
  ('f4900000-0000-4000-8000-00000000000b');

create function pg_temp.as_rider(p_device uuid) returns void language sql as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', p_device, 'role', 'authenticated', 'is_anonymous', true)::text, true);
$$;

-- =============================================================================
-- While the feed's rows are in Postgres: by row
-- =============================================================================

set local role authenticated;
select pg_temp.as_rider('f4900000-0000-4000-8000-00000000000a');

select is(
  (select stop_id from public.follow_stop_ref('1234567890123-ka:S')),
  'a4920000-0000-4000-8000-000000000001'::uuid, 'a feed with rows: the follow is by row');
select is(
  (select array[j.status, j.route_ref] from public.join_public_route_ref('1234567890123-ka:R') j),
  array['joined', '1234567890123-ka:R'], 'and the join');
select is(
  (select route_id from public.public_route_member where route_ref = '1234567890123-ka:R'),
  'a4910000-0000-4000-8000-000000000001'::uuid, 'with the route''s row id');
select throws_ok($$ select public.follow_stop_ref('1234567890123-ka:Nope') $$, 'P0002', 'stop not found',
  'an unknown stop of a feed with rows is not found, as before');

-- =============================================================================
-- Without rows: follows by ref
-- =============================================================================

select is(
  (select array[stop_id::text, feed_key, stop_ref, trip_ref, operator_id::text]
     from public.follow_stop_ref('1234567890123-kb:S%201')),
  array[null, '1234567890123-kb', '1234567890123-kb:S%201', null, 'a4900000-0000-4000-8000-00000000000b'],
  'a feed without rows: a follow by ref, with the feed''s operator');

select lives_ok($$
  select public.follow_stop_ref('1234567890123-kb:S2', 'routes',
    array['1234567890123-kb:R1', '1234567890123-kb:R2', '1234567890123-kb:R1'])
$$, 'a follow of chosen routes by ref');
select is(
  (select array_agg(route_ref order by route_ref) from public.subscription_route r
     join public.subscription s on s.id = r.subscription_id where s.stop_ref = '1234567890123-kb:S2'),
  array['1234567890123-kb:R1', '1234567890123-kb:R2'], 'its routes by ref, once each');
select is(
  (select count(*)::int from public.subscription_route r
     join public.subscription s on s.id = r.subscription_id where s.stop_ref = '1234567890123-kb:S2' and r.route_id is not null),
  0, 'without row ids');

select is(
  (select trip_ref from public.follow_stop_ref('1234567890123-kb:S3', 'trip', null, '1234567890123-kb:T%2F1')),
  '1234567890123-kb:T%2F1', 'a follow of one trip by ref');

select throws_ok($$ select public.follow_stop_ref('1234567890123-kb:S:1') $$, 'P0002', 'stop not found',
  'a ref that is not canonical is not followed');
select throws_ok($$ select public.follow_stop_ref('9999999999999-zz:S') $$, 'P0002', 'stop not found',
  'nor one of an unknown feed');
select throws_ok($$ select public.follow_stop_ref('1234567890123-kb:S', 'routes', array['1234567890123-ka:R']) $$,
  'P0002', 'route not found', 'nor routes of another feed');
select throws_ok($$ select public.follow_stop_ref('1234567890123-kb:S', 'trip', null, '1234567890123-ka:T') $$,
  'P0002', 'trip not found', 'nor a trip of another feed');
select throws_ok($$ select public.follow_stop_ref('1234567890123-kb:S', 'stop', null, '1234567890123-kb:T') $$,
  '22023', 'a trip ref goes with scope trip, and only with it', 'a trip ref goes with scope trip only');
select throws_ok($$ select public.follow_stop_ref('1234567890123-kb:S', 'routes') $$,
  '22023', 'route refs go with scope routes, and only with it', 'scope routes needs routes');
select throws_ok($$ select public.follow_stop_ref('1234567890123-kb:S', 'live_trip') $$,
  '22023', 'imported stops are followed with scope stop, routes or trip', 'no live-trip follows');

-- Settings change; the target does not.
select lives_ok($$
  update public.subscription set trigger_value = 10, schedule = 'weekdays', weekdays = 31
   where stop_ref = '1234567890123-kb:S%201'
$$, 'the rider changes a follow by ref''s alert and days');
select is((select trigger_value from public.subscription where stop_ref = '1234567890123-kb:S%201'), 10, 'changed');

reset role;
select throws_ok($$ update public.subscription set stop_ref = '1234567890123-kb:Other' where stop_ref = '1234567890123-kb:S%201' $$,
  '23514', 'what a follow targets cannot change; make a new follow', 'its stop ref does not change');
select throws_ok($$ update public.subscription set feed_key = '1234567890123-ka' where stop_ref = '1234567890123-kb:S%201' $$,
  '23514', 'what a follow targets cannot change; make a new follow', 'nor its feed');
select throws_ok($$ update public.subscription set trip_ref = '1234567890123-kb:T2' where stop_ref = '1234567890123-kb:S3' $$,
  '23514', 'what a follow targets cannot change; make a new follow', 'nor its trip ref');

-- Refreshing refs (a feed's key or operator changes) keeps follows by ref.
select lives_ok($$ select private.refresh_import_refs(null) $$, 'refs are refreshed');
select is((select count(*)::int from public.subscription where feed_key = '1234567890123-kb' and stop_ref is not null), 3,
  'follows by ref keep their refs');
select is((select count(*)::int from public.subscription_route where route_ref like '1234567890123-kb:%'), 2,
  'and their routes');

-- Written directly (PostgREST): the same checks.
set local role authenticated;
select pg_temp.as_rider('f4900000-0000-4000-8000-00000000000a');
select lives_ok($$
  insert into public.subscription (operator_id, device_id, scope, feed_key, stop_ref)
  values ('a4900000-0000-4000-8000-00000000000b', 'f4900000-0000-4000-8000-00000000000a', 'stop', '1234567890123-kb', '1234567890123-kb:S4')
$$, 'a follow by ref inserted directly');
select throws_ok($$
  insert into public.subscription (operator_id, device_id, scope, feed_key, stop_ref)
  values ('a4900000-0000-4000-8000-00000000000a', 'f4900000-0000-4000-8000-00000000000a', 'stop', '1234567890123-kb', '1234567890123-kb:S5')
$$, '23514', null, 'not with the feed key of another operator');
select throws_ok($$
  insert into public.subscription (operator_id, device_id, scope, feed_key, stop_ref)
  values ('a4900000-0000-4000-8000-00000000000b', 'f4900000-0000-4000-8000-00000000000a', 'stop', '1234567890123-kb', '1234567890123-ka:S')
$$, '23514', null, 'nor with a ref of another feed');
select throws_ok($$
  insert into public.subscription (operator_id, device_id, scope, feed_key, stop_ref)
  values ('a4900000-0000-4000-8000-00000000000b', 'f4900000-0000-4000-8000-00000000000b', 'stop', '1234567890123-kb', '1234567890123-kb:S6')
$$, '42501', null, 'nor for another device');
select throws_ok($$
  insert into public.subscription (operator_id, device_id, scope, feed_key, stop_ref)
  values ('a4900000-0000-4000-8000-00000000000a', 'f4900000-0000-4000-8000-00000000000a', 'stop', '1234567890123-ka', '1234567890123-ka:S9')
$$, '23514', null, 'nor by ref for a feed that still has rows');
select throws_ok($$
  insert into public.subscription (operator_id, device_id, scope, feed_key, stop_ref, trip_ref, trip_id)
  values ('a4900000-0000-4000-8000-00000000000b', 'f4900000-0000-4000-8000-00000000000a', 'trip', '1234567890123-kb',
          '1234567890123-kb:S7', '1234567890123-kb:T7', gen_random_uuid())
$$, '23514', null, 'nor by ref with a trip row id');
select throws_ok($$
  insert into public.subscription (operator_id, device_id, scope, feed_key, stop_ref, stop_sequence)
  values ('a4900000-0000-4000-8000-00000000000b', 'f4900000-0000-4000-8000-00000000000a', 'stop', '1234567890123-kb',
          '1234567890123-kb:S8', 1)
$$, '23514', null, 'nor by ref with a stop sequence');
select throws_ok($$
  insert into public.subscription_route (operator_id, subscription_id, route_ref)
  select operator_id, id, '1234567890123-ka:R' from public.subscription where stop_ref = '1234567890123-kb:S2'
$$, '23514', null, 'a route by ref of another feed is refused');

-- The other device sees none of it.
select pg_temp.as_rider('f4900000-0000-4000-8000-00000000000b');
select is((select count(*)::int from public.subscription), 0, 'another device sees no follows of the rider');

-- =============================================================================
-- Without rows: public routes by ref
-- =============================================================================

select pg_temp.as_rider('f4900000-0000-4000-8000-00000000000a');
select is(
  (select array[j.status, j.route_ref, j.feed_key] from public.join_public_route_ref('1234567890123-kb:R%201') j),
  array['joined', '1234567890123-kb:R%201', '1234567890123-kb'], 'a route of a feed without rows is joined by ref');
select is(
  (select array[route_id::text, feed_key, operator_id::text] from public.public_route_member where route_ref = '1234567890123-kb:R%201'),
  array[null, '1234567890123-kb', 'a4900000-0000-4000-8000-00000000000b'], 'a member row by ref');
select is(
  (select j.status from public.join_public_route_ref('1234567890123-kb:R%201') j),
  'already_joined', 'joined once');
select is(
  (select j.status from public.join_public_route_ref('1234567890123-kb:R:1') j),
  'not_found', 'a ref that is not canonical is not found');
select is(
  (select j.status from public.join_public_route_ref('9999999999999-zz:R') j),
  'not_found', 'nor one of an unknown feed');

reset role;
update public.operator set default_visibility = 'invited_eta' where id = 'a4900000-0000-4000-8000-00000000000b';
select is((select count(*)::int from public.public_route_member where route_ref = '1234567890123-kb:R%201'), 0,
  'a member by ref goes when the operator stops being public');
set local role authenticated;
select pg_temp.as_rider('f4900000-0000-4000-8000-00000000000a');
select is(
  (select j.status from public.join_public_route_ref('1234567890123-kb:R2') j),
  'not_found', 'no join while the operator is not public');
select throws_ok($$ select public.follow_stop_ref('1234567890123-kb:S9') $$, 'P0002', 'stop not found',
  'nor a follow by ref');
select throws_ok($$
  insert into public.subscription (operator_id, device_id, scope, feed_key, stop_ref)
  values ('a4900000-0000-4000-8000-00000000000b', 'f4900000-0000-4000-8000-00000000000a', 'stop', '1234567890123-kb', '1234567890123-kb:S9')
$$, '42501', null, 'nor one inserted directly');
reset role;
update public.operator set default_visibility = 'public' where id = 'a4900000-0000-4000-8000-00000000000b';
set local role authenticated;
select pg_temp.as_rider('f4900000-0000-4000-8000-00000000000a');
select is((select j.status from public.join_public_route_ref('1234567890123-kb:R%201') j), 'joined',
  'public again: joined again');

select lives_ok($$ delete from public.public_route_member where route_ref = '1234567890123-kb:R%201' $$,
  'the rider leaves the route by ref');
select is((select count(*)::int from public.public_route_member where feed_key = '1234567890123-kb'), 0, 'gone');

reset role;
select throws_ok($$
  insert into public.public_route_member (device_id, operator_id, feed_key, route_ref)
  values ('f4900000-0000-4000-8000-00000000000a', 'a4900000-0000-4000-8000-00000000000a', '1234567890123-kb', '1234567890123-kb:R9')
$$, '23514', null, 'a member row by ref needs its operator''s feed key');

-- =============================================================================
-- Notices about follows by ref
-- =============================================================================

select lives_ok($$
  insert into public.follow_notice (device_id, operator_id, subscription_id, kind, reason, scope, route_ids, route_names,
                                    feed_key, stop_ref, route_refs, nearby_stop_ref)
  values ('f4900000-0000-4000-8000-00000000000a', 'a4900000-0000-4000-8000-00000000000b', gen_random_uuid(), 'ended',
          'stop_removed', 'stop', '{}', '[]', '1234567890123-kb', '1234567890123-kb:Gone', '{}', '1234567890123-kb:S2')
$$, 'a notice about a follow by ref');
select is(
  (select array[stop_ref, nearby_stop_ref] from public.follow_notice where stop_ref = '1234567890123-kb:Gone'),
  array['1234567890123-kb:Gone', '1234567890123-kb:S2'], 'keeps the refs it was written with');
select throws_ok($$
  insert into public.follow_notice (device_id, operator_id, subscription_id, kind, reason, scope, route_ids, route_names)
  values ('f4900000-0000-4000-8000-00000000000a', 'a4900000-0000-4000-8000-00000000000b', gen_random_uuid(), 'ended',
          'stop_removed', 'stop', '{}', '[]')
$$, '23514', null, 'a notice needs a stop or a stop ref');

-- Ending a follow by ref writes its notice with its refs.
select set_config('request.jwt.claims', '', true);
select lives_ok($$
  select private.write_follow_notice(
    (select id from public.subscription where stop_ref = '1234567890123-kb:S3'), 'ended', 'stop_removed', null)
$$, 'a notice about a follow by ref is written');
select is(
  (select array[feed_key, stop_ref, trip_ref] from public.follow_notice
    where subscription_id = (select id from public.subscription where stop_ref = '1234567890123-kb:S3')),
  array['1234567890123-kb', '1234567890123-kb:S3', '1234567890123-kb:T%2F1'], 'with the follow''s refs');

-- A follow by ref does not keep a logged stop from being released.
insert into private.followed_stop_log (device_id, operator_id, stop_id)
values ('f4900000-0000-4000-8000-00000000000a', 'a4900000-0000-4000-8000-00000000000b', gen_random_uuid());
delete from public.subscription where stop_ref = '1234567890123-kb:S4';
select isnt(
  (select released_at from private.followed_stop_log
    where device_id = 'f4900000-0000-4000-8000-00000000000a' and operator_id = 'a4900000-0000-4000-8000-00000000000b'),
  null, 'a logged stop no follow names is released');

-- Anonymous callers cannot follow.
set local role anon;
select throws_ok($$ select public.follow_stop_ref('1234567890123-kb:S') $$, '42501', null, 'anon cannot follow by ref');

select * from finish();
rollback;
