-- Imported feeds that may only be shown inside our own apps (server#217).
--
-- Feeds of the Public Transportation Open Data Center under its Basic
-- License may be shown in our app, but not handed out in a form others can
-- reuse. So each feed records who gets its timetable in bulk:
--
-- - open: anyone (the public area files), e.g. CC BY and CC0;
-- - restricted: only signed-in app clients (the engine's member area files).
--
-- The gtfs service derives it from the licence in sources.json. The check
-- below makes a mistake there fail: an ODPT feed is open only under a licence
-- listed here, so a new licence is restricted until a migration says otherwise.
-- Feeds of gtfs-data.jp are open data by that repository's terms.

alter table public.gtfs_source
  add column access text not null default 'open' check (access in ('open', 'restricted')),
  add constraint gtfs_source_open_licence check (
    access = 'restricted' or provider <> 'odpt' or coalesce(licence_id, '') in ('CC BY 4.0', 'CC0 1.0'));

comment on column public.gtfs_source.access is
  'Who gets the feed''s timetable in bulk (server#217). open: anyone. restricted: only signed-in app clients, never the public area files or shapes. Written by the gtfs service from the feed''s licence.';
