-- Timed posts as catalog changes (server#256, follow-up to server#253).
--
-- A post can become visible (`published_at` reached) or disappear
-- (`expires_at` reached) without any write, so no catalog_version trigger
-- fires: the operator's `posts` counter does not move, the topic stream
-- sends nothing and catalog_changes() does not list the post. Until now
-- apps compared those times themselves.
--
-- Now a pg_cron job (`buspilot-catalog-timed-posts`, every minute) finds the
-- published posts of Office operators whose `published_at` or `expires_at`
-- passed since its last run and, for each such operator, raises `posts` once
-- and logs each post as changed, through private.log_catalog_changes (the
-- triggers' own path: same counter upsert in operator order, a log row for
-- every version, so the gap rule of catalog_changes() holds). The counter
-- write notifies the engine (notify_live_change on catalog_version) as a
-- trigger's does. Apps learn about timed posts within about a minute, the
-- same way as about edits: fetch the changed id; a published post comes
-- back, an expired one does not and is dropped ("an id that does not come
-- back is gone for this viewer").
--
-- Which posts: those the post triggers count (published: `published_at`
-- set; drafts never), of operators with source 'office' (imported operators
-- are not counted). A post's expiry is a change only for a published post
-- (the table's check keeps `expires_at` after `published_at`).
--
-- The window: `private.catalog_timed_posts_state` holds the end of the last
-- window processed (`done_until`, the job's now()). A run looks at times in
-- (done_until, now()], at most the last 7 days (the change log's retention:
-- an app away longer reloads anyway; a job stopped for longer misses older
-- passings). Windows follow each other, so a late or skipped run catches up
-- and nothing is processed twice. A post written after its time passed is
-- counted by its own trigger at commit (the app then fetches it and it is
-- already visible, or already gone), so a row committed after a run looked
-- at its window needs nothing from the job.
--
-- No double count: a post whose time passed is skipped when the change log
-- already has a row for it written at or after that time (`changed_at`,
-- the writing transaction's now()): the write that logged it committed
-- after the time passed, so apps fetching for that version already got the
-- post's new state. This covers a post published "now" (inserted, or a
-- draft published, with `published_at` at or before the write): the trigger
-- counted it, the job adds nothing. A post scheduled for later, or one whose
-- time passed and that was then edited (counted), behave as expected. A
-- write whose transaction started before the time and committed after it
-- logs an earlier `changed_at`: the job counts it once more (one extra
-- version, harmless).
--
-- Quiet runs write nothing: a run first checks without a lock whether any
-- Office post's time lies in the window (two range scans of partial
-- indexes). Only then does it lock the state row (`skip locked`: a run by
-- hand holding it is not waited for, the next run retries; pg_cron itself
-- never runs one job twice at once), read it again, process the window and
-- move `done_until`. Waiting for a counter row (an Office save) is limited
-- to 2 seconds; a run that gives up moves nothing and the next one
-- retries. Meanwhile it holds the counter rows of the operators before
-- that one (operator order), so their saves may wait as long. A
-- transaction that raises the counters of several operators out of
-- operator order can deadlock with the job, as with any other such
-- writer; one side is rolled back (the job retries a minute later).
--
-- A run without an Office post in its window leaves `done_until` where it
-- was; the next run looks at the longer window, which holds the same posts
-- as the parts together (a post committed later with a
-- time in the earlier part was counted by its trigger and is skipped by the
-- log rule). So the state row is written only by a run that found a post.
-- pg_cron itself logs every run in cron.job_run_details; this job's rows
-- are deleted after a day by the hourly purge below.
--
-- Cost: a run with nothing due: two index lookups (ranges without Office
-- posts; imported operators have none today), no write of ours (pg_cron's
-- own run row: about 1,440 rows a day, kept one day). A run with due posts:
-- the post rows by index; per post, a scan of the operator's `posts` log
-- rows (index on operator, part, version; the log keeps 7 days, a few
-- hundred rows for a busy operator; no index on row_id, which every logged
-- row of every part would pay for); one counter upsert per operator, one log
-- row per post (about 130 bytes, 7 days), one state row update and one
-- notification to the engine, which reloads its versions (one small row per
-- Office operator) and sends one `operator` event per operator on the topic
-- streams; each app then makes one delta read and one post fetch, as for an
-- edit.
--
-- Locking: the job takes the state row first, then the counter rows in
-- operator order inside private.log_catalog_changes, as the triggers do.
-- Triggers never take the state row, so no new lock cycle.

create table private.catalog_timed_posts_state (
  id smallint primary key default 1 check (id = 1),
  done_until timestamptz not null
);

comment on table private.catalog_timed_posts_state is
  'One row: the end of the last window of post publish and expiry times processed by private.catalog_timed_posts() (server#256).';

alter table private.catalog_timed_posts_state enable row level security;
revoke all on private.catalog_timed_posts_state from public, anon, authenticated, service_role;

-- Times before the migration are not looked at: posts published or expired
-- earlier were handled by the apps' own comparisons.
insert into private.catalog_timed_posts_state (id, done_until) values (1, now());

-- Range scans by time for the job. Partial: drafts (no published_at) never
-- count, and most posts never expire.
create index post_published_at_idx on public.post (published_at) where published_at is not null;
create index post_expires_at_idx on public.post (expires_at) where published_at is not null and expires_at is not null;

create function private.catalog_timed_posts()
returns void
language plpgsql
security definer
set search_path = ''
-- A counter row held by a long Office save: give up, the next run retries
-- the same window (done_until is not moved).
set lock_timeout = '2s'
as $$
declare
  c_max_window constant interval := interval '7 days';
  v_to constant timestamptz := now();
  v_from timestamptz;
  v_ops uuid[];
  v_rows uuid[];
begin
  -- Without a lock first: a run with nothing due writes nothing.
  select greatest(s.done_until, v_to - c_max_window) into v_from
    from private.catalog_timed_posts_state s where s.id = 1;
  if not found then
    raise warning 'catalog_timed_posts: state row missing, nothing done (server#256)';
    return;
  end if;
  if v_from >= v_to then
    return;
  end if;
  -- Posts of imported operators are never counted, so they do not wake the
  -- run either.
  if not exists (select 1 from public.post p
                   join public.operator o on o.id = p.operator_id and o.source = 'office'
                  where p.published_at is not null and p.published_at > v_from and p.published_at <= v_to)
     and not exists (select 1 from public.post p
                       join public.operator o on o.id = p.operator_id and o.source = 'office'
                      where p.published_at is not null and p.expires_at is not null
                        and p.expires_at > v_from and p.expires_at <= v_to) then
    return;
  end if;

  -- Something is in the window: read the state again under its lock (a
  -- run that just finished has moved it). Another run holding the lock (a
  -- run by hand left open) is not waited for: this run ends, the next one
  -- retries the window.
  select greatest(s.done_until, v_to - c_max_window) into v_from
    from private.catalog_timed_posts_state s where s.id = 1
     for update skip locked;
  if not found or v_from >= v_to then
    return;
  end if;

  -- Each post once (published and expired in one window: one change), of
  -- Office operators, unless a counted write at or after its time already
  -- logged it.
  select array_agg(d.operator_id order by d.operator_id, d.id), array_agg(d.id order by d.operator_id, d.id)
    into v_ops, v_rows
    from (
      select distinct on (t.id) t.id, t.operator_id
        from (
          select p.id, p.operator_id, p.published_at as at
            from public.post p
           where p.published_at is not null and p.published_at > v_from and p.published_at <= v_to
          union all
          select p.id, p.operator_id, p.expires_at
            from public.post p
           where p.published_at is not null and p.expires_at is not null
             and p.expires_at > v_from and p.expires_at <= v_to
        ) t
        join public.operator o on o.id = t.operator_id and o.source = 'office'
       where not exists (
         select 1 from public.catalog_change c
          where c.operator_id = t.operator_id and c.part = 'posts' and c.table_name = 'post'
            and c.row_id = t.id and c.changed_at >= t.at)
       order by t.id
    ) d;

  if v_ops is not null then
    perform private.log_catalog_changes('posts', 'post', v_ops, v_rows, false);
  end if;
  update private.catalog_timed_posts_state set done_until = v_to where id = 1;
end;
$$;

comment on function private.catalog_timed_posts() is
  'Every minute (pg_cron): raises catalog_version.posts of each Office operator with a published post whose published_at or expires_at passed since the last run and logs those posts in catalog_change, as the post triggers do for writes (server#256).';

revoke execute on function private.catalog_timed_posts() from public, anon, authenticated;

-- The hourly purge of the change log also deletes this job's run log
-- (pg_cron writes a row per run: 1,440 a day) after a day, only this job's
-- rows. That delete runs in its own block: if it fails (a setup where the
-- owner may not delete from cron.job_run_details, a pg_cron upgrade), the
-- change log is still purged and the failure is a warning.
create or replace function private.purge_catalog_changes()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.catalog_change where changed_at < now() - interval '7 days';
  begin
    delete from cron.job_run_details d
     using cron.job j
     where j.jobname = 'buspilot-catalog-timed-posts' and d.jobid = j.jobid
       and coalesce(d.end_time, d.start_time) < now() - interval '1 day';
  exception when others then
    raise warning 'purge_catalog_changes: run log of buspilot-catalog-timed-posts not purged: % (%)', sqlerrm, sqlstate;
  end;
end;
$$;

comment on function private.purge_catalog_changes() is
  'Deletes catalog_change rows older than 7 days and the run log of buspilot-catalog-timed-posts older than a day (hourly, pg_cron; server#253, server#256).';

revoke execute on function private.purge_catalog_changes() from public, anon, authenticated;

select cron.schedule('buspilot-catalog-timed-posts', '* * * * *', 'select private.catalog_timed_posts()');
