-- Demo operators for sales demos, store and website screenshots (#81):
--   やまぶき自動車学校 (Yamabuki Driving School), Nada-ku, Kobe: pickup buses
--     from JR 六甲道 / 阪急六甲 (A), 阪神御影 / JR 住吉 (B) and 三宮 (C,
--     evenings);
--   ホテルあさぎ神戸 (Hotel Asagi Kobe), Chuo-ku, Kobe: a shuttle loop to
--     三宮 (1) and a shuttle to 新神戸 (2), with extra trips on event days.
-- Both are fictional; their names were checked against real businesses. The
-- stations and streets are real (stop positions from OpenStreetMap, at
-- kerbs near the station exits, not at the public bus stops; road shapes
-- from an OSM-based router). The hotel's stop is on a street in the Shinko
-- harbour area, not at a real hotel's address. The staff are fictional
-- people with addresses on the reserved .invalid domain (no mail can reach
-- them).
--
-- Run it on the local stack or on the hosted demo project only; it
-- refuses to run where the seed's demo operator (demo-kobe) is missing.
--   local:  psql "postgresql://postgres:postgres@127.0.0.1:55322/postgres" \
--             -v ON_ERROR_STOP=1 -f supabase/scripts/demo-operators.sql
--   hosted: npx supabase db query --remote -f supabase/scripts/demo-operators.sql
--           (the demo project linked; a write to the hosted project, so only
--           with the maintainer's OK)
-- The file is one statement (a DO block), so it writes all or nothing. psql
-- prints a summary; `db query` does not show notices, so list the short
-- codes for the QR sheets afterwards with
--   npx supabase db query --remote --read-only "select o.slug, coalesce(r.slug, s.slug) as what, pc.kind, pc.code
--     from public.public_code pc join public.operator o on o.id = pc.operator_id
--     left join public.route r on r.id = pc.route_id left join public.stop s on s.id = pc.stop_id
--    where o.slug in ('yamabuki-driving-school', 'hotel-asagi-kobe') and pc.revoked_at is null order by 1, 3, 2"
-- Remove both operators again with demo-operators-remove.sql.
--
-- Safe to run again, also twice in one session. A second run changes
-- nothing; on a database where a demo changed the data, it puts back the
-- rows it defines (names, stops, routes as public, shapes, stop times,
-- calendars, trips, buses, notices, staff roles) and leaves anything added
-- in Office alone (extra trips, calendar exceptions, driver buses; an
-- exception whose dates were changed in Office is added again, not moved
-- back). If a pattern's stop list was changed, it is replaced, which ends
-- rider alert subscriptions on that pattern; never while a trip of that
-- pattern runs (it says so and skips that pattern). Calendars run to
-- 2027-12-31; extend them here before then.
--
-- Fixed IDs, so a second run finds what the first one made:
--   d1000000-0000-4000-8000-000000000xxx  Yamabuki,  d2000000-…  Hotel Asagi
--   …001 operator, …1nn routes, …2nn stops, …3nn patterns, …4nn shapes,
--   …5nn calendars, …7nn buses, …9nn notices, …ann staff (auth users)
--   trips: d?000000-0000-4000-9000-0000RRCCHHMM (route, calendar, start)
-- Print sheets (QR): demoyamabukirokkomichi, demoasagihotel.
--
-- Simulated buses: every bus has a fixed device ID (random, set on the
-- first run, never published) and needs no sign-in, so engine/tools/
-- demo-drive.ts can drive them along their trips; see engine/README.md.
-- Except Hotel Asagi's シャトル3 (server#226): it needs sign-in, has no
-- trips of its own and is driven with the crew app; engine/tools/
-- crew-demo.ts gives it a trip a few minutes ahead when you demo that.
--
-- Staff (none can sign in on the hosted project: their addresses receive no
-- mail and they have no password; on the local stack every mail lands in
-- the local mail viewer, so they can sign in there):
--   Yamabuki: 西村 (owner), 上田 (editor, front desk), 藤田 (driver, bus 1)
--   Asagi:    リー (owner), 佐藤 (editor, front desk), 岡田 (driver, all three buses)
-- To present Office from your own account, make it an editor of both:
--   insert into public.staff_role (operator_id, user_id, role)
--   select o.id, u.id, 'editor' from auth.users u, public.operator o
--    where u.email = '<your address>' and o.slug in ('yamabuki-driving-school', 'hotel-asagi-kobe')
--   on conflict (operator_id, user_id) do nothing;
-- That account can also drive シャトル3 in the crew app (any staff role may
-- start a shift; editors pick from all buses), for engine/tools/crew-demo.ts.


do $main$
begin
  if not exists (select 1 from public.operator o where o.slug = 'demo-kobe' and o.plan = 'demo') then
    raise exception 'The demo operator demo-kobe is not here: run this only on the local stack or the demo project.';
  end if;
  if exists (
    select 1 from public.operator o
     where (o.slug = 'yamabuki-driving-school' and o.id <> 'd1000000-0000-4000-8000-000000000001')
        or (o.slug = 'hotel-asagi-kobe' and o.id <> 'd2000000-0000-4000-8000-000000000001')
  ) or exists (
    select 1 from public.operator_slug_history h
     where (h.slug = 'yamabuki-driving-school' and h.operator_id <> 'd1000000-0000-4000-8000-000000000001')
        or (h.slug = 'hotel-asagi-kobe' and h.operator_id <> 'd2000000-0000-4000-8000-000000000001')
  ) then
    raise exception 'Another operator uses (or used) the slug yamabuki-driving-school or hotel-asagi-kobe: check it by hand.';
  end if;
  -- After demo-operators-remove.sql the slugs stay in the history without an
  -- operator (so no new operator takes over printed links). Only these demo
  -- operators ever had them: take them back.
  delete from public.operator_slug_history h
   where h.slug in ('yamabuki-driving-school', 'hotel-asagi-kobe') and h.operator_id is null;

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
-- やまぶき自動車学校 (Yamabuki Driving School)
-- =============================================================================

  <<yamabuki>>
declare
  c_op constant uuid := 'd1000000-0000-4000-8000-000000000001';
  -- Routes, stops, patterns, shapes, calendars, buses.
  c_route_a constant uuid := 'd1000000-0000-4000-8000-000000000101';
  c_route_b constant uuid := 'd1000000-0000-4000-8000-000000000102';
  c_route_c constant uuid := 'd1000000-0000-4000-8000-000000000103';
  c_stop_school constant uuid := 'd1000000-0000-4000-8000-000000000201';
  c_stop_jr_rokkomichi constant uuid := 'd1000000-0000-4000-8000-000000000202';
  c_stop_hankyu_rokko constant uuid := 'd1000000-0000-4000-8000-000000000203';
  c_stop_hanshin_mikage constant uuid := 'd1000000-0000-4000-8000-000000000204';
  c_stop_jr_sumiyoshi constant uuid := 'd1000000-0000-4000-8000-000000000205';
  c_stop_sannomiya constant uuid := 'd1000000-0000-4000-8000-000000000206';
  c_pat_a constant uuid := 'd1000000-0000-4000-8000-000000000301';
  c_pat_b constant uuid := 'd1000000-0000-4000-8000-000000000302';
  c_pat_c constant uuid := 'd1000000-0000-4000-8000-000000000303';
  c_shape_a constant uuid := 'd1000000-0000-4000-8000-000000000401';
  c_shape_b constant uuid := 'd1000000-0000-4000-8000-000000000402';
  c_shape_c constant uuid := 'd1000000-0000-4000-8000-000000000403';
  c_cal_weekday constant uuid := 'd1000000-0000-4000-8000-000000000501';
  c_cal_weekend constant uuid := 'd1000000-0000-4000-8000-000000000502';
  c_bus1 constant uuid := 'd1000000-0000-4000-8000-000000000701';
  c_bus2 constant uuid := 'd1000000-0000-4000-8000-000000000702';
  c_bus3 constant uuid := 'd1000000-0000-4000-8000-000000000703';
  c_owner constant uuid := 'd1000000-0000-4000-8000-000000000a01';
  c_desk constant uuid := 'd1000000-0000-4000-8000-000000000a02';
  c_driver constant uuid := 'd1000000-0000-4000-8000-000000000a03';
  c_sheet constant text := 'demoyamabukirokkomichi';
  v_today date;
  v_code text;
begin
  insert into public.operator as o (id, slug, name, timezone, languages, default_visibility, plan, branding)
  values (c_op, 'yamabuki-driving-school',
          '{"ja": "やまぶき自動車学校", "ja-Hrkt": "やまぶきじどうしゃがっこう", "en": "Yamabuki Driving School"}',
          'Asia/Tokyo', '{ja,en}', 'public', 'demo', '{"color": "F8B500", "text_color": "1B2633"}')
  on conflict (id) do update
    set slug = excluded.slug, name = excluded.name, timezone = excluded.timezone, languages = excluded.languages,
        default_visibility = excluded.default_visibility, plan = excluded.plan, branding = excluded.branding
    where (o.slug, o.name, o.timezone, o.languages, o.default_visibility, o.plan, o.branding)
          is distinct from (excluded.slug, excluded.name, excluded.timezone, excluded.languages,
                            excluded.default_visibility, excluded.plan, excluded.branding);

  -- Stops: kerbs near the station exits (OpenStreetMap), not the public bus
  -- stops. ja-Hrkt: the reading, for the GTFS-JP export.
  insert into public.stop as s (id, operator_id, gtfs_id, slug, name, location, notes)
  select x.id::uuid, c_op, x.slug, x.slug, x.name::jsonb, ('SRID=4326;POINT(' || x.lonlat || ')')::extensions.geography, x.notes::jsonb
    from (values
      (c_stop_school::text, 'school', '{"ja": "やまぶき自動車学校", "ja-Hrkt": "やまぶきじどうしゃがっこう", "en": "Yamabuki Driving School"}',
       '135.236063 34.703546',
       '{"ja": "校舎の正面、送迎バスの乗り場です。", "en": "The pickup bay in front of the school building."}'),
      (c_stop_jr_rokkomichi::text, 'jr-rokkomichi', '{"ja": "JR六甲道駅 北側", "ja-Hrkt": "じぇいあーるろっこうみちえき きたがわ", "en": "JR Rokkomichi Station (north side)"}',
       '135.239414 34.714898',
       '{"ja": "駅の北側、八幡本通りの歩道です。市バスの乗り場より少し東で待ってください。", "en": "North side of the station, on the pavement of Hachiman-hondori. Wait a little east of the city bus stops."}'),
      (c_stop_hankyu_rokko::text, 'hankyu-rokko', '{"ja": "阪急六甲駅 南側", "ja-Hrkt": "はんきゅうろっこうえき みなみがわ", "en": "Hankyu Rokko Station (south side)"}',
       '135.235332 34.719466',
       '{"ja": "南口を出て、南北の通りを少し南へ。市バスの乗り場の南です。", "en": "Leave by the south exit and walk a few steps south along the main road, just past the city bus stop."}'),
      (c_stop_hanshin_mikage::text, 'hanshin-mikage', '{"ja": "阪神御影駅 北側", "ja-Hrkt": "はんしんみかげえき きたがわ", "en": "Hanshin Mikage Station (north side)"}',
       '135.255810 34.715302',
       '{"ja": "駅の北側の通り、市バスの乗り場の西です。", "en": "On the street north of the station, west of the city bus stops."}'),
      (c_stop_jr_sumiyoshi::text, 'jr-sumiyoshi', '{"ja": "JR住吉駅 南側", "ja-Hrkt": "じぇいあーるすみよしえき みなみがわ", "en": "JR Sumiyoshi Station (south side)"}',
       '135.260551 34.718295',
       '{"ja": "駅の南側、バス乗り場の西の通りです。", "en": "South side of the station, on the street west of the bus stops."}'),
      (c_stop_sannomiya::text, 'sannomiya', '{"ja": "三宮 南側", "ja-Hrkt": "さんのみや みなみがわ", "en": "Sannomiya (south side)"}',
       '135.198097 34.692648',
       '{"ja": "JR三ノ宮駅から南東へ歩いて約5分の通りです。", "en": "On the street about five minutes'' walk south-east of JR Sannomiya Station."}')
    ) as x (id, slug, name, lonlat, notes)
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, slug = excluded.slug, name = excluded.name, location = excluded.location, notes = excluded.notes
    where (s.gtfs_id, s.slug, s.name, s.location::text, s.notes)
          is distinct from (excluded.gtfs_id, excluded.slug, excluded.name, excluded.location::text, excluded.notes);

  insert into public.route as r (id, operator_id, gtfs_id, slug, name, short_name, color, text_color, visibility, active, sort_order)
  values
    (c_route_a, c_op, 'a', 'rokkomichi', '{"ja": "六甲道線", "ja-Hrkt": "ろっこうみちせん", "en": "Rokkomichi Line"}', 'A', 'F8B500', '1B2633', 'public', true, 1),
    (c_route_b, c_op, 'b', 'sumiyoshi', '{"ja": "住吉線", "ja-Hrkt": "すみよしせん", "en": "Sumiyoshi Line"}', 'B', '1E6FD9', 'FFFFFF', 'public', true, 2),
    (c_route_c, c_op, 'c', 'sannomiya', '{"ja": "三宮線（夕方）", "ja-Hrkt": "さんのみやせん（ゆうがた）", "en": "Sannomiya Line (evenings)"}', 'C', '7C3AED', 'FFFFFF', 'public', true, 3)
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, slug = excluded.slug, name = excluded.name, short_name = excluded.short_name,
        color = excluded.color, text_color = excluded.text_color, visibility = excluded.visibility,
        active = excluded.active, sort_order = excluded.sort_order
    where (r.gtfs_id, r.slug, r.name, r.short_name, r.color, r.text_color, r.visibility, r.active, r.sort_order)
          is distinct from (excluded.gtfs_id, excluded.slug, excluded.name, excluded.short_name, excluded.color,
                            excluded.text_color, excluded.visibility, excluded.active, excluded.sort_order);

  -- Road shapes (OSM-based router, simplified to 3 m), each a loop from the
  -- school back to it, without expressways.
  insert into public.shape as sh (id, operator_id, gtfs_id, geom, source)
  values
    (c_shape_a, c_op, 'a-loop', 'SRID=4326;LINESTRING(135.236063 34.703546, 135.236248 34.703334, 135.237567 34.704033, 135.237865 34.704227, 135.239396 34.705687, 135.240225 34.706320, 135.242729 34.707586, 135.242190 34.708447, 135.242001 34.708847, 135.241767 34.709721, 135.240234 34.712912, 135.239414 34.714898, 135.238069 34.717799, 135.237811 34.718789, 135.235546 34.719294, 135.235332 34.719466, 135.235546 34.719294, 135.237811 34.718789, 135.238069 34.717799, 135.239054 34.715744, 135.240234 34.712912, 135.241767 34.709721, 135.242001 34.708847, 135.242190 34.708447, 135.242729 34.707586, 135.240225 34.706320, 135.239396 34.705687, 135.237865 34.704227, 135.237567 34.704033, 135.236248 34.703334, 135.236063 34.703546)', 'drawn'),
    (c_shape_b, c_op, 'b-loop', 'SRID=4326;LINESTRING(135.236063 34.703546, 135.236248 34.703334, 135.237567 34.704033, 135.237865 34.704227, 135.239396 34.705687, 135.240225 34.706320, 135.240687 34.706585, 135.245180 34.708794, 135.245316 34.708834, 135.247582 34.708801, 135.247183 34.710544, 135.246903 34.711422, 135.250505 34.712640, 135.254993 34.714005, 135.254504 34.714901, 135.254552 34.714971, 135.255810 34.715302, 135.258032 34.715904, 135.257229 34.717622, 135.258414 34.717730, 135.258947 34.717823, 135.260513 34.718155, 135.260551 34.718295, 135.260467 34.718050, 135.258427 34.717637, 135.256284 34.717422, 135.255749 34.717331, 135.251540 34.716204, 135.250406 34.715871, 135.246037 34.714297, 135.247288 34.710549, 135.247622 34.708898, 135.247582 34.708801, 135.245316 34.708834, 135.245180 34.708794, 135.240687 34.706585, 135.240225 34.706320, 135.239396 34.705687, 135.237865 34.704227, 135.237567 34.704033, 135.236248 34.703334, 135.236063 34.703546)', 'drawn'),
    (c_shape_c, c_op, 'c-loop', 'SRID=4326;LINESTRING(135.236063 34.703546, 135.234615 34.705199, 135.233695 34.704805, 135.233190 34.704750, 135.231951 34.704761, 135.231469 34.704645, 135.229830 34.704223, 135.228965 34.703820, 135.228532 34.704724, 135.228258 34.704597, 135.227492 34.704400, 135.225285 34.703894, 135.223372 34.703398, 135.219980 34.702778, 135.219675 34.702778, 135.216208 34.702222, 135.210104 34.699872, 135.210256 34.700052, 135.210513 34.700225, 135.212080 34.700869, 135.212113 34.700883, 135.212203 34.700682, 135.207747 34.698907, 135.206616 34.698402, 135.204849 34.697461, 135.202214 34.696421, 135.200462 34.695682, 135.199381 34.695135, 135.196740 34.694047, 135.197675 34.692466, 135.198097 34.692648, 135.203401 34.694857, 135.204127 34.695217, 135.205098 34.695590, 135.205197 34.695479, 135.205678 34.695847, 135.207498 34.696904, 135.208542 34.697645, 135.208956 34.698103, 135.210104 34.699872, 135.210338 34.700117, 135.210513 34.700225, 135.212080 34.700869, 135.215915 34.702380, 135.219626 34.702954, 135.220891 34.703239, 135.222939 34.703588, 135.228178 34.704868, 135.228465 34.704858, 135.228965 34.703820, 135.229830 34.704223, 135.231469 34.704645, 135.231951 34.704761, 135.233190 34.704750, 135.233695 34.704805, 135.234615 34.705199, 135.236063 34.703546)', 'drawn')
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, geom = excluded.geom, source = excluded.source
    where (sh.gtfs_id, sh.geom::text, sh.source) is distinct from (excluded.gtfs_id, excluded.geom::text, excluded.source);

  insert into public.trip_pattern as p (id, operator_id, route_id, shape_id, name, direction, archived_at)
  values
    (c_pat_a, c_op, c_route_a, c_shape_a, '学校 → JR六甲道 → 阪急六甲 → 学校', 0, null),
    (c_pat_b, c_op, c_route_b, c_shape_b, '学校 → 阪神御影 → JR住吉 → 学校', 0, null),
    (c_pat_c, c_op, c_route_c, c_shape_c, '学校 → 三宮 → 学校', 0, null)
  on conflict (id) do update
    set route_id = excluded.route_id, shape_id = excluded.shape_id, name = excluded.name,
        direction = excluded.direction, archived_at = null
    where (p.route_id, p.shape_id, p.name, p.direction, p.archived_at)
          is distinct from (excluded.route_id, excluded.shape_id, excluded.name, excluded.direction, null::timestamptz);

  -- [stop, shape vertex, arrival offset s, departure offset s]: town traffic
  -- (router time × 1.5) and a minute at each station.
  perform pg_temp.put_pattern_stops(c_op, c_pat_a, c_shape_a, jsonb_build_array(
    jsonb_build_array(c_stop_school, 0, 0, 0),
    jsonb_build_array(c_stop_jr_rokkomichi, 11, 300, 360),
    jsonb_build_array(c_stop_hankyu_rokko, 15, 510, 570),
    jsonb_build_array(c_stop_school, 30, 1020, 1020)));
  perform pg_temp.put_pattern_stops(c_op, c_pat_b, c_shape_b, jsonb_build_array(
    jsonb_build_array(c_stop_school, 0, 0, 0),
    jsonb_build_array(c_stop_hanshin_mikage, 16, 450, 510),
    jsonb_build_array(c_stop_jr_sumiyoshi, 22, 660, 720),
    jsonb_build_array(c_stop_school, 41, 1260, 1260)));
  perform pg_temp.put_pattern_stops(c_op, c_pat_c, c_shape_c, jsonb_build_array(
    jsonb_build_array(c_stop_school, 0, 0, 0),
    jsonb_build_array(c_stop_sannomiya, 30, 810, 900),
    jsonb_build_array(c_stop_school, 56, 1620, 1620)));

  -- Closed on Mondays: Tuesday–Friday (bits 1–4) and Saturday–Sunday (bits
  -- 5–6). Open on national holidays, except the closing days below; one
  -- Monday holiday (成人の日) opens with the weekday timetable.
  insert into public.service_calendar as c (id, operator_id, gtfs_id, name, weekdays, start_date, end_date, skip_national_holidays)
  values
    (c_cal_weekday, c_op, 'weekday', '平日（火〜金）', 30, '2026-12-01', '2027-12-31', false),
    (c_cal_weekend, c_op, 'weekend', '土日', 96, '2026-12-01', '2027-12-31', false)
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, name = excluded.name, weekdays = excluded.weekdays, start_date = excluded.start_date,
        end_date = excluded.end_date, skip_national_holidays = excluded.skip_national_holidays
    where (c.gtfs_id, c.name, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays)
          is distinct from (excluded.gtfs_id, excluded.name, excluded.weekdays, excluded.start_date,
                            excluded.end_date, excluded.skip_national_holidays);

  insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type, reason)
  select c_op, x.cal, x.from_date::date, x.to_date::date, x.type::public.calendar_exception_type, x.reason
    from (values
      (c_cal_weekday, '2026-12-29', '2027-01-03', 'removed', '年末年始の休校'),
      (c_cal_weekend, '2026-12-29', '2027-01-03', 'removed', '年末年始の休校'),
      (c_cal_weekday, '2027-01-11', '2027-01-11', 'added', '成人の日（月曜）は平日ダイヤで営業'),
      (c_cal_weekday, '2027-05-03', '2027-05-05', 'removed', 'ゴールデンウィークの休校'),
      (c_cal_weekday, '2027-08-13', '2027-08-16', 'removed', 'お盆の休校'),
      (c_cal_weekend, '2027-08-13', '2027-08-16', 'removed', 'お盆の休校'),
      (c_cal_weekday, '2027-12-29', '2027-12-31', 'removed', '年末年始の休校'),
      (c_cal_weekend, '2027-12-29', '2027-12-31', 'removed', '年末年始の休校')
    ) as x (cal, from_date, to_date, type, reason)
   where not exists (
     select 1 from public.calendar_exception e
      where e.calendar_id = x.cal and e.start_date = x.from_date::date and e.end_date = x.to_date::date
        and e.type = x.type::public.calendar_exception_type);

  -- Buses: a fixed device ID each (random on the first run, kept after), no
  -- sign-in, so the demo drive can send their positions.
  insert into public.vehicle as v (id, operator_id, name, capacity, active, sign_in_required, traccar_device_id)
  values
    (c_bus1, c_op, '1号車', 29, true, false, 'bpd-' || encode(extensions.gen_random_bytes(16), 'hex')),
    (c_bus2, c_op, '2号車', 29, true, false, 'bpd-' || encode(extensions.gen_random_bytes(16), 'hex')),
    (c_bus3, c_op, '3号車', 25, true, false, 'bpd-' || encode(extensions.gen_random_bytes(16), 'hex'))
  on conflict (id) do update
    set name = excluded.name, capacity = excluded.capacity, active = true, sign_in_required = false,
        traccar_device_id = coalesce(v.traccar_device_id, excluded.traccar_device_id)
    where (v.name, v.capacity, v.active, v.sign_in_required, v.traccar_device_id is null)
          is distinct from (excluded.name, excluded.capacity, true, false, false);

  -- A: every 30 minutes 8:30–20:30 (Tue–Fri), hourly 8:30–18:30 (Sat–Sun).
  -- B: hourly 8:45–19:45 (Tue–Fri), every two hours 9:45–17:45 (Sat–Sun).
  -- C: evenings 17:40, 18:40, 19:40 (Tue–Fri).
  perform pg_temp.put_trips('d1000000', c_op, 1, 1, 'a-weekday', c_pat_a, c_cal_weekday, c_bus1,
    '{"ja": "学校（六甲道経由）", "en": "School (via Rokkomichi)"}', pg_temp.every('08:30', '20:30', 30));
  perform pg_temp.put_trips('d1000000', c_op, 1, 2, 'a-weekend', c_pat_a, c_cal_weekend, c_bus1,
    '{"ja": "学校（六甲道経由）", "en": "School (via Rokkomichi)"}', pg_temp.every('08:30', '18:30', 60));
  perform pg_temp.put_trips('d1000000', c_op, 2, 1, 'b-weekday', c_pat_b, c_cal_weekday, c_bus2,
    '{"ja": "学校（住吉経由）", "en": "School (via Sumiyoshi)"}', pg_temp.every('08:45', '19:45', 60));
  perform pg_temp.put_trips('d1000000', c_op, 2, 2, 'b-weekend', c_pat_b, c_cal_weekend, c_bus2,
    '{"ja": "学校（住吉経由）", "en": "School (via Sumiyoshi)"}', pg_temp.every('09:45', '17:45', 120));
  perform pg_temp.put_trips('d1000000', c_op, 3, 1, 'c-weekday', c_pat_c, c_cal_weekday, c_bus3,
    '{"ja": "学校（三宮経由）", "en": "School (via Sannomiya)"}', pg_temp.every('17:40', '19:40', 60));

  -- Notices: the year-end closing, where to wait at JR 六甲道, and a snow
  -- cancellation kept as a draft (publish it in Office during a demo).
  insert into public.post as p (id, operator_id, route_id, category, title, body, published_at, expires_at, send_push)
  values
    ('d1000000-0000-4000-8000-000000000901', c_op, null, 'general',
     '{"ja": "年末年始の休校と送迎バス", "en": "Year-end closing and pickup buses"}',
     '{"ja": "12月29日（火）から1月3日（日）まで休校です。送迎バスも運休します。1月5日（火）から通常どおり運行します。", "en": "The school is closed from Tuesday 29 December to Sunday 3 January, and the pickup buses do not run. They run as usual again from Tuesday 5 January."}',
     '2026-12-01T00:00:00Z', '2027-01-05T15:00:00Z', false),
    ('d1000000-0000-4000-8000-000000000902', c_op, c_route_a, 'general',
     '{"ja": "JR六甲道の乗り場は駅の北側です", "en": "At JR Rokkomichi, the bus stops on the north side"}',
     '{"ja": "送迎バスは駅の北側、市バスの乗り場より少し東に止まります。南口ではありません。", "en": "The school bus stops on the north side of the station, a little east of the city bus stops. Not at the south exit."}',
     '2026-12-01T00:00:00Z', null, false),
    ('d1000000-0000-4000-8000-000000000903', c_op, c_route_b, 'cancellation',
     '{"ja": "雪のため住吉線の午前の便を運休します", "en": "Sumiyoshi Line: morning buses cancelled because of snow"}',
     '{"ja": "路面の凍結のため、本日の住吉線は午前の便を運休します。午後の便は運行する予定です。教習の予約はそのままで大丈夫です。", "en": "The roads are icy, so the Sumiyoshi Line does not run this morning. The afternoon buses are planned to run. Your lesson bookings stay as they are."}',
     null, null, false)
  on conflict (id) do update
    set route_id = excluded.route_id, category = excluded.category, title = excluded.title, body = excluded.body,
        published_at = excluded.published_at, expires_at = excluded.expires_at, send_push = excluded.send_push
    where (p.route_id, p.category, p.title, p.body, p.published_at, p.expires_at, p.send_push)
          is distinct from (excluded.route_id, excluded.category, excluded.title, excluded.body,
                            excluded.published_at, excluded.expires_at, excluded.send_push);

  -- Staff (personas.md): owner, front desk, the weekday driver of route A.
  perform pg_temp.put_staff(c_op, c_owner, 'nishimura@yamabuki-driving-school.invalid', 'owner', '西村');
  perform pg_temp.put_staff(c_op, c_desk, 'ueda@yamabuki-driving-school.invalid', 'editor', '上田');
  perform pg_temp.put_staff(c_op, c_driver, 'fujita@yamabuki-driving-school.invalid', 'driver', '藤田');
  insert into public.driver_vehicle (operator_id, user_id, vehicle_id)
  values (c_op, c_driver, c_bus1)
  on conflict do nothing;

  -- The QR sheet at JR 六甲道 (Maria's stop).
  insert into public.print_sheet (id, operator_id, stop_id, label, created_by)
  values (c_sheet, c_op, c_stop_jr_rokkomichi, 'JR六甲道 乗り場の掲示', null)
  on conflict (id) do nothing;

  select (now() at time zone 'Asia/Tokyo')::date into v_today;
  perform private.create_trip_instances(v_today, v_today + 1, c_op);

  select pc.code into v_code from public.public_code pc where pc.stop_id = c_stop_jr_rokkomichi and pc.revoked_at is null;
  raise notice 'やまぶき自動車学校: % routes, % trips, % staff. JR六甲道 stop: buspilot.org/s/% (QR sheet %).',
    (select count(*) from public.route r where r.operator_id = c_op),
    (select count(*) from public.trip t where t.operator_id = c_op),
    (select count(*) from public.staff_role sr where sr.operator_id = c_op),
    v_code, c_sheet;
  end;

-- =============================================================================
-- ホテルあさぎ神戸 (Hotel Asagi Kobe)
-- =============================================================================

  <<asagi>>
declare
  c_op constant uuid := 'd2000000-0000-4000-8000-000000000001';
  c_route_1 constant uuid := 'd2000000-0000-4000-8000-000000000101';
  c_route_2 constant uuid := 'd2000000-0000-4000-8000-000000000102';
  c_stop_hotel constant uuid := 'd2000000-0000-4000-8000-000000000201';
  c_stop_sannomiya constant uuid := 'd2000000-0000-4000-8000-000000000202';
  c_stop_shin_kobe constant uuid := 'd2000000-0000-4000-8000-000000000203';
  c_pat_1 constant uuid := 'd2000000-0000-4000-8000-000000000301';
  c_pat_2 constant uuid := 'd2000000-0000-4000-8000-000000000302';
  c_shape_1 constant uuid := 'd2000000-0000-4000-8000-000000000401';
  c_shape_2 constant uuid := 'd2000000-0000-4000-8000-000000000402';
  c_cal_daily constant uuid := 'd2000000-0000-4000-8000-000000000501';
  c_cal_event constant uuid := 'd2000000-0000-4000-8000-000000000502';
  c_cal_crew_demo constant uuid := 'd2000000-0000-4000-8000-000000000503';
  c_bus1 constant uuid := 'd2000000-0000-4000-8000-000000000701';
  c_bus2 constant uuid := 'd2000000-0000-4000-8000-000000000702';
  c_bus3 constant uuid := 'd2000000-0000-4000-8000-000000000703';
  c_owner constant uuid := 'd2000000-0000-4000-8000-000000000a01';
  c_desk constant uuid := 'd2000000-0000-4000-8000-000000000a02';
  c_driver constant uuid := 'd2000000-0000-4000-8000-000000000a03';
  c_sheet constant text := 'demoasagihotel';
  v_today date;
  v_code text;
begin
  insert into public.operator as o (id, slug, name, timezone, languages, default_visibility, plan, branding)
  values (c_op, 'hotel-asagi-kobe',
          '{"ja": "ホテルあさぎ神戸", "ja-Hrkt": "ほてるあさぎこうべ", "en": "Hotel Asagi Kobe"}',
          'Asia/Tokyo', '{ja,en}', 'public', 'demo', '{"color": "00777F", "text_color": "FFFFFF"}')
  on conflict (id) do update
    set slug = excluded.slug, name = excluded.name, timezone = excluded.timezone, languages = excluded.languages,
        default_visibility = excluded.default_visibility, plan = excluded.plan, branding = excluded.branding
    where (o.slug, o.name, o.timezone, o.languages, o.default_visibility, o.plan, o.branding)
          is distinct from (excluded.slug, excluded.name, excluded.timezone, excluded.languages,
                            excluded.default_visibility, excluded.plan, excluded.branding);

  insert into public.stop as s (id, operator_id, gtfs_id, slug, name, location, notes)
  select x.id::uuid, c_op, x.slug, x.slug, x.name::jsonb, ('SRID=4326;POINT(' || x.lonlat || ')')::extensions.geography, x.notes::jsonb
    from (values
      (c_stop_hotel::text, 'hotel', '{"ja": "ホテルあさぎ神戸", "ja-Hrkt": "ほてるあさぎこうべ", "en": "Hotel Asagi Kobe"}',
       '135.203834 34.687857',
       '{"ja": "ホテル正面玄関の前です。お荷物はスタッフがお運びします。", "en": "In front of the main entrance. Our staff will help with your luggage."}'),
      (c_stop_sannomiya::text, 'sannomiya', '{"ja": "三宮 南側", "ja-Hrkt": "さんのみや みなみがわ", "en": "Sannomiya (south side)"}',
       '135.199036 34.693514',
       '{"ja": "JR三ノ宮駅とバスターミナルから南東へ歩いて約5分の通りです。", "en": "On the street about five minutes'' walk south-east of JR Sannomiya Station and the bus terminal."}'),
      (c_stop_shin_kobe::text, 'shin-kobe', '{"ja": "新神戸駅", "ja-Hrkt": "しんこうべえき", "en": "Shin-Kobe Station"}',
       '135.194946 34.705438',
       '{"ja": "新幹線の改札を出て1階へ降り、駅の南西側の歩道です。", "en": "From the Shinkansen gates go down to the ground floor: the pavement on the south-west side of the station."}')
    ) as x (id, slug, name, lonlat, notes)
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, slug = excluded.slug, name = excluded.name, location = excluded.location, notes = excluded.notes
    where (s.gtfs_id, s.slug, s.name, s.location::text, s.notes)
          is distinct from (excluded.gtfs_id, excluded.slug, excluded.name, excluded.location::text, excluded.notes);

  insert into public.route as r (id, operator_id, gtfs_id, slug, name, short_name, color, text_color, visibility, active, sort_order)
  values
    (c_route_1, c_op, 'shuttle-1', 'sannomiya-shuttle', '{"ja": "三宮シャトル", "ja-Hrkt": "さんのみやしゃとる", "en": "Sannomiya Shuttle"}', '1', '00777F', 'FFFFFF', 'public', true, 1),
    (c_route_2, c_op, 'shuttle-2', 'shin-kobe-shuttle', '{"ja": "新神戸シャトル", "ja-Hrkt": "しんこうべしゃとる", "en": "Shin-Kobe Shuttle"}', '2', 'C2410C', 'FFFFFF', 'public', true, 2)
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, slug = excluded.slug, name = excluded.name, short_name = excluded.short_name,
        color = excluded.color, text_color = excluded.text_color, visibility = excluded.visibility,
        active = excluded.active, sort_order = excluded.sort_order
    where (r.gtfs_id, r.slug, r.name, r.short_name, r.color, r.text_color, r.visibility, r.active, r.sort_order)
          is distinct from (excluded.gtfs_id, excluded.slug, excluded.name, excluded.short_name, excluded.color,
                            excluded.text_color, excluded.visibility, excluded.active, excluded.sort_order);

  insert into public.shape as sh (id, operator_id, gtfs_id, geom, source)
  values
    (c_shape_1, c_op, 'shuttle-1-loop', 'SRID=4326;LINESTRING(135.203834 34.687857, 135.203610 34.688033, 135.204065 34.688401, 135.206618 34.689777, 135.205504 34.690487, 135.205119 34.690810, 135.204834 34.691198, 135.204565 34.691943, 135.204319 34.692459, 135.204026 34.692778, 135.203264 34.693325, 135.203114 34.693490, 135.202949 34.693794, 135.202760 34.694829, 135.202403 34.695544, 135.198725 34.694022, 135.199036 34.693514, 135.200348 34.691394, 135.200623 34.691548, 135.201222 34.692229, 135.201496 34.692428, 135.203351 34.693262, 135.203486 34.693427, 135.204180 34.692890, 135.204478 34.692426, 135.204906 34.691276, 135.205134 34.690933, 135.205506 34.690589, 135.206732 34.689837, 135.204065 34.688401, 135.203610 34.688033, 135.203834 34.687857)', 'drawn'),
    (c_shape_2, c_op, 'shuttle-2-loop', 'SRID=4326;LINESTRING(135.203834 34.687857, 135.203610 34.688033, 135.204065 34.688401, 135.206618 34.689777, 135.205504 34.690487, 135.205119 34.690810, 135.204834 34.691198, 135.204565 34.691943, 135.204319 34.692459, 135.204026 34.692778, 135.203264 34.693325, 135.203114 34.693490, 135.202949 34.693794, 135.202760 34.694829, 135.201974 34.696314, 135.201314 34.697437, 135.201159 34.697595, 135.199911 34.699354, 135.199209 34.700642, 135.199192 34.700753, 135.198161 34.702345, 135.197667 34.702971, 135.196426 34.704919, 135.196205 34.705175, 135.196080 34.705233, 135.195529 34.705394, 135.195256 34.705309, 135.194946 34.705438, 135.195256 34.705309, 135.195529 34.705394, 135.195861 34.705300, 135.195909 34.705228, 135.196059 34.704193, 135.196928 34.704461, 135.197049 34.704303, 135.199699 34.700163, 135.200315 34.699127, 135.200818 34.698451, 135.202087 34.696364, 135.202834 34.694943, 135.202963 34.694494, 135.203034 34.693998, 135.203175 34.693698, 135.203317 34.693550, 135.204032 34.693035, 135.204284 34.692748, 135.204516 34.692337, 135.204906 34.691276, 135.205134 34.690933, 135.205506 34.690589, 135.206732 34.689837, 135.204065 34.688401, 135.203610 34.688033, 135.203834 34.687857)', 'drawn')
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, geom = excluded.geom, source = excluded.source
    where (sh.gtfs_id, sh.geom::text, sh.source) is distinct from (excluded.gtfs_id, excluded.geom::text, excluded.source);

  insert into public.trip_pattern as p (id, operator_id, route_id, shape_id, name, direction, archived_at)
  values
    (c_pat_1, c_op, c_route_1, c_shape_1, 'ホテル → 三宮 → ホテル', 0, null),
    (c_pat_2, c_op, c_route_2, c_shape_2, 'ホテル → 新神戸 → ホテル', 0, null)
  on conflict (id) do update
    set route_id = excluded.route_id, shape_id = excluded.shape_id, name = excluded.name,
        direction = excluded.direction, archived_at = null
    where (p.route_id, p.shape_id, p.name, p.direction, p.archived_at)
          is distinct from (excluded.route_id, excluded.shape_id, excluded.name, excluded.direction, null::timestamptz);

  -- A loop: the hotel stop is passed twice (first and last stop).
  perform pg_temp.put_pattern_stops(c_op, c_pat_1, c_shape_1, jsonb_build_array(
    jsonb_build_array(c_stop_hotel, 0, 0, 0),
    jsonb_build_array(c_stop_sannomiya, 16, 300, 360),
    jsonb_build_array(c_stop_hotel, 31, 630, 630)));
  perform pg_temp.put_pattern_stops(c_op, c_pat_2, c_shape_2, jsonb_build_array(
    jsonb_build_array(c_stop_hotel, 0, 0, 0),
    jsonb_build_array(c_stop_shin_kobe, 27, 420, 540),
    jsonb_build_array(c_stop_hotel, 53, 990, 990)));

  -- Every day; event days only on the dates added below (the 2nd and 4th
  -- Saturday of each month, Christmas Eve and New Year's Eve).
  insert into public.service_calendar as c (id, operator_id, gtfs_id, name, weekdays, start_date, end_date, skip_national_holidays)
  values
    (c_cal_daily, c_op, 'daily', '毎日', 127, '2026-12-01', '2027-12-31', false),
    (c_cal_event, c_op, 'event-days', 'イベント開催日', 0, '2026-12-01', '2027-12-31', false),
    -- Runs on no day: the crew-app demo trips (engine/tools/crew-demo.ts)
    -- get their one instance from that tool, never from the scheduler.
    (c_cal_crew_demo, c_op, 'crew-demo', 'クルーアプリのデモ', 0, '2026-12-01', '2027-12-31', false)
  on conflict (id) do update
    set gtfs_id = excluded.gtfs_id, name = excluded.name, weekdays = excluded.weekdays, start_date = excluded.start_date,
        end_date = excluded.end_date, skip_national_holidays = excluded.skip_national_holidays
    where (c.gtfs_id, c.name, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays)
          is distinct from (excluded.gtfs_id, excluded.name, excluded.weekdays, excluded.start_date,
                            excluded.end_date, excluded.skip_national_holidays);

  insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type, reason)
  select c_op, c_cal_event, d.day, d.day, 'added', 'イベント開催日'
    from (
      select distinct day::date as day
        from generate_series('2026-12-01'::date, '2027-12-31'::date, interval '1 day') as day
       where (extract(isodow from day) = 6 and (extract(day from day)::int - 1) / 7 in (1, 3))
          or to_char(day, 'MM-DD') in ('12-24', '12-31')
    ) as d
   where not exists (
     select 1 from public.calendar_exception e
      where e.calendar_id = c_cal_event and e.start_date = d.day and e.end_date = d.day and e.type = 'added');

  insert into public.vehicle as v (id, operator_id, name, capacity, active, sign_in_required, traccar_device_id)
  values
    (c_bus1, c_op, 'シャトル1', 24, true, false, 'bpd-' || encode(extensions.gen_random_bytes(16), 'hex')),
    (c_bus2, c_op, 'シャトル2', 24, true, false, 'bpd-' || encode(extensions.gen_random_bytes(16), 'hex'))
  on conflict (id) do update
    set name = excluded.name, capacity = excluded.capacity, active = true, sign_in_required = false,
        traccar_device_id = coalesce(v.traccar_device_id, excluded.traccar_device_id)
    where (v.name, v.capacity, v.active, v.sign_in_required, v.traccar_device_id is null)
          is distinct from (excluded.name, excluded.capacity, true, false, false);
  -- The crew-app demo bus (server#226): sign-in, so demo-drive leaves it to
  -- the crew app; no device ID of its own.
  insert into public.vehicle as v (id, operator_id, name, capacity, active, sign_in_required, traccar_device_id)
  values (c_bus3, c_op, 'シャトル3', 24, true, true, null)
  on conflict (id) do update
    set name = excluded.name, capacity = excluded.capacity, active = true, sign_in_required = true
    where (v.name, v.capacity, v.active, v.sign_in_required)
          is distinct from (excluded.name, excluded.capacity, true, true);

  -- 1: every 20 minutes 7:00–22:00; on event days also 22:20–23:20.
  -- 2: every 30 minutes 7:00–10:00 and 16:00–20:00, hourly in between.
  perform pg_temp.put_trips('d2000000', c_op, 1, 1, 'shuttle-1', c_pat_1, c_cal_daily, c_bus1,
    '{"ja": "ホテル（三宮経由）", "en": "Hotel (via Sannomiya)"}', pg_temp.every('07:00', '22:00', 20));
  perform pg_temp.put_trips('d2000000', c_op, 1, 2, 'shuttle-1-event', c_pat_1, c_cal_event, c_bus1,
    '{"ja": "ホテル（三宮経由・増便）", "en": "Hotel (via Sannomiya, extra)"}', pg_temp.every('22:20', '23:20', 20));
  perform pg_temp.put_trips('d2000000', c_op, 2, 1, 'shuttle-2', c_pat_2, c_cal_daily, c_bus2,
    '{"ja": "ホテル（新神戸経由）", "en": "Hotel (via Shin-Kobe)"}',
    pg_temp.every('07:00', '10:00', 30) || pg_temp.every('11:00', '15:00', 60) || pg_temp.every('16:00', '20:00', 30));

  insert into public.post as p (id, operator_id, route_id, category, title, body, published_at, expires_at, send_push)
  values
    ('d2000000-0000-4000-8000-000000000901', c_op, c_route_1, 'event',
     '{"ja": "イベントの日は夜の三宮シャトルを増便します", "en": "Extra late shuttles to Sannomiya on event days"}',
     '{"ja": "港でイベントがある日（毎月第2・第4土曜日、12月24日、12月31日）は、22時20分から23時20分まで20分ごとに増便します。", "en": "On event days at the harbour (the 2nd and 4th Saturday of each month, 24 and 31 December) extra shuttles leave every 20 minutes from 22:20 to 23:20."}',
     '2026-12-01T00:00:00Z', null, false),
    ('d2000000-0000-4000-8000-000000000902', c_op, c_route_2, 'general',
     '{"ja": "新幹線にお乗りのお客様へ", "en": "Taking the Shinkansen?"}',
     '{"ja": "新神戸駅まで約7分です。お荷物が多い場合は、発車の10分前までにロビーにお越しください。", "en": "Shin-Kobe Station is about 7 minutes away. With a lot of luggage, please be in the lobby 10 minutes before the shuttle leaves."}',
     '2026-12-01T00:00:00Z', null, false)
  on conflict (id) do update
    set route_id = excluded.route_id, category = excluded.category, title = excluded.title, body = excluded.body,
        published_at = excluded.published_at, expires_at = excluded.expires_at, send_push = excluded.send_push
    where (p.route_id, p.category, p.title, p.body, p.published_at, p.expires_at, p.send_push)
          is distinct from (excluded.route_id, excluded.category, excluded.title, excluded.body,
                            excluded.published_at, excluded.expires_at, excluded.send_push);

  -- Staff (personas.md): general manager, front desk manager, the shuttle
  -- driver (all three buses).
  perform pg_temp.put_staff(c_op, c_owner, 'lee@hotel-asagi-kobe.invalid', 'owner', 'リー');
  perform pg_temp.put_staff(c_op, c_desk, 'sato@hotel-asagi-kobe.invalid', 'editor', '佐藤');
  perform pg_temp.put_staff(c_op, c_driver, 'okada@hotel-asagi-kobe.invalid', 'driver', '岡田');
  insert into public.driver_vehicle (operator_id, user_id, vehicle_id)
  values (c_op, c_driver, c_bus1), (c_op, c_driver, c_bus2), (c_op, c_driver, c_bus3)
  on conflict do nothing;

  -- The QR sheet for the hotel stop (lobby and room cards).
  insert into public.print_sheet (id, operator_id, stop_id, label, created_by)
  values (c_sheet, c_op, c_stop_hotel, 'ロビーと客室のカード', null)
  on conflict (id) do nothing;

  select (now() at time zone 'Asia/Tokyo')::date into v_today;
  perform private.create_trip_instances(v_today, v_today + 1, c_op);

  select pc.code into v_code from public.public_code pc where pc.stop_id = c_stop_hotel and pc.revoked_at is null;
  raise notice 'ホテルあさぎ神戸: % routes, % trips, % staff. Hotel stop: buspilot.org/s/% (QR sheet %).',
    (select count(*) from public.route r where r.operator_id = c_op),
    (select count(*) from public.trip t where t.operator_id = c_op),
    (select count(*) from public.staff_role sr where sr.operator_id = c_op),
    v_code, c_sheet;
  end;
end
$main$;

