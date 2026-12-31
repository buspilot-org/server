-- Puts the demo school's Morning loop in Kobe on real roads (#552), on a
-- database that was seeded with the old line: straight pieces from stop to
-- stop. A new local stack does not need it, seed.sql has the new line.
--
-- Run it on the local stack or on the hosted demo project only; it refuses to
-- run where the demo operator (demo-kobe) is missing.
--   local:  psql "postgresql://postgres:postgres@127.0.0.1:55322/postgres" \
--             -v ON_ERROR_STOP=1 -f supabase/scripts/demo-kobe-route.sql
--   hosted: npx supabase db query --remote -f supabase/scripts/demo-kobe-route.sql
--           (the demo project linked; a write to the hosted project, so only
--           with the maintainer's OK)
--
-- It changes the line, the places of the five stops and the stops' distances
-- along the line, for every pattern on this line (the Morning loop and, after
-- play-review-account.sql, "App review loop"). Names, times, trips, follows
-- and codes stay. Trips that have already run keep their recorded track; the
-- map shows them on the new line.
--
-- One statement (a DO block): it writes all or nothing. Safe to run again: a
-- second run changes nothing. It stops, without writing, while a trip with one
-- of these stops runs, and where the line, a stop or a stop list was changed in
-- Office. Run it when no trip is about to start.
--
-- `db query` does not show notices. To see the result (95 points, and the
-- distances 0, 1430.4, 2466, 4235.5, 5815.4, 6279.9 for each pattern):
--   npx supabase db query --remote --read-only "select p.name,
--     extensions.st_npoints(s.geom::extensions.geometry) as points,
--     array_agg(ps.dist_along_shape order by ps.stop_sequence) as distances
--     from public.shape s join public.trip_pattern p on p.shape_id = s.id
--     join public.pattern_stop ps on ps.pattern_id = p.id
--    where s.id = 'd0000000-0000-4000-8000-000000000401' group by p.id, s.id"
--
-- Line from an OSM-based router, © OpenStreetMap contributors (ODbL). The same
-- line, places and distances are in seed.sql: keep both the same.

do $$
declare
  c_operator constant uuid := 'd0000000-0000-4000-8000-000000000001';
  c_shape constant uuid := 'd0000000-0000-4000-8000-000000000401';
  c_old constant extensions.geography := 'SRID=4326;LINESTRING(135.1953 34.7067, 135.1915 34.6995, 135.1956 34.6947, 135.1866 34.6897, 135.1915 34.6995, 135.1880 34.7020)';
  c_new constant extensions.geography := 'SRID=4326;LINESTRING(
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
    135.188806 34.701529, 135.188770 34.701556, 135.188445 34.701690, 135.188257 34.701698, 135.188072 34.701789)';
  v_line extensions.geography;
  v_bad text;
begin
  if not exists (select 1 from public.operator o where o.id = c_operator and o.slug = 'demo-kobe' and o.plan = 'demo') then
    raise exception 'The demo operator demo-kobe is not here: run this only on the local stack or the demo project.';
  end if;

  select s.geom into v_line from public.shape s where s.id = c_shape and s.operator_id = c_operator for update;
  if v_line is null then
    raise exception 'The line of the Morning loop is not here.';
  end if;
  if extensions.st_asbinary(v_line) = extensions.st_asbinary(c_new) then
    raise notice 'The Morning loop already follows the roads: nothing to do.';
    return;
  end if;
  if extensions.st_asbinary(v_line) <> extensions.st_asbinary(c_old) then
    raise exception 'The line of the Morning loop was changed: check it by hand.';
  end if;

  create temporary table kobe_stop on commit drop as
    select * from (values
      ('d0000000-0000-4000-8000-000000000201'::uuid, 'SRID=4326;POINT(135.1953 34.7067)'::extensions.geography, 'SRID=4326;POINT(135.196690 34.704912)'::extensions.geography),
      ('d0000000-0000-4000-8000-000000000202'::uuid, 'SRID=4326;POINT(135.1915 34.6995)'::extensions.geography, 'SRID=4326;POINT(135.190305 34.699262)'::extensions.geography),
      ('d0000000-0000-4000-8000-000000000203'::uuid, 'SRID=4326;POINT(135.1956 34.6947)'::extensions.geography, 'SRID=4326;POINT(135.193969 34.695250)'::extensions.geography),
      ('d0000000-0000-4000-8000-000000000204'::uuid, 'SRID=4326;POINT(135.1866 34.6897)'::extensions.geography, 'SRID=4326;POINT(135.186605 34.689693)'::extensions.geography),
      ('d0000000-0000-4000-8000-000000000205'::uuid, 'SRID=4326;POINT(135.1880 34.7020)'::extensions.geography, 'SRID=4326;POINT(135.188050 34.701758)'::extensions.geography)
    ) as v (id, old_place, new_place);
  create temporary table kobe_dist on commit drop as
    select * from (values
      (1, 'd0000000-0000-4000-8000-000000000201'::uuid, 0::double precision),
      (2, 'd0000000-0000-4000-8000-000000000202'::uuid, 1430.4::double precision),
      (3, 'd0000000-0000-4000-8000-000000000203'::uuid, 2466.0::double precision),
      (4, 'd0000000-0000-4000-8000-000000000204'::uuid, 4235.5::double precision),
      (5, 'd0000000-0000-4000-8000-000000000202'::uuid, 5815.4::double precision),
      (6, 'd0000000-0000-4000-8000-000000000205'::uuid, 6279.9::double precision)
    ) as v (stop_sequence, stop_id, dist);

  if exists (
    select 1 from public.trip_instance ti
     where ti.operator_id = c_operator and ti.status = 'active'
       and (exists (select 1 from public.pattern_stop ps join kobe_stop k on k.id = ps.stop_id
                     where ps.pattern_id = ti.pattern_id)
         or exists (select 1 from public.trip_instance_stop ts join kobe_stop k on k.id = ts.stop_id
                     where ts.trip_instance_id = ti.id))
  ) then
    raise exception 'A trip with one of these stops runs now: run this again after it has ended.';
  end if;

  select string_agg(k.id::text, ', ') into v_bad
    from kobe_stop k left join public.stop s on s.id = k.id and s.operator_id = c_operator
   where s.id is null or extensions.st_asbinary(s.location) <> extensions.st_asbinary(k.old_place);
  if v_bad is not null then
    raise exception 'Stops missing or moved since: %. Check them by hand.', v_bad;
  end if;

  -- Every pattern on this line has just these six stops.
  select string_agg(p.name, ', ') into v_bad
    from public.trip_pattern p
   where p.shape_id = c_shape
     and exists (
       select 1 from (select * from public.pattern_stop where pattern_id = p.id) ps
         full join kobe_dist d on d.stop_sequence = ps.stop_sequence and d.stop_id = ps.stop_id
        where ps.pattern_id is null or d.stop_id is null
     );
  if v_bad is not null then
    raise exception 'Patterns on this line with another stop list: %. Check them by hand.', v_bad;
  end if;

  update public.shape set geom = c_new where id = c_shape;
  update public.stop s set location = k.new_place from kobe_stop k where s.id = k.id;
  update public.pattern_stop ps set dist_along_shape = d.dist
    from public.trip_pattern p, kobe_dist d
   where p.shape_id = c_shape and ps.pattern_id = p.id and d.stop_sequence = ps.stop_sequence;
  raise notice 'The Morning loop follows the roads now.';
end
$$;
