-- Stable public links (server#65): generated slugs, slug history, resolving
-- public links, joining a public route without a code, printed sheets.
--
-- Fixture
--   Operator H (default invited_eta): public route RP "Airport Line" with
--   stop SP; invited route RI with stop SI; audience A on RI.
--   editor: editor of H. riderM: member of A. riderV: no membership.
begin;
create extension if not exists pgtap with schema extensions;
select plan(57);

insert into auth.users (id, email, is_anonymous) values
  ('f2300000-0000-4000-8000-00000000000a', null, true),
  ('f2300000-0000-4000-8000-00000000000b', null, true),
  ('e2300000-0000-4000-8000-000000000001', 'editor-23@example.test', false);
insert into public.device (id) values
  ('f2300000-0000-4000-8000-00000000000a');
insert into public.operator (id, slug, name, default_visibility) values
  ('a2300000-0000-4000-8000-000000000001', 'links-test-hotel', '{"en": "Hotel"}', 'invited_eta');
insert into public.staff_role (operator_id, user_id, role) values
  ('a2300000-0000-4000-8000-000000000001', 'e2300000-0000-4000-8000-000000000001', 'editor');
insert into public.route (id, operator_id, name, visibility) values
  ('a2310000-0000-4000-8000-000000000001', 'a2300000-0000-4000-8000-000000000001', '{"ja": "空港線", "en": "Airport Line"}', 'public'),
  ('a2310000-0000-4000-8000-000000000002', 'a2300000-0000-4000-8000-000000000001', '{"ja": "送迎", "en": "Staff Shuttle"}', null);
insert into public.stop (id, operator_id, name, location) values
  ('a2320000-0000-4000-8000-000000000001', 'a2300000-0000-4000-8000-000000000001', '{"ja": "ホテル前", "ja-Latn": "Hoteru Mae"}', 'SRID=4326;POINT(135.2 34.7)'),
  ('a2320000-0000-4000-8000-000000000002', 'a2300000-0000-4000-8000-000000000001', '{"ja": "社員寮"}', 'SRID=4326;POINT(135.3 34.7)'),
  ('a2320000-0000-4000-8000-000000000003', 'a2300000-0000-4000-8000-000000000001', '{"en": "Ｃａｆé Örtel"}', 'SRID=4326;POINT(135.4 34.7)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a2330000-0000-4000-8000-000000000001', 'a2300000-0000-4000-8000-000000000001', 'a2310000-0000-4000-8000-000000000001', 'RP'),
  ('a2330000-0000-4000-8000-000000000002', 'a2300000-0000-4000-8000-000000000001', 'a2310000-0000-4000-8000-000000000002', 'RI');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a2300000-0000-4000-8000-000000000001', 'a2330000-0000-4000-8000-000000000001', 1, 'a2320000-0000-4000-8000-000000000001', 0, 0),
  ('a2300000-0000-4000-8000-000000000001', 'a2330000-0000-4000-8000-000000000002', 1, 'a2320000-0000-4000-8000-000000000002', 0, 0);
insert into public.audience (id, operator_id, name) values
  ('a2350000-0000-4000-8000-000000000001', 'a2300000-0000-4000-8000-000000000001', '{"en": "A"}');
insert into public.audience_route (operator_id, audience_id, route_id) values
  ('a2300000-0000-4000-8000-000000000001', 'a2350000-0000-4000-8000-000000000001', 'a2310000-0000-4000-8000-000000000002');
insert into public.membership (operator_id, device_id, audience_id) values
  ('a2300000-0000-4000-8000-000000000001', 'f2300000-0000-4000-8000-00000000000a', 'a2350000-0000-4000-8000-000000000001');

-- =============================================================================
-- Generated slugs
-- =============================================================================

select is((select slug from public.route where id = 'a2310000-0000-4000-8000-000000000001'), 'airport-line',
  'a route gets a slug from its English name');
select is((select slug from public.stop where id = 'a2320000-0000-4000-8000-000000000001'), 'hoteru-mae',
  'without an English name the romaji name (ja-Latn) is used');
select is((select slug from public.stop where id = 'a2320000-0000-4000-8000-000000000002'), 'stop-a23200',
  'a name in kana or kanji only gives an ID-based slug');
select is((select slug from public.stop where id = 'a2320000-0000-4000-8000-000000000003'), 'cafe-ortel',
  'full-width letters and accents are folded');

insert into public.route (id, operator_id, name, visibility) values
  ('a2310000-0000-4000-8000-000000000003', 'a2300000-0000-4000-8000-000000000001', '{"en": "Airport line!"}', 'public');
select matches((select slug from public.route where id = 'a2310000-0000-4000-8000-000000000003'), '^airport-line-[a-z2-9]{4}$',
  'a second route with the same name gets a random suffix (not -2, which would hint at another route)');

insert into public.route (id, operator_id, name, slug) values
  ('a2310000-0000-4000-8000-000000000004', 'a2300000-0000-4000-8000-000000000001', '{"en": "Given"}', 'my-own-slug');
select is((select slug from public.route where id = 'a2310000-0000-4000-8000-000000000004'), 'my-own-slug',
  'a slug given on insert is kept');

select throws_ok(
  $$ update public.route set slug = null where id = 'a2310000-0000-4000-8000-000000000001' $$,
  '23502', null, 'a slug cannot be removed'
);

update public.route set name = '{"en": "Kansai Airport Express"}' where id = 'a2310000-0000-4000-8000-000000000001';
update public.trip_pattern set name = 'RP renamed' where id = 'a2330000-0000-4000-8000-000000000001';
select is((select slug from public.route where id = 'a2310000-0000-4000-8000-000000000001'), 'airport-line',
  'renaming the route or changing its pattern keeps the slug');

-- =============================================================================
-- Editor changes a slug: history
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2300000-0000-4000-8000-000000000001", "role": "authenticated"}', true);

update public.stop set slug = 'hotel-entrance' where id = 'a2320000-0000-4000-8000-000000000001';
select is((select slug from public.stop where id = 'a2320000-0000-4000-8000-000000000001'), 'hotel-entrance',
  'an editor changes a stop slug');
select results_eq(
  $$ select slug, stop_id from public.stop_slug_history where operator_id = 'a2300000-0000-4000-8000-000000000001' $$,
  $$ values ('hoteru-mae'::text, 'a2320000-0000-4000-8000-000000000001'::uuid) $$,
  'the replaced slug is kept in the history (editors can read it)'
);
select throws_ok(
  $$ update public.stop set slug = 'hoteru-mae' where id = 'a2320000-0000-4000-8000-000000000003' $$,
  '23505', null, 'another stop cannot take a slug from the history'
);
select throws_ok(
  $$ update public.stop set slug = 'hotel-entrance' where id = 'a2320000-0000-4000-8000-000000000003' $$,
  '23505', null, 'nor a slug another stop uses now'
);
select throws_ok(
  $$ insert into public.stop_slug_history (operator_id, slug, stop_id)
     values ('a2300000-0000-4000-8000-000000000001', 'forged', 'a2320000-0000-4000-8000-000000000003') $$,
  '42501', null, 'editors cannot write the history directly'
);

reset role;
insert into public.stop (id, operator_id, name, location) values
  ('a2320000-0000-4000-8000-000000000004', 'a2300000-0000-4000-8000-000000000001', '{"ja-Latn": "Hoteru Mae"}', 'SRID=4326;POINT(135.5 34.7)');
select matches((select slug from public.stop where id = 'a2320000-0000-4000-8000-000000000004'), '^hoteru-mae-[a-z2-9]{4}$',
  'a generated slug skips slugs in the history');
insert into public.stop (id, operator_id, name, location) values
  ('a2320000-0000-4000-8000-000000000005', 'a2300000-0000-4000-8000-000000000001', '{"ja": "市役所前 1番のりば（A）"}', 'SRID=4326;POINT(135.6 34.7)');
select matches((select slug from public.stop where id = 'a2320000-0000-4000-8000-000000000005'), '^stop-a23200-[a-z2-9]{4}$',
  'a Japanese name with a stray number or letter gives an ID-based slug, not "1-a"');

-- =============================================================================
-- Resolving public links
-- =============================================================================

select results_eq(
  $$ select kind, id, operator_slug, slug, moved, route_ids from public.resolve_public_link('route', 'links-test-hotel', 'airport-line') $$,
  $$ values ('route'::text, 'a2310000-0000-4000-8000-000000000001'::uuid, 'links-test-hotel'::text, 'airport-line'::text, false, array['a2310000-0000-4000-8000-000000000001'::uuid]) $$,
  'a public route resolves by slug'
);
select results_eq(
  $$ select id, slug, moved, route_ids from public.resolve_public_link('stop', 'links-test-hotel', 'hoteru-mae') $$,
  $$ values ('a2320000-0000-4000-8000-000000000001'::uuid, 'hotel-entrance'::text, true, array['a2310000-0000-4000-8000-000000000001'::uuid]) $$,
  'a renamed stop keeps its link: the old slug resolves to the current one (moved)'
);
select is_empty(
  $$ select 1 from public.resolve_public_link('route', 'links-test-hotel', 'staff-shuttle') $$,
  'a private route does not resolve'
);
select is_empty(
  $$ select 1 from public.resolve_public_link('stop', 'links-test-hotel', 'stop-a23200') $$,
  'a stop served only by a private route does not resolve'
);
select is_empty(
  $$ select 1 from public.resolve_public_link('stop', 'links-test-hotel', 'cafe-ortel') $$,
  'a stop no public route serves does not resolve'
);
select is_empty(
  $$ select 1 from public.resolve_public_link('route', 'links-test-hotel', 'nope') $$,
  'an unknown slug does not resolve'
);
select is_empty(
  $$ select 1 from public.resolve_public_link('route', 'no-such-operator', 'airport-line') $$,
  'an unknown operator does not resolve'
);
select is_empty(
  $$ select 1 from public.resolve_public_link('trip', 'links-test-hotel', 'airport-line') $$,
  'an unknown kind does not resolve'
);

-- A member of the private route's audience cannot resolve its link either.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f2300000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select is_empty(
  $$ select 1 from public.resolve_public_link('route', 'links-test-hotel', 'staff-shuttle') $$,
  'a member of the private route does not resolve its public link'
);
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);
select is(
  (select id from public.resolve_public_link('route', 'links-test-hotel', 'airport-line')),
  'a2310000-0000-4000-8000-000000000001'::uuid,
  'anon (a browser) resolves public links'
);
reset role;

-- Made private: not shown; public again: back.
update public.route set visibility = 'invited_map' where id = 'a2310000-0000-4000-8000-000000000001';
select is_empty(
  $$ select 1 from public.resolve_public_link('route', 'links-test-hotel', 'airport-line') $$,
  'a route made private no longer resolves'
);
select is_empty(
  $$ select 1 from public.resolve_public_link('stop', 'links-test-hotel', 'hotel-entrance') $$,
  'nor do its stops'
);
update public.route set visibility = 'public' where id = 'a2310000-0000-4000-8000-000000000001';
update public.route set active = false where id = 'a2310000-0000-4000-8000-000000000001';
select is_empty(
  $$ select 1 from public.resolve_public_link('route', 'links-test-hotel', 'airport-line') $$,
  'an inactive public route does not resolve'
);
update public.route set active = true where id = 'a2310000-0000-4000-8000-000000000001';

-- Deleted: not shown, and its history goes with it.
update public.route set slug = 'airport-2-new' where id = 'a2310000-0000-4000-8000-000000000003';
delete from public.route where id = 'a2310000-0000-4000-8000-000000000003';
select is_empty(
  $$ select 1 from public.resolve_public_link('route', 'links-test-hotel', 'airport-2-new') $$,
  'a deleted route does not resolve'
);
select is_empty(
  $$ select 1 from public.route_slug_history where route_id = 'a2310000-0000-4000-8000-000000000003' $$,
  'its slug history is deleted with it'
);

-- Operator slug changed (service role): old links keep working.
update public.operator set slug = 'links-test-resort' where id = 'a2300000-0000-4000-8000-000000000001';
select results_eq(
  $$ select operator_slug, slug, moved from public.resolve_public_link('route', 'links-test-hotel', 'airport-line') $$,
  $$ values ('links-test-resort'::text, 'airport-line'::text, true) $$,
  'an earlier operator slug resolves to the current link'
);
select throws_ok(
  $$ update public.operator set slug = 'links-test-hotel' where id = 'd0000000-0000-4000-8000-000000000001' $$,
  '23505', null, 'another operator cannot take an earlier operator slug'
);
insert into public.operator (id, slug, name) values ('a2300000-0000-4000-8000-000000000002', 'links-test-defunct', '{"en": "Defunct"}');
delete from public.operator where id = 'a2300000-0000-4000-8000-000000000002';
select throws_ok(
  $$ insert into public.operator (slug, name) values ('links-test-defunct', '{"en": "Newcomer"}') $$,
  '23505', null, 'a deleted operator''s slug stays reserved, so its printed codes never lead to a new operator'
);

-- An editor frees a history slug on purpose; then another stop may take it.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2300000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
delete from public.stop_slug_history where operator_id = 'a2300000-0000-4000-8000-000000000001' and slug = 'hoteru-mae';
update public.stop set slug = 'hoteru-mae' where id = 'a2320000-0000-4000-8000-000000000003';
select is((select slug from public.stop where id = 'a2320000-0000-4000-8000-000000000003'), 'hoteru-mae',
  'after an editor freed it, another stop takes the slug');
-- A stop taking back its own old slug removes it from the history.
update public.stop set slug = 'cafe-ortel' where id = 'a2320000-0000-4000-8000-000000000003';
update public.stop set slug = 'hoteru-mae' where id = 'a2320000-0000-4000-8000-000000000003';
select results_eq(
  $$ select slug from public.stop_slug_history where stop_id = 'a2320000-0000-4000-8000-000000000003' $$,
  $$ values ('cafe-ortel'::text) $$,
  'taking back an own old slug removes it from the history'
);

-- =============================================================================
-- Joining a public route without a code
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f2300000-0000-4000-8000-00000000000b", "role": "authenticated", "is_anonymous": true}', true);

select results_eq(
  $$ select status, route_id from public.join_public_route('a2310000-0000-4000-8000-000000000001') $$,
  $$ values ('joined'::text, 'a2310000-0000-4000-8000-000000000001'::uuid) $$,
  'riderV joins a public route without a code'
);
select results_eq(
  $$ select status from public.join_public_route('a2310000-0000-4000-8000-000000000001') $$,
  $$ values ('already_joined'::text) $$,
  'joining again says already_joined'
);
select results_eq(
  $$ select status, route_id from public.join_public_route('a2310000-0000-4000-8000-000000000002') $$,
  $$ values ('not_found'::text, null::uuid) $$,
  'a private route cannot be joined without a code'
);
select results_eq(
  $$ select status from public.join_public_route('a2319999-0000-4000-8000-000000000009') $$,
  $$ values ('not_found'::text) $$,
  'an unknown route answers the same'
);
select is((select count(*)::int from public.device where id = 'f2300000-0000-4000-8000-00000000000b'), 1,
  'joining created the device row');
select is_empty(
  $$ select 1 from public.membership where device_id = 'f2300000-0000-4000-8000-00000000000b' $$,
  'joining a public route creates no membership (no member-only access)'
);
select results_eq(
  $$ select id from public.my_routes() $$,
  $$ values ('a2310000-0000-4000-8000-000000000001'::uuid) $$,
  'my_routes() lists the joined public route, nothing else of the operator'
);
select results_eq(
  $$ select route_id from public.public_route_member $$,
  $$ values ('a2310000-0000-4000-8000-000000000001'::uuid) $$,
  'the device reads its own public routes'
);
select throws_ok(
  $$ insert into public.public_route_member (device_id, operator_id, route_id)
     values ('f2300000-0000-4000-8000-00000000000b', 'a2300000-0000-4000-8000-000000000001', 'a2310000-0000-4000-8000-000000000002') $$,
  '42501', null, 'a device cannot add a route directly (only through join_public_route)'
);
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);
select throws_ok(
  $$ select * from public.join_public_route('a2310000-0000-4000-8000-000000000001') $$,
  '42501', null, 'anon cannot join (sign in anonymously first)'
);
reset role;

update public.route set visibility = null where id = 'a2310000-0000-4000-8000-000000000001';
select is_empty(
  $$ select 1 from public.public_route_member where device_id = 'f2300000-0000-4000-8000-00000000000b' $$,
  'a route that is no longer public leaves the device''s list'
);
update public.route set visibility = 'public' where id = 'a2310000-0000-4000-8000-000000000001';

-- Limits: 30 joins per hour, 50 routes per device.
insert into public.route (id, operator_id, name, visibility)
select ('a2360000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'a2300000-0000-4000-8000-000000000001',
       jsonb_build_object('en', 'Bulk ' || n), 'public'
  from generate_series(1, 52) n;
insert into public.public_route_member (device_id, operator_id, route_id)
select 'f2300000-0000-4000-8000-00000000000b', 'a2300000-0000-4000-8000-000000000001',
       ('a2360000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
  from generate_series(1, 30) n;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f2300000-0000-4000-8000-00000000000b", "role": "authenticated", "is_anonymous": true}', true);
select results_eq(
  $$ select status from public.join_public_route('a2360000-0000-4000-8000-000000000031') $$,
  $$ values ('rate_limited'::text) $$,
  'the 31st join within an hour is rate limited'
);
reset role;
update public.public_route_member set joined_at = now() - interval '2 hours'
 where device_id = 'f2300000-0000-4000-8000-00000000000b';
insert into public.public_route_member (device_id, operator_id, route_id, joined_at)
select 'f2300000-0000-4000-8000-00000000000b', 'a2300000-0000-4000-8000-000000000001',
       ('a2360000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, now() - interval '2 hours'
  from generate_series(31, 50) n;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f2300000-0000-4000-8000-00000000000b", "role": "authenticated", "is_anonymous": true}', true);
select results_eq(
  $$ select status from public.join_public_route('a2360000-0000-4000-8000-000000000051') $$,
  $$ values ('limit_reached'::text) $$,
  'a device holds at most 50 public routes'
);

-- =============================================================================
-- Printed sheets and scan counts
-- =============================================================================
select set_config('request.jwt.claims', '{"sub": "e2300000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
insert into public.print_sheet (operator_id, stop_id, label)
values ('a2300000-0000-4000-8000-000000000001', 'a2320000-0000-4000-8000-000000000001', 'Lobby A5');
select matches((select id from public.print_sheet where label = 'Lobby A5'), '^[a-z2-9]{10}$',
  'an editor creates a sheet; its id is generated');
select is((select created_by from public.print_sheet where label = 'Lobby A5'), 'e2300000-0000-4000-8000-000000000001'::uuid,
  'created_by is the editor');
select throws_ok(
  $$ insert into public.print_sheet (id, operator_id, route_id) values ('chosenid1', 'a2300000-0000-4000-8000-000000000001', 'a2310000-0000-4000-8000-000000000001') $$,
  '42501', null, 'editors cannot choose a sheet id'
);
select throws_ok(
  $$ insert into public.print_sheet (operator_id, route_id, stop_id) values ('a2300000-0000-4000-8000-000000000001', 'a2310000-0000-4000-8000-000000000001', 'a2320000-0000-4000-8000-000000000001') $$,
  '23514', null, 'a sheet is for a route or a stop, not both'
);
select throws_ok(
  $$ insert into public.print_sheet (operator_id, route_id) values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000101') $$,
  '42501', null, 'editors cannot create sheets for other operators'
);

reset role;
insert into public.print_sheet_scan (sheet_id, operator_id, day, scans)
select id, operator_id, '2026-12-09', 7 from public.print_sheet where label = 'Lobby A5';

set local role authenticated;
select results_eq(
  $$ select scans from public.print_sheet_scan $$,
  $$ values (7) $$,
  'staff read the scan counts of their sheets'
);
select set_config('request.jwt.claims', '{"sub": "f2300000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select is_empty($$ select 1 from public.print_sheet $$, 'riders do not see sheets');
select is_empty($$ select 1 from public.print_sheet_scan $$, 'nor their scan counts');
select is_empty($$ select 1 from public.stop_slug_history $$, 'nor the slug history');
reset role;

select * from finish();
rollback;
