-- Riders move on to a route's next edition (server#498):
-- 20270317100000_route_editions.sql.
begin;
create extension if not exists pgtap with schema extensions;
select plan(44);

insert into public.operator (id, slug, name, source, default_visibility) values
  ('a9700000-0000-4000-8000-00000000000a', 'editions-a', '{"ja": "甲バス"}', 'import', 'public');
insert into public.gtfs_source (id, organization_id, feed_id, operator_id, feed_key) values
  ('a9700000-0000-4000-8000-0000000000fa', 'editions', 'a', 'a9700000-0000-4000-8000-00000000000a', '1234567890123-ed');
insert into auth.users (id, is_anonymous) values
  ('f9700000-0000-4000-8000-00000000000a', true), ('f9700000-0000-4000-8000-00000000000b', true);
insert into public.device (id) values ('f9700000-0000-4000-8000-00000000000a'), ('f9700000-0000-4000-8000-00000000000b');

insert into public.subscription (id, operator_id, device_id, scope, feed_key, stop_ref, trip_ref) values
  ('a9730000-0000-4000-8000-000000000001', 'a9700000-0000-4000-8000-00000000000a', 'f9700000-0000-4000-8000-00000000000a', 'routes', '1234567890123-ed', '1234567890123-ed:S1', null),
  ('a9730000-0000-4000-8000-000000000002', 'a9700000-0000-4000-8000-00000000000a', 'f9700000-0000-4000-8000-00000000000a', 'trip', '1234567890123-ed', '1234567890123-ed:S1', '1234567890123-ed:T_old');
insert into public.subscription_route (operator_id, subscription_id, route_ref) values
  ('a9700000-0000-4000-8000-00000000000a', 'a9730000-0000-4000-8000-000000000001', '1234567890123-ed:R_old');
insert into public.public_route_member (device_id, operator_id, feed_key, route_ref, joined_at) values
  ('f9700000-0000-4000-8000-00000000000a', 'a9700000-0000-4000-8000-00000000000a', '1234567890123-ed', '1234567890123-ed:R_old', '2026-12-01'),
  ('f9700000-0000-4000-8000-00000000000b', 'a9700000-0000-4000-8000-00000000000a', '1234567890123-ed', '1234567890123-ed:R_old', '2026-12-02'),
  ('f9700000-0000-4000-8000-00000000000b', 'a9700000-0000-4000-8000-00000000000a', '1234567890123-ed', '1234567890123-ed:R_new', '2026-12-03');

-- =============================================================================
-- Follows of chosen routes, and joined routes
-- =============================================================================

create function pg_temp.routes() returns text[] language sql as $$
  select array_agg(split_part(route_ref, ':', 2) order by route_ref) from public.subscription_route
   where subscription_id = 'a9730000-0000-4000-8000-000000000001' $$;
create function pg_temp.joined(p_device text) returns text[] language sql as $$
  select array_agg(split_part(route_ref, ':', 2) order by route_ref) from public.public_route_member
   where device_id = p_device::uuid $$;

select is(
  (select array[moved, joined] from private.move_ref_follows('1234567890123-ed',
     '[{"id": "a9730000-0000-4000-8000-000000000001", "add_routes": ["1234567890123-ed:R_new"], "drop_routes": []}]',
     '[{"route_ref": "1234567890123-ed:R_old", "add_routes": ["1234567890123-ed:R_new"], "drop": false}]')),
  array[1, 1], 'the next edition is added to the follow, and for the device that has not joined it');
select is(pg_temp.routes(), array['R_new', 'R_old'], 'beside the old one');
select is(pg_temp.joined('f9700000-0000-4000-8000-00000000000a'), array['R_new', 'R_old'], 'joined as well');
select is((select joined_at from public.public_route_member where device_id = 'f9700000-0000-4000-8000-00000000000a' and route_ref = '1234567890123-ed:R_new'),
  '2026-12-01'::timestamptz, 'since the same day');
select is(
  (select array[moved, joined] from private.move_ref_follows('1234567890123-ed',
     '[{"id": "a9730000-0000-4000-8000-000000000001", "add_routes": ["1234567890123-ed:R_new"], "drop_routes": []}]',
     '[{"route_ref": "1234567890123-ed:R_old", "add_routes": ["1234567890123-ed:R_new"], "drop": false}]')),
  array[0, 0], 'again: nothing changes');
select is(
  (select array[moved, joined] from private.move_ref_follows('1234567890123-ed',
     '[{"id": "a9730000-0000-4000-8000-000000000001", "add_routes": [], "drop_routes": ["1234567890123-ed:R_old"]}]',
     '[{"route_ref": "1234567890123-ed:R_old", "add_routes": ["1234567890123-ed:R_new"], "drop": true}]')),
  array[1, 0], 'the old edition is over');
select is(pg_temp.routes(), array['R_new'], 'the follow has the new one');
select is(pg_temp.joined('f9700000-0000-4000-8000-00000000000a'), array['R_new'], 'the device too');
select is(pg_temp.joined('f9700000-0000-4000-8000-00000000000b'), array['R_new'], 'and the other device');
select is((select count(*)::int from public.follow_notice where feed_key = '1234567890123-ed'), 0, 'nobody gets a notice');

select is(
  (select moved from private.move_ref_follows('1234567890123-ed',
     '[{"id": "a9730000-0000-4000-8000-000000000001", "add_routes": [], "drop_routes": ["1234567890123-ed:R_new"]}]')),
  0, 'the last route of a follow is never taken off');
select is(
  (select moved from private.move_ref_follows('1234567890123-xx',
     '[{"id": "a9730000-0000-4000-8000-000000000001", "add_routes": ["1234567890123-xx:R"], "drop_routes": []}]')),
  0, 'a follow of another feed is not touched');

-- Many routes at once: 26 off and 26 on stay within the 50 of a follow; and a
-- follow that can't be moved doesn't hold back another.
insert into public.subscription_route (operator_id, subscription_id, route_ref)
select 'a9700000-0000-4000-8000-00000000000a', 'a9730000-0000-4000-8000-000000000001', '1234567890123-ed:M' || n || '_old' from generate_series(1, 49) n;
select is(
  (select moved from private.move_ref_follows('1234567890123-ed', jsonb_build_array(jsonb_build_object(
     'id', 'a9730000-0000-4000-8000-000000000001',
     'add_routes', (select jsonb_agg('1234567890123-ed:M' || n || '_new') from generate_series(1, 26) n),
     'drop_routes', (select jsonb_agg('1234567890123-ed:M' || n || '_old') from generate_series(1, 26) n))))),
  1, 'a full follow moves');
select is(cardinality(pg_temp.routes()), 50, 'and is still full');
select is(
  (select moved from private.move_ref_follows('1234567890123-ed', '[
     {"id": "a9730000-0000-4000-8000-000000000001", "add_routes": ["1234567890123-ed:M1_x", "1234567890123-ed:M2_x"], "drop_routes": ["1234567890123-ed:R_new"]},
     {"id": "a9730000-0000-4000-8000-000000000002", "from_trip": "1234567890123-ed:T_old", "to_trip": "1234567890123-ed:T_mid"}]')),
  1, 'one too many: skipped, and the next follow moves');
select ok(cardinality(pg_temp.routes()) = 50 and 'R_new' = any(pg_temp.routes()), 'the skipped one is as it was');
select is(
  (select failed from private.move_ref_follows('1234567890123-ed', '[
     {"id": "a9730000-0000-4000-8000-000000000001", "add_routes": ["1234567890123-ed:M1_x"], "drop_routes": []}]')),
  1, 'and counted');

-- =============================================================================
-- Follows of one departure
-- =============================================================================

create function pg_temp.trip() returns text language sql as $$
  select split_part(trip_ref, ':', 2) from public.subscription where id = 'a9730000-0000-4000-8000-000000000002' $$;

select is(
  (select moved from private.move_ref_follows('1234567890123-ed',
     '[{"id": "a9730000-0000-4000-8000-000000000002", "from_trip": "1234567890123-ed:T_other", "to_trip": "1234567890123-ed:T_new"}]')),
  0, 'not from another trip than it follows');
select is(
  (select moved from private.move_ref_follows('1234567890123-ed',
     '[{"id": "a9730000-0000-4000-8000-000000000002", "from_trip": "1234567890123-ed:T_mid", "to_trip": "1234567890123-xx:T_new"}]')),
  0, 'nor to one of another feed');
select is(
  (select moved from private.move_ref_follows('1234567890123-ed',
     '[{"id": "a9730000-0000-4000-8000-000000000002", "from_trip": "1234567890123-ed:T_mid", "to_trip": "1234567890123-ed:T_new"}]')),
  1, 'the departure of the next edition');
select is(pg_temp.trip(), 'T_new', 'is followed now');
select throws_ok($$ update public.subscription set trip_ref = '1234567890123-ed:T_x' where id = 'a9730000-0000-4000-8000-000000000002' $$,
  '23514', null, 'otherwise what a follow targets still cannot change');

-- =============================================================================
-- Another follow of the device has the next edition already (server#505), and
-- a joined route that can't be moved (server#506)
-- =============================================================================

insert into public.subscription (id, operator_id, device_id, scope, feed_key, stop_ref, trip_ref) values
  ('a9730000-0000-4000-8000-000000000011', 'a9700000-0000-4000-8000-00000000000a', 'f9700000-0000-4000-8000-00000000000b', 'routes', '1234567890123-ed', '1234567890123-ed:S1', null),
  ('a9730000-0000-4000-8000-000000000012', 'a9700000-0000-4000-8000-00000000000a', 'f9700000-0000-4000-8000-00000000000b', 'routes', '1234567890123-ed', '1234567890123-ed:S1', null),
  ('a9730000-0000-4000-8000-000000000013', 'a9700000-0000-4000-8000-00000000000a', 'f9700000-0000-4000-8000-00000000000b', 'routes', '1234567890123-ed', '1234567890123-ed:S2', null),
  ('a9730000-0000-4000-8000-000000000014', 'a9700000-0000-4000-8000-00000000000a', 'f9700000-0000-4000-8000-00000000000b', 'trip', '1234567890123-ed', '1234567890123-ed:S1', '1234567890123-ed:T_a'),
  ('a9730000-0000-4000-8000-000000000015', 'a9700000-0000-4000-8000-00000000000a', 'f9700000-0000-4000-8000-00000000000b', 'trip', '1234567890123-ed', '1234567890123-ed:S1', '1234567890123-ed:T_b');
insert into public.subscription_route (operator_id, subscription_id, route_ref) values
  ('a9700000-0000-4000-8000-00000000000a', 'a9730000-0000-4000-8000-000000000011', '1234567890123-ed:A1'),
  ('a9700000-0000-4000-8000-00000000000a', 'a9730000-0000-4000-8000-000000000012', '1234567890123-ed:A2'),
  ('a9700000-0000-4000-8000-00000000000a', 'a9730000-0000-4000-8000-000000000013', '1234567890123-ed:A3');
create function pg_temp.follows() returns text[] language sql as $$
  select array_agg(right(id::text, 2) order by id) from public.subscription where device_id = 'f9700000-0000-4000-8000-00000000000b' $$;

select is(
  (select array[moved, failed] from private.move_ref_follows('1234567890123-ed',
     '[{"id": "a9730000-0000-4000-8000-000000000011", "drop_routes": ["1234567890123-ed:A1"], "covered_by": ["1234567890123-ed:A3"]}]')),
  array[0, 1], 'not if no other follow at the same stop has it');
select is(
  (select array[moved, failed] from private.move_ref_follows('1234567890123-ed',
     '[{"id": "a9730000-0000-4000-8000-000000000014", "from_trip": "1234567890123-ed:T_a", "covered_by": ["1234567890123-ed:A2", "1234567890123-ed:T_a"]}]')),
  array[0, 1], 'nor for a follow of another kind, or itself');
select is(
  (select array[moved, failed] from private.move_ref_follows('1234567890123-ed', '[
     {"id": "a9730000-0000-4000-8000-000000000011", "drop_routes": ["1234567890123-ed:A0"], "covered_by": ["1234567890123-ed:A2"]},
     {"id": "a9730000-0000-4000-8000-000000000014", "from_trip": "1234567890123-ed:T_0", "covered_by": ["1234567890123-ed:T_b"]}]')),
  array[0, 2], 'nor if the rider gave it another route or trip meanwhile');
select is(pg_temp.follows(), array['11', '12', '13', '14', '15'], 'all are still there');
select is(
  (select array[moved, failed] from private.move_ref_follows('1234567890123-ed', '[
     {"id": "a9730000-0000-4000-8000-000000000011", "drop_routes": ["1234567890123-ed:A1"], "covered_by": ["1234567890123-ed:A2", "1234567890123-ed:A3"]},
     {"id": "a9730000-0000-4000-8000-000000000014", "from_trip": "1234567890123-ed:T_a", "covered_by": ["1234567890123-ed:T_b"]}]')),
  array[2, 0], 'a follow whose next edition another one has');
select is(pg_temp.follows(), array['12', '13', '15'], 'goes');
select is((select count(*)::int from public.follow_notice where device_id = 'f9700000-0000-4000-8000-00000000000b'), 0, 'without a notice');

insert into public.public_route_member (device_id, operator_id, feed_key, route_ref) values
  ('f9700000-0000-4000-8000-00000000000b', 'a9700000-0000-4000-8000-00000000000a', '1234567890123-ed', '1234567890123-ed:J1'),
  ('f9700000-0000-4000-8000-00000000000b', 'a9700000-0000-4000-8000-00000000000a', '1234567890123-ed', '1234567890123-ed:K1');
select is(
  (select array[moved, joined, failed] from private.move_ref_follows('1234567890123-ed',
     '[{"id": "a9730000-0000-4000-8000-000000000012", "add_routes": ["1234567890123-ed:A4"], "drop_routes": []}]',
     '[{"route_ref": "1234567890123-ed:J1", "add_routes": ["not a ref"], "drop": true},
       {"route_ref": "1234567890123-ed:K1", "add_routes": ["1234567890123-ed:K2"], "drop": true}]')),
  array[1, 1, 1], 'a joined route that can''t be moved holds back neither the follows nor the others');
select ok('J1' = any(pg_temp.joined('f9700000-0000-4000-8000-00000000000b')), 'it is as it was');
select ok('K2' = any(pg_temp.joined('f9700000-0000-4000-8000-00000000000b')) and 'K1' <> all(pg_temp.joined('f9700000-0000-4000-8000-00000000000b')), 'the other one moved');
select is((select count(*)::int from public.subscription_route where subscription_id = 'a9730000-0000-4000-8000-000000000012'), 2, 'the follow too');

-- =============================================================================
-- Codes
-- =============================================================================

select private.sync_public_codes_of_feed('1234567890123-ed', array['1234567890123-ed:R_old'], '{}');
create temp table old_code as select code from public.public_code where ref = '1234567890123-ed:R_old';
select private.sync_public_codes_of_feed('1234567890123-ed', array['1234567890123-ed:R_new'], '{}');
create function pg_temp.opens() returns text language sql as $$
  select split_part(ref, ':', 2) from public.resolve_public_code_ref((select code from old_code)) $$;

select is(pg_temp.opens(), null, 'the code of a route that left opens nothing');
select is(private.forward_route_codes('1234567890123-ed', '[{"from": "1234567890123-ed:R_old", "to": "1234567890123-ed:R_new"}]'), 1,
  'it is led to the next edition');
select is(pg_temp.opens(), 'R_new', 'and opens that');
select private.sync_public_codes_of_feed('1234567890123-ed', array['1234567890123-ed:R_newer'], '{}');
select private.forward_route_codes('1234567890123-ed', '[{"from": "1234567890123-ed:R_new", "to": "1234567890123-ed:R_newer"}]');
select is(pg_temp.opens(), 'R_newer', 'and the one after');
-- R_build was in a build that was never published; the published one still has R_newer.
select private.sync_public_codes_of_feed('1234567890123-ed', array['1234567890123-ed:R_build'], '{}');
select private.forward_route_codes('1234567890123-ed', '[{"from": "1234567890123-ed:R_newer", "to": "1234567890123-ed:R_build"}]');
select private.sync_public_codes_of_feed('1234567890123-ed', array['1234567890123-ed:R_newest'], '{}');
select is(private.forward_route_codes('1234567890123-ed', '[{"from": "1234567890123-ed:R_newer", "to": "1234567890123-ed:R_newest"}]'), 3,
  'also past a build that was never published: the codes of R_old, R_new and R_newer');
select is(pg_temp.opens(), 'R_newest', 'the oldest code opens the newest edition');
-- Led on before its code is marked gone (the sync failed): counts once it is.
select is(private.forward_route_codes('1234567890123-ed', '[{"from": "1234567890123-ed:R_newest", "to": "1234567890123-ed:R_last"}]'), 4,
  'also a code that is not marked gone yet');
select private.sync_public_codes_of_feed('1234567890123-ed', array['1234567890123-ed:R_last'], '{}');
select is((select split_part(r.ref, ':', 2) from public.public_code c, public.resolve_public_code_ref(c.code) r where c.ref = '1234567890123-ed:R_newest'),
  'R_last', 'it opens the next edition as soon as it is');
select private.sync_public_codes_of_feed('1234567890123-ed', array['1234567890123-ed:R_old'], '{}');
select is(pg_temp.opens(), 'R_old', 'a route that is back has its own code again');

-- =============================================================================
-- Not for riders
-- =============================================================================

set local role authenticated;
select throws_ok($$ select private.move_ref_follows('1234567890123-ed', '[]') $$, '42501', null, 'riders cannot move follows');
select throws_ok($$ select private.forward_route_codes('1234567890123-ed', '[]') $$, '42501', null, 'nor codes');
reset role;

select * from finish();
rollback;
