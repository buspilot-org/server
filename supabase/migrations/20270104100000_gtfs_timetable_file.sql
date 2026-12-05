-- Timetable files of imported feeds (server#172, step 2 of server#159).
--
-- The gtfs service writes each applied version's timetable into a SQLite
-- file in the bucket (gtfs/src/timetables.ts) and merges the files of all
-- active versions into one. This column records the version's file, so a
-- run builds only what is missing: {key, sha256, bytes, schema, check,
-- builtAt}.
-- Null until built; built again when the schema version changes.
--
-- Postgres keeps only this state; the timetable itself is in the file.

alter table public.gtfs_source_version
  add column timetable_file jsonb check (timetable_file is null or jsonb_typeof(timetable_file) = 'object');

comment on column public.gtfs_source_version.timetable_file is
  'The version''s timetable as a SQLite file in the bucket (server#172): {key, sha256, bytes, schema, check, builtAt}. Null until the gtfs service built it.';
