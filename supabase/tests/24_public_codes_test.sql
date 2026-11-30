-- Short codes for public routes and stops (server#70): generation when a
-- route or stop becomes public, resolving, revoking, printed sheets.
--
-- Fixture
--   Operator H (default invited_eta): public route RP with stops S1, S2;
--   private route RI with stop SI. Operator K: default public, route RK.
--   editor: editor of H. other: editor of K.
begin;
create extension if not exists pgtap with schema extensions;
select plan(50);

insert into auth.users (id, email, is_anonymous) values
  ('e2400000-0000-4000-8000-000000000001', 'editor-24@example.test', false),
  ('e2400000-0000-4000-8000-000000000002', 'other-24@example.test', false);
insert into public.operator (id, slug, name, default_visibility) values
  ('a2400000-0000-4000-8000-000000000001', 'codes-test-hotel', '{"en": "Hotel"}', 'invited_eta'),
  ('a2400000-0000-4000-8000-000000000002', 'codes-test-venue', '{"en": "Venue"}', 'invited_eta');
insert into public.staff_role (operator_id, user_id, role) values
  ('a2400000-0000-4000-8000-000000000001', 'e2400000-0000-4000-8000-000000000001', 'editor'),
  ('a2400000-0000-4000-8000-000000000002', 'e2400000-0000-4000-8000-000000000002', 'editor');
insert into public.route (id, operator_id, name, visibility) values
  ('a2410000-0000-4000-8000-000000000001', 'a2400000-0000-4000-8000-000000000001', '{"en": "Airport Line"}', 'public'),
  ('a2410000-0000-4000-8000-000000000002', 'a2400000-0000-4000-8000-000000000001', '{"en": "Staff Shuttle"}', null),
  ('a2410000-0000-4000-8000-000000000003', 'a2400000-0000-4000-8000-000000000002', '{"en": "Venue Loop"}', null);
insert into public.stop (id, operator_id, name, location) values
  ('a2420000-0000-4000-8000-000000000001', 'a2400000-0000-4000-8000-000000000001', '{"en": "Hotel"}', 'SRID=4326;POINT(135.2 34.7)'),
  ('a2420000-0000-4000-8000-000000000002', 'a2400000-0000-4000-8000-000000000001', '{"en": "Station"}', 'SRID=4326;POINT(135.3 34.7)'),
  ('a2420000-0000-4000-8000-000000000003', 'a2400000-0000-4000-8000-000000000001', '{"en": "Dorm"}', 'SRID=4326;POINT(135.4 34.7)'),
  ('a2420000-0000-4000-8000-000000000004', 'a2400000-0000-4000-8000-000000000002', '{"en": "Venue"}', 'SRID=4326;POINT(135.5 34.7)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a2430000-0000-4000-8000-000000000001', 'a2400000-0000-4000-8000-000000000001', 'a2410000-0000-4000-8000-000000000001', 'RP'),
  ('a2430000-0000-4000-8000-000000000002', 'a2400000-0000-4000-8000-000000000001', 'a2410000-0000-4000-8000-000000000002', 'RI'),
  ('a2430000-0000-4000-8000-000000000003', 'a2400000-0000-4000-8000-000000000002', 'a2410000-0000-4000-8000-000000000003', 'RK');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a2400000-0000-4000-8000-000000000001', 'a2430000-0000-4000-8000-000000000001', 1, 'a2420000-0000-4000-8000-000000000001', 0, 0),
  ('a2400000-0000-4000-8000-000000000001', 'a2430000-0000-4000-8000-000000000002', 1, 'a2420000-0000-4000-8000-000000000003', 0, 0),
  ('a2400000-0000-4000-8000-000000000002', 'a2430000-0000-4000-8000-000000000003', 1, 'a2420000-0000-4000-8000-000000000004', 0, 0);

create function pg_temp.code_of(p_id uuid) returns text language sql security definer as $$
  select code from public.public_code where (route_id = p_id or stop_id = p_id) and revoked_at is null
$$;

-- =============================================================================
-- Generation
-- =============================================================================

select matches(pg_temp.code_of('a2410000-0000-4000-8000-000000000001'), '^[0-9a-hjkmnp-tv-z]{7}$',
  'a public route gets a 7-character code (Crockford base32 without i l o u)');
select ok(pg_temp.code_of('a2420000-0000-4000-8000-000000000001') is not null,
  'a stop gets a code when a public route starts serving it');
select is(pg_temp.code_of('a2410000-0000-4000-8000-000000000002'), null, 'a private route gets no code');
select is(pg_temp.code_of('a2420000-0000-4000-8000-000000000003'), null, 'nor a stop only a private route serves');
select is(pg_temp.code_of('a2420000-0000-4000-8000-000000000002'), null, 'nor a stop no route serves');

insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a2400000-0000-4000-8000-000000000001', 'a2430000-0000-4000-8000-000000000001', 2, 'a2420000-0000-4000-8000-000000000002', 60, 60);
select ok(pg_temp.code_of('a2420000-0000-4000-8000-000000000002') is not null,
  'a stop added to a public route gets a code');

update public.route set visibility = 'public' where id = 'a2410000-0000-4000-8000-000000000002';
select ok(pg_temp.code_of('a2410000-0000-4000-8000-000000000002') is not null, 'a route made public gets a code');
select ok(pg_temp.code_of('a2420000-0000-4000-8000-000000000003') is not null, 'and so do its stops');
update public.route set visibility = null where id = 'a2410000-0000-4000-8000-000000000002';

update public.operator set default_visibility = 'public' where id = 'a2400000-0000-4000-8000-000000000002';
select ok(pg_temp.code_of('a2410000-0000-4000-8000-000000000003') is not null,
  'a route becomes public through the operator default: code');
select ok(pg_temp.code_of('a2420000-0000-4000-8000-000000000004') is not null, 'and its stop too');

select is((select count(*)::int from public.public_code where route_id = 'a2410000-0000-4000-8000-000000000001'), 1,
  'one code per route');
update public.route set visibility = 'public', active = true where id = 'a2410000-0000-4000-8000-000000000001';
select is((select count(*)::int from public.public_code where route_id = 'a2410000-0000-4000-8000-000000000001'), 1,
  'saving a public route again adds no code');

select is((select count(*)::int from (select code from public.public_code group by code having count(*) > 1) x), 0,
  'codes are unique');

-- =============================================================================
-- Renames keep the code
-- =============================================================================

create temp table before_rename on commit drop as
  select pg_temp.code_of('a2410000-0000-4000-8000-000000000001') as route_code,
         pg_temp.code_of('a2420000-0000-4000-8000-000000000001') as stop_code;
grant select on before_rename to anon, authenticated;
update public.route set name = '{"en": "Kansai Airport Express"}', slug = 'kix-express' where id = 'a2410000-0000-4000-8000-000000000001';
update public.stop set name = '{"en": "Hotel Main Entrance"}', slug = 'main-entrance' where id = 'a2420000-0000-4000-8000-000000000001';
update public.operator set slug = 'codes-test-resort' where id = 'a2400000-0000-4000-8000-000000000001';
select is(pg_temp.code_of('a2410000-0000-4000-8000-000000000001'), (select route_code from before_rename),
  'renaming the route and changing its slug (and the operator slug) keeps the code');
select is(pg_temp.code_of('a2420000-0000-4000-8000-000000000001'), (select stop_code from before_rename),
  'renaming a stop and changing its slug keeps the code');

-- =============================================================================
-- Resolving
-- =============================================================================

set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);
select results_eq(
  format($$ select kind, id, operator_id, code, route_ids from public.resolve_public_code(%L) $$,
    (select route_code from before_rename)),
  format($$ values ('route'::text, 'a2410000-0000-4000-8000-000000000001'::uuid, 'a2400000-0000-4000-8000-000000000001'::uuid, %L::text, array['a2410000-0000-4000-8000-000000000001'::uuid]) $$,
    (select route_code from before_rename)),
  'anon resolves a public route by code'
);
select results_eq(
  format($$ select kind, id, route_ids from public.resolve_public_code(%L) $$, upper((select stop_code from before_rename))),
  $$ values ('stop'::text, 'a2420000-0000-4000-8000-000000000001'::uuid, array['a2410000-0000-4000-8000-000000000001'::uuid]) $$,
  'a stop resolves with the public routes serving it (any letter case)'
);
select is_empty($$ select 1 from public.resolve_public_code('zzzzzzz') $$, 'an unknown code does not resolve');
select is_empty($$ select 1 from public.resolve_public_code(null) $$, 'nor null');
select throws_ok($$ select * from public.public_code $$, '42501', null, 'anon cannot read the code table');
reset role;

-- Private for a while: not resolved, same code when public again.
update public.route set visibility = 'invited_map' where id = 'a2410000-0000-4000-8000-000000000001';
select is_empty(format($$ select 1 from public.resolve_public_code(%L) $$, (select route_code from before_rename)),
  'a route made private does not resolve by code');
select is_empty(format($$ select 1 from public.resolve_public_code(%L) $$, (select stop_code from before_rename)),
  'nor its stop');
update public.route set visibility = 'public' where id = 'a2410000-0000-4000-8000-000000000001';
select is(pg_temp.code_of('a2410000-0000-4000-8000-000000000001'), (select route_code from before_rename),
  'public again: the same code, so printed sheets work again');
update public.route set active = false where id = 'a2410000-0000-4000-8000-000000000001';
select is_empty(format($$ select 1 from public.resolve_public_code(%L) $$, (select route_code from before_rename)),
  'an inactive route does not resolve');
update public.route set active = true where id = 'a2410000-0000-4000-8000-000000000001';

-- =============================================================================
-- Printed sheets
-- =============================================================================

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2400000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
insert into public.print_sheet (operator_id, route_id, label)
values ('a2400000-0000-4000-8000-000000000001', 'a2410000-0000-4000-8000-000000000001', 'Lobby');
select is((select code from public.print_sheet where label = 'Lobby'), (select route_code from before_rename),
  'a sheet carries the code of its route');
select throws_ok(
  $$ insert into public.print_sheet (operator_id, route_id, code) values ('a2400000-0000-4000-8000-000000000001', 'a2410000-0000-4000-8000-000000000001', 'aaaaaaa') $$,
  '42501', null, 'editors cannot choose the code of a sheet'
);
insert into public.print_sheet (operator_id, stop_id, label)
values ('a2400000-0000-4000-8000-000000000001', 'a2420000-0000-4000-8000-000000000003', 'Dorm');
select matches((select code from public.print_sheet where label = 'Dorm'), '^[0-9a-hjkmnp-tv-z]{7}$',
  'a sheet for a stop without a code yet creates one (on demand by Office)');
select ok((select count(*) from public.public_code where operator_id = 'a2400000-0000-4000-8000-000000000001') >= 4,
  'staff read their codes');
select throws_ok(
  $$ update public.public_code set code = 'aaaaaaa' $$,
  '42501', null, 'staff cannot change a code'
);

-- =============================================================================
-- Revoking
-- =============================================================================

select isnt(public.revoke_public_code((select route_code from before_rename)), (select route_code from before_rename),
  'an editor revokes a code and gets a new one');
reset role;
select ok(pg_temp.code_of('a2410000-0000-4000-8000-000000000001') <> (select route_code from before_rename),
  'the route has the new code');
select is_empty(format($$ select 1 from public.resolve_public_code(%L) $$, (select route_code from before_rename)),
  'a revoked code does not resolve');
select is(
  (select id from public.resolve_public_code(pg_temp.code_of('a2410000-0000-4000-8000-000000000001'))),
  'a2410000-0000-4000-8000-000000000001'::uuid,
  'the new code resolves'
);
select is((select code from public.print_sheet where label = 'Lobby'), (select route_code from before_rename),
  'the old sheet keeps the revoked code (it shows as retired)');

set local role authenticated;
select throws_ok(
  format($$ select public.revoke_public_code(%L) $$, (select route_code from before_rename)),
  'P0002', 'code not found', 'a revoked code cannot be revoked again'
);
select set_config('request.jwt.claims', '{"sub": "e2400000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select throws_ok(
  format($$ select public.revoke_public_code(%L) $$, pg_temp.code_of('a2420000-0000-4000-8000-000000000001')),
  'P0002', 'code not found', 'an editor of another operator cannot revoke it'
);
reset role;

-- =============================================================================
-- More ways to become public
-- =============================================================================

-- A pattern stop inserted before its stop (the foreign key is deferred).
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a2400000-0000-4000-8000-000000000001', 'a2430000-0000-4000-8000-000000000001', 3, 'a2420000-0000-4000-8000-000000000005', 120, 120);
insert into public.stop (id, operator_id, name, location) values
  ('a2420000-0000-4000-8000-000000000005', 'a2400000-0000-4000-8000-000000000001', '{"en": "Pier"}', 'SRID=4326;POINT(135.6 34.7)');
select ok(pg_temp.code_of('a2420000-0000-4000-8000-000000000005') is not null,
  'a stop inserted after its pattern stop (deferred foreign key) gets a code');

-- An inactive public route made active again.
insert into public.route (id, operator_id, name, visibility, active) values
  ('a2410000-0000-4000-8000-000000000004', 'a2400000-0000-4000-8000-000000000001', '{"en": "Night Line"}', 'public', false);
select is(pg_temp.code_of('a2410000-0000-4000-8000-000000000004'), null, 'an inactive public route gets no code');
update public.route set active = true where id = 'a2410000-0000-4000-8000-000000000004';
select ok(pg_temp.code_of('a2410000-0000-4000-8000-000000000004') is not null, 'made active: code');

-- A pattern moved to a public route brings its stops.
insert into public.stop (id, operator_id, name, location) values
  ('a2420000-0000-4000-8000-000000000006', 'a2400000-0000-4000-8000-000000000001', '{"en": "Garage"}', 'SRID=4326;POINT(135.7 34.7)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a2430000-0000-4000-8000-000000000004', 'a2400000-0000-4000-8000-000000000001', 'a2410000-0000-4000-8000-000000000002', 'moved');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a2400000-0000-4000-8000-000000000001', 'a2430000-0000-4000-8000-000000000004', 1, 'a2420000-0000-4000-8000-000000000006', 0, 0);
select is(pg_temp.code_of('a2420000-0000-4000-8000-000000000006'), null, 'a stop of a private route has no code');
update public.trip_pattern set route_id = 'a2410000-0000-4000-8000-000000000004' where id = 'a2430000-0000-4000-8000-000000000004';
select ok(pg_temp.code_of('a2420000-0000-4000-8000-000000000006') is not null, 'its pattern moved to a public route: code');

-- Revoking a stop code; a deleted route's code.
create temp table stop_before on commit drop as select pg_temp.code_of('a2420000-0000-4000-8000-000000000006') as code;
grant select on stop_before to authenticated;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2400000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
select isnt(public.revoke_public_code((select code from stop_before)), null, 'an editor revokes a stop code and gets a new one');
select throws_ok($$ delete from public.public_code $$, '42501', null, 'staff cannot delete codes');
select throws_ok(
  $$ insert into public.public_code (code, kind, operator_id) values ('aaaaaaa', 'route', 'a2400000-0000-4000-8000-000000000001') $$,
  '42501', null, 'nor insert one'
);
reset role;
create temp table night_code on commit drop as select pg_temp.code_of('a2410000-0000-4000-8000-000000000004') as code;
grant select on night_code to authenticated;
delete from public.route where id = 'a2410000-0000-4000-8000-000000000004';
select results_eq(
  format($$ select kind, operator_id, route_id, revoked_at from public.public_code where code = %L $$, (select code from night_code)),
  $$ values ('route'::text, 'a2400000-0000-4000-8000-000000000001'::uuid, null::uuid, null::timestamptz) $$,
  'a deleted route''s code stays as a tombstone'
);
set local role authenticated;
select is(public.revoke_public_code((select code from night_code)), null,
  'revoking a deleted route''s code returns no new code');
reset role;
select throws_ok(
  format($$ delete from public.public_code where code = %L $$, (select code from night_code)),
  '23001', null, 'not even the owner can delete a code (never reused)'
);
select throws_ok(
  format($$ update public.public_code set code = 'aaaaaaa' where code = %L $$, (select code from night_code)),
  '23001', null, 'nor change it'
);

-- =============================================================================
-- Deleted: the code stays as a tombstone, never reused
-- =============================================================================

create temp table deleted_code on commit drop as
  select pg_temp.code_of('a2420000-0000-4000-8000-000000000004') as code;
delete from public.operator where id = 'a2400000-0000-4000-8000-000000000002';
select results_eq(
  format($$ select kind, operator_id, route_id, stop_id from public.public_code where code = %L $$, (select code from deleted_code)),
  $$ values ('stop'::text, null::uuid, null::uuid, null::uuid) $$,
  'a deleted operator''s code stays as a tombstone (never issued again)'
);
select is_empty(format($$ select 1 from public.resolve_public_code(%L) $$, (select code from deleted_code)),
  'and does not resolve');

select * from finish();
rollback;
