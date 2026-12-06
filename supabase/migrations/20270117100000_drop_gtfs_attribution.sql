-- Drop the view public.gtfs_attribution (server#214).
--
-- It returned no rows: it filtered with private.can_see_operator, which looks
-- for public routes in public.route, and imported routes are no longer there
-- since server#175. Nothing reads it either: the engine takes an imported
-- operator's attribution from its timetable file (server#173) and the rider
-- app from the area files, both written by the gtfs service from
-- gtfs_source, gtfs_source_version and gtfs_provider.

drop view public.gtfs_attribution;
