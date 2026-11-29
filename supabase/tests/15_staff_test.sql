-- Staff names and invitations (20261201100000_staff.sql): staff_profile RLS,
-- list_staff, set_staff_display_name, add_staff_by_email and the profile
-- clean-up when a person loses their last staff role.
begin;
create extension if not exists pgtap with schema extensions;
select plan(47);

-- Operator A: owner O, editor E, driver D, driver P (P also drives for B).
-- Operator B: owner X.
insert into auth.users (id, email, is_anonymous, last_sign_in_at) values
  ('b1500000-0000-4000-8000-0000000000a1', 'owner-staff@example.test', false, now()),
  ('b1500000-0000-4000-8000-0000000000e1', 'editor-staff@example.test', false, now()),
  ('b1500000-0000-4000-8000-0000000000d1', 'driver-staff@example.test', false, null),
  ('b1500000-0000-4000-8000-0000000000d2', 'both-staff@example.test', false, now()),
  ('b1500000-0000-4000-8000-0000000000b1', 'owner-b-staff@example.test', false, now()),
  ('b1500000-0000-4000-8000-0000000000c1', 'Not-Yet-Staff@Example.test', false, null),
  ('b1500000-0000-4000-8000-0000000000c2', 'nobody-staff@example.test', false, null),
  ('b1500000-0000-4000-8000-0000000000f1', null, true, now());

insert into public.operator (id, slug, name) values
  ('a1500000-0000-4000-8000-000000000001', 'staff-test-a', '{"en": "A"}'),
  ('a1500000-0000-4000-8000-000000000002', 'staff-test-b', '{"en": "B"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000a1', 'owner'),
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000e1', 'editor'),
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000d1', 'driver'),
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000d2', 'driver'),
  ('a1500000-0000-4000-8000-000000000002', 'b1500000-0000-4000-8000-0000000000b1', 'owner'),
  ('a1500000-0000-4000-8000-000000000002', 'b1500000-0000-4000-8000-0000000000d2', 'driver');
insert into public.staff_profile (user_id, display_name) values
  ('b1500000-0000-4000-8000-0000000000a1', 'Owner Ota'),
  ('b1500000-0000-4000-8000-0000000000e1', 'Editor Endo'),
  ('b1500000-0000-4000-8000-0000000000d2', 'Both Baba');

-- Table and privileges ---------------------------------------------------------
select throws_ok(
  $$ insert into public.staff_profile (user_id, display_name) values ('b1500000-0000-4000-8000-0000000000d1', ' padded ') $$,
  '23514', null, 'names are stored trimmed'
);
select throws_ok(
  $$ insert into public.staff_profile (user_id, display_name) values ('b1500000-0000-4000-8000-0000000000d1', repeat('x', 61)) $$,
  '23514', null, 'names have at most 60 characters'
);
select ok(not has_function_privilege('anon', 'public.list_staff(uuid)', 'execute'), 'anon cannot call list_staff');
select ok(not has_function_privilege('anon', 'public.set_staff_display_name(uuid, text)', 'execute'), 'anon cannot call set_staff_display_name');
select ok(
  not has_function_privilege('authenticated', 'public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text)', 'execute'),
  'signed-in users cannot call add_staff_by_email'
);
select ok(
  not has_function_privilege('anon', 'public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text)', 'execute'),
  'anon cannot call add_staff_by_email'
);
select ok(not has_table_privilege('anon', 'public.staff_profile', 'select'), 'anon cannot read staff_profile');
select ok(not has_table_privilege('authenticated', 'public.staff_profile', 'insert'), 'signed-in users cannot insert profiles directly');
select ok(not has_table_privilege('authenticated', 'public.staff_profile', 'update'), 'signed-in users cannot update profiles directly');

-- staff_profile RLS: only one's own row ----------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select results_eq(
  $$ select display_name from public.staff_profile $$,
  $$ values ('Owner Ota'::text) $$,
  'even owners read only their own profile row directly'
);

-- list_staff as owner ----------------------------------------------------------
select results_eq(
  $$ select user_id::text, role::text, display_name, email, is_me, signed_in
       from public.list_staff('a1500000-0000-4000-8000-000000000001') $$,
  $$ values
       ('b1500000-0000-4000-8000-0000000000a1', 'owner', 'Owner Ota'::text, 'owner-staff@example.test'::text, true, true),
       ('b1500000-0000-4000-8000-0000000000e1', 'editor', 'Editor Endo', 'editor-staff@example.test', false, true),
       ('b1500000-0000-4000-8000-0000000000d2', 'driver', 'Both Baba', 'both-staff@example.test', false, true),
       ('b1500000-0000-4000-8000-0000000000d1', 'driver', null, 'driver-staff@example.test', false, false) $$,
  'owners see everyone with names, emails and whether they signed in'
);
select throws_ok(
  $$ select * from public.list_staff('a1500000-0000-4000-8000-000000000002') $$,
  '42501', null, 'owners cannot list another operator''s staff'
);

-- list_staff as editor ---------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select results_eq(
  $$ select user_id::text, display_name, email, is_me, signed_in
       from public.list_staff('a1500000-0000-4000-8000-000000000001') $$,
  $$ values
       ('b1500000-0000-4000-8000-0000000000a1', 'Owner Ota'::text, null::text, false, null::boolean),
       ('b1500000-0000-4000-8000-0000000000e1', 'Editor Endo', 'editor-staff@example.test', true, null),
       ('b1500000-0000-4000-8000-0000000000d2', 'Both Baba', null, false, null),
       ('b1500000-0000-4000-8000-0000000000d1', null, null, false, null) $$,
  'editors see names but only their own email'
);

-- list_staff as driver ---------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select results_eq(
  $$ select user_id::text, role::text, display_name, email, is_me from public.list_staff('a1500000-0000-4000-8000-000000000001') $$,
  $$ values ('b1500000-0000-4000-8000-0000000000d2', 'driver', 'Both Baba'::text, 'both-staff@example.test'::text, true) $$,
  'drivers see only themselves'
);

-- list_staff as outsider / not signed in --------------------------------------
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000c2", "role": "authenticated"}', true);
select throws_ok(
  $$ select * from public.list_staff('a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'non-staff cannot list staff'
);
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000f1", "role": "authenticated"}', true);
select throws_ok(
  $$ select * from public.list_staff('a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'rider devices cannot list staff'
);

-- set_staff_display_name -------------------------------------------------------
-- Driver D names themself.
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', '  Daichi   Doi '),
  'Daichi Doi', 'staff set their own name (white space collapsed)'
);
select results_eq(
  $$ select display_name from public.staff_profile $$,
  $$ values ('Daichi Doi'::text) $$,
  '… and read it back'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d2', 'Hacked') $$,
  '42501', null, 'drivers cannot rename others'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', repeat('x', 61)) $$,
  '22023', null, 'names over 60 characters are refused'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'a' || chr(7) || 'b') $$,
  '22023', null, 'names with control characters are refused'
);

-- Editors cannot rename others.
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Renamed') $$,
  '42501', null, 'editors cannot rename others'
);

-- Owner of B cannot rename A-only staff, but can rename P (drives for B).
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000b1", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Renamed') $$,
  '42501', null, 'owners cannot rename staff of other operators'
);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d2', 'Baba Bunta'),
  'Baba Bunta', 'owners rename their own staff'
);

-- Owner of A renames D, then clears.
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Doi'),
  'Doi', 'owners rename staff of their operator'
);
select is(
  (select display_name from public.list_staff('a1500000-0000-4000-8000-000000000001') where user_id = 'b1500000-0000-4000-8000-0000000000d2'),
  'Baba Bunta', 'one name per person: the change by B''s owner shows at A'
);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', '   '),
  null, 'a blank name clears it'
);
select is(
  (select display_name from public.list_staff('a1500000-0000-4000-8000-000000000001') where user_id = 'b1500000-0000-4000-8000-0000000000d1'),
  null, '… and list_staff shows no name'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000c2', 'Nobody') $$,
  '42501', null, 'non-staff cannot be named'
);

-- Non-staff cannot name themselves.
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000c2", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000c2', 'Nobody') $$,
  '42501', null, 'non-staff cannot set a name for themselves'
);

-- The shift RPCs read the profile.
reset role;
select is(private.staff_display_name('b1500000-0000-4000-8000-0000000000d2'), 'Baba Bunta', 'staff_display_name reads staff_profile');

-- add_staff_by_email (service role) --------------------------------------------
set local role service_role;
select throws_ok(
  $$ select public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'nobody-staff@example.test', 'driver',
       'b1500000-0000-4000-8000-0000000000e1') $$,
  '42501', null, 'editors cannot add staff'
);
select throws_ok(
  $$ select public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'nobody-staff@example.test', 'driver',
       'b1500000-0000-4000-8000-0000000000b1') $$,
  '42501', null, 'owners of another operator cannot add staff'
);
select throws_ok(
  $$ select public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'not an email', 'driver',
       'b1500000-0000-4000-8000-0000000000a1') $$,
  '22023', null, 'invalid emails are refused'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'new-person@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000a1'),
  'no_account', 'an unknown email reports no_account (the Edge Function then invites it)'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', '  NOT-yet-staff@example.TEST ', 'editor',
    'b1500000-0000-4000-8000-0000000000a1', ' Chie  Chiba '),
  'added', 'an existing account is added (email matched case-insensitively)'
);
select is(
  (select role::text from public.staff_role
    where operator_id = 'a1500000-0000-4000-8000-000000000001' and user_id = 'b1500000-0000-4000-8000-0000000000c1'),
  'editor', '… with the chosen role'
);
select is(
  (select display_name from public.staff_profile where user_id = 'b1500000-0000-4000-8000-0000000000c1'),
  'Chie Chiba', '… and the given name'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'not-yet-staff@example.test', 'owner',
    'b1500000-0000-4000-8000-0000000000a1', 'Other Name'),
  'already_staff', 'adding existing staff reports already_staff'
);
select is(
  (select role::text from public.staff_role
    where operator_id = 'a1500000-0000-4000-8000-000000000001' and user_id = 'b1500000-0000-4000-8000-0000000000c1'),
  'editor', '… and leaves the role unchanged'
);
select is(
  (select display_name from public.staff_profile where user_id = 'b1500000-0000-4000-8000-0000000000c1'),
  'Chie Chiba', '… and does not overwrite the name'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000002', 'driver-staff@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000b1', 'Overwrite'),
  'added', 'a person can be added to a second operator'
);
select is(
  (select display_name from public.staff_profile where user_id = 'b1500000-0000-4000-8000-0000000000d1'),
  'Overwrite', '… and gets the name if they had none'
);
select throws_ok(
  $$ select public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'x@example.test', 'driver',
       'b1500000-0000-4000-8000-0000000000a1', repeat('n', 61)) $$,
  '22023', null, 'too long names are refused'
);

-- Profile clean-up -------------------------------------------------------------
reset role;
delete from public.staff_role
 where operator_id = 'a1500000-0000-4000-8000-000000000001' and user_id = 'b1500000-0000-4000-8000-0000000000d2';
select is(
  (select count(*)::int from public.staff_profile where user_id = 'b1500000-0000-4000-8000-0000000000d2'),
  1, 'the profile stays while the person is staff elsewhere'
);
delete from public.staff_role
 where operator_id = 'a1500000-0000-4000-8000-000000000002' and user_id = 'b1500000-0000-4000-8000-0000000000d2';
select is(
  (select count(*)::int from public.staff_profile where user_id = 'b1500000-0000-4000-8000-0000000000d2'),
  0, 'the profile is deleted with the last staff role'
);
delete from auth.users where id = 'b1500000-0000-4000-8000-0000000000c1';
select is(
  (select count(*)::int from public.staff_profile where user_id = 'b1500000-0000-4000-8000-0000000000c1'),
  0, 'the profile is deleted with the account'
);

select * from finish();
rollback;
