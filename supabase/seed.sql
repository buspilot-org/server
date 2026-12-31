-- Demo data for local development: one fictional operator in Kobe.
--
-- No real people. Stops are public places (stations, a street), not homes.
-- The school is fictional.
--
-- Demo invite code (published here on purpose, demo only): DEMO-KOBE-2026
--
-- Fixed UUIDs make the demo easy to reference from apps and tests:
--   operator  d0000000-0000-4000-8000-000000000001
--   route     d0000000-0000-4000-8000-000000000101
--   pattern   d0000000-0000-4000-8000-000000000301
--   audience  d0000000-0000-4000-8000-000000000601
--   vehicle   d0000000-0000-4000-8000-000000000701 (fixed device ID 23273424)
--   post      d0000000-0000-4000-8000-000000000901

insert into public.operator (id, slug, name, timezone, languages, default_visibility)
values (
  'd0000000-0000-4000-8000-000000000001',
  'demo-kobe',
  '{"en": "Kitano Demo International School", "ja": "北野デモ国際学校"}',
  'Asia/Tokyo',
  '{ja,en}',
  'invited_eta'
);

insert into public.operator_link (operator_id, label, url, sort_order)
values (
  'd0000000-0000-4000-8000-000000000001',
  '{"en": "School office", "ja": "学校事務室"}',
  'mailto:office@example.org',
  1
);

-- Stops, at the kerb where the bus stops (Japan drives on the left). Kitano-zaka
-- is served twice by the loop (stop_sequence 2 and 5), both times westbound.
insert into public.stop (id, operator_id, gtfs_id, slug, name, location) values
  ('d0000000-0000-4000-8000-000000000201', 'd0000000-0000-4000-8000-000000000001', 'shin-kobe', 'shin-kobe',
   '{"en": "Shin-Kobe Station", "ja": "新神戸駅"}', 'SRID=4326;POINT(135.196690 34.704912)'),
  ('d0000000-0000-4000-8000-000000000202', 'd0000000-0000-4000-8000-000000000001', 'kitano-zaka', 'kitano-zaka',
   '{"en": "Kitano-zaka", "ja": "北野坂"}', 'SRID=4326;POINT(135.190305 34.699262)'),
  ('d0000000-0000-4000-8000-000000000203', 'd0000000-0000-4000-8000-000000000001', 'sannomiya', 'sannomiya',
   '{"en": "Sannomiya", "ja": "三宮"}', 'SRID=4326;POINT(135.193969 34.695250)'),
  ('d0000000-0000-4000-8000-000000000204', 'd0000000-0000-4000-8000-000000000001', 'motomachi', 'motomachi',
   '{"en": "Motomachi", "ja": "元町"}', 'SRID=4326;POINT(135.186605 34.689693)'),
  ('d0000000-0000-4000-8000-000000000205', 'd0000000-0000-4000-8000-000000000001', 'school', 'school',
   '{"en": "School", "ja": "学校"}', 'SRID=4326;POINT(135.188050 34.701758)');

insert into public.route (id, operator_id, gtfs_id, slug, name, short_name, color, text_color)
values (
  'd0000000-0000-4000-8000-000000000101', 'd0000000-0000-4000-8000-000000000001', 'morning-a', 'morning-a',
  '{"en": "Morning route A", "ja": "朝便A"}', 'A', '1E6FD9', 'FFFFFF'
);

-- Shape: along real roads, in the driving direction (from an OSM-based router,
-- © OpenStreetMap contributors, ODbL). On the hosted demo project it is put in
-- place with supabase/scripts/demo-kobe-route.sql: keep both the same.
insert into public.shape (id, operator_id, gtfs_id, geom, source)
values (
  'd0000000-0000-4000-8000-000000000401', 'd0000000-0000-4000-8000-000000000001', 'morning-a-loop',
  'SRID=4326;LINESTRING(
    135.196651 34.704896, 135.196872 34.704536, 135.196999 34.704368, 135.196615 34.704233, 135.195900 34.704023, 135.195740 34.703934,
    135.195617 34.703838, 135.195546 34.703762, 135.195506 34.703685, 135.195162 34.702691, 135.194047 34.699710, 135.194006 34.698445,
    135.193984 34.698296, 135.193849 34.698157, 135.193749 34.698073, 135.192031 34.696894, 135.191885 34.697095, 135.191658 34.697510,
    135.190653 34.699443, 135.190285 34.699294, 135.189755 34.699075, 135.189883 34.698921, 135.189976 34.698684, 135.190146 34.698382,
    135.191028 34.698700, 135.191658 34.697510, 135.191942 34.697008, 135.192487 34.697395, 135.192725 34.697533, 135.193766 34.698236,
    135.194006 34.698445, 135.193984 34.698296, 135.193956 34.697511, 135.193925 34.695250, 135.193923 34.694704, 135.193952 34.694409,
    135.193997 34.694285, 135.194597 34.693207, 135.193536 34.692783, 135.191938 34.691929, 135.189725 34.690598, 135.189043 34.690165,
    135.188922 34.690063, 135.188382 34.689740, 135.187800 34.689450, 135.187068 34.689208, 135.186088 34.688964, 135.185399 34.688724,
    135.184836 34.688470, 135.184625 34.688357, 135.184239 34.688125, 135.183818 34.687831, 135.183758 34.687860, 135.183593 34.688016,
    135.183583 34.688103, 135.184083 34.688441, 135.184284 34.688556, 135.184808 34.688821, 135.186039 34.689366, 135.186628 34.689663,
    135.186757 34.689730, 135.188290 34.690387, 135.188541 34.690520, 135.187985 34.691171, 135.187529 34.691755, 135.187258 34.692065,
    135.186929 34.692495, 135.186718 34.693079, 135.186357 34.693942, 135.190265 34.696055, 135.191149 34.696502, 135.191942 34.697008,
    135.191658 34.697510, 135.191028 34.698700, 135.190653 34.699443, 135.190285 34.699294, 135.189568 34.699000, 135.189389 34.699332,
    135.189374 34.699449, 135.189393 34.699577, 135.189337 34.699729, 135.189281 34.699736, 135.188895 34.700163, 135.188722 34.700485,
    135.188623 34.700604, 135.188691 34.700799, 135.188784 34.700891, 135.188692 34.701074, 135.188687 34.701212, 135.188832 34.701443,
    135.188806 34.701529, 135.188770 34.701556, 135.188445 34.701690, 135.188257 34.701698, 135.188072 34.701789)',
  'drawn'
);

insert into public.trip_pattern (id, operator_id, route_id, shape_id, name, direction)
values (
  'd0000000-0000-4000-8000-000000000301', 'd0000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-000000000101', 'd0000000-0000-4000-8000-000000000401',
  'Morning loop', 0
);

-- dist_along_shape: metres along the line above. ST_LineLocatePoint would put
-- both Kitano-zaka visits at the first one, which is exactly the loop problem.
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset, dist_along_shape)
select 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000301', v.*
from (values
  (1, 'd0000000-0000-4000-8000-000000000201'::uuid,    0,   60,      0),
  (2, 'd0000000-0000-4000-8000-000000000202'::uuid,  300,  330, 1430.4),
  (3, 'd0000000-0000-4000-8000-000000000203'::uuid,  540,  600, 2466.0),
  (4, 'd0000000-0000-4000-8000-000000000204'::uuid,  900,  930, 4235.5),
  (5, 'd0000000-0000-4000-8000-000000000202'::uuid, 1260, 1290, 5815.4),
  (6, 'd0000000-0000-4000-8000-000000000205'::uuid, 1500, 1500, 6279.9)
) as v (stop_sequence, stop_id, arrival_offset, departure_offset, dist_along_shape);

-- School days: Monday–Friday (bits 0–4), school year 2026/27, no national
-- holidays, winter break removed.
insert into public.service_calendar (id, operator_id, gtfs_id, name, weekdays, start_date, end_date, skip_national_holidays)
values (
  'd0000000-0000-4000-8000-000000000501', 'd0000000-0000-4000-8000-000000000001', 'school-days',
  'School days 2026/27', 31, '2026-04-01', '2027-03-31', true
);

insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type, reason)
values (
  'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000501',
  '2026-12-24', '2027-01-07', 'removed', 'Winter break'
);

-- Two trips of the same pattern: 07:30 and 08:10.
insert into public.trip (id, operator_id, gtfs_id, pattern_id, service_calendar_id, start_time, headsign) values
  ('d0000000-0000-4000-8000-000000000801', 'd0000000-0000-4000-8000-000000000001', 'morning-a-0730',
   'd0000000-0000-4000-8000-000000000301', 'd0000000-0000-4000-8000-000000000501', 7 * 3600 + 30 * 60,
   '{"en": "School", "ja": "学校"}'),
  ('d0000000-0000-4000-8000-000000000802', 'd0000000-0000-4000-8000-000000000001', 'morning-a-0810',
   'd0000000-0000-4000-8000-000000000301', 'd0000000-0000-4000-8000-000000000501', 8 * 3600 + 10 * 60,
   '{"en": "School", "ja": "学校"}');

-- No sign-in: a dedicated phone would send with the vehicle's fixed device ID
-- (shifts: 20261130100000_shifts.sql). 23273424 is shorter than 16 characters,
-- so /v1/positions ignores it; give a phone a bpv- + 32 hex ID to send.
insert into public.vehicle (id, operator_id, name, traccar_device_id, capacity, sign_in_required)
values ('d0000000-0000-4000-8000-000000000701', 'd0000000-0000-4000-8000-000000000001', 'Bus 1', '23273424', 29, false);

-- Bus 1 runs both morning trips.
update public.trip set vehicle_id = 'd0000000-0000-4000-8000-000000000701'
 where operator_id = 'd0000000-0000-4000-8000-000000000001';

-- Parents of the morning route: arrival times only (school default).
insert into public.audience (id, operator_id, name)
values (
  'd0000000-0000-4000-8000-000000000601', 'd0000000-0000-4000-8000-000000000001',
  '{"en": "Parents – morning route A", "ja": "朝便A 保護者"}'
);

insert into public.audience_route (operator_id, audience_id, route_id, can_see_map)
values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000601',
        'd0000000-0000-4000-8000-000000000101', false);

insert into public.invite_code (operator_id, audience_id, code_hash, label)
values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000601',
        private.hash_invite_code('DEMO-KOBE-2026'), 'Demo code (published in the repository)');

-- A fixed id: test 38 picks its own posts by the end of their id.
insert into public.post (id, operator_id, title, body, published_at)
values (
  'd0000000-0000-4000-8000-000000000901', 'd0000000-0000-4000-8000-000000000001',
  '{"en": "Welcome to Buspilot", "ja": "Buspilot へようこそ"}',
  '{"en": "This is a demo operator.", "ja": "これはデモ用の事業者です。"}',
  '2026-11-23T00:00:00Z'
);
