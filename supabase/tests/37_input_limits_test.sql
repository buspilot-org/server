-- Size limits for user input (server#98, 20261223100000_input_limits.sql):
-- each limit at the limit (accepted) and one over (refused), with the error
-- the apps recognise. Routes per follow are tested by direct inserts (the demo operator has
-- one route, so follow_stop cannot pass 50). Uses the demo operator from seed.sql (stops 201-205,
-- route 101, pattern 301, audience 601).
begin;
create extension if not exists pgtap with schema extensions;
select plan(83);

-- A string of n characters (multibyte, as Japanese names are).
create function pg_temp.s(n integer) returns text language sql as $$ select repeat('あ', n) $$;
grant execute on all functions in schema pg_temp to authenticated;

-- Staff (an editor) and a rider device (member of audience 601).
insert into auth.users (id) values ('e9800000-0000-4000-8000-000000000001');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e9800000-0000-4000-8000-000000000001', 'editor');
insert into auth.users (id, is_anonymous) values ('f9800000-0000-4000-8000-00000000000a', true);
insert into public.device (id) values ('f9800000-0000-4000-8000-00000000000a');
insert into public.membership (operator_id, device_id, audience_id) values
  ('d0000000-0000-4000-8000-000000000001', 'f9800000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-000000000601');

-- =============================================================================
-- Text sizes (as an editor, through the Data API role)
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e9800000-0000-4000-8000-000000000001", "role": "authenticated"}', true);

select lives_ok(
  format($$ update public.stop set name = jsonb_build_object('ja', %L, 'en', 'x') where id = 'd0000000-0000-4000-8000-000000000201' $$, pg_temp.s(500)),
  'a stop name of 500 characters is accepted'
);
select throws_ok(
  format($$ update public.stop set name = jsonb_build_object('ja', %L) where id = 'd0000000-0000-4000-8000-000000000201' $$, pg_temp.s(501)),
  '23514', 'new row for relation "stop" violates check constraint "stop_name_size"',
  'a stop name of 501 characters is refused (stop_name_size)'
);
select throws_ok(
  $$ update public.stop set name = (select jsonb_object_agg('q' || chr(96 + g), 'x') from generate_series(1, 11) g)
      where id = 'd0000000-0000-4000-8000-000000000201' $$,
  '23514', 'new row for relation "stop" violates check constraint "stop_name_size"',
  'a name in 11 languages is refused'
);
select throws_ok(
  format($$ update public.stop set notes = jsonb_build_object('ja', %L) where id = 'd0000000-0000-4000-8000-000000000201' $$, pg_temp.s(2001)),
  '23514', null, 'stop notes over 2000 characters are refused'
);
select lives_ok(
  format($$ update public.route set name = jsonb_build_object('ja', %L), short_name = %L where id = 'd0000000-0000-4000-8000-000000000101' $$,
         pg_temp.s(500), pg_temp.s(100)),
  'a route name of 500 and a short name of 100 characters are accepted'
);
select throws_ok(
  format($$ update public.route set short_name = %L where id = 'd0000000-0000-4000-8000-000000000101' $$, pg_temp.s(101)),
  '23514', null, 'a route short name over 100 characters is refused'
);
select lives_ok(
  format($$ insert into public.post (operator_id, title, body, published_at)
            values ('d0000000-0000-4000-8000-000000000001', jsonb_build_object('ja', %L), jsonb_build_object('ja', %L), now()) $$,
         pg_temp.s(200), pg_temp.s(10000)),
  'a post with a title of 200 and a body of 10000 characters is accepted'
);
select throws_ok(
  format($$ insert into public.post (operator_id, title, body, published_at)
            values ('d0000000-0000-4000-8000-000000000001', '{"ja": "t"}', jsonb_build_object('ja', %L), now()) $$, pg_temp.s(10001)),
  '23514', null, 'a post body over 10000 characters is refused'
);
select throws_ok(
  format($$ insert into public.post (operator_id, title, body, published_at)
            values ('d0000000-0000-4000-8000-000000000001', jsonb_build_object('ja', %L), '{"ja": "b"}', now()) $$, pg_temp.s(201)),
  '23514', null, 'a post title over 200 characters is refused'
);
select throws_ok(
  format($$ update public.audience set name = jsonb_build_object('ja', %L) where id = 'd0000000-0000-4000-8000-000000000601' $$, pg_temp.s(201)),
  '23514', null, 'an audience name over 200 characters is refused'
);
select throws_ok(
  format($$ update public.vehicle set name = %L where operator_id = 'd0000000-0000-4000-8000-000000000001' $$, pg_temp.s(101)),
  '23514', null, 'a vehicle name over 100 characters is refused'
);
select throws_ok(
  format($$ update public.trip_pattern set name = %L where id = 'd0000000-0000-4000-8000-000000000301' $$, pg_temp.s(201)),
  '23514', null, 'a pattern name over 200 characters is refused'
);
select throws_ok(
  format($$ update public.trip set headsign = jsonb_build_object('ja', %L) where operator_id = 'd0000000-0000-4000-8000-000000000001' $$, pg_temp.s(501)),
  '23514', null, 'a headsign over 500 characters is refused'
);
select throws_ok(
  format($$ update public.service_calendar set name = %L where operator_id = 'd0000000-0000-4000-8000-000000000001' $$, pg_temp.s(201)),
  '23514', null, 'a calendar name over 200 characters is refused'
);
select throws_ok(
  format($$ update public.calendar_exception set reason = %L where operator_id = 'd0000000-0000-4000-8000-000000000001' $$, pg_temp.s(201)),
  '23514', null, 'a calendar exception reason over 200 characters is refused'
);
select throws_ok(
  format($$ insert into public.operator_link (operator_id, label, url) values
            ('d0000000-0000-4000-8000-000000000001', '{"en": "x"}', %L) $$, 'https://example.org/' || repeat('a', 2029)),
  '23514', null, 'a link URL over 2048 characters is refused'
);
select throws_ok(
  format($$ select public.create_invite_code('d0000000-0000-4000-8000-000000000601', %L) $$, pg_temp.s(201)),
  '23514', null, 'an invite code label over 200 characters is refused (create_invite_code)'
);
select lives_ok(
  format($$ select public.create_invite_code('d0000000-0000-4000-8000-000000000601', %L) $$, pg_temp.s(200)),
  'an invite code label of 200 characters is accepted'
);
select throws_ok(
  format($$ insert into public.trip_instance (operator_id, service_date, kind, status, title)
            values ('d0000000-0000-4000-8000-000000000001', current_date, 'live', 'planned', jsonb_build_object('ja', %L)) $$, pg_temp.s(201)),
  '23514', null, 'a live trip title over 200 characters is refused'
);

-- At the limit (one test per column) for the limits tested above only one over.
select lives_ok(
  format($$ update public.stop set notes = jsonb_build_object('ja', %1$L) where id = 'd0000000-0000-4000-8000-000000000201';
            update public.audience set name = jsonb_build_object('ja', %2$L) where id = 'd0000000-0000-4000-8000-000000000601';
            update public.vehicle set name = %3$L where operator_id = 'd0000000-0000-4000-8000-000000000001';
            update public.trip_pattern set name = %2$L where id = 'd0000000-0000-4000-8000-000000000301';
            update public.trip set headsign = jsonb_build_object('ja', %4$L) where operator_id = 'd0000000-0000-4000-8000-000000000001';
            update public.service_calendar set name = %2$L where operator_id = 'd0000000-0000-4000-8000-000000000001';
            update public.calendar_exception set reason = %2$L where operator_id = 'd0000000-0000-4000-8000-000000000001' $$,
         pg_temp.s(2000), pg_temp.s(200), pg_temp.s(100), pg_temp.s(500)),
  'notes 2000, audience, pattern, calendar names and reasons 200, vehicle name 100, headsign 500: accepted'
);
select lives_ok(
  format($$ insert into public.operator_link (operator_id, label, url) values
            ('d0000000-0000-4000-8000-000000000001', jsonb_build_object('ja', %L), %L) $$,
         pg_temp.s(200), 'https://example.org/' || repeat('a', 2028)),
  'a link label of 200 and a URL of 2048 characters are accepted'
);
select throws_ok(
  format($$ insert into public.operator_link (operator_id, label, url) values
            ('d0000000-0000-4000-8000-000000000001', jsonb_build_object('ja', %L), 'https://example.org/') $$, pg_temp.s(201)),
  '23514', 'new row for relation "operator_link" violates check constraint "operator_link_label_size"',
  'a link label over 200 characters is refused'
);
select lives_ok(
  format($$ insert into public.trip_instance (operator_id, service_date, kind, status, title)
            values ('d0000000-0000-4000-8000-000000000001', current_date, 'live', 'planned', jsonb_build_object('ja', %L)) $$, pg_temp.s(200)),
  'a live trip title of 200 characters is accepted'
);
select lives_ok(
  format($$ insert into public.tag (operator_id, tag_uid) values ('d0000000-0000-4000-8000-000000000001', %L) $$,
         'ibeacon:' || repeat('a', 192)),
  'a tag uid of 200 characters is accepted'
);
select throws_ok(
  format($$ insert into public.tag (operator_id, tag_uid) values ('d0000000-0000-4000-8000-000000000001', %L) $$,
         'ibeacon:' || repeat('a', 193)),
  '23514', 'new row for relation "tag" violates check constraint "tag_tag_uid_size"',
  'a tag uid over 200 characters is refused'
);
select lives_ok(
  format($$ insert into public.planned_shift (operator_id, service_date, starts_at, ends_at, note) values ('d0000000-0000-4000-8000-000000000001', current_date, now(), now() + interval '1 hour', %L) $$,
         pg_temp.s(2000)),
  'a planned shift note of 2000 characters is accepted'
);
select throws_ok(
  format($$ insert into public.planned_shift (operator_id, service_date, starts_at, ends_at, note) values ('d0000000-0000-4000-8000-000000000001', current_date, now(), now() + interval '1 hour', %L) $$,
         pg_temp.s(2001)),
  '23514', 'new row for relation "planned_shift" violates check constraint "planned_shift_note_size"',
  'a planned shift note over 2000 characters is refused'
);

-- Checklists: name, labels, help, choices, number of items.
reset role;
insert into public.checklist (id, operator_id, name, moment) values
  ('d0000000-0000-4000-8000-00000000c101', 'd0000000-0000-4000-8000-000000000001', '{"en": "Daily"}', 'shift_start');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e9800000-0000-4000-8000-000000000001", "role": "authenticated"}', true);

select throws_ok(
  format($$ update public.checklist set name = jsonb_build_object('ja', %L) where id = 'd0000000-0000-4000-8000-00000000c101' $$, pg_temp.s(201)),
  '23514', null, 'a checklist name over 200 characters is refused'
);
select lives_ok(
  format($$ update public.checklist set name = jsonb_build_object('ja', %L) where id = 'd0000000-0000-4000-8000-00000000c101' $$, pg_temp.s(200)),
  'a checklist name of 200 characters is accepted'
);
select lives_ok(
  format($$ insert into public.checklist_item (operator_id, checklist_id, label, help, kind) values
            ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c101', jsonb_build_object('ja', %L), jsonb_build_object('ja', %L), 'yes_no') $$,
         pg_temp.s(200), pg_temp.s(2000)),
  'a checklist item label of 200 and help of 2000 characters are accepted'
);
select throws_ok(
  format($$ insert into public.checklist_item (operator_id, checklist_id, label, kind) values
            ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c101', jsonb_build_object('ja', %L), 'yes_no') $$,
         pg_temp.s(201)),
  '23514', 'new row for relation "checklist_item" violates check constraint "checklist_item_label_size"',
  'a checklist item label over 200 characters is refused'
);
select throws_ok(
  format($$ insert into public.checklist_item (operator_id, checklist_id, label, kind, options) values
            ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c101', '{"en": "Pick"}', 'choice',
             jsonb_build_array(jsonb_build_object('value', 'a', 'label', jsonb_build_object('ja', %L)))) $$,
         pg_temp.s(201)),
  '23514', 'new row for relation "checklist_item" violates check constraint "checklist_item_options_size"',
  'a choice label over 200 characters is refused'
);
select throws_ok(
  format($$ insert into public.checklist_item (operator_id, checklist_id, label, help, kind) values
            ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c101', '{"en": "Q"}', jsonb_build_object('ja', %L), 'yes_no') $$,
         pg_temp.s(2001)),
  '23514', null, 'checklist help over 2000 characters is refused'
);
select lives_ok(
  $$ insert into public.checklist_item (operator_id, checklist_id, label, kind, options) values
       ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c101', '{"en": "Pick"}', 'choice',
        (select jsonb_agg(jsonb_build_object('value', 'v' || g, 'label', jsonb_build_object('en', 'V' || g))) from generate_series(1, 50) g)) $$,
  'a choice item with 50 options is accepted'
);
select throws_ok(
  $$ insert into public.checklist_item (operator_id, checklist_id, label, kind, options) values
       ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c101', '{"en": "Pick"}', 'choice',
        (select jsonb_agg(jsonb_build_object('value', 'v' || g, 'label', jsonb_build_object('en', 'V' || g))) from generate_series(1, 51) g)) $$,
  '23514', 'new row for relation "checklist_item" violates check constraint "checklist_item_options_size"',
  'a choice item with 51 options is refused'
);
select lives_ok(
  $$ insert into public.checklist_item (operator_id, checklist_id, label, kind, position)
     select 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c101', jsonb_build_object('en', 'Q' || g), 'yes_no', g
       from generate_series(3, 100) g $$,
  'a checklist of 100 items is accepted'
);
select throws_ok(
  $$ insert into public.checklist_item (operator_id, checklist_id, label, kind, position) values
       ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c101', '{"en": "Q101"}', 'yes_no', 101) $$,
  '54000', 'limit exceeded: items per checklist (at most 100)',
  'item 101 is refused (54000)'
);

-- Pattern stops through save_pattern_stops: the whole save is refused.
select lives_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null,
       (select jsonb_agg(jsonb_build_object('stop_sequence', null, 'stop_id', 'd0000000-0000-4000-8000-00000000020' || (1 + g % 5),
                                            'arrival_offset', g * 60, 'departure_offset', g * 60) order by g)
          from generate_series(1, 500) g)) $$,
  'a pattern of 500 stops is saved'
);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null,
       (select jsonb_agg(jsonb_build_object('stop_sequence', null, 'stop_id', 'd0000000-0000-4000-8000-00000000020' || (1 + g % 5),
                                            'arrival_offset', g * 60, 'departure_offset', g * 60) order by g)
          from generate_series(1, 501) g)) $$,
  '54000', null, 'a pattern of 501 stops is refused'
);
select is((select count(*) from public.pattern_stop where pattern_id = 'd0000000-0000-4000-8000-000000000301'), 500::bigint,
  'the refused save changed nothing');
select throws_ok(
  $$ select private.raise_limit('x', 'y', 1) $$,
  '42501', null, 'the API roles cannot call private.raise_limit'
);

-- Live trips through save_live_trip.
select lives_ok(
  $$ select set_config('test.lt', (public.save_live_trip(
       p_operator_id => 'd0000000-0000-4000-8000-000000000001',
       p_title => '{"en": "Tour"}',
       p_service_date => current_date,
       p_stops => (select jsonb_agg(jsonb_build_object('stop_id', 'd0000000-0000-4000-8000-00000000020' || (1 + g % 5), 'stop_sequence', g) order by g)
                     from generate_series(1, 200) g),
       p_audiences => '[{"audience_id": "d0000000-0000-4000-8000-000000000601"}]'
     ) -> 'trip' ->> 'id'), true) $$,
  'a live trip with 200 planned stops is saved'
);
select throws_ok(
  $$ select public.save_live_trip(
       p_operator_id => 'd0000000-0000-4000-8000-000000000001',
       p_title => '{"en": "Long tour"}',
       p_service_date => current_date,
       p_stops => (select jsonb_agg(jsonb_build_object('stop_id', 'd0000000-0000-4000-8000-00000000020' || (1 + g % 5), 'stop_sequence', g) order by g)
                     from generate_series(1, 201) g),
       p_audiences => '[]'
     ) $$,
  '54000', 'limit exceeded: stops per live trip (at most 200)',
  'a live trip with 201 planned stops is refused'
);

-- =============================================================================
-- Audiences per live trip (as postgres, the editor sees too few audiences)
-- =============================================================================
reset role;
insert into public.audience (id, operator_id, name)
select ('d0000000-0000-4000-8000-0000000a' || lpad(g::text, 4, '0'))::uuid, 'd0000000-0000-4000-8000-000000000001', jsonb_build_object('en', 'A' || g)
  from generate_series(1, 51) g;
insert into public.trip_instance (id, operator_id, service_date, kind, status, title) values
  ('d0000000-0000-4000-8000-00000000c201', 'd0000000-0000-4000-8000-000000000001', current_date, 'live', 'planned', '{"en": "Game"}');
select lives_ok(
  $$ insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id)
     select 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c201', ('d0000000-0000-4000-8000-0000000a' || lpad(g::text, 4, '0'))::uuid
       from generate_series(1, 50) g $$,
  '50 audiences on a live trip are accepted'
);
select throws_ok(
  $$ insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id) values
       ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c201', 'd0000000-0000-4000-8000-0000000a0051') $$,
  '54000', 'limit exceeded: audiences per live trip (at most 50)',
  'audience 51 is refused'
);

-- Checklist text answers (written by submit_checklist).
select lives_ok(
  format($$ insert into public.checklist_record (operator_id, checklist_name, moment, vehicle_name, answers, passed, blocking_failed)
            values ('d0000000-0000-4000-8000-000000000001', '{"en": "C"}', 'shift_start', 'V',
                    jsonb_build_array(jsonb_build_object('kind', 'text', 'value', %L)), true, false) $$, pg_temp.s(1000)),
  'a text answer of 1000 characters is accepted'
);
select throws_ok(
  format($$ insert into public.checklist_record (operator_id, checklist_name, moment, vehicle_name, answers, passed, blocking_failed)
            values ('d0000000-0000-4000-8000-000000000001', '{"en": "C"}', 'shift_start', 'V',
                    jsonb_build_array(jsonb_build_object('kind', 'text', 'value', %L)), true, false) $$, pg_temp.s(1001)),
  '22023', 'answer too long (at most 1000 characters)',
  'a text answer over 1000 characters is refused'
);

-- Names written by imports (service role) meet the same limits.
select throws_ok(
  format($$ insert into public.stop (operator_id, name, location) values
            ('d0000000-0000-4000-8000-000000000001', jsonb_build_object('ja', %L), 'SRID=4326;POINT(135 34.7)') $$, pg_temp.s(501)),
  '23514', null, 'imports cannot write a stop name over 500 characters either'
);
select throws_ok(
  format($$ update public.route set gtfs_id = %L where id = 'd0000000-0000-4000-8000-000000000101' $$, repeat('x', 256)),
  '23514', null, 'a GTFS id over 255 characters is refused'
);
select throws_ok(
  $$ update public.operator set languages = array['ja','en','zh','ko','pt','es','vi','tl','fr','de','it']
      where id = 'd0000000-0000-4000-8000-000000000001' $$,
  '23514', null, 'more than 10 operator languages are refused'
);
select throws_ok(
  format($$ update public.operator set branding = jsonb_build_object('logo_url', %L) where id = 'd0000000-0000-4000-8000-000000000001' $$,
         'https://example.org/' || repeat('a', 2029)),
  '23514', null, 'a branding URL over 2048 characters is refused'
);

-- operator.plan references public.plan (server#165): a plan with a key of 64.
insert into public.plan (key, name, entitlements)
  values (repeat('p', 64), '{"en": "Long"}', private.unlimited_entitlements());
select lives_ok(
  format($$ update public.operator set name = jsonb_build_object('ja', %L), timezone = 'Asia/Tokyo', plan = %L,
              languages = array['ja','en','zh','ko','pt','es','vi','tl','fr','de'],
              branding = jsonb_build_object('logo_url', %L)
             where id = 'd0000000-0000-4000-8000-000000000001' $$,
         pg_temp.s(500), repeat('p', 64), 'https://example.org/' || repeat('a', 2028)),
  'an operator name of 500, a plan of 64, 10 languages and a branding URL of 2048 are accepted'
);
select throws_ok(
  format($$ update public.operator set name = jsonb_build_object('ja', %L) where id = 'd0000000-0000-4000-8000-000000000001' $$, pg_temp.s(501)),
  '23514', 'new row for relation "operator" violates check constraint "operator_name_size"',
  'an operator name over 500 characters is refused'
);
select throws_ok(
  format($$ update public.operator set plan = %L where id = 'd0000000-0000-4000-8000-000000000001' $$, repeat('p', 65)),
  '23514', 'new row for relation "operator" violates check constraint "operator_plan_size"',
  'an operator plan over 64 characters is refused'
);
select throws_ok(
  format($$ update public.operator set timezone = %L where id = 'd0000000-0000-4000-8000-000000000001' $$, repeat('t', 65)),
  '23514', null, 'an operator time zone over 64 characters is refused'
);
select lives_ok(
  format($$ update public.stop set gtfs_id = %1$L where id = 'd0000000-0000-4000-8000-000000000201';
            update public.route set gtfs_id = %1$L where id = 'd0000000-0000-4000-8000-000000000101' $$, repeat('x', 255)),
  'GTFS ids of 255 characters are accepted'
);
select throws_ok(
  format($$ update public.stop set gtfs_id = %L where id = 'd0000000-0000-4000-8000-000000000201' $$, repeat('x', 256)),
  '23514', 'new row for relation "stop" violates check constraint "stop_gtfs_id_size"',
  'a stop GTFS id over 255 characters is refused'
);
select throws_ok(
  format($$ update public.trip set gtfs_id = %L where operator_id = 'd0000000-0000-4000-8000-000000000001' $$, repeat('x', 256)),
  '23514', 'new row for relation "trip" violates check constraint "trip_gtfs_id_size"',
  'a trip GTFS id over 255 characters is refused'
);
select throws_ok(
  format($$ update public.service_calendar set gtfs_id = %L where operator_id = 'd0000000-0000-4000-8000-000000000001' $$, repeat('x', 256)),
  '23514', 'new row for relation "service_calendar" violates check constraint "service_calendar_gtfs_id_size"',
  'a calendar GTFS id over 255 characters is refused'
);
select throws_ok(
  format($$ update public.shape set gtfs_id = %L where operator_id = 'd0000000-0000-4000-8000-000000000001' $$, repeat('x', 256)),
  '23514', 'new row for relation "shape" violates check constraint "shape_gtfs_id_size"',
  'a shape GTFS id over 255 characters is refused'
);
select throws_ok(
  format($$ insert into public.vehicle_credential (operator_id, vehicle_id, label, token_hash)
            select operator_id, id, %L, 'h' from public.vehicle where operator_id = 'd0000000-0000-4000-8000-000000000001' limit 1 $$, pg_temp.s(201)),
  '23514', 'new row for relation "vehicle_credential" violates check constraint "vehicle_credential_label_size"',
  'a credential label over 200 characters is refused'
);
select throws_ok(
  format($$ insert into public.vehicle_credential (operator_id, vehicle_id, label, token_hash)
            select operator_id, id, 'l', %L from public.vehicle where operator_id = 'd0000000-0000-4000-8000-000000000001' limit 1 $$, repeat('h', 201)),
  '23514', 'new row for relation "vehicle_credential" violates check constraint "vehicle_credential_token_hash_size"',
  'a credential token hash over 200 characters is refused'
);
select throws_ok(
  $$ insert into public.checklist_item (operator_id, checklist_id, label, kind, options, expected, position) values
       ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c101', '{"en": "Pick"}', 'choice',
        (select jsonb_agg(jsonb_build_object('value', 'v' || g, 'label', jsonb_build_object('en', 'V' || g))) from generate_series(1, 50) g),
        (select jsonb_agg('v' || g) || '["v1"]'::jsonb from generate_series(1, 50) g), 0) $$,
  '23514', null, 'more than 50 expected choices are refused'
);
select lives_ok(
  $$ insert into public.route_recording (operator_id, suggested_stops)
     values ('d0000000-0000-4000-8000-000000000001', (select jsonb_agg(g) from generate_series(1, 500) g)) $$,
  '500 suggested stops are accepted'
);
select throws_ok(
  $$ insert into public.route_recording (operator_id, suggested_stops)
     values ('d0000000-0000-4000-8000-000000000001', (select jsonb_agg(g) from generate_series(1, 501) g)) $$,
  '23514', 'new row for relation "route_recording" violates check constraint "route_recording_suggested_stops_size"',
  '501 suggested stops are refused'
);
select throws_ok(
  $$ insert into public.route_recording (operator_id, suggested_stops)
     values ('d0000000-0000-4000-8000-000000000001', jsonb_build_array(repeat('x', 262144))) $$,
  '23514', null, 'suggested stops over 256 KiB are refused'
);

-- =============================================================================
-- Rider device: push token, trigger value, follows
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9800000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);

select lives_ok(
  format($$ update public.device set push_token = %L where id = 'f9800000-0000-4000-8000-00000000000a' $$, repeat('t', 1024)),
  'a push token of 1024 characters is accepted'
);
select throws_ok(
  format($$ update public.device set push_token = %L where id = 'f9800000-0000-4000-8000-00000000000a' $$, repeat('t', 1025)),
  '23514', 'new row for relation "device" violates check constraint "device_push_token_size"',
  'a push token over 1024 characters is refused'
);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', p_trigger => 'minutes', p_trigger_value => 120) $$,
  'an alert 120 minutes before is accepted'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', p_trigger => 'minutes', p_trigger_value => 121) $$,
  '23514', null, 'an alert 121 minutes before is refused'
);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', p_trigger => 'stops', p_trigger_value => 50) $$,
  'an alert 50 stops before is accepted'
);
select throws_ok(
  $$ update public.subscription set trigger_value = 51 where trigger = 'stops' $$,
  '23514', 'new row for relation "subscription" violates check constraint "subscription_trigger_value_size"',
  'an alert 51 stops before is refused (update)'
);

-- Up to 100 follows (2 so far); the 101st is refused, also through follow_stop.
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203') from generate_series(3, 100) $$,
  'a device may have 100 follows'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000204') $$,
  '54000', 'limit exceeded: follows per device (at most 100)',
  'follow 101 is refused (follow_stop)'
);
select throws_ok(
  $$ insert into public.subscription (operator_id, device_id, scope, stop_id)
     values ('d0000000-0000-4000-8000-000000000001', 'f9800000-0000-4000-8000-00000000000a', 'stop', 'd0000000-0000-4000-8000-000000000204') $$,
  '54000', null, 'follow 101 is refused (direct insert)'
);
select is((select count(*) from public.subscription), 100::bigint, 'the device has 100 follows');
select lives_ok(
  $$ update public.subscription set trigger_value = 3 where trigger = 'minutes' $$,
  'follows at the limit can still be changed'
);
select lives_ok(
  $$ delete from public.subscription where id = (select min(id::text)::uuid from public.subscription) $$,
  'after deleting one ...'
);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000204') $$,
  '... the device may follow again'
);

-- Two parallel writes can take a device over the limit; it can still change
-- its follows then, only not add more.
reset role;
set local session_replication_role = replica;
insert into public.subscription (operator_id, device_id, scope, stop_id)
values ('d0000000-0000-4000-8000-000000000001', 'f9800000-0000-4000-8000-00000000000a', 'stop', 'd0000000-0000-4000-8000-000000000205');
set local session_replication_role = origin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9800000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select is((select count(*) from public.subscription), 101::bigint, 'the device is at 101 follows (a race)');
select lives_ok(
  $$ update public.subscription set muted_until = now() + interval '1 day' $$,
  'it can still pause its follows'
);

-- =============================================================================
-- Routes per follow (as postgres: the demo operator has one route)
-- =============================================================================
reset role;
select lives_ok(
  $$ insert into public.subscription_route (operator_id, subscription_id, route_id)
     select 'd0000000-0000-4000-8000-000000000001', s.id, gen_random_uuid()
       from (select id from public.subscription where device_id = 'f9800000-0000-4000-8000-00000000000a' and scope = 'stop' limit 1) s,
            generate_series(1, 50) g $$,
  '50 routes on a follow are accepted'
);
select throws_ok(
  $$ insert into public.subscription_route (operator_id, subscription_id, route_id)
     select 'd0000000-0000-4000-8000-000000000001', s.subscription_id, gen_random_uuid()
       from (select subscription_id from public.subscription_route limit 1) s $$,
  '54000', 'limit exceeded: routes per follow (at most 50)',
  'route 51 on a follow is refused'
);

select * from finish();
rollback;
