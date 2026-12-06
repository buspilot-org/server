-- GTFS import: a second source, the Public Transportation Open Data Center
-- (ODPT, server#161).
--
-- - gtfs_provider: the sources we import from, with their own credit (name,
--   address, the licence of their catalogue data if any). The attribution
--   view and the gtfs service read it, instead of a fixed gtfs-data.jp credit.
-- - gtfs_source.provider now refers to it (was a check for 'gtfs-data.jp').
-- - gtfs_attribution also gives when we fetched the file (obtained_at): the
--   ODPT developer guideline asks apps to show when the data was obtained.

create table public.gtfs_provider (
  id text primary key,
  name jsonb not null,
  url text not null,
  -- The licence of the provider's own catalogue data (null: none stated).
  licence_id text
);

comment on table public.gtfs_provider is
  'Where imported GTFS feeds come from (server#161), with the credit riders see next to each feed''s own attribution. Written by migrations only.';

insert into public.gtfs_provider (id, name, url, licence_id) values
  ('gtfs-data.jp', '{"ja": "GTFSデータリポジトリ", "en": "GTFS data repository"}', 'https://gtfs-data.jp/', 'CC BY 4.0'),
  ('odpt', '{"ja": "公共交通オープンデータセンター", "en": "Public Transportation Open Data Center"}', 'https://www.odpt.org/', null);

alter table public.gtfs_provider enable row level security;
revoke all on public.gtfs_provider from anon, authenticated;

alter table public.gtfs_source drop constraint gtfs_source_provider_check;
alter table public.gtfs_source
  add constraint gtfs_source_provider_fkey foreign key (provider) references public.gtfs_provider (id);

create or replace view public.gtfs_attribution
with (security_barrier = true)
as
select
  s.operator_id,
  s.organization_name as publisher_name,
  s.organization_url as publisher_url,
  s.feed_name,
  s.feed_page_url,
  s.licence_id,
  s.licence_url,
  coalesce(v.last_updated_at, v.published_at, v.fetched_at) as as_of,
  v.starts_on as timetable_starts_on,
  v.ends_on as timetable_ends_on,
  (s.realtime ? 'vehicle_position_url' or s.realtime ? 'trip_update_url') as publisher_has_realtime,
  s.provider,
  p.name as provider_name,
  p.url as provider_url,
  p.licence_id as provider_licence_id,
  -- When we fetched the file in use (server#161).
  v.fetched_at as obtained_at
from public.gtfs_source s
join public.gtfs_provider p on p.id = s.provider
join public.operator o on o.id = s.operator_id and o.source = 'import'
join public.gtfs_source_version v on v.source_id = s.id and v.status = 'active'
where s.status not in ('excluded', 'gone')
  and private.can_see_operator(s.operator_id);

comment on view public.gtfs_attribution is
  'Who published an imported operator''s timetable, its licence, "as of" and obtained dates, and the source it came from (server#46, server#161). Public: shown with imported routes and stops.';
