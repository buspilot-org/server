-- Staff names and invitations (20261201100000_staff.sql): staff_profile RLS,
-- list_staff, set_staff_display_name, add_staff_by_email (with the hourly
-- invitation quota), the copy of metadata names and the profile clean-up.
begin;
create extension if not exists pgtap with schema extensions;
select plan(72);

-- Operator A: owner O (a1), editor E (e1), drivers D (d1) and P (d2, also drives for B).
-- Operator B: owner X (b1).
-- Not staff yet: c1 (no name), c3 (named themself elsewhere), c2 (nobody).
-- Within one transaction now() is constant, so "signed in at now()" counts
-- as signed in since being added.
insert into auth.users (id, email, is_anonymous, last_sign_in_at, deleted_at) values
  ('b1500000-0000-4000-8000-0000000000a1', 'owner-staff@example.test', false, now(), null),
  ('b1500000-0000-4000-8000-0000000000e1', 'editor-staff@example.test', false, now(), null),
  ('b1500000-0000-4000-8000-0000000000d1', 'driver-staff@example.test', false, null, null),
  ('b1500000-0000-4000-8000-0000000000d2', 'both-staff@example.test', false, now(), null),
  ('b1500000-0000-4000-8000-0000000000b1', 'owner-b-staff@example.test', false, now(), null),
  ('b1500000-0000-4000-8000-0000000000c1', 'Not-Yet-Staff@Example.test', false, null, null),
  ('b1500000-0000-4000-8000-0000000000c2', 'nobody-staff@example.test', false, null, null),
  ('b1500000-0000-4000-8000-0000000000c3', 'private-staff@example.test', false, now() - interval '1 day', null),
  ('b1500000-0000-4000-8000-0000000000c4', 'deleted-staff@example.test', false, null, now()),
  ('b1500000-0000-4000-8000-0000000000f1', 'anon-staff@example.test', true, now(), null);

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
insert into public.staff_profile (user_id, display_name, set_by_self, set_at_operator) values
  ('b1500000-0000-4000-8000-0000000000a1', 'Owner Ota', true, null),
  ('b1500000-0000-4000-8000-0000000000e1', 'Editor Endo', true, null),
  ('b1500000-0000-4000-8000-0000000000d2', 'Both Baba', false, 'a1500000-0000-4000-8000-000000000002'),
  ('b1500000-0000-4000-8000-0000000000c3', 'Private Name', true, null);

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
select ok(not has_function_privilege('anon', 'public.set_staff_display_name(uuid, text, uuid)', 'execute'), 'anon cannot call set_staff_display_name');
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
select ok(
  not has_function_privilege('authenticated', 'private.import_metadata_display_names()', 'execute'),
  'signed-in users cannot run the metadata import'
);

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
  $$ select user_id::text, role::text, display_name, email, is_me, signed_in, can_rename
       from public.list_staff('a1500000-0000-4000-8000-000000000001') $$,
  $$ values
       ('b1500000-0000-4000-8000-0000000000a1', 'owner', 'Owner Ota'::text, 'owner-staff@example.test'::text, true, true, true),
       ('b1500000-0000-4000-8000-0000000000e1', 'editor', 'Editor Endo', 'editor-staff@example.test', false, true, false),
       ('b1500000-0000-4000-8000-0000000000d2', 'driver', 'Both Baba', 'both-staff@example.test', false, true, false),
       ('b1500000-0000-4000-8000-0000000000d1', 'driver', null, 'driver-staff@example.test', false, false, true) $$,
  'owners see everyone with names, emails, sign-in state and whether they may rename'
);
select throws_ok(
  $$ select * from public.list_staff('a1500000-0000-4000-8000-000000000002') $$,
  '42501', null, 'owners cannot list another operator''s staff'
);

-- list_staff as editor ---------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select results_eq(
  $$ select user_id::text, display_name, email, is_me, signed_in, can_rename
       from public.list_staff('a1500000-0000-4000-8000-000000000001') $$,
  $$ values
       ('b1500000-0000-4000-8000-0000000000a1', 'Owner Ota'::text, null::text, false, null::boolean, null::boolean),
       ('b1500000-0000-4000-8000-0000000000e1', 'Editor Endo', 'editor-staff@example.test', true, null, null),
       ('b1500000-0000-4000-8000-0000000000d2', 'Both Baba', null, false, null, null),
       ('b1500000-0000-4000-8000-0000000000d1', null, null, false, null, null) $$,
  'editors see names but only their own email, and no sign-in state'
);

-- list_staff as driver ---------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select results_eq(
  $$ select user_id::text, role::text, display_name, email, is_me from public.list_staff('a1500000-0000-4000-8000-000000000001') $$,
  $$ values ('b1500000-0000-4000-8000-0000000000d2', 'driver', 'Both Baba'::text, 'both-staff@example.test'::text, true) $$,
  'drivers see only themselves'
);

-- list_staff as outsider / rider / service role --------------------------------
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
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role": "service_role"}', true);
select throws_ok(
  $$ select * from public.list_staff('a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'list_staff needs a signed-in staff member (not the service role)'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'X', 'a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'set_staff_display_name needs a signed-in user (not the service role)'
);
reset role;

-- set_staff_display_name -------------------------------------------------------
set local role authenticated;
-- Driver D names themself.
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', '  Daichi   Doi '),
  'Daichi Doi', 'staff set their own name (white space collapsed)'
);
select results_eq(
  $$ select display_name, set_by_self from public.staff_profile $$,
  $$ values ('Daichi Doi'::text, true) $$,
  '… and read it back, marked as their own'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d2', 'Hacked', 'a1500000-0000-4000-8000-000000000001') $$,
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
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Renamed', 'a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'editors cannot rename others'
);

-- Owner of A.
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Renamed', 'a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'owners cannot overwrite a name the person chose'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d2', 'Renamed', 'a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'owners cannot overwrite a name another operator gave'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000c2', 'Nobody', 'a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'non-staff cannot be named'
);

-- D clears their name; then the owner may name them.
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', '   '), null, 'a blank name clears it');
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Doi') $$,
  '42501', null, 'owners must say for which operator they rename'
);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Doi', 'a1500000-0000-4000-8000-000000000001'),
  'Doi', 'owners name staff without a name'
);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Doi D.', 'a1500000-0000-4000-8000-000000000001'),
  'Doi D.', '… and change a name set at their operator'
);
select results_eq(
  $$ select display_name, can_rename from public.list_staff('a1500000-0000-4000-8000-000000000001')
      where user_id = 'b1500000-0000-4000-8000-0000000000d1' $$,
  $$ values ('Doi D.'::text, true) $$,
  '… which shows at once (set at this operator), and stays editable'
);

-- Owner of B cannot rename staff of A only, or a name set at A.
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000b1", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Renamed', 'a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'owners cannot rename staff of other operators'
);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d2', 'Baba Bunta', 'a1500000-0000-4000-8000-000000000002'),
  'Baba Bunta', 'owners change the name they gave'
);

-- The person can always change their own name, whoever set it.
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Daichi'), 'Daichi', 'staff can always rename themselves');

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
select throws_ok(
  $$ select public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'x@example.test', 'driver',
       'b1500000-0000-4000-8000-0000000000a1', repeat('n', 61)) $$,
  '22023', null, 'too long names are refused'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'new-person@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000a1'),
  'no_account', 'an unknown email reports no_account (the Edge Function then invites it)'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'anon-staff@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000a1'),
  'no_account', 'anonymous (rider) accounts are never matched'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'deleted-staff@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000a1'),
  'no_account', 'deleted accounts are never matched'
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
select results_eq(
  $$ select display_name, set_by_self, set_at_operator::text from public.staff_profile where user_id = 'b1500000-0000-4000-8000-0000000000c1' $$,
  $$ values ('Chie Chiba'::text, false, 'a1500000-0000-4000-8000-000000000001'::text) $$,
  '… and the given name, as set at this operator'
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
-- c3 named themself elsewhere and has not signed in since.
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'private-staff@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000a1', 'Given Name'),
  'added', 'a person with their own name is added'
);
select is(
  (select display_name from public.staff_profile where user_id = 'b1500000-0000-4000-8000-0000000000c3'),
  'Private Name', '… and keeps it'
);
reset role;

-- What adding someone shows (no account probing) -------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select results_eq(
  $$ select display_name, signed_in, can_rename from public.list_staff('a1500000-0000-4000-8000-000000000001')
      where user_id = 'b1500000-0000-4000-8000-0000000000c3' $$,
  $$ values (null::text, false, false) $$,
  'an added person''s own name and earlier sign-ins stay hidden until they sign in here'
);
select results_eq(
  $$ select display_name, signed_in from public.list_staff('a1500000-0000-4000-8000-000000000001')
      where user_id = 'b1500000-0000-4000-8000-0000000000c1' $$,
  $$ values ('Chie Chiba'::text, false) $$,
  'a name given at this operator shows at once'
);
reset role;
update auth.users set last_sign_in_at = clock_timestamp() + interval '1 second'
 where id = 'b1500000-0000-4000-8000-0000000000c3';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select results_eq(
  $$ select display_name, signed_in from public.list_staff('a1500000-0000-4000-8000-000000000001')
      where user_id = 'b1500000-0000-4000-8000-0000000000c3' $$,
  $$ values ('Private Name'::text, true) $$,
  'after they sign in, their name shows'
);
reset role;

-- Invitation quota: 10 new addresses per operator and hour ---------------------
-- Three no_account answers above already count.
set local role service_role;
select is(
  (select count(*)::int from (
     select public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'quota-' || i || '@example.test', 'driver',
       'b1500000-0000-4000-8000-0000000000a1') as r
       from generate_series(1, 7) i) x where r = 'no_account'),
  7, 'up to 10 new addresses per hour'
);
select throws_ok(
  $$ select public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'quota-11@example.test', 'driver',
       'b1500000-0000-4000-8000-0000000000a1') $$,
  'BP429', null, 'the 11th new address within an hour is refused'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'driver-staff@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000a1'),
  'already_staff', 'existing accounts are not limited by the quota'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000002', 'quota-12@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000b1'),
  'no_account', 'the quota is per operator'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000002', 'driver-staff@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000b1', 'Overwrite'),
  'added', 'a person can be added to a second operator'
);
select is(
  (select display_name from public.staff_profile where user_id = 'b1500000-0000-4000-8000-0000000000d1'),
  'Daichi', '… without overwriting their name'
);
reset role;
select is(
  (select count(*)::int from private.staff_invite_log where operator_id = 'a1500000-0000-4000-8000-000000000001'),
  10, 'the log holds only the counted invitations'
);

-- Copy of names from Auth user metadata ----------------------------------------
insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b1500000-0000-4000-8000-000000000101', 'meta1@example.test', false,
   jsonb_build_object('display_name', repeat('a', 59) || ' tail', 'other', 'kept')),
  ('b1500000-0000-4000-8000-000000000102', 'meta2@example.test', false, '{"name": "  Meta   Two "}'),
  ('b1500000-0000-4000-8000-000000000103', 'meta3@example.test', false, '{"display_name": "Not staff"}'),
  ('b1500000-0000-4000-8000-000000000104', 'meta4@example.test', false, '{"display_name": "   "}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-000000000101', 'driver'),
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-000000000102', 'driver'),
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-000000000104', 'driver');
select is(private.import_metadata_display_names(), 2, 'metadata names of staff are copied');
select is(
  (select display_name from public.staff_profile where user_id = 'b1500000-0000-4000-8000-000000000101'),
  repeat('a', 59), 'long names are cut to 60 characters and trimmed'
);
select results_eq(
  $$ select display_name, set_by_self from public.staff_profile where user_id = 'b1500000-0000-4000-8000-000000000102' $$,
  $$ values ('Meta Two'::text, true) $$,
  '"name" is used without "display_name", cleaned, as the person''s own'
);
select is(
  (select raw_user_meta_data from auth.users where id = 'b1500000-0000-4000-8000-000000000101'),
  '{"other": "kept"}'::jsonb, 'the copied keys are removed from the metadata, others kept'
);
select is(
  (select raw_user_meta_data ->> 'display_name' from auth.users where id = 'b1500000-0000-4000-8000-000000000103'),
  'Not staff', 'metadata of non-staff is left alone'
);
select is(
  (select count(*)::int from public.staff_profile where user_id in ('b1500000-0000-4000-8000-000000000103', 'b1500000-0000-4000-8000-000000000104')),
  0, 'non-staff and blank names get no profile'
);

-- Profile clean-up -------------------------------------------------------------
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
