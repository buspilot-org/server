-- GTFS import, part 3: attribution for riders (server#46).
--
-- Wherever imported timetables are shown, riders see who published them,
-- under which licence and as of when (the publishers' licences, e.g. CC BY,
-- require it, and the data's quality is outside our control), and that the
-- feed list comes from the GTFS data repository (its metadata is CC BY 4.0).
--
-- One row per imported operator with an imported timetable. Runs with the
-- view owner's rights (like stop_location): riders can't read gtfs_source;
-- the view shows only these public columns, never statuses, errors, our
-- storage keys or the publishers' realtime addresses.

create view public.gtfs_attribution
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
  -- "As of": when the publisher last updated the file (else when it was
  -- published, else when we fetched it).
  coalesce(v.last_updated_at, v.published_at, v.fetched_at) as as_of,
  v.starts_on as timetable_starts_on,
  v.ends_on as timetable_ends_on,
  -- Whether the publisher lists live positions (server#47); not whether
  -- Buspilot shows them yet.
  (s.realtime ? 'vehicle_position_url' or s.realtime ? 'trip_update_url') as publisher_has_realtime,
  s.provider,
  '{"ja": "GTFSデータリポジトリ", "en": "GTFS data repository"}'::jsonb as provider_name,
  'https://gtfs-data.jp/'::text as provider_url,
  'CC BY 4.0'::text as provider_licence_id
from public.gtfs_source s
join public.gtfs_source_version v on v.source_id = s.id and v.status = 'active'
where s.operator_id is not null
  and s.status not in ('excluded', 'gone');

comment on view public.gtfs_attribution is
  'Who published an imported operator''s timetable, its licence and "as of" date, and the repository it came from (server#46). Public: shown with imported routes and stops.';

revoke all on public.gtfs_attribution from anon, authenticated;
grant select on public.gtfs_attribution to anon, authenticated;
