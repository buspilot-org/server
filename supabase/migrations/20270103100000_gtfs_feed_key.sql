-- Feed keys of imported feeds (server#171, step 1 of server#159).
--
-- A stable name per feed, `<corporate number>-<feed name>` (the datamodels.jp
-- convention), so the ids of its routes, stops and trips, `<feed key>:<GTFS
-- id>`, don't depend on database rows: rider data will refer to them once
-- imported timetables move to SQLite files (server#159). The gtfs service
-- derives the key from the feed's agency_id (the publisher's corporate
-- number, check digit tested there) or takes it from sources.json.
--
-- Pinned: once set, a key never changes or goes back to null, since riders'
-- follows will point at it. A feed that would get another key keeps its own
-- (the service reports it).

alter table public.gtfs_source
  add column feed_key text check (feed_key ~ '^[0-9]{13}-[a-z0-9._~-]{1,80}$');

create unique index gtfs_source_feed_key_key on public.gtfs_source (feed_key) where feed_key is not null;

comment on column public.gtfs_source.feed_key is
  'Stable feed name <corporate number>-<feed name> (server#171); ids of the feed''s rows are <feed_key>:<GTFS id>. Set once, never changed.';

create function private.gtfs_source_feed_key_pinned()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.feed_key is not null and new.feed_key is distinct from old.feed_key then
    raise exception 'feed key % of % is pinned', old.feed_key, old.organization_id || '/' || old.feed_id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke execute on function private.gtfs_source_feed_key_pinned() from public;

create trigger gtfs_source_feed_key_pinned
  before update of feed_key on public.gtfs_source
  for each row execute function private.gtfs_source_feed_key_pinned();
