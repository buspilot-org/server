-- Timed posts as catalog changes (20270123100000_catalog_timed_posts.sql,
-- server#256): the job raises `posts` and logs a post whose published_at or
-- expires_at passed since its last run, once per operator and run; a run
-- with nothing due writes nothing; a late or skipped run catches up (at
-- most 7 days); drafts, imported operators and posts already counted by a
-- write at or after their time are left out; catalog_changes() lists the
-- post afterwards; the window's edges; a missing state row; the purge
-- keeps the job's run log short, leaves other jobs' runs, and still purges
-- the change log when the run log cannot be purged.
--
-- now() is fixed in this transaction, so the tests move the job's window
-- (`done_until`) and the change log's `changed_at` into the past instead of
-- waiting: pg_temp.saved_earlier() makes a post look saved an hour before
-- its time passed.
--
-- Fixture
--   Made here: two Office operators (…11 with a public route: readable by
--   anyone signed in; …12) and an imported one (…01).
begin;
create extension if not exists pgtap with schema extensions;
select plan(48);

create function pg_temp.cv(p_operator uuid) returns bigint language sql as $$
  select coalesce((select posts from public.catalog_version where operator_id = p_operator), 0)
$$;
create function pg_temp.logged(p_operator uuid, p_version bigint) returns text language sql as $$
  select coalesce(string_agg(table_name || ':' || coalesce(row_id::text, '-') || ':' || deleted, ',' order by row_id), '')
    from public.catalog_change where operator_id = p_operator and part = 'posts' and version = p_version
$$;
create function pg_temp.done_until() returns timestamptz language sql as $$
  select done_until from private.catalog_timed_posts_state
$$;
create function pg_temp.window_from(p_ago interval) returns void language sql as $$
  update private.catalog_timed_posts_state set done_until = now() - p_ago
$$;
create function pg_temp.saved_earlier(p_post uuid) returns void language sql as $$
  update public.catalog_change set changed_at = now() - interval '40 days' where row_id = p_post
$$;
create function pg_temp.post(p_id uuid, p_operator uuid, p_published timestamptz, p_expires timestamptz) returns void language sql as $$
  insert into public.post (id, operator_id, title, body, published_at, expires_at)
  values (p_id, p_operator, '{"en": "Timed"}', '{"en": "x"}', p_published, p_expires)
$$;

insert into auth.users (id) values ('e5800000-0000-4000-8000-0000000000d1');
insert into public.device (id) values ('e5800000-0000-4000-8000-0000000000d1');
insert into public.operator (id, slug, name, source) values
  ('e5800000-0000-4000-8000-000000000001', 'timed-imported', '{"en": "Imported"}', 'import'),
  ('e5800000-0000-4000-8000-000000000011', 'timed-office-1', '{"en": "Office 1"}', 'office'),
  ('e5800000-0000-4000-8000-000000000012', 'timed-office-2', '{"en": "Office 2"}', 'office');
insert into public.route (operator_id, name, slug, visibility) values
  ('e5800000-0000-4000-8000-000000000011', '{"en": "R1"}', 'r', 'public');
-- Hold the job's state row first: a cron run of the local database during
-- this test then skips (skip locked) instead of locking counter rows that
-- the delete below takes too (a deadlock).
select pg_temp.window_from(interval '0');
-- No other post in any window, whatever ran before in this database.
delete from public.post;

-- =============================================================================
-- Table, job, indexes
-- =============================================================================

select has_table('private', 'catalog_timed_posts_state', 'the state table exists');
select is((select count(*)::integer from private.catalog_timed_posts_state), 1, 'it holds one row');
select ok((select relrowsecurity from pg_class where oid = 'private.catalog_timed_posts_state'::regclass), 'row-level security is on');
select ok(
  not has_table_privilege('anon', 'private.catalog_timed_posts_state', 'select')
  and not has_table_privilege('authenticated', 'private.catalog_timed_posts_state', 'select')
  and not has_table_privilege('service_role', 'private.catalog_timed_posts_state', 'update'),
  'the API roles have no privileges on it');
select is((select schedule from cron.job where jobname = 'buspilot-catalog-timed-posts'), '* * * * *', 'the job runs every minute');
select ok(
  not has_function_privilege('anon', 'private.catalog_timed_posts()', 'execute')
  and not has_function_privilege('authenticated', 'private.catalog_timed_posts()', 'execute'),
  'clients cannot run the job');
select has_index('public', 'post', 'post_published_at_idx', 'index on published_at');
select has_index('public', 'post', 'post_expires_at_idx', 'index on expires_at');

-- =============================================================================
-- Nothing due
-- =============================================================================

select pg_temp.post('e5800000-0000-4000-8000-000000000501', 'e5800000-0000-4000-8000-000000000011', now() + interval '1 hour', null);
select pg_temp.post('e5800000-0000-4000-8000-000000000502', 'e5800000-0000-4000-8000-000000000011', now() - interval '8 days', now() + interval '1 day');
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000501');
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000502');
select pg_temp.window_from(interval '10 minutes');
create temp table q as
select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v, (select count(*) from public.catalog_change) as n, pg_temp.done_until() as d;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from q), 'nothing due: no counter raised');
select is((select count(*) from public.catalog_change), (select n from q), '… nothing logged');
select is(pg_temp.done_until(), (select d from q), '… the window is not moved');
select is((select xmax::text from private.catalog_timed_posts_state), '0', '… and the state row is not even locked');

-- =============================================================================
-- A scheduled post becomes visible
-- =============================================================================

select pg_temp.post('e5800000-0000-4000-8000-000000000511', 'e5800000-0000-4000-8000-000000000011', now() - interval '2 minutes', null);
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000511');
create temp table s1 as select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v;
grant select on s1 to authenticated;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from s1) + 1, 'a post whose published_at passed raises posts once');
select is(pg_temp.logged('e5800000-0000-4000-8000-000000000011', pg_temp.cv('e5800000-0000-4000-8000-000000000011')),
  'post:e5800000-0000-4000-8000-000000000511:false', '… and logs it as changed with the new version');
select is(pg_temp.done_until(), now(), '… the window ends at the run''s time');

-- The delta read lists it.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e5800000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(public.catalog_changes('e5800000-0000-4000-8000-000000000011', 'posts', (select v from s1)) -> 'changed',
  jsonb_build_object('post', jsonb_build_array('e5800000-0000-4000-8000-000000000511')), 'catalog_changes lists the post after the job');
reset role;

select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from s1) + 1, 'the next run does not count it again');

-- =============================================================================
-- Expiry
-- =============================================================================

select pg_temp.post('e5800000-0000-4000-8000-000000000521', 'e5800000-0000-4000-8000-000000000011',
  now() - interval '1 day', now() - interval '1 minute');
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000521');
select pg_temp.window_from(interval '5 minutes');
create temp table e1 as select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from e1) + 1, 'a post whose expires_at passed raises posts');
select is(pg_temp.logged('e5800000-0000-4000-8000-000000000011', pg_temp.cv('e5800000-0000-4000-8000-000000000011')),
  'post:e5800000-0000-4000-8000-000000000521:false', '… logged as changed (the app fetches it, it does not come back: dropped)');

-- Published and expired in one window: one row.
select pg_temp.post('e5800000-0000-4000-8000-000000000522', 'e5800000-0000-4000-8000-000000000011',
  now() - interval '3 minutes', now() - interval '1 minute');
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000522');
select pg_temp.window_from(interval '5 minutes');
create temp table e2 as select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from e2) + 1, 'published and expired in one window: one raise');
select is(pg_temp.logged('e5800000-0000-4000-8000-000000000011', pg_temp.cv('e5800000-0000-4000-8000-000000000011')),
  'post:e5800000-0000-4000-8000-000000000522:false', '… one log row');

-- =============================================================================
-- Several posts and operators in one run
-- =============================================================================

select pg_temp.post('e5800000-0000-4000-8000-000000000531', 'e5800000-0000-4000-8000-000000000011', now() - interval '2 minutes', null);
select pg_temp.post('e5800000-0000-4000-8000-000000000532', 'e5800000-0000-4000-8000-000000000011', now() - interval '1 minute', null);
select pg_temp.post('e5800000-0000-4000-8000-000000000533', 'e5800000-0000-4000-8000-000000000012', now() - interval '1 minute', null);
select pg_temp.saved_earlier(id) from unnest(array['e5800000-0000-4000-8000-000000000531', 'e5800000-0000-4000-8000-000000000532',
  'e5800000-0000-4000-8000-000000000533']::uuid[]) id;
select pg_temp.window_from(interval '5 minutes');
create temp table m1 as
select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v1, pg_temp.cv('e5800000-0000-4000-8000-000000000012') as v2;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v1 from m1) + 1, 'two posts of one operator: one raise');
select is(pg_temp.logged('e5800000-0000-4000-8000-000000000011', pg_temp.cv('e5800000-0000-4000-8000-000000000011')),
  'post:e5800000-0000-4000-8000-000000000531:false,post:e5800000-0000-4000-8000-000000000532:false', '… both logged with that version');
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000012'), (select v2 from m1) + 1, 'the other operator raised once too');
select is(pg_temp.logged('e5800000-0000-4000-8000-000000000012', pg_temp.cv('e5800000-0000-4000-8000-000000000012')),
  'post:e5800000-0000-4000-8000-000000000533:false', '… with its own post');

-- =============================================================================
-- Left out
-- =============================================================================

-- A draft whose expiry passes, and a post of an imported operator.
select pg_temp.post('e5800000-0000-4000-8000-000000000541', 'e5800000-0000-4000-8000-000000000011', null, now() - interval '1 minute');
select pg_temp.post('e5800000-0000-4000-8000-000000000542', 'e5800000-0000-4000-8000-000000000001', now() - interval '1 minute', null);
select pg_temp.window_from(interval '5 minutes');
create temp table x1 as
select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v, (select count(*) from public.catalog_change) as n;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from x1), 'a draft never counts');
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000001'), 0::bigint, 'an imported operator is not counted');
select is((select count(*) from public.catalog_change), (select n from x1), '… nothing logged for either');

-- Published "now": the insert counted it, the job adds nothing.
select pg_temp.window_from(interval '5 minutes');
select pg_temp.post('e5800000-0000-4000-8000-000000000551', 'e5800000-0000-4000-8000-000000000011', now() - interval '1 second', null);
create temp table x2 as select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from x2), 'a post inserted already published is not counted again');
select is(pg_temp.done_until(), now(), '… the window moves on all the same');

-- A draft published with a time just passed: the update counted it.
select pg_temp.post('e5800000-0000-4000-8000-000000000552', 'e5800000-0000-4000-8000-000000000011', null, null);
update public.post set published_at = now() - interval '1 minute' where id = 'e5800000-0000-4000-8000-000000000552';
select pg_temp.window_from(interval '5 minutes');
create temp table x3 as select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from x3), 'a draft published for a time already passed is not counted again');

-- Scheduled, its time passed, then edited before the run: the edit counted it.
select pg_temp.post('e5800000-0000-4000-8000-000000000553', 'e5800000-0000-4000-8000-000000000011', now() - interval '2 minutes', null);
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000553');
update public.post set body = '{"en": "edited"}' where id = 'e5800000-0000-4000-8000-000000000553';
select pg_temp.window_from(interval '5 minutes');
create temp table x4 as select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from x4), 'a post edited after its time passed is not counted again');

-- =============================================================================
-- Late and skipped runs
-- =============================================================================

select pg_temp.post('e5800000-0000-4000-8000-000000000561', 'e5800000-0000-4000-8000-000000000011', now() - interval '2 hours', null);
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000561');
select pg_temp.window_from(interval '3 hours');
create temp table l1 as select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from l1) + 1, 'a run hours late catches up');
select is(pg_temp.logged('e5800000-0000-4000-8000-000000000011', pg_temp.cv('e5800000-0000-4000-8000-000000000011')),
  'post:e5800000-0000-4000-8000-000000000561:false', '… with the post');

-- At most 7 days back.
select pg_temp.post('e5800000-0000-4000-8000-000000000562', 'e5800000-0000-4000-8000-000000000011', now() - interval '10 days', null);
select pg_temp.post('e5800000-0000-4000-8000-000000000563', 'e5800000-0000-4000-8000-000000000011', now() - interval '6 days', null);
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000562');
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000563');
select pg_temp.window_from(interval '30 days');
create temp table l2 as select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v;
select private.catalog_timed_posts();
select is(pg_temp.logged('e5800000-0000-4000-8000-000000000011', pg_temp.cv('e5800000-0000-4000-8000-000000000011')),
  'post:e5800000-0000-4000-8000-000000000563:false', 'after a long stop only the last 7 days are looked at');

-- A window in the future (a run by hand that raced ahead): nothing.
update private.catalog_timed_posts_state set done_until = now() + interval '1 minute';
create temp table l3 as select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from l3), 'a window already processed: nothing');
select is(pg_temp.done_until(), now() + interval '1 minute', '… the window is not moved back');

-- =============================================================================
-- The gap rule holds: every version raised by the job is in the log
-- =============================================================================

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e5800000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(public.catalog_changes('e5800000-0000-4000-8000-000000000011', 'posts', (select v from s1)) -> 'reset', 'false'::jsonb,
  'catalog_changes answers without reset across the job''s versions');
select is(jsonb_array_length(public.catalog_changes('e5800000-0000-4000-8000-000000000011', 'posts', (select v from s1)) -> 'changed' -> 'post'), 11,
  '… listing every post the job and the writes counted');
reset role;

-- =============================================================================
-- Window edges, a missing state row
-- =============================================================================

-- (done_until, now()]: a time equal to done_until was the last run's, one
-- equal to now() is this run's.
select pg_temp.post('e5800000-0000-4000-8000-000000000571', 'e5800000-0000-4000-8000-000000000011', now() - interval '2 minutes', null);
select pg_temp.post('e5800000-0000-4000-8000-000000000572', 'e5800000-0000-4000-8000-000000000011', now(), null);
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000571');
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000572');
select pg_temp.window_from(interval '2 minutes');
create temp table b1 as select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v;
select private.catalog_timed_posts();
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from b1) + 1, 'a post at the window''s end raises posts');
select is(pg_temp.logged('e5800000-0000-4000-8000-000000000011', pg_temp.cv('e5800000-0000-4000-8000-000000000011')),
  'post:e5800000-0000-4000-8000-000000000572:false', '… a time equal to done_until is left to the run before');

-- Without its state row the job does nothing (and warns).
delete from private.catalog_timed_posts_state;
select pg_temp.post('e5800000-0000-4000-8000-000000000573', 'e5800000-0000-4000-8000-000000000011', now() - interval '1 minute', null);
select pg_temp.saved_earlier('e5800000-0000-4000-8000-000000000573');
create temp table b2 as select pg_temp.cv('e5800000-0000-4000-8000-000000000011') as v;
select lives_ok('select private.catalog_timed_posts()', 'a missing state row is not an error');
select is(pg_temp.cv('e5800000-0000-4000-8000-000000000011'), (select v from b2), '… and nothing is counted');
insert into private.catalog_timed_posts_state (id, done_until) values (1, now());

-- =============================================================================
-- Purge of the job's run log
-- =============================================================================

insert into cron.job_run_details (jobid, runid, job_pid, database, username, command, status, return_message, start_time, end_time)
select j.jobid, r.runid, 1, 'postgres', 'postgres', 'select private.catalog_timed_posts()', 'succeeded', '1 row', r.at, r.at
  from cron.job j,
       (values (-58001::bigint, now() - interval '2 days'), (-58002::bigint, now() - interval '1 hour')) r(runid, at)
 where j.jobname = 'buspilot-catalog-timed-posts';
-- Another job's old run: kept.
insert into cron.job_run_details (jobid, runid, job_pid, database, username, command, status, return_message, start_time, end_time)
select j.jobid, -58003, 1, 'postgres', 'postgres', j.command, 'succeeded', '1 row', now() - interval '2 days', now() - interval '2 days'
  from cron.job j where j.jobname = 'buspilot-purge-positions';
select private.purge_catalog_changes();
select is((select array_agg(runid order by runid) from cron.job_run_details where runid in (-58001, -58002)), array[-58002::bigint],
  'the hourly purge deletes the job''s run log after a day');
select is((select count(*)::integer from cron.job_run_details where runid = -58003), 1, '… and not other jobs'' runs');

-- When the run log cannot be purged (here: an owner without access to the
-- cron schema), the change log is purged all the same.
create role t58_purger nologin;
grant t58_purger to postgres;
grant usage, create on schema private to t58_purger;
grant usage on schema public to t58_purger;
grant select, delete on public.catalog_change to t58_purger;
create policy t58_purger_all on public.catalog_change for all to t58_purger using (true);
alter function private.purge_catalog_changes() owner to t58_purger;
insert into public.catalog_change (operator_id, version, changed_at, part, table_name)
values ('e5800000-0000-4000-8000-000000000011', 1, now() - interval '8 days', 'posts', 'post');
select lives_ok('select private.purge_catalog_changes()', 'a failing run-log purge is only a warning');
select is((select count(*)::integer from public.catalog_change where changed_at < now() - interval '7 days'), 0,
  '… the change log is purged all the same');
select is((select schedule from cron.job where jobname = 'buspilot-purge-catalog-changes'), '37 * * * *', 'the purge still runs hourly');

select * from finish();
rollback;
