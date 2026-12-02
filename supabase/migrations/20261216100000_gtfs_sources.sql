-- GTFS import, part 1: where imported feeds come from (server#46).
--
-- Design: internal/concept/gtfs.md §2 and gtfs-design.md. The gtfs service
-- (gtfs/ in this repository) reads open GTFS-JP feeds from the GTFS data
-- repository (gtfs-data.jp), keeps its own copy of every file it fetched in
-- an S3-compatible bucket, validates it, and (part 2) maps it into the
-- schedule tables of one read-only operator per feed.
--
-- - gtfs_source: one row per feed (provider + organisation + feed id).
-- - gtfs_source_version: one row per file of that feed we fetched. The
--   repository serves each feed at two fixed addresses, `current` and `next`;
--   `next` is the coming timetable when the publisher uploaded one ahead of
--   time. A version is received (copy stored, validated), rejected (failed
--   the guards, or later the import policy), duplicate (same content as an
--   earlier file under a new uid), staged (a next timetable waiting for its
--   start date), active (in the schedule tables), superseded or withdrawn.
--
-- Only the gtfs service (service role) reads or writes these tables. The
-- attribution that riders see (publisher, licence, "as of") gets its own view
-- in part 3.

create type public.gtfs_source_status as enum (
  'new',       -- registered, nothing imported yet
  'ok',        -- the last check worked
  'failed',    -- the last fetch or validation failed; the last good version stays
  'held',      -- a refresh would delete too much; waits for a person
  'gone',      -- no longer listed by the provider
  'excluded'   -- left out on purpose (excluded_reason)
);

create type public.gtfs_version_status as enum (
  'received',    -- copy stored and validated, not applied yet
  'rejected',    -- failed the guards (or, from part 2, the import policy): never applied
  'duplicate',   -- same content as another version of the feed under a new uid: ignored
  'staged',      -- next timetable, applied on starts_on
  'active',      -- the version in the schedule tables
  'superseded',  -- was active, replaced by a newer one
  'withdrawn'    -- staged or received, then removed by the provider before use
);

create table public.gtfs_source (
  id uuid primary key default gen_random_uuid(),
  provider text not null default 'gtfs-data.jp' check (provider in ('gtfs-data.jp')),
  organization_id text not null check (organization_id ~ '^[A-Za-z0-9_.-]{1,100}$'),
  feed_id text not null check (feed_id ~ '^[A-Za-z0-9_.-]{1,100}$'),
  -- JIS prefecture code (1–47) the provider files the feed under.
  pref_id smallint check (pref_id between 1 and 47),
  -- The read-only operator the feed is imported into (set by the first import).
  operator_id uuid references public.operator (id) on delete set null,
  -- As the provider lists them (shown for attribution in part 3).
  organization_name text,
  organization_url text,
  feed_name text,
  feed_page_url text,
  licence_id text,
  licence_url text,
  -- GTFS-RT addresses the provider lists (server#47): vehicle_position_url,
  -- trip_update_url, alert_url, update_interval. Empty object: none.
  realtime jsonb not null default '{}' check (jsonb_typeof(realtime) = 'object'),
  status public.gtfs_source_status not null default 'new',
  -- Set when the feed is left out on purpose (e.g. its licence is unclear).
  excluded_reason text,
  last_checked_at timestamptz,
  -- First failure of the current run of failures; null while it works.
  failed_since timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider, organization_id, feed_id),
  check ((status = 'excluded') = (excluded_reason is not null))
);

create index gtfs_source_operator_id_idx on public.gtfs_source (operator_id) where operator_id is not null;

create trigger gtfs_source_set_updated_at
  before update on public.gtfs_source
  for each row execute function private.set_updated_at();

comment on table public.gtfs_source is
  'An imported GTFS feed (server#46): provider, organisation and feed id, the operator it is imported into, licence and attribution as listed, GTFS-RT addresses, status. Written by the gtfs service only.';

create table public.gtfs_source_version (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references public.gtfs_source (id) on delete cascade,
  -- The provider's id of the file (gtfs-data.jp file uid).
  file_uid text not null check (file_uid ~ '^[A-Za-z0-9-]{1,64}$'),
  -- Which address served it first: current or next.
  rid text not null check (rid in ('current', 'next')),
  status public.gtfs_version_status not null,
  -- Our copy (storage key in the bucket), its size and hash.
  storage_key text,
  size_bytes bigint check (size_bytes >= 0),
  sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
  -- From the file: feed_info.feed_version, and the period it covers
  -- (feed_info start/end, else the calendars).
  feed_version text,
  starts_on date,
  ends_on date,
  -- From the provider: when the file was published and last updated
  -- (shown to riders as "as of").
  published_at timestamptz,
  last_updated_at timestamptz,
  -- Guard and validator results: { "guard": [findings], "tools": [results per
  -- validator], "notes": [...] } (gtfs/src/check.ts, validate.ts).
  validation jsonb not null default '{}' check (jsonb_typeof(validation) = 'object'),
  fetched_at timestamptz not null default now(),
  applied_at timestamptz,
  created_at timestamptz not null default now(),
  unique (source_id, file_uid),
  check (status in ('rejected', 'duplicate') or (storage_key is not null and sha256 is not null)),
  check ((status in ('active', 'superseded')) = (applied_at is not null))
);

-- At most one active and one staged version per feed.
create unique index gtfs_source_version_active_idx on public.gtfs_source_version (source_id)
  where status = 'active';
create unique index gtfs_source_version_staged_idx on public.gtfs_source_version (source_id)
  where status = 'staged';

comment on table public.gtfs_source_version is
  'A file of an imported feed that the gtfs service fetched (current or next timetable): our copy, hash, period, validation result, and whether it is staged, active or superseded.';

-- Service role only (the gtfs service). Riders get attribution through a view (part 3).
alter table public.gtfs_source enable row level security;
alter table public.gtfs_source_version enable row level security;
revoke all on public.gtfs_source, public.gtfs_source_version from anon, authenticated;
