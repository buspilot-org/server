-- Codes and follow endings of imported timetables by ref, at publish
-- (server#174 step 3b): 20270111100000_ref_publish.sql.
--
-- Fixture
--   Operator A, feed key KA, with rows (route 'R', stop 'S'): codes by row.
--   Operator B, feed key KB, without rows (as after server#175): codes and
--   follows by ref.
begin;
create extension if not exists pgtap with schema extensions;
select plan(41);

insert into public.operator (id, slug, name, source, default_visibility) values
  ('a5000000-0000-4000-8000-00000000000a', 'ref-publish-a', '{"ja": "甲町"}', 'import', 'public'),
  ('a5000000-0000-4000-8000-00000000000b', 'ref-publish-b', '{"ja": "乙町"}', 'import', 'public');
insert into public.gtfs_source (id, organization_id, feed_id, operator_id, feed_key) values
  ('a5000000-0000-4000-8000-0000000000fa', 'refpublish', 'a', 'a5000000-0000-4000-8000-00000000000a', '1234567890123-pa'),
  ('a5000000-0000-4000-8000-0000000000fb', 'refpublish', 'b', 'a5000000-0000-4000-8000-00000000000b', '1234567890123-pb');
insert into public.route (id, operator_id, gtfs_id, name, visibility) values
  ('a5010000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-00000000000a', 'R', '{"ja": "甲線"}', 'public');
insert into public.stop (id, operator_id, gtfs_id, name, location) values
  ('a5020000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-00000000000a', 'S', '{"ja": "甲駅"}', 'SRID=4326;POINT(135.2 34.7)');

insert into auth.users (id, is_anonymous) values ('f5000000-0000-4000-8000-00000000000a', true);
insert into public.device (id) values ('f5000000-0000-4000-8000-00000000000a');

-- =============================================================================
-- Codes by row: a deleted row's code is a tombstone
-- =============================================================================

select lives_ok($$ select private.ensure_public_code('route', 'a5010000-0000-4000-8000-000000000001') $$,
  'a route row has its code');
select is((select ref from public.public_code where route_id = 'a5010000-0000-4000-8000-000000000001'),
  '1234567890123-pa:R', 'with its ref');
create temp table row_code as
  select code from public.public_code where route_id = 'a5010000-0000-4000-8000-000000000001';
delete from public.route where id = 'a5010000-0000-4000-8000-000000000001';
select isnt((select gone_at from public.public_code where code = (select code from row_code)), null,
  'deleting the route marks its code gone');
select is((select count(*)::int from public.resolve_public_code_ref((select code from row_code))), 0,
  'and it no longer resolves');

select is(
  (select array[issued, revived, gone] from private.sync_public_codes_of_feed('1234567890123-pa', array['1234567890123-pa:R2'], '{}')),
  array[0, 0, 0], 'a feed with rows: nothing issued by ref (the row triggers do)');
select is((select count(*)::int from public.public_code where ref = '1234567890123-pa:R2'), 0, 'none');

-- =============================================================================
-- Codes by ref
-- =============================================================================

select is(
  (select array[issued, revived, gone] from private.sync_public_codes_of_feed('1234567890123-pb',
     array['1234567890123-pb:R1', '1234567890123-pb:R%2F2'], array['1234567890123-pb:S1', '1234567890123-pb:S2', '1234567890123-pb:S:x', '1234567890123-pa:S'])),
  array[4, 0, 0], 'a feed without rows: a code for each route and stop by ref');
select is(
  (select array_agg(kind || ' ' || ref order by kind, ref) from public.public_code where feed_key = '1234567890123-pb'),
  array['route 1234567890123-pb:R%2F2', 'route 1234567890123-pb:R1', 'stop 1234567890123-pb:S1', 'stop 1234567890123-pb:S2'],
  'refs that are not canonical or of another feed get none');
select is((select count(*)::int from public.public_code where feed_key = '1234567890123-pb' and operator_id = 'a5000000-0000-4000-8000-00000000000b'),
  4, 'with the feed''s operator');
select is(
  (select array[issued, revived, gone] from private.sync_public_codes_of_feed('1234567890123-pb',
     array['1234567890123-pb:R1', '1234567890123-pb:R%2F2'], array['1234567890123-pb:S1', '1234567890123-pb:S2'])),
  array[0, 0, 0], 'synced again: nothing changes');

create temp table codes as
  select kind, ref, code from public.public_code where feed_key = '1234567890123-pb';

select is(
  (select array[r.kind, r.ref, r.feed_key, r.code, r.route_refs::text, coalesce(r.id::text, 'no id'), r.operator_id::text]
     from public.resolve_public_code_ref((select code from codes where ref = '1234567890123-pb:R1')) r),
  array['route', '1234567890123-pb:R1', '1234567890123-pb', (select code from codes where ref = '1234567890123-pb:R1'),
        '{1234567890123-pb:R1}', 'no id', 'a5000000-0000-4000-8000-00000000000b'],
  'a route code by ref resolves to its ref');
select is(
  (select array[r.kind, r.ref, coalesce(r.route_refs::text, 'no routes')]
     from public.resolve_public_code_ref(upper(' ' || (select code from codes where ref = '1234567890123-pb:S1')) || ' ') r),
  array['stop', '1234567890123-pb:S1', 'no routes'], 'a stop code too, without its routes (the area file has them)');

select is(
  (select array[issued, revived, gone] from private.sync_public_codes_of_feed('1234567890123-pb',
     array['1234567890123-pb:R%2F2'], array['1234567890123-pb:S1'])),
  array[0, 0, 2], 'a route and a stop leave the feed: their codes are gone');
select is((select count(*)::int from public.resolve_public_code_ref((select code from codes where ref = '1234567890123-pb:R1'))), 0,
  'a gone code does not resolve');
select is(
  (select array[issued, revived, gone] from private.sync_public_codes_of_feed('1234567890123-pb',
     array['1234567890123-pb:R1', '1234567890123-pb:R%2F2'], array['1234567890123-pb:S1'])),
  array[0, 1, 0], 'the route comes back');
select is((select code from public.resolve_public_code_ref((select code from codes where ref = '1234567890123-pb:R1'))),
  (select code from codes where ref = '1234567890123-pb:R1'), 'with its old code');

update public.public_code set revoked_at = now() where code = (select code from codes where ref = '1234567890123-pb:S1');
select is(
  (select array[issued, revived, gone] from private.sync_public_codes_of_feed('1234567890123-pb',
     array['1234567890123-pb:R1', '1234567890123-pb:R%2F2'], array['1234567890123-pb:S1'])),
  array[1, 0, 0], 'a revoked code is replaced by a new one');
select isnt((select code from public.public_code where ref = '1234567890123-pb:S1' and revoked_at is null),
  (select code from codes where ref = '1234567890123-pb:S1'), 'another code');

select throws_ok($$
  insert into public.public_code (code, kind, operator_id, feed_key, ref)
  values ('zzzzzzz', 'route', 'a5000000-0000-4000-8000-00000000000a', '1234567890123-pb', '1234567890123-pb:R9')
$$, '23514', null, 'a code by ref needs its operator''s feed key');
select throws_ok($$
  insert into public.public_code (code, kind, operator_id, feed_key, ref)
  values ('zzzzzzz', 'route', 'a5000000-0000-4000-8000-00000000000b', '1234567890123-pb', '1234567890123-pb:R1')
$$, '23505', null, 'one live code per ref');
select throws_ok($$ select private.sync_public_codes_of_feed('9999999999999-zz', '{}', '{}') $$, 'P0002', null,
  'an unknown feed');

update public.operator set default_visibility = 'invited_eta' where id = 'a5000000-0000-4000-8000-00000000000b';
select is((select count(*)::int from public.resolve_public_code_ref((select code from codes where ref = '1234567890123-pb:R1'))), 0,
  'codes by ref of an operator that is not public do not resolve');
update public.operator set default_visibility = 'public' where id = 'a5000000-0000-4000-8000-00000000000b';

-- Rows that come back take over the live code of their ref.
insert into public.route (id, operator_id, gtfs_id, name, visibility) values
  ('a5010000-0000-4000-8000-000000000002', 'a5000000-0000-4000-8000-00000000000b', 'R1', '{"ja": "一号線"}', 'public');
select is(private.ensure_public_code('route', 'a5010000-0000-4000-8000-000000000002'),
  (select code from codes where ref = '1234567890123-pb:R1'), 'a route row of a ref with a live code takes that code');
select is((select route_id from public.public_code where code = (select code from codes where ref = '1234567890123-pb:R1')),
  'a5010000-0000-4000-8000-000000000002'::uuid, 'which now names the row');
select is((select count(*)::int from public.public_code where ref = '1234567890123-pb:R1' and revoked_at is null and gone_at is null), 1,
  'one live code for the ref');

-- A feed moves to another operator with rows of the same GTFS ids.
insert into public.operator (id, slug, name, source, default_visibility) values
  ('a5000000-0000-4000-8000-00000000000c', 'ref-publish-c', '{"ja": "丙町"}', 'import', 'public'),
  ('a5000000-0000-4000-8000-00000000000d', 'ref-publish-d', '{"ja": "丁町"}', 'import', 'public');
insert into public.gtfs_source (id, organization_id, feed_id, operator_id, feed_key) values
  ('a5000000-0000-4000-8000-0000000000fc', 'refpublish', 'c', 'a5000000-0000-4000-8000-00000000000c', '1234567890123-pc');
insert into public.route (id, operator_id, gtfs_id, name, visibility) values
  ('a5010000-0000-4000-8000-00000000000c', 'a5000000-0000-4000-8000-00000000000c', 'R', '{"ja": "丙線"}', 'public'),
  ('a5010000-0000-4000-8000-00000000000d', 'a5000000-0000-4000-8000-00000000000d', 'R', '{"ja": "丁線"}', 'public');
select private.ensure_public_code('route', 'a5010000-0000-4000-8000-00000000000c');
select private.ensure_public_code('route', 'a5010000-0000-4000-8000-00000000000d');
select lives_ok($$ update public.gtfs_source set operator_id = 'a5000000-0000-4000-8000-00000000000d' where id = 'a5000000-0000-4000-8000-0000000000fc' $$,
  'a feed moves to an operator with rows of the same GTFS ids');
select is((select route_id from public.public_code where ref = '1234567890123-pc:R' and revoked_at is null and gone_at is null),
  'a5010000-0000-4000-8000-00000000000d'::uuid, 'its refs now name the new operator''s rows');
select is((select ref from public.public_code where route_id = 'a5010000-0000-4000-8000-00000000000c'), null,
  'and no longer the old one''s');

-- =============================================================================
-- Ending follows by ref
-- =============================================================================

insert into public.subscription (id, operator_id, device_id, scope, feed_key, stop_ref, trip_ref) values
  ('a5030000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-00000000000b', 'f5000000-0000-4000-8000-00000000000a', 'stop', '1234567890123-pb', '1234567890123-pb:S1', null),
  ('a5030000-0000-4000-8000-000000000002', 'a5000000-0000-4000-8000-00000000000b', 'f5000000-0000-4000-8000-00000000000a', 'routes', '1234567890123-pb', '1234567890123-pb:S2', null),
  ('a5030000-0000-4000-8000-000000000003', 'a5000000-0000-4000-8000-00000000000b', 'f5000000-0000-4000-8000-00000000000a', 'routes', '1234567890123-pb', '1234567890123-pb:S3', null),
  ('a5030000-0000-4000-8000-000000000004', 'a5000000-0000-4000-8000-00000000000b', 'f5000000-0000-4000-8000-00000000000a', 'trip', '1234567890123-pb', '1234567890123-pb:S4', '1234567890123-pb:T1');
insert into public.subscription_route (operator_id, subscription_id, route_ref) values
  ('a5000000-0000-4000-8000-00000000000b', 'a5030000-0000-4000-8000-000000000002', '1234567890123-pb:R1'),
  ('a5000000-0000-4000-8000-00000000000b', 'a5030000-0000-4000-8000-000000000002', '1234567890123-pb:R%2F2'),
  ('a5000000-0000-4000-8000-00000000000b', 'a5030000-0000-4000-8000-000000000003', '1234567890123-pb:R1');
insert into public.public_route_member (device_id, operator_id, feed_key, route_ref) values
  ('f5000000-0000-4000-8000-00000000000a', 'a5000000-0000-4000-8000-00000000000b', '1234567890123-pb', '1234567890123-pb:R1'),
  ('f5000000-0000-4000-8000-00000000000a', 'a5000000-0000-4000-8000-00000000000b', '1234567890123-pb', '1234567890123-pb:R%2F2');

select is(
  (select array[ended, narrowed, left_routes] from private.end_ref_follows('1234567890123-pb', jsonb_build_array(
     jsonb_build_object('id', 'a5030000-0000-4000-8000-000000000001', 'reason', 'stop_removed',
       'stop_name', '{"ja": "乙駅"}'::jsonb, 'nearby_stop_ref', '1234567890123-pb:S9', 'nearby_stop_name', '{"ja": "乙駅北"}'::jsonb),
     jsonb_build_object('id', 'a5030000-0000-4000-8000-000000000002', 'reason', 'route_removed',
       'route_refs', jsonb_build_array('1234567890123-pb:R1', '1234567890123-pb:R7'), 'stop_name', '{"ja": "役場"}'::jsonb,
       'route_names', jsonb_build_object('1234567890123-pb:R1', '{"ja": "一号線"}'::jsonb)),
     jsonb_build_object('id', 'a5030000-0000-4000-8000-000000000003', 'reason', 'route_removed',
       'route_refs', jsonb_build_array('1234567890123-pb:R1'),
       'route_names', jsonb_build_object('1234567890123-pb:R1', '{"ja": "一号線"}'::jsonb)),
     jsonb_build_object('id', 'a5030000-0000-4000-8000-000000000004', 'reason', 'trip_removed',
       'stop_name', '{"ja": "学校前"}'::jsonb, 'trip_start_time', 28800, 'trip_stop_time', 29400,
       'nearby_stop_ref', '1234567890123-pb:S9'),
     jsonb_build_object('id', gen_random_uuid(), 'reason', 'stop_removed')),
   array['1234567890123-pb:R1'])),
  array[3, 1, 1], 'three follows end, one is narrowed, one joined route is left');

select is(
  (select array[kind::text, reason::text, stop_ref, stop_name->>'ja', nearby_stop_ref, nearby_stop_name->>'ja', coalesce(stop_id::text, 'no id')]
     from public.follow_notice where subscription_id = 'a5030000-0000-4000-8000-000000000001'),
  array['ended', 'stop_removed', '1234567890123-pb:S1', '乙駅', '1234567890123-pb:S9', '乙駅北', 'no id'],
  'a stop that left: the follow ends with its names and a stop nearby');
select is(
  (select array[kind::text, reason::text, route_refs::text, route_names::text]
     from public.follow_notice where subscription_id = 'a5030000-0000-4000-8000-000000000002'),
  array['narrowed', 'route_removed', '{1234567890123-pb:R1}', '[{"ja": "一号線"}]'],
  'a route that left: the follow is narrowed (a ref it does not follow is ignored)');
select is(
  (select array_agg(route_ref) from public.subscription_route where subscription_id = 'a5030000-0000-4000-8000-000000000002'),
  array['1234567890123-pb:R%2F2'], 'to its other route');
select is(
  (select array[kind::text, reason::text, route_refs::text]
     from public.follow_notice where subscription_id = 'a5030000-0000-4000-8000-000000000003'),
  array['ended', 'routes_gone', '{1234567890123-pb:R1}'], 'its only route: the follow ends');
select is(
  (select array[reason::text, trip_ref, trip_start_time::text, trip_stop_time::text, coalesce(nearby_stop_ref, 'no stop nearby')]
     from public.follow_notice where subscription_id = 'a5030000-0000-4000-8000-000000000004'),
  array['trip_removed', '1234567890123-pb:T1', '28800', '29400', 'no stop nearby'],
  'a trip that left: with its times, no stop nearby offered');
select is(
  (select array_agg(id::text order by id) from public.subscription where feed_key = '1234567890123-pb'),
  array['a5030000-0000-4000-8000-000000000002'], 'the ended follows are gone');
select is(
  (select array_agg(route_ref) from public.public_route_member where feed_key = '1234567890123-pb'),
  array['1234567890123-pb:R%2F2'], 'and the joined route that left');

select is(
  (select array[ended, narrowed, left_routes] from private.end_ref_follows('1234567890123-pa', jsonb_build_array(
     jsonb_build_object('id', 'a5030000-0000-4000-8000-000000000002', 'reason', 'stop_removed')))),
  array[0, 0, 0], 'a follow of another feed is not touched');
select is(
  (select array[ended, narrowed, left_routes] from private.end_ref_follows('1234567890123-pb', jsonb_build_array(
     jsonb_build_object('id', 'a5030000-0000-4000-8000-000000000002', 'reason', 'route_removed',
       'route_refs', jsonb_build_array('1234567890123-pb:R7'))))),
  array[0, 0, 0], 'nor one without the routes that left');
select throws_ok($$
  select private.end_ref_follows('1234567890123-pb', jsonb_build_array(
    jsonb_build_object('id', 'a5030000-0000-4000-8000-000000000002', 'reason', 'no_access')))
$$, '22023', null, 'only reasons of a timetable change');

-- Not callable by riders.
set local role authenticated;
select throws_ok($$ select private.end_ref_follows('1234567890123-pb', '[]') $$, '42501', null,
  'riders cannot end follows');
select throws_ok($$ select private.sync_public_codes_of_feed('1234567890123-pb', '{}', '{}') $$, '42501', null,
  'nor sync codes');
reset role;

select * from finish();
rollback;
