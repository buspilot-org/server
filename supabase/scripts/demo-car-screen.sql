-- Demo operator for the car-screen demo (internal#85): 皇居一周デモバス
-- (Imperial Palace Loop Demo Bus), Tokyo. One bus with a car screen runs a
-- loop around the Imperial Palace: Crew on the car's centre screen as the
-- bus screen (vehicle-app#154), maplibre-ivi's driver's view on a second
-- screen, a simulated drive over the KUKSA Databroker (vehicle-app#155).
--
-- The name says it is a demo; it is not a real bus service. The streets and
-- bus stop positions are real (OpenStreetMap; the road line is the same one
-- maplibre-ivi's simulated drive follows, computed with OSRM). The driver
-- and the owner are fictional people with addresses on the reserved
-- .invalid domain.
--
-- Run it on the local stack or on the hosted demo project only; it
-- refuses to run where the seed's demo operator (demo-kobe) is missing.
--   local:  psql "postgresql://postgres:postgres@127.0.0.1:55322/postgres" \
--             -v ON_ERROR_STOP=1 -f supabase/scripts/demo-car-screen.sql
--   hosted: npx supabase db query --remote -f supabase/scripts/demo-car-screen.sql
--           (the demo project linked; a write to the hosted project, so only
--           with the maintainer's OK)
-- The file is one statement (a DO block), so it writes all or nothing.
-- Remove the operator again with demo-car-screen-remove.sql.
--
-- Safe to run again, like demo-operators.sql: a second run changes nothing
-- and puts back what a demo changed. That includes trips of this route that
-- are not in the timetable below (an earlier one's, or added in Office):
-- they are deleted, with their trips of past days, except one that runs now.
-- End the bus's shift first: a running trip takes the new times too. The
-- hosted run shows no notices; afterwards this must give 72:
--   select count(*) from public.trip
--    where operator_id = 'd3000000-0000-4000-8000-000000000001';
-- The calendar and the driver's planned shifts run to 2027-12-31; extend
-- them here before then.
--
-- Fixed IDs, so a second run finds what the first one made:
--   d3000000-0000-4000-8000-000000000xxx
--   …001 operator, …101 route, …2nn stops, …301 pattern, …401 shape,
--   …501 calendar, …701 bus, …ann staff (auth users)
--   trips: d3000000-0000-4000-9000-0000RRCCHHMM (route, calendar, start)
--
-- The bus needs sign-in and has no device ID: the car screen signs in as
-- the bus with a one-time code (Office, the bus's page, "Bus screen"; that
-- needs an owner or editor account, see below) and then sends the
-- positions it reads from the car.
--
-- Staff (none can sign in on the hosted project: no mail reaches them and
-- they have no password):
--   山本 (owner), 高橋 (driver of the bus, planned every day 0:00–23:59)
-- To issue the bus-screen code and show Office from your own account, make
-- it an editor:
--   insert into public.staff_role (operator_id, user_id, role)
--   select 'd3000000-0000-4000-8000-000000000001', u.id, 'editor' from auth.users u
--    where u.email = '<your address>'
--   on conflict (operator_id, user_id) do nothing;


do $main$
begin
  if not exists (select 1 from public.operator o where o.slug = 'demo-kobe' and o.plan = 'demo') then
    raise exception 'The demo operator demo-kobe is not here: run this only on the local stack or the demo project.';
  end if;
  if exists (
    select 1 from public.operator o
     where o.slug = 'demo-imperial-palace-loop' and o.id <> 'd3000000-0000-4000-8000-000000000001'
  ) or exists (
    select 1 from public.operator_slug_history h
     where h.slug = 'demo-imperial-palace-loop' and h.operator_id <> 'd3000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Another operator uses (or used) the slug demo-imperial-palace-loop: check it by hand.';
  end if;
  -- After demo-car-screen-remove.sql the slug stays in the history without
  -- an operator. Only this demo operator ever had it: take it back.
  delete from public.operator_slug_history h
   where h.slug = 'demo-imperial-palace-loop' and h.operator_id is null;

-- -----------------------------------------------------------------------------
-- Helpers for this session only (pg_temp: gone when the connection closes).
-- -----------------------------------------------------------------------------

-- Distance in metres along a shape to its vertex k (0-based): the stops sit
-- on shape vertices, and a loop passes its first stop twice, so locating the
-- point on the line would put both visits at the start.
  execute $fn$
create or replace function pg_temp.dist_to_vertex(p_shape uuid, p_vertex int)
returns double precision
language sql
stable
as $$
  select case when p_vertex = 0 then 0 else round(extensions.st_length(
           extensions.st_makeline(array(
             select dp.geom
               from public.shape s, extensions.st_dumppoints(s.geom::extensions.geometry) dp
              where s.id = p_shape and dp.path[1] <= p_vertex + 1
              order by dp.path[1]))::extensions.geography)::numeric, 1)::double precision end
$$
  $fn$;

-- Puts a pattern's stops back to the given list (stop_sequence from 1):
-- unchanged rows stay, changed times are updated, a changed stop list is
-- replaced, unless a trip of the pattern runs right now.
  execute $fn$
create or replace function pg_temp.put_pattern_stops(p_operator uuid, p_pattern uuid, p_shape uuid, p_stops jsonb)
returns void
language plpgsql
as $$
declare
  v_same_list boolean;
begin
  if to_regclass('pg_temp.wanted_ps') is null then
    create temporary table wanted_ps (
      stop_sequence int, stop_id uuid, arrival_offset int, departure_offset int, dist double precision
    ) on commit drop;
  end if;
  truncate wanted_ps;
  insert into wanted_ps
  select (x.ordinality)::int, (x.value ->> 0)::uuid, (x.value ->> 2)::int, (x.value ->> 3)::int,
         pg_temp.dist_to_vertex(p_shape, (x.value ->> 1)::int)
    from jsonb_array_elements(p_stops) with ordinality as x;

  select not exists (
           select ps.stop_sequence, ps.stop_id from public.pattern_stop ps where ps.pattern_id = p_pattern
           except select w.stop_sequence, w.stop_id from wanted_ps w)
     and not exists (
           select w.stop_sequence, w.stop_id from wanted_ps w
           except select ps.stop_sequence, ps.stop_id from public.pattern_stop ps where ps.pattern_id = p_pattern)
    into v_same_list;

  if not v_same_list then
    if exists (select 1 from public.trip_instance ti where ti.pattern_id = p_pattern and ti.status = 'active') then
      raise notice 'Pattern % has a running trip: its stop list was left as it is (run this again after the trip).', p_pattern;
      return;
    end if;
    delete from public.pattern_stop ps where ps.pattern_id = p_pattern;
    insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset, dist_along_shape)
    select p_operator, p_pattern, w.stop_sequence, w.stop_id, w.arrival_offset, w.departure_offset, w.dist
      from wanted_ps w;
    raise notice 'Pattern %: stop list set.', p_pattern;
  else
    update public.pattern_stop ps
       set arrival_offset = w.arrival_offset, departure_offset = w.departure_offset, dist_along_shape = w.dist
      from wanted_ps w
     where ps.pattern_id = p_pattern and ps.stop_sequence = w.stop_sequence
       and (ps.arrival_offset, ps.departure_offset, ps.dist_along_shape)
           is distinct from (w.arrival_offset, w.departure_offset, w.dist);
  end if;
end
$$
  $fn$;

-- Trips of one pattern and calendar: one per start time ('HH:MM'), with a
-- fixed ID from route number, calendar number and start time.
  execute $fn$
create or replace function pg_temp.put_trips(
  p_prefix text, p_operator uuid, p_route_no int, p_calendar_no int, p_gtfs_prefix text,
  p_pattern uuid, p_calendar uuid, p_vehicle uuid, p_headsign jsonb, p_times text[]
)
returns void
language sql
as $$
  insert into public.trip as t (id, operator_id, gtfs_id, pattern_id, service_calendar_id, start_time, headsign, vehicle_id)
  select (p_prefix || '-0000-4000-9000-0000' || lpad(p_route_no::text, 2, '0') || lpad(p_calendar_no::text, 2, '0')
          || replace(x.hhmm, ':', ''))::uuid,
         p_operator, p_gtfs_prefix || '-' || replace(x.hhmm, ':', ''), p_pattern, p_calendar,
         split_part(x.hhmm, ':', 1)::int * 3600 + split_part(x.hhmm, ':', 2)::int * 60,
         p_headsign, p_vehicle
    from unnest(p_times) as x(hhmm)
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, pattern_id = excluded.pattern_id,
        service_calendar_id = excluded.service_calendar_id, start_time = excluded.start_time,
        headsign = excluded.headsign, vehicle_id = excluded.vehicle_id
    where (t.gtfs_id, t.pattern_id, t.service_calendar_id, t.start_time, t.headsign, t.vehicle_id)
          is distinct from (excluded.gtfs_id, excluded.pattern_id, excluded.service_calendar_id,
                            excluded.start_time, excluded.headsign, excluded.vehicle_id)
$$
  $fn$;

-- 'HH:MM' times from p_from to p_to every p_every minutes.
  execute $fn$
create or replace function pg_temp.every(p_from text, p_to text, p_every int)
returns text[]
language sql
immutable
as $$
  select array_agg(to_char(t, 'HH24:MI') order by t)
    from generate_series(('2000-01-01 ' || p_from)::timestamp, ('2000-01-01 ' || p_to)::timestamp,
                         make_interval(mins => p_every)) as t
$$
  $fn$;

-- A fictional staff member: an auth user without a password on a .invalid
-- address (confirmed, so it can sign in by mail on the local stack), a
-- role, and the person's own display name.
  execute $fn$
create or replace function pg_temp.put_staff(
  p_operator uuid, p_user uuid, p_email text, p_role public.staff_role_kind, p_name text
)
returns void
language plpgsql
as $$
begin
  if p_email !~ '\.invalid$' then
    raise exception 'Demo staff addresses must be on .invalid: %', p_email;
  end if;
  if exists (select 1 from auth.users u where lower(u.email) = lower(p_email) and u.id <> p_user) then
    raise exception 'Another user has the address %: check it by hand.', p_email;
  end if;
  insert into auth.users (
    instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
    confirmation_token, recovery_token, email_change_token_new, email_change,
    email_change_token_current, phone_change, phone_change_token, reauthentication_token,
    is_sso_user, is_anonymous
  ) values (
    '00000000-0000-0000-0000-000000000000', p_user, 'authenticated', 'authenticated', p_email, '', now(),
    '{"provider": "email", "providers": ["email"]}', '{}', now(), now(),
    '', '', '', '', '', '', '', '', false, false
  )
  on conflict (id) do nothing;
  insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
  values (p_user::text, p_user, jsonb_build_object('sub', p_user::text, 'email', p_email, 'email_verified', true),
          'email', now(), now())
  on conflict (provider_id, provider) do nothing;

  insert into public.staff_role as sr (operator_id, user_id, role, display_name, seen_at)
  values (p_operator, p_user, p_role, p_name, '2026-12-01T00:00:00Z')
  on conflict (operator_id, user_id) do update
    set role = excluded.role, display_name = excluded.display_name
    where (sr.role, sr.display_name) is distinct from (excluded.role, excluded.display_name);
  insert into public.staff_profile as sp (user_id, display_name)
  values (p_user, p_name)
  on conflict (user_id) do update set display_name = excluded.display_name
    where sp.display_name is distinct from excluded.display_name;
end
$$
  $fn$;

-- =============================================================================
-- 皇居一周デモバス (Imperial Palace Loop Demo Bus)
-- =============================================================================

  <<tokyo>>
declare
  c_op constant uuid := 'd3000000-0000-4000-8000-000000000001';
  c_route constant uuid := 'd3000000-0000-4000-8000-000000000101';
  c_stop_tokyo constant uuid := 'd3000000-0000-4000-8000-000000000201';
  c_stop_my_plaza constant uuid := 'd3000000-0000-4000-8000-000000000202';
  c_stop_hibiya constant uuid := 'd3000000-0000-4000-8000-000000000203';
  c_stop_keishicho constant uuid := 'd3000000-0000-4000-8000-000000000204';
  c_stop_miyakezaka constant uuid := 'd3000000-0000-4000-8000-000000000205';
  c_stop_mainichi constant uuid := 'd3000000-0000-4000-8000-000000000206';
  c_pat constant uuid := 'd3000000-0000-4000-8000-000000000301';
  c_shape constant uuid := 'd3000000-0000-4000-8000-000000000401';
  c_cal_daily constant uuid := 'd3000000-0000-4000-8000-000000000501';
  c_bus constant uuid := 'd3000000-0000-4000-8000-000000000701';
  c_owner constant uuid := 'd3000000-0000-4000-8000-000000000a01';
  c_driver constant uuid := 'd3000000-0000-4000-8000-000000000a02';
  c_last_day constant date := '2027-12-31';
  v_today date;
  v_planned int;
begin
  insert into public.operator as o (id, slug, name, timezone, languages, default_visibility, plan, branding)
  values (c_op, 'demo-imperial-palace-loop',
          '{"ja": "皇居一周デモバス", "ja-Hrkt": "こうきょいっしゅうでもばす", "en": "Imperial Palace Loop Demo Bus"}',
          'Asia/Tokyo', '{ja,en}', 'public', 'demo', '{"color": "33A6B8", "text_color": "FFFFFF"}')
  on conflict (id) do update
    set slug = excluded.slug, name = excluded.name, timezone = excluded.timezone, languages = excluded.languages,
        default_visibility = excluded.default_visibility, plan = excluded.plan, branding = excluded.branding
    where (o.slug, o.name, o.timezone, o.languages, o.default_visibility, o.plan, o.branding)
          is distinct from (excluded.slug, excluded.name, excluded.timezone, excluded.languages,
                            excluded.default_visibility, excluded.plan, excluded.branding);

  -- Stops: the public bus stops along the loop (OpenStreetMap), on the side
  -- where the bus stops. ja-Hrkt: the reading, for the GTFS-JP export.
  insert into public.stop as s (id, operator_id, gtfs_id, slug, name, location, notes)
  select x.id::uuid, c_op, x.slug, x.slug, x.name::jsonb, ('SRID=4326;POINT(' || x.lonlat || ')')::extensions.geography, null
    from (values
      (c_stop_tokyo::text, 'tokyo-station-marunouchi-north',
       '{"ja": "東京駅丸の内北口", "ja-Hrkt": "とうきょうえきまるのうちきたぐち", "en": "Tokyo Station Marunouchi North Exit"}',
       '139.7651043 35.6824133'),
      (c_stop_my_plaza::text, 'marunouchi-my-plaza',
       '{"ja": "丸の内マイプラザ", "ja-Hrkt": "まるのうちまいぷらざ", "en": "Marunouchi MY PLAZA"}',
       '139.7615612 35.6796122'),
      (c_stop_hibiya::text, 'hibiya',
       '{"ja": "日比谷", "ja-Hrkt": "ひびや", "en": "Hibiya"}',
       '139.7601799 35.6758106'),
      (c_stop_keishicho::text, 'keishicho-mae',
       '{"ja": "警視庁前", "ja-Hrkt": "けいしちょうまえ", "en": "Keishicho-mae"}',
       '139.7518569 35.6772367'),
      (c_stop_miyakezaka::text, 'miyakezaka',
       '{"ja": "三宅坂", "ja-Hrkt": "みやけざか", "en": "Miyakezaka"}',
       '139.7441594 35.6823434'),
      (c_stop_mainichi::text, 'mainichi-shimbun',
       '{"ja": "毎日新聞", "ja-Hrkt": "まいにちしんぶん", "en": "Mainichi Shimbun"}',
       '139.7578531 35.6906427')
    ) as x (id, slug, name, lonlat)
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, slug = excluded.slug, name = excluded.name, location = excluded.location, notes = excluded.notes
    where (s.gtfs_id, s.slug, s.name, s.location::text, s.notes)
          is distinct from (excluded.gtfs_id, excluded.slug, excluded.name, excluded.location::text, excluded.notes);

  insert into public.route as r (id, operator_id, gtfs_id, slug, name, short_name, color, text_color, visibility, active, sort_order)
  values (c_route, c_op, 'loop', 'imperial-palace-loop',
          '{"ja": "皇居一周", "ja-Hrkt": "こうきょいっしゅう", "en": "Imperial Palace Loop"}', '1', '33A6B8', 'FFFFFF',
          'public', true, 1)
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, slug = excluded.slug, name = excluded.name, short_name = excluded.short_name,
        color = excluded.color, text_color = excluded.text_color, visibility = excluded.visibility,
        active = excluded.active, sort_order = excluded.sort_order
    where (r.gtfs_id, r.slug, r.name, r.short_name, r.color, r.text_color, r.visibility, r.active, r.sort_order)
          is distinct from (excluded.gtfs_id, excluded.slug, excluded.name, excluded.short_name, excluded.color,
                            excluded.text_color, excluded.visibility, excluded.active, excluded.sort_order);

  -- The road line of maplibre-ivi's simulated drive (OSRM on OpenStreetMap,
  -- 6.55 km), started at Tokyo Station: Gyoko-dori, Hibiya-dori,
  -- Harumi-dori, Uchibori-dori to Hanzomon, Daikancho-dori, back.
  insert into public.shape as sh (id, operator_id, gtfs_id, geom, source)
  values (c_shape, c_op, 'loop', 'SRID=4326;LINESTRING(139.765004 35.682705, 139.764778 35.682020, 139.764766 35.681985, 139.764728 35.681870, 139.764664 35.681686, 139.764602 35.681502, 139.764397 35.681545, 139.763563 35.681719, 139.763497 35.681732, 139.763415 35.681750, 139.763318 35.681771, 139.762747 35.681891, 139.762509 35.681941, 139.762441 35.681955, 139.762223 35.682000, 139.762175 35.681855, 139.761856 35.680888, 139.761509 35.679819, 139.761125 35.678730, 139.761108 35.678680, 139.761074 35.678573, 139.761035 35.678450, 139.760991 35.678308, 139.760681 35.677395, 139.760311 35.676374, 139.760044 35.675572, 139.759996 35.675455, 139.759945 35.675347, 139.759877 35.675233, 139.759861 35.675210, 139.759798 35.675123, 139.759674 35.674992, 139.759576 35.674896, 139.759432 35.675016, 139.759315 35.675109, 139.758917 35.675373, 139.758658 35.675503, 139.757689 35.675909, 139.757293 35.676068, 139.757151 35.676128, 139.756073 35.676552, 139.756028 35.676569, 139.755918 35.676618, 139.755874 35.676636, 139.755803 35.676666, 139.755197 35.676942, 139.754087 35.677413, 139.753739 35.677547, 139.753547 35.677621, 139.753376 35.677680, 139.753252 35.677697, 139.753137 35.677697, 139.753061 35.677684, 139.752989 35.677671, 139.752635 35.677564, 139.752162 35.677415, 139.751623 35.677262, 139.751287 35.677187, 139.750935 35.677116, 139.750624 35.677082, 139.750090 35.677066, 139.749794 35.677066, 139.749673 35.677067, 139.749563 35.677074, 139.749540 35.677076, 139.749499 35.677083, 139.749466 35.677094, 139.749433 35.677107, 139.749404 35.677128, 139.749093 35.677346, 139.748608 35.677843, 139.748272 35.678237, 139.748063 35.678509, 139.747924 35.678659, 139.747617 35.678956, 139.747513 35.679050, 139.747352 35.679188, 139.747261 35.679250, 139.747180 35.679299, 139.747095 35.679341, 139.746979 35.679388, 139.746860 35.679432, 139.746414 35.679574, 139.746261 35.679616, 139.746196 35.679630, 139.746016 35.679702, 139.745964 35.679721, 139.745885 35.679760, 139.745802 35.679813, 139.745743 35.679865, 139.745680 35.679945, 139.745622 35.680026, 139.745400 35.680378, 139.745167 35.680762, 139.744757 35.681467, 139.744656 35.681633, 139.744609 35.681712, 139.744529 35.681849, 139.744402 35.682066, 139.744321 35.682221, 139.744257 35.682370, 139.744198 35.682524, 139.744138 35.682738, 139.744063 35.683183, 139.744058 35.683212, 139.744049 35.683404, 139.744052 35.683617, 139.744061 35.683779, 139.744074 35.683907, 139.744086 35.683997, 139.744106 35.684120, 139.744116 35.684171, 139.744155 35.684350, 139.744210 35.684566, 139.744389 35.685287, 139.744294 35.685295, 139.743976 35.685324, 139.743561 35.685361, 139.742960 35.685414, 139.742982 35.685533, 139.743105 35.686166, 139.743153 35.686419, 139.743266 35.687006, 139.743296 35.687163, 139.743390 35.687522, 139.743548 35.688122, 139.743604 35.688156, 139.743639 35.688172, 139.744001 35.688281, 139.744068 35.688293, 139.744138 35.688289, 139.745048 35.688153, 139.745135 35.688145, 139.745246 35.688131, 139.745372 35.688115, 139.746370 35.687986, 139.746424 35.687982, 139.746476 35.687982, 139.746544 35.687983, 139.746613 35.687985, 139.747522 35.688063, 139.747819 35.688101, 139.748151 35.688159, 139.748528 35.688240, 139.748730 35.688291, 139.748966 35.688369, 139.749251 35.688477, 139.749564 35.688609, 139.749932 35.688822, 139.750187 35.689001, 139.750509 35.689203, 139.750704 35.689302, 139.750903 35.689387, 139.751206 35.689530, 139.751338 35.689585, 139.751460 35.689621, 139.751561 35.689644, 139.751656 35.689662, 139.751774 35.689677, 139.751893 35.689684, 139.751999 35.689678, 139.752090 35.689658, 139.752180 35.689626, 139.752315 35.689558, 139.752539 35.689455, 139.752654 35.689413, 139.752778 35.689387, 139.752905 35.689386, 139.753004 35.689399, 139.753102 35.689417, 139.753245 35.689470, 139.753535 35.689618, 139.753758 35.689738, 139.753952 35.689826, 139.754306 35.689988, 139.754430 35.690037, 139.754505 35.690065, 139.755260 35.690351, 139.755451 35.690409, 139.755686 35.690483, 139.756187 35.690681, 139.756203 35.690686, 139.756367 35.690728, 139.756572 35.690777, 139.758014 35.690560, 139.758569 35.690477, 139.758842 35.690430, 139.759125 35.690366, 139.759715 35.690230, 139.759848 35.690192, 139.759929 35.690156, 139.759980 35.690135, 139.760037 35.690101, 139.760128 35.690030, 139.760415 35.689801, 139.760713 35.689567, 139.760824 35.689486, 139.760926 35.689404, 139.761024 35.689243, 139.761038 35.689219, 139.761272 35.688438, 139.761688 35.687353, 139.761728 35.687313, 139.761771 35.687286, 139.761820 35.687268, 139.761880 35.687254, 139.763414 35.687002, 139.763462 35.686992, 139.763586 35.686966, 139.763726 35.686940, 139.763709 35.686880, 139.763682 35.686794, 139.763556 35.686384, 139.763517 35.686259, 139.763633 35.686248, 139.763953 35.686213, 139.764792 35.686122, 139.765947 35.686003, 139.766068 35.685997, 139.766055 35.685935, 139.765900 35.685298, 139.765850 35.685114, 139.765801 35.684973, 139.765783 35.684922, 139.765743 35.684826, 139.765717 35.684763, 139.765690 35.684699, 139.765644 35.684588, 139.765625 35.684537, 139.765518 35.684248, 139.765222 35.683365, 139.765137 35.683113, 139.765084 35.682959, 139.765004 35.682705)', 'drawn')
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, geom = excluded.geom, source = excluded.source
    where (sh.gtfs_id, sh.geom::text, sh.source) is distinct from (excluded.gtfs_id, excluded.geom::text, excluded.source);

  insert into public.trip_pattern as p (id, operator_id, route_id, shape_id, name, direction, archived_at)
  values (c_pat, c_op, c_route, c_shape, '東京駅 → 日比谷 → 三宅坂 → 東京駅', 0, null)
  on conflict (id) do update
    set route_id = excluded.route_id, shape_id = excluded.shape_id, name = excluded.name,
        direction = excluded.direction, archived_at = null
    where (p.route_id, p.shape_id, p.name, p.direction, p.archived_at)
          is distinct from (excluded.route_id, excluded.shape_id, excluded.name, excluded.direction, null::timestamptz);

  -- [stop, shape vertex, arrival offset s, departure offset s]: a city bus
  -- (28 km/h between lights), 18 minutes round with the stops. The times
  -- are when it leaves.
  perform pg_temp.put_pattern_stops(c_op, c_pat, c_shape, jsonb_build_array(
    jsonb_build_array(c_stop_tokyo, 0, 0, 0),
    jsonb_build_array(c_stop_my_plaza, 17, 120, 120),
    jsonb_build_array(c_stop_hibiya, 25, 240, 240),
    jsonb_build_array(c_stop_keishicho, 56, 360, 360),
    jsonb_build_array(c_stop_miyakezaka, 100, 540, 540),
    jsonb_build_array(c_stop_mainichi, 184, 840, 840),
    jsonb_build_array(c_stop_tokyo, 233, 1080, 1080)));

  -- Every day, also on national holidays, so a demo works any day.
  insert into public.service_calendar as c (id, operator_id, gtfs_id, name, weekdays, start_date, end_date, skip_national_holidays)
  values (c_cal_daily, c_op, 'daily', '毎日', 127, '2026-12-01', c_last_day, false)
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, name = excluded.name, weekdays = excluded.weekdays, start_date = excluded.start_date,
        end_date = excluded.end_date, skip_national_holidays = excluded.skip_national_holidays
    where (c.gtfs_id, c.name, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays)
          is distinct from (excluded.gtfs_id, excluded.name, excluded.weekdays, excluded.start_date,
                            excluded.end_date, excluded.skip_national_holidays);

  -- The bus with the car screen: sign-in, no device ID of its own (the
  -- screen gets one when it connects).
  insert into public.vehicle as v (id, operator_id, name, capacity, active, sign_in_required, traccar_device_id)
  values (c_bus, c_op, '1号車', 28, true, true, null)
  on conflict (id) do update
    set name = excluded.name, capacity = excluded.capacity, active = true, sign_in_required = true,
        traccar_device_id = null
    where (v.name, v.capacity, v.active, v.sign_in_required, v.traccar_device_id)
          is distinct from (excluded.name, excluded.capacity, true, true, null::text);

  -- Every 20 minutes round the clock, so the demo runs at any hour: 18
  -- minutes round and 2 at Tokyo Station, three laps an hour with one bus.
  perform pg_temp.put_trips('d3000000', c_op, 1, 1, 'loop', c_pat, c_cal_daily, c_bus,
    '{"ja": "東京駅（皇居一周）", "en": "Tokyo Station (Imperial Palace Loop)"}', pg_temp.every('00:00', '23:40', 20));
  -- Other trips of the route go, with those of past days; one that runs
  -- now stays (run this again after it).
  delete from public.trip t
   where t.operator_id = c_op and t.pattern_id = c_pat
     and to_char(make_interval(secs => t.start_time), 'HH24:MI') <> all (pg_temp.every('00:00', '23:40', 20))
     and not exists (select 1 from public.trip_instance ti where ti.trip_id = t.id and ti.status = 'active');
  if exists (
    select 1 from public.trip t
     where t.operator_id = c_op and t.pattern_id = c_pat
       and to_char(make_interval(secs => t.start_time), 'HH24:MI') <> all (pg_temp.every('00:00', '23:40', 20))
  ) then
    raise notice 'A trip of the earlier timetable runs now: run this again after it.';
  end if;

  perform pg_temp.put_staff(c_op, c_owner, 'yamamoto@imperial-palace-loop-demo.invalid', 'owner', '山本');
  perform pg_temp.put_staff(c_op, c_driver, 'takahashi@imperial-palace-loop-demo.invalid', 'driver', '高橋');
  insert into public.driver_vehicle (operator_id, user_id, vehicle_id)
  values (c_op, c_driver, c_bus)
  on conflict do nothing;

  -- The driver's planned shift on the bus, every day from today, so the bus
  -- screen shows 高橋 with planned times. One per day and bus: a plan of
  -- the bus that Office changed (or whose driver lost the role, which
  -- clears the person) is put back, and no second one is added.
  select (now() at time zone 'Asia/Tokyo')::date into v_today;
  update public.planned_shift ps
     set user_id = c_driver,
         starts_at = (ps.service_date + time '00:00') at time zone 'Asia/Tokyo',
         ends_at = (ps.service_date + time '23:59') at time zone 'Asia/Tokyo'
   where ps.operator_id = c_op and ps.vehicle_id = c_bus and ps.service_date >= v_today
     and (ps.user_id, ps.starts_at, ps.ends_at) is distinct from
         (c_driver, (ps.service_date + time '00:00') at time zone 'Asia/Tokyo',
          (ps.service_date + time '23:59') at time zone 'Asia/Tokyo');
  insert into public.planned_shift (operator_id, service_date, user_id, vehicle_id, starts_at, ends_at, note)
  select c_op, d::date, c_driver, c_bus,
         (d::date + time '00:00') at time zone 'Asia/Tokyo', (d::date + time '23:59') at time zone 'Asia/Tokyo', null
    from generate_series(v_today, c_last_day, interval '1 day') as d
   where not exists (
     select 1 from public.planned_shift ps
      where ps.operator_id = c_op and ps.service_date = d::date and ps.vehicle_id = c_bus);
  get diagnostics v_planned = row_count;

  perform private.create_trip_instances(v_today, v_today + 1, c_op);

  raise notice '皇居一周デモバス: % trips a day, % staff, % new planned shifts.',
    (select count(*) from public.trip t where t.operator_id = c_op),
    (select count(*) from public.staff_role sr where sr.operator_id = c_op),
    v_planned;
  end;
end
$main$;
