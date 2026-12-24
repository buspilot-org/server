-- "Publish now" with the database's time (20270124100000_publish_post_now.sql,
-- server#261): editors of the post's operator publish a draft or a
-- scheduled post at now(); an already published post is returned unchanged;
-- drivers, editors of another operator, anon and unknown posts get nothing;
-- the catalog counts the publish once (and the timed-post job not again);
-- the engine takes the post for its push like a post inserted published.
--
-- now() is fixed in this transaction, so "the database's time" is now().
--
-- Fixture
--   Demo operator (d0…01, seed). Made here: an owner, an editor and a driver
--   of it; another operator (…11) and its editor.
begin;
create extension if not exists pgtap with schema extensions;
select plan(32);

create function pg_temp.cv(p_operator uuid) returns bigint language sql as $$
  select coalesce((select posts from public.catalog_version where operator_id = p_operator), 0)
$$;
create function pg_temp.post(p_id uuid, p_published timestamptz, p_expires timestamptz default null, p_push boolean default false)
returns void language sql as $$
  insert into public.post (id, operator_id, title, body, published_at, expires_at, send_push)
  values (p_id, 'd0000000-0000-4000-8000-000000000001', '{"en": "Now"}', '{"en": "x"}', p_published, p_expires, p_push)
$$;
create function pg_temp.as_user(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.published(p_id uuid) returns timestamptz language sql as $$
  select published_at from public.post where id = p_id
$$;

-- Hold the timed-post job's state row first: a cron run of the local
-- database during this test then skips instead of counting our posts.
update private.catalog_timed_posts_state set done_until = now();

insert into auth.users (id) values
  ('e5900000-0000-4000-8000-0000000000e1'),
  ('e5900000-0000-4000-8000-0000000000e2'),
  ('e5900000-0000-4000-8000-0000000000e3'),
  ('e5900000-0000-4000-8000-0000000000e4');
insert into public.operator (id, slug, name) values
  ('e5900000-0000-4000-8000-000000000011', 'publish-other', '{"en": "Other"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e5900000-0000-4000-8000-0000000000e1', 'editor'),
  ('d0000000-0000-4000-8000-000000000001', 'e5900000-0000-4000-8000-0000000000e2', 'driver'),
  ('e5900000-0000-4000-8000-000000000011', 'e5900000-0000-4000-8000-0000000000e3', 'editor'),
  ('d0000000-0000-4000-8000-000000000001', 'e5900000-0000-4000-8000-0000000000e4', 'owner');

-- Drafts, a scheduled post, a published one, and one whose expiry passed.
select pg_temp.post('e5900000-0000-4000-8000-000000000101', null);
select pg_temp.post('e5900000-0000-4000-8000-000000000102', now() + interval '2 hours', now() + interval '1 day');
select pg_temp.post('e5900000-0000-4000-8000-000000000103', now() - interval '1 hour');
select pg_temp.post('e5900000-0000-4000-8000-000000000104', null, now() - interval '1 minute');
select pg_temp.post('e5900000-0000-4000-8000-000000000105', null);
select pg_temp.post('e5900000-0000-4000-8000-000000000106', null, null, true);
select pg_temp.post('e5900000-0000-4000-8000-000000000107', now(), null, true);
select pg_temp.post('e5900000-0000-4000-8000-000000000108', null);
create temp table cv0 as select pg_temp.cv('d0000000-0000-4000-8000-000000000001') as n;

-- =============================================================================
-- The function
-- =============================================================================

select has_function('public', 'publish_post_now', array['uuid'], 'publish_post_now(uuid) exists');
select ok(
  not (select prosecdef from pg_proc where oid = 'public.publish_post_now(uuid)'::regprocedure),
  'it runs with the caller''s rights (security invoker)');
select ok(
  (select proconfig @> array['search_path=""'] from pg_proc where oid = 'public.publish_post_now(uuid)'::regprocedure),
  'its search_path is empty');
select ok(not has_function_privilege('anon', 'public.publish_post_now(uuid)', 'execute'), 'anon may not run it');
select ok(has_function_privilege('authenticated', 'public.publish_post_now(uuid)', 'execute'), 'signed-in users may run it');

-- =============================================================================
-- Others cannot publish
-- =============================================================================

set local role authenticated;
select pg_temp.as_user('e5900000-0000-4000-8000-0000000000e2');
select throws_ok(
  $$ select public.publish_post_now('e5900000-0000-4000-8000-000000000101') $$,
  'P0002', 'post not found', 'a driver of the operator cannot publish');
select pg_temp.as_user('e5900000-0000-4000-8000-0000000000e3');
select throws_ok(
  $$ select public.publish_post_now('e5900000-0000-4000-8000-000000000101') $$,
  'P0002', 'post not found', 'an editor of another operator cannot publish');
select throws_ok(
  $$ select public.publish_post_now('e5900000-0000-4000-8000-000000000103') $$,
  'P0002', 'post not found', '… not even get back a post that is published');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);
select throws_ok(
  $$ select public.publish_post_now('e5900000-0000-4000-8000-000000000101') $$,
  '42501', null, 'anon cannot run it');
reset role;
select is(pg_temp.published('e5900000-0000-4000-8000-000000000101'), null, '… the draft is still a draft');
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001'), (select n from cv0), '… and nothing was counted');

-- =============================================================================
-- Editors publish at the database's time
-- =============================================================================

set local role authenticated;
select pg_temp.as_user('e5900000-0000-4000-8000-0000000000e1');
select throws_ok(
  $$ select public.publish_post_now('e5900000-0000-4000-8000-0000000009ff') $$,
  'P0002', 'post not found', 'an unknown post: not found, as a forbidden one');

create temp table r1 as select * from public.publish_post_now('e5900000-0000-4000-8000-000000000101');
create temp table r2 as select * from public.publish_post_now('e5900000-0000-4000-8000-000000000102');
create temp table r3 as select * from public.publish_post_now('e5900000-0000-4000-8000-000000000103');
select throws_ok(
  $$ select public.publish_post_now('e5900000-0000-4000-8000-000000000104') $$,
  '23514', null, 'a draft whose expiry has passed cannot be published (table check)');
reset role;

select is((select published_at from r1), now(), 'an editor publishes a draft at the database''s now()');
select is((select id from r1), 'e5900000-0000-4000-8000-000000000101'::uuid, '… and gets the post back');
select is((select title from r1), '{"en": "Now"}'::jsonb, '… with its other columns as saved');
select is(pg_temp.published('e5900000-0000-4000-8000-000000000101'), now(), '… stored');
select is((select published_at from r2), now(), 'a post scheduled for later is published now');
select is((select expires_at from r2), now() + interval '1 day', '… its expiry is kept');
select is((select published_at from r3), now() - interval '1 hour', 'a published post is returned unchanged');
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001'), (select n from cv0) + 2,
  'the counter rose once for each post published (none for the one already published)');
select is(pg_temp.published('e5900000-0000-4000-8000-000000000104'), null, 'the expired draft stays a draft');

set local role authenticated;
select pg_temp.as_user('e5900000-0000-4000-8000-0000000000e4');
create temp table r4 as select * from public.publish_post_now('e5900000-0000-4000-8000-000000000108');
reset role;
select is((select published_at from r4), now(), 'an owner publishes a draft too');

-- =============================================================================
-- Counted like a post inserted published
-- =============================================================================

select is(
  (select count(*)::integer from public.catalog_change where row_id = 'e5900000-0000-4000-8000-000000000101'),
  1, 'the change log has one row for the published draft');
select is(
  (select changed_at from public.catalog_change where row_id = 'e5900000-0000-4000-8000-000000000101'),
  now(), '… at its published_at');
select is(
  (select count(*)::integer from public.catalog_change where row_id = 'e5900000-0000-4000-8000-000000000105'),
  0, 'a draft not published has none');

-- The timed-post job over the last 10 minutes: the posts published here
-- were counted by their write at their time, so it counts nothing.
create temp table cv1 as select pg_temp.cv('d0000000-0000-4000-8000-000000000001') as n;
update private.catalog_timed_posts_state set done_until = now() - interval '10 minutes';
select private.catalog_timed_posts();
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001'), (select n from cv1), 'the timed-post job does not count them again');
select is(
  (select count(*)::integer from public.catalog_change where row_id = 'e5900000-0000-4000-8000-000000000101'),
  1, '… nor log them again');

-- =============================================================================
-- Push: taken like a post inserted published
-- =============================================================================

set local role authenticated;
select pg_temp.as_user('e5900000-0000-4000-8000-0000000000e1');
select is(
  (select published_at from public.publish_post_now('e5900000-0000-4000-8000-000000000106')), now(),
  'a draft with send_push is published now');
reset role;
create temp table claimed as select * from private.claim_post_pushes();
select ok(
  exists (select 1 from claimed where post_id = 'e5900000-0000-4000-8000-000000000106'),
  'the engine takes it for its push');
select ok(
  exists (select 1 from claimed where post_id = 'e5900000-0000-4000-8000-000000000107'),
  '… as a post inserted published with send_push');
select is(
  (select count(*)::integer from public.post_push where post_id = 'e5900000-0000-4000-8000-000000000106'),
  1, '… once');

select * from finish();
rollback;
