-- Imported GTFS feeds and their versions (server#46): 20261216100000_gtfs_sources.sql.
-- Only the gtfs service (a role that bypasses RLS) uses these tables.
begin;
create extension if not exists pgtap with schema extensions;
select plan(20);

insert into public.gtfs_source (id, organization_id, feed_id, pref_id, organization_name, licence_id) values
  ('a6000000-0000-4000-8000-000000000001', 'akashicity', 'tacobus', 28, '明石市', 'CC BY 4.0');

select throws_ok(
  $$insert into public.gtfs_source (organization_id, feed_id) values ('akashicity', 'tacobus')$$,
  '23505', null, 'one row per provider, organisation and feed');
select throws_ok(
  $$insert into public.gtfs_source (organization_id, feed_id) values ('../x', 'y')$$,
  '23514', null, 'ids are plain path segments');
select throws_ok(
  $$insert into public.gtfs_source (organization_id, feed_id, status) values ('a', 'b', 'excluded')$$,
  '23514', null, 'an excluded feed needs a reason');
select lives_ok(
  $$insert into public.gtfs_source (organization_id, feed_id, status, excluded_reason) values ('chitetsu', 'chitetsubus', 'excluded', 'licence unclear')$$,
  'an excluded feed with its reason');

insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256, applied_at) values
  ('a6000000-0000-4000-8000-000000000001', 'uid-1', 'current', 'active', 'k1', repeat('a', 64), now());
select throws_ok(
  $$insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256, applied_at)
    values ('a6000000-0000-4000-8000-000000000001', 'uid-2', 'current', 'active', 'k2', repeat('b', 64), now())$$,
  '23505', null, 'at most one active version per feed');
select lives_ok(
  $$insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256, starts_on)
    values ('a6000000-0000-4000-8000-000000000001', 'uid-3', 'next', 'staged', 'k3', repeat('c', 64), '2026-12-02')$$,
  'a staged next timetable next to the active one');
select throws_ok(
  $$insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256)
    values ('a6000000-0000-4000-8000-000000000001', 'uid-4', 'next', 'staged', 'k4', repeat('d', 64))$$,
  '23505', null, 'at most one staged version per feed');
select throws_ok(
  $$insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256)
    values ('a6000000-0000-4000-8000-000000000001', 'uid-1', 'current', 'received', 'k1', repeat('a', 64))$$,
  '23505', null, 'a file uid is recorded once per feed');
select throws_ok(
  $$insert into public.gtfs_source_version (source_id, file_uid, rid, status)
    values ('a6000000-0000-4000-8000-000000000001', 'uid-5', 'current', 'received')$$,
  '23514', null, 'a received version has our copy and its hash');
select lives_ok(
  $$insert into public.gtfs_source_version (source_id, file_uid, rid, status, validation)
    values ('a6000000-0000-4000-8000-000000000001', 'uid-6', 'current', 'rejected', '{"guard": [{"code": "not-utf8"}]}')$$,
  'a rejected file needs no copy');
select throws_ok(
  $$insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256)
    values ('a6000000-0000-4000-8000-000000000001', 'uid-7', 'current', 'superseded', 'k7', repeat('e', 64))$$,
  '23514', null, 'an applied version has applied_at');

-- Who gets a feed's timetable in bulk (server#217).
select is((select access from public.gtfs_source where id = 'a6000000-0000-4000-8000-000000000001'), 'open', 'a gtfs-data.jp feed is open');
select throws_ok(
  $$insert into public.gtfs_source (provider, organization_id, feed_id, licence_id) values ('odpt', 'TestBus', 'basic', 'ODPT Basic License')$$,
  '23514', null, 'an ODPT feed under the Basic License can''t be open');
select throws_ok(
  $$insert into public.gtfs_source (provider, organization_id, feed_id) values ('odpt', 'TestBus', 'none')$$,
  '23514', null, 'nor one without a licence');
select lives_ok(
  $$insert into public.gtfs_source (provider, organization_id, feed_id, licence_id, access) values ('odpt', 'TestBus', 'basic', 'ODPT Basic License', 'restricted')$$,
  'restricted, it can be registered');
select lives_ok(
  $$insert into public.gtfs_source (provider, organization_id, feed_id, licence_id) values ('odpt', 'TestBus', 'cc0', 'CC0 1.0')$$,
  'an ODPT feed under CC0 is open');
select throws_ok(
  $$update public.gtfs_source set access = 'members' where feed_id = 'tacobus'$$,
  '23514', null, 'no other access');

-- Riders and staff never read these tables directly.
set local role anon;
select throws_ok($$select count(*) from public.gtfs_source$$, '42501', null, 'anon cannot read gtfs_source');
reset role;
set local role authenticated;
select throws_ok($$select count(*) from public.gtfs_source_version$$, '42501', null, 'signed-in users cannot read gtfs_source_version');
reset role;

delete from public.gtfs_source where id = 'a6000000-0000-4000-8000-000000000001';
select is((select count(*)::int from public.gtfs_source_version where source_id = 'a6000000-0000-4000-8000-000000000001'), 0,
  'versions go with their feed');

select * from finish();
rollback;
