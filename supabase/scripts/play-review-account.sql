-- App review account for Google Play (#64). Run ONLY on the demo project
-- (buspilot-demo); it refuses to run anywhere the demo operator is missing
-- (a local stack with seed.sql has it too, which is fine).
--
-- Before running: add the user in the dashboard (Authentication → Users →
-- Add user → Create new user) with the address below, a long random
-- password (keep it in the password manager and Play Console only) and
-- "Auto Confirm User" on.
--
-- Then run this file in the dashboard's SQL editor, or with
--   psql "$DEMO_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/scripts/play-review-account.sql
--
-- It
-- 1. makes sure the demo operator (Kitano Demo International School) has
--    "Bus 2", active and needing sign-in (it adds it if missing). Keep that
--    bus for app review only: a review trip is always due on it, so a live
--    trip without a planned time doesn't start on it;
-- 2. makes the account a driver of the demo operator with that bus, and lists
--    it in private.review_account, the only accounts that may sign in with a
--    password;
-- 3. gives that bus a demo trip at any hour: a route "App review" with the
--    stops of the demo's Morning loop, a trip every hour from 00:00 to 23:00
--    every day (operator time), for two years from the day it runs. A
--    reviewer in any time zone then finds a trip that is due on the drive
--    screen. No rider sees the route: it is in no audience and its
--    visibility is "invited_eta" (staff see it in Office);
-- 4. makes sure the rider app's review code works: DEMO-KOBE-2026 (already
--    published in seed.sql) for the audience "Parents – morning route A",
--    with no expiry, no use limit and not revoked.
--
-- Safe to run again. A second run extends the calendar to two years from
-- that day, puts the review trips back on Bus 2, and clears an expiry, use
-- limit or revocation on DEMO-KOBE-2026; it adds nothing twice. Run it again
-- before the calendar ends (the last notice gives the date). If staff
-- deactivated the route or archived its pattern, it stops and says what to do.
--
-- Fixed IDs (seed.sql's scheme): route …0190, pattern …0390, calendar …0590,
-- trips …0900–…0923 (hour), Bus 2 …0702.
--
-- To remove: delete the user in the dashboard (its role and review entry go
-- with it); then delete the route "App review" (slug app-review) first and
-- the calendar "Every day (app review)" after it (the trips use the
-- calendar), in Office or SQL. The bus stays.

do $$
declare
  c_email constant text := 'play-review@buspilot.org';
  c_operator constant uuid := 'd0000000-0000-4000-8000-000000000001';
  c_operator_name constant text := 'Kitano Demo International School';
  -- Demo data: fixed IDs, so a second run finds what the first one made.
  c_bus2 constant uuid := 'd0000000-0000-4000-8000-000000000702';
  c_source_pattern constant uuid := 'd0000000-0000-4000-8000-000000000301';  -- Morning loop (seed)
  c_route constant uuid := 'd0000000-0000-4000-8000-000000000190';
  c_pattern constant uuid := 'd0000000-0000-4000-8000-000000000390';
  c_calendar constant uuid := 'd0000000-0000-4000-8000-000000000590';
  c_audience constant uuid := 'd0000000-0000-4000-8000-000000000601';  -- Parents – morning route A (seed)
  c_rider_code constant text := 'DEMO-KOBE-2026';  -- published in seed.sql on purpose
  v_invite public.invite_code%rowtype;
  v_user uuid;
  v_vehicle uuid;
  v_vehicle_name text;
  v_shape uuid;
  v_today date;
  v_until date;
  v_trips int;
begin
  if not exists (
    select 1 from public.operator o where o.id = c_operator and o.name ->> 'en' = c_operator_name
  ) then
    raise exception 'The demo operator % (%) is not here: run this only on the demo project.', c_operator_name, c_operator;
  end if;

  select u.id into v_user
    from auth.users u
   where lower(u.email) = c_email
     and not u.is_anonymous;
  if v_user is null then
    raise exception 'No user %: add it in the dashboard first (Authentication → Users → Add user, with a password, Auto Confirm User).', c_email;
  end if;
  if not exists (
    select 1 from auth.users u
     where u.id = v_user and u.encrypted_password is not null and u.encrypted_password <> ''
  ) then
    raise exception 'User % has no password: delete it and add it again with a password.', c_email;
  end if;
  if not exists (select 1 from auth.users u where u.id = v_user and u.email_confirmed_at is not null) then
    raise exception 'User % is not confirmed: delete it and add it again with Auto Confirm User on.', c_email;
  end if;

  -- 1. "Bus 2", the review bus (the Play Console text names it): the one with
  -- the fixed ID, else the demo operator's bus named "Bus 2", else a new one.
  select v.id, v.name into v_vehicle, v_vehicle_name
    from public.vehicle v
   where v.operator_id = c_operator
     and (v.id = c_bus2 or v.name = 'Bus 2')
   order by (v.id = c_bus2) desc, v.created_at, v.id
   limit 1;
  if v_vehicle is null then
    insert into public.vehicle (id, operator_id, name, sign_in_required)
    values (c_bus2, c_operator, 'Bus 2', true)
    returning id, name into v_vehicle, v_vehicle_name;
    raise notice 'Added % (%), a bus that needs sign-in.', v_vehicle_name, v_vehicle;
  elsif v_vehicle_name <> 'Bus 2' then
    raise exception 'Bus % is now called "%": the Play Console text says "Bus 2". Rename it back in Office (Buses), then run this again.', v_vehicle, v_vehicle_name;
  elsif not exists (select 1 from public.vehicle v where v.id = v_vehicle and v.active and v.sign_in_required) then
    raise exception 'Bus 2 (%) is inactive or needs no sign-in: switch it back in Office (Buses), then run this again.', v_vehicle;
  end if;

  -- 2. The account: a driver of the demo operator with exactly this bus.
  -- Refuses (trigger) if the user already has another role anywhere.
  insert into private.review_account (user_id, operator_id)
  values (v_user, c_operator)
  on conflict (user_id) do update set operator_id = excluded.operator_id;

  insert into public.staff_role (operator_id, user_id, role, display_name)
  values (c_operator, v_user, 'driver', 'App review')
  on conflict (operator_id, user_id) do nothing;

  -- Exactly this bus, also when a later run picks another one.
  delete from public.driver_vehicle dv
   where dv.user_id = v_user and dv.vehicle_id <> v_vehicle;
  insert into public.driver_vehicle (operator_id, user_id, vehicle_id)
  values (c_operator, v_user, v_vehicle)
  on conflict do nothing;

  -- 3. A trip every hour on that bus, on a route no rider sees.
  select (now() at time zone o.timezone)::date into v_today from public.operator o where o.id = c_operator;
  v_until := (v_today + interval '2 years')::date;

  if not exists (select 1 from public.trip_pattern p where p.id = c_pattern) then
    if not exists (select 1 from public.pattern_stop ps where ps.pattern_id = c_source_pattern) then
      raise exception 'The demo pattern "Morning loop" (%) is missing or has no stops: the review trips copy its stops.', c_source_pattern;
    end if;
    -- Hourly trips are always due only if a trip lasts at least 15 minutes
    -- (window: 15 minutes before the start to 30 minutes after the end).
    if (select max(ps.arrival_offset) from public.pattern_stop ps where ps.pattern_id = c_source_pattern) < 15 * 60 then
      raise exception 'The demo pattern "Morning loop" (%) takes less than 15 minutes: hourly review trips would leave gaps.', c_source_pattern;
    end if;
    if exists (
      select 1 from public.route r
       where r.operator_id = c_operator and r.id <> c_route and (r.slug = 'app-review' or r.gtfs_id = 'app-review')
    ) or exists (
      select 1 from public.route_slug_history h where h.operator_id = c_operator and h.slug = 'app-review' and h.route_id <> c_route
    ) then
      raise exception 'Another route uses (or used) the slug or GTFS ID "app-review": rename it in Office, then run this again.';
    end if;
    -- The review pattern shares the Morning loop's shape: that shape can't be
    -- deleted while the review route exists.
    select p.shape_id into v_shape from public.trip_pattern p where p.id = c_source_pattern;

    -- invited_eta and no audience: riders never see it, whatever the
    -- operator's default visibility becomes.
    insert into public.route (id, operator_id, gtfs_id, slug, name, short_name, color, text_color, visibility, sort_order)
    values (c_route, c_operator, 'app-review', 'app-review',
            '{"en": "App review", "ja": "アプリ審査"}', 'R', '6B7280', 'FFFFFF', 'invited_eta', 1000)
    on conflict (id) do nothing;

    insert into public.trip_pattern (id, operator_id, route_id, shape_id, name, direction)
    values (c_pattern, c_operator, c_route, v_shape, 'App review loop', 0);

    insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset, dist_along_shape)
    select c_operator, c_pattern, ps.stop_sequence, ps.stop_id, ps.arrival_offset, ps.departure_offset, ps.dist_along_shape
      from public.pattern_stop ps
     where ps.pattern_id = c_source_pattern;
  end if;

  -- A later run repairs nothing here: say so if staff changed it in Office.
  if not exists (
    select 1
      from public.trip_pattern p
      join public.route r on r.id = p.route_id
     where p.id = c_pattern and p.route_id = c_route and r.active and p.archived_at is null
       and exists (select 1 from public.pattern_stop ps where ps.pattern_id = p.id)
  ) then
    raise exception 'The route "App review" (%) is inactive, its pattern (%) is archived, moved or has no stops: delete the route and the calendar "Every day (app review)", then run this again.', c_route, c_pattern;
  end if;

  -- Every day, national holidays included, for two years from today.
  insert into public.service_calendar (id, operator_id, gtfs_id, name, weekdays, start_date, end_date, skip_national_holidays)
  values (c_calendar, c_operator, 'app-review-every-day', 'Every day (app review)', 127, v_today, v_until, false)
  on conflict (id) do update
    set end_date = greatest(public.service_calendar.end_date, excluded.end_date);

  -- A trip every hour: with the engine's trip window (15 minutes before the
  -- start to 30 minutes after the end of a 25-minute trip), one is always due.
  insert into public.trip (id, operator_id, gtfs_id, pattern_id, service_calendar_id, start_time, headsign, vehicle_id)
  select ('d0000000-0000-4000-8000-0000000009' || lpad(h::text, 2, '0'))::uuid,
         c_operator, 'app-review-' || lpad(h::text, 2, '0') || '00', c_pattern, c_calendar, h * 3600,
         '{"en": "School", "ja": "学校"}', v_vehicle
    from generate_series(0, 23) as h
  on conflict (id) do update
    set vehicle_id = excluded.vehicle_id;

  -- Today's and tomorrow's runs of the demo operator now, instead of at the
  -- scheduler's next run (it would make the same ones).
  perform private.create_trip_instances(v_today, v_today + 1, c_operator);

  -- 4. The rider app's review code: the demo code published in seed.sql
  -- (DEMO-KOBE-2026, audience "Parents – morning route A"), never expiring,
  -- no use limit, not revoked.
  if not exists (select 1 from public.audience a where a.id = c_audience and a.operator_id = c_operator) then
    raise exception 'The demo audience % is missing: the rider review code joins it.', c_audience;
  end if;
  if not exists (
    select 1 from public.audience_route ar
      join public.route r on r.id = ar.route_id
     where ar.audience_id = c_audience and r.active
  ) then
    raise exception 'The demo audience % has no active route: a rider who joins with % would see nothing. Give it route A in Office.', c_audience, c_rider_code;
  end if;
  select ic.* into v_invite
    from public.invite_code ic
   where ic.code_hash = private.hash_invite_code(c_rider_code);
  if not found then
    insert into public.invite_code (operator_id, audience_id, code_hash, label)
    values (c_operator, c_audience, private.hash_invite_code(c_rider_code), 'Demo code (published in the repository)');
    raise notice 'Added the rider demo code % (no expiry, no use limit).', c_rider_code;
  elsif v_invite.operator_id <> c_operator or v_invite.audience_id <> c_audience then
    raise exception 'The rider demo code % is for another operator or audience (%, %): check it by hand.', c_rider_code, v_invite.operator_id, v_invite.audience_id;
  elsif v_invite.expires_at is not null or v_invite.max_uses is not null or v_invite.revoked_at is not null then
    update public.invite_code
       set expires_at = null, max_uses = null, revoked_at = null
     where id = v_invite.id;
    raise notice 'The rider demo code % had an expiry, use limit or revocation (%, %, %); all removed.',
      c_rider_code, v_invite.expires_at, v_invite.max_uses, v_invite.revoked_at;
  end if;

  select count(*) into v_trips
    from public.trip t
   where t.operator_id = c_operator
     and t.vehicle_id = v_vehicle;

  raise notice 'Review account % is a driver of % with %. That bus has % trip(s) in the timetable; the hourly review trips run until % (run this again before then).',
    c_email, c_operator_name, v_vehicle_name, v_trips,
    (select c.end_date from public.service_calendar c where c.id = c_calendar);
end
$$;
