-- GTFS-Realtime, part 1 (server#45): the ids in the stored file.
--
-- The engine writes the realtime feeds from the live timetable, but their ids
-- have to be those of the file consumers have. That can be older: a build
-- comes minutes after an edit, and one with errors leaves the last good file.
-- So the gtfs service saves an index of the ids with each file it stores
-- (gtfs/src/export/build.ts, RealtimeIndex), and clears it when the file goes.
--
-- Files stored before this get their index with the next good build, usually
-- the daily one. While a new file is uploaded the index is still the old
-- file's; after an upload without an answer it is cleared until the next build.

alter table public.gtfs_feed
  add column realtime jsonb check (jsonb_typeof(realtime) = 'object');

comment on column public.gtfs_feed.realtime is
  'The ids in the stored file by row id, for GTFS-Realtime (server#45). Null: no file, or none is known. Not granted to staff.';

-- The engine is told about it too, also when only the index changed.
drop trigger notify_live_update on public.gtfs_feed;
create trigger notify_live_update after update on public.gtfs_feed
  for each row
  when (new.operator_id is not null
        and (old.status, old.problems, old.findings, old.version, old.published_at, old.licence, old.realtime)
            is distinct from (new.status, new.problems, new.findings, new.version, new.published_at, new.licence, new.realtime))
  execute function private.notify_gtfs_feed();
