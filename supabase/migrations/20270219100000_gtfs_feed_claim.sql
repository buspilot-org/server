-- GTFS publishing, part 3 (server#44): ready for a public address.
--
-- 1. Uploads and deletions of a stored file claim its row first, so that a
--    late one can't bring back a file that was removed (gtfs/src/export/publish.ts).
-- 2. A new build result is announced on buspilot_live as gtfs_feed:<operator>,
--    for Office's staff stream (counter `feed`).

alter table public.gtfs_feed
  add column storage_claim uuid,
  add column storage_since timestamptz,
  add constraint gtfs_feed_storage_claim_since check ((storage_claim is null) = (storage_since is null));

comment on column public.gtfs_feed.storage_claim is
  'Who is changing the stored file, or was and got no answer. Null: the file is the one described here.';
comment on column public.gtfs_feed.storage_since is
  'When the last upload or unanswered deletion under the claim started. Settled two minutes later.';

create function private.notify_gtfs_feed()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_live', 'gtfs_feed:' || coalesce(new.operator_id, old.operator_id)::text);
  return null;
end;
$$;

revoke execute on function private.notify_gtfs_feed() from public;

-- What staff can read, except the time of the last check alone (once a day).
create trigger notify_live_insert after insert on public.gtfs_feed
  for each row when (new.operator_id is not null) execute function private.notify_gtfs_feed();
create trigger notify_live_delete after delete on public.gtfs_feed
  for each row when (old.operator_id is not null) execute function private.notify_gtfs_feed();
create trigger notify_live_update after update on public.gtfs_feed
  for each row
  when (new.operator_id is not null
        and (old.status, old.problems, old.findings, old.version, old.published_at, old.licence)
            is distinct from (new.status, new.problems, new.findings, new.version, new.published_at, new.licence))
  execute function private.notify_gtfs_feed();
