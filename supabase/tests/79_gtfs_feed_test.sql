-- The build results of GTFS publishing (server#44, 20270218100000_gtfs_feed.sql):
-- staff read their own, nobody but the service writes, storage details stay
-- inside. The notifications are tested in gtfs/test/db/publish.test.ts: a
-- notification only leaves with the commit.
begin;
create extension if not exists pgtap with schema extensions;
select plan(15);

insert into auth.users (id, email, is_anonymous) values
  ('fb000000-0000-4000-8000-0000000000a1', 'owner-feed@example.test', false),
  ('fb000000-0000-4000-8000-0000000000a2', 'other-feed@example.test', false);
insert into public.operator (id, slug, name, default_visibility) values
  ('fb000000-0000-4000-8000-000000000001', 'feed-town', '{"ja": "町"}', 'public'),
  ('fb000000-0000-4000-8000-000000000002', 'feed-other', '{"ja": "村"}', 'public');
insert into public.staff_role (operator_id, user_id, role) values
  ('fb000000-0000-4000-8000-000000000001', 'fb000000-0000-4000-8000-0000000000a1', 'owner'),
  ('fb000000-0000-4000-8000-000000000002', 'fb000000-0000-4000-8000-0000000000a2', 'owner');
insert into public.gtfs_feed (feed_code, operator_id, storage_key) values
  ('fbtest1', 'fb000000-0000-4000-8000-000000000001', 'exports/fbtest1/gtfs.zip');

select is((select status from public.gtfs_feed where feed_code = 'fbtest1'), 'pending', 'a new feed waits for its first build');
select throws_ok($$ update public.gtfs_feed set status = 'fine' $$, '23514', null, 'only known states');
select throws_ok($$ update public.gtfs_feed set storage_since = now() $$, '23514', null, 'a claim has both its fields or none');
select throws_ok($$ update public.gtfs_feed set problems = '{}' $$, '23514', null, 'problems are a list');
select throws_ok($$ update public.gtfs_feed set realtime = '[]' $$, '23514', null, 'the realtime index is an object');

set local role authenticated;
set local request.jwt.claims to '{"sub": "fb000000-0000-4000-8000-0000000000a1", "role": "authenticated"}';
select is((select count(*)::int from (select feed_code, status, problems, findings, version from public.gtfs_feed) x), 1, 'staff read their feed');
select throws_ok('select storage_key from public.gtfs_feed', '42501', null, 'but not where it is stored');
select throws_ok('select route_ids from public.gtfs_feed', '42501', null, 'nor its routes');
select throws_ok('select realtime from public.gtfs_feed', '42501', null, 'nor the index for the realtime feeds');
select throws_ok('select storage_claim, storage_since from public.gtfs_feed', '42501', null, 'nor who is changing it');
select throws_ok($$ update public.gtfs_feed set status = 'ok' $$, '42501', null, 'and change nothing');
select throws_ok($$ delete from public.gtfs_feed $$, '42501', null, 'nor delete');
set local request.jwt.claims to '{"sub": "fb000000-0000-4000-8000-0000000000a2", "role": "authenticated"}';
select is((select count(feed_code)::int from public.gtfs_feed), 0, 'other operators see nothing');
reset role;
set local role anon;
select throws_ok('select feed_code from public.gtfs_feed', '42501', null, 'nor does the public');
reset role;

delete from public.operator where id = 'fb000000-0000-4000-8000-000000000001';
select is((select storage_key from public.gtfs_feed where feed_code = 'fbtest1' and operator_id is null), 'exports/fbtest1/gtfs.zip',
  'the row outlives the operator, so the service can remove the file');

select * from finish();
rollback;
