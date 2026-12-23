-- Follows sent twice and replaced in one step (server#358):
-- 20270209100000_follow_retry.sql. Fixture as in 49_ref_follows_test.sql:
-- operator A with rows (ka), operator B by ref only (kb), two devices.
begin;
create extension if not exists pgtap with schema extensions;
select plan(26);

insert into public.operator (id, slug, name, source, default_visibility) values
  ('a6900000-0000-4000-8000-00000000000a', 'follow-retry-a', '{"ja": "甲町"}', 'import', 'public'),
  ('a6900000-0000-4000-8000-00000000000b', 'follow-retry-b', '{"ja": "乙町"}', 'import', 'public');
insert into public.gtfs_source (id, organization_id, feed_id, operator_id, feed_key) values
  ('a6900000-0000-4000-8000-0000000000fa', 'followretry', 'a', 'a6900000-0000-4000-8000-00000000000a', '1234567890124-ka'),
  ('a6900000-0000-4000-8000-0000000000fb', 'followretry', 'b', 'a6900000-0000-4000-8000-00000000000b', '1234567890124-kb');
insert into public.route (id, operator_id, gtfs_id, name, visibility) values
  ('a6910000-0000-4000-8000-000000000001', 'a6900000-0000-4000-8000-00000000000a', 'R', '{"ja": "甲線"}', 'public');
insert into public.stop (id, operator_id, gtfs_id, name, location) values
  ('a6920000-0000-4000-8000-000000000001', 'a6900000-0000-4000-8000-00000000000a', 'S', '{"ja": "甲駅"}', 'SRID=4326;POINT(135.2 34.7)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a6930000-0000-4000-8000-000000000001', 'a6900000-0000-4000-8000-00000000000a', 'a6910000-0000-4000-8000-000000000001', 'R');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a6900000-0000-4000-8000-00000000000a', 'a6930000-0000-4000-8000-000000000001', 1, 'a6920000-0000-4000-8000-000000000001', 0, 0);

insert into auth.users (id, is_anonymous) values
  ('f6900000-0000-4000-8000-00000000000a', true),
  ('f6900000-0000-4000-8000-00000000000b', true);
insert into public.device (id) values
  ('f6900000-0000-4000-8000-00000000000a'),
  ('f6900000-0000-4000-8000-00000000000b');

create function pg_temp.as_rider(p_device uuid) returns void language sql as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', p_device, 'role', 'authenticated', 'is_anonymous', true)::text, true);
$$;

set local role authenticated;
select pg_temp.as_rider('f6900000-0000-4000-8000-00000000000a');

-- By row.
select is((select id from public.follow_stop('a6920000-0000-4000-8000-000000000001', p_id => 'c6900000-0000-4000-8000-000000000001')), 'c6900000-0000-4000-8000-000000000001'::uuid, 'the follow has the app''s id');
select is(
  (select array[id::text, trigger_value::text] from public.follow_stop('a6920000-0000-4000-8000-000000000001', p_trigger_value => 9, p_id => 'c6900000-0000-4000-8000-000000000001')),
  array['c6900000-0000-4000-8000-000000000001', '5'], 'sent again: the follow that is there, unchanged');
select is((select count(*) from public.subscription), 1::bigint, 'and no second one');

select is(
  (select id from public.follow_stop('a6920000-0000-4000-8000-000000000001', 'routes', array['a6910000-0000-4000-8000-000000000001'::uuid], p_id => 'c6900000-0000-4000-8000-000000000002', p_replaces => 'c6900000-0000-4000-8000-000000000001')),
  'c6900000-0000-4000-8000-000000000002'::uuid, 'a follow that replaces another');
select is((select array_agg(id) from public.subscription), array['c6900000-0000-4000-8000-000000000002'::uuid], 'only the new one is left');
select lives_ok($$
  select public.follow_stop('a6920000-0000-4000-8000-000000000001', 'routes', array['a6910000-0000-4000-8000-000000000001'::uuid], p_id => 'c6900000-0000-4000-8000-000000000002', p_replaces => 'c6900000-0000-4000-8000-000000000001')
$$, 'the replacement sent again');
select is((select count(*) from public.subscription_route), 1::bigint, 'its routes are there once');

select throws_ok($$
  select public.follow_stop('a6920000-0000-4000-8000-000000000001', 'routes', null, p_id => 'c6900000-0000-4000-8000-000000000003', p_replaces => 'c6900000-0000-4000-8000-000000000002')
$$, '22023', null, 'a replacement that is refused');
select is((select array_agg(id) from public.subscription), array['c6900000-0000-4000-8000-000000000002'::uuid], 'leaves the old follow');

select lives_ok($$ select public.follow_stop('a6920000-0000-4000-8000-000000000001', p_id => 'c6900000-0000-4000-8000-000000000004', p_replaces => 'c6900000-0000-4000-8000-000000000001') $$,
  'the follow to replace is gone already: the new one is made');
select lives_ok($$ select public.follow_stop('a6920000-0000-4000-8000-000000000001', p_id => 'c6900000-0000-4000-8000-000000000004', p_replaces => 'c6900000-0000-4000-8000-000000000004') $$, 'a follow does not replace itself');
select is((select count(*) from public.subscription), 2::bigint, 'it is still there');
select isnt((select id from public.follow_stop('a6920000-0000-4000-8000-000000000001')), null, 'without an id: made by the server, as before');

-- By ref, with the feed's rows and without.
select is((select stop_id from public.follow_stop_ref('1234567890124-ka:S', p_id => 'c6900000-0000-4000-8000-000000000005', p_replaces => 'c6900000-0000-4000-8000-000000000004')),
  'a6920000-0000-4000-8000-000000000001'::uuid, 'by ref, with rows: replaces too');
select is((select count(*) from public.subscription where id in ('c6900000-0000-4000-8000-000000000004', 'c6900000-0000-4000-8000-000000000005')), 1::bigint, 'the old one is gone');
select is((select stop_ref from public.follow_stop_ref('1234567890124-kb:S1', p_id => 'c6900000-0000-4000-8000-000000000006')), '1234567890124-kb:S1', 'by ref, without rows');
select is((select stop_ref from public.follow_stop_ref('1234567890124-kb:S1', p_id => 'c6900000-0000-4000-8000-000000000006')), '1234567890124-kb:S1', 'sent again');
select is((select count(*) from public.subscription where stop_ref = '1234567890124-kb:S1'), 1::bigint, 'there once');
select lives_ok($$
  select public.follow_stop_ref('1234567890124-kb:S2', 'routes', array['1234567890124-kb:R1'], p_id => 'c6900000-0000-4000-8000-000000000007', p_replaces => 'c6900000-0000-4000-8000-000000000006')
$$, 'a replacement by ref');
select is((select array_agg(stop_ref) from public.subscription where stop_ref like '1234567890124-kb:%'), array['1234567890124-kb:S2'], 'only the new one is left');

-- Another device.
select pg_temp.as_rider('f6900000-0000-4000-8000-00000000000b');
select throws_ok($$ select public.follow_stop('a6920000-0000-4000-8000-000000000001', p_id => 'c6900000-0000-4000-8000-000000000002') $$, '23505', 'follow id already in use',
  'an id of another device''s follow is refused');
select throws_ok($$ select public.follow_stop_ref('1234567890124-kb:S2', p_id => 'c6900000-0000-4000-8000-000000000007') $$, '23505', 'follow id already in use',
  'by ref too');
select lives_ok($$ select public.follow_stop('a6920000-0000-4000-8000-000000000001', p_id => 'c6900000-0000-4000-8000-000000000008', p_replaces => 'c6900000-0000-4000-8000-000000000002') $$,
  'naming another device''s follow to replace');
select pg_temp.as_rider('f6900000-0000-4000-8000-00000000000a');
select is((select count(*) from public.subscription where id = 'c6900000-0000-4000-8000-000000000002'), 1::bigint, 'does not touch it');

set local role anon;
select throws_ok($$ select public.follow_stop('a6920000-0000-4000-8000-000000000001', p_id => 'c6900000-0000-4000-8000-000000000009') $$, '42501', null, 'anon cannot follow');
select throws_ok($$ select public.follow_stop_ref('1234567890124-kb:S1', p_id => 'c6900000-0000-4000-8000-000000000009') $$, '42501', null, 'nor by ref');

select * from finish();
rollback;
