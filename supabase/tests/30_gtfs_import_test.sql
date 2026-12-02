-- Imported operators and the fields the import needs (server#46): 20261216110000_gtfs_import.sql.
-- Uses the demo operator from seed.sql (route 101, stop 201, pattern 301).
begin;
create extension if not exists pgtap with schema extensions;
select plan(9);

select is((select source from public.operator where id = 'd0000000-0000-4000-8000-000000000001'), 'office',
  'existing operators are office operators');
select is((select route_type from public.route where id = 'd0000000-0000-4000-8000-000000000101'), 3::smallint,
  'existing routes are buses');

insert into public.operator (id, slug, name, source, default_visibility) values
  ('a7000000-0000-4000-8000-000000000001', 'gtfs-test-feed', '{"ja": "テスト町"}', 'import', 'public');
insert into auth.users (id) values ('a7000000-0000-4000-8000-0000000000aa');

select throws_ok(
  $$insert into public.staff_role (operator_id, user_id, role) values ('a7000000-0000-4000-8000-000000000001', 'a7000000-0000-4000-8000-0000000000aa', 'owner')$$,
  '23514', 'an imported operator has no staff', 'nobody becomes staff of an imported operator');
select lives_ok(
  $$insert into public.staff_role (operator_id, user_id, role) values ('d0000000-0000-4000-8000-000000000001', 'a7000000-0000-4000-8000-0000000000aa', 'editor')$$,
  'office operators get staff as before');
select throws_ok(
  $$update public.staff_role set operator_id = 'a7000000-0000-4000-8000-000000000001' where user_id = 'a7000000-0000-4000-8000-0000000000aa'$$,
  '23514', null, 'nor by moving a role');
select throws_ok(
  $$update public.operator set source = 'elsewhere' where id = 'a7000000-0000-4000-8000-000000000001'$$,
  '23514', null, 'source is office or import');

select throws_ok(
  $$update public.trip_pattern set import_key = 'not a hash' where id = 'd0000000-0000-4000-8000-000000000301'$$,
  '23514', null, 'import_key is a hash');

select ok(has_column_privilege('anon', 'public.stop', 'platform_code', 'select'),
  'platform_code is readable like the other public stop columns (rows still follow RLS)');

select throws_ok(
  $$update public.route set route_type = 2000 where id = 'd0000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'route_type is a GTFS route type');

select * from finish();
rollback;
