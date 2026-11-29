-- Staff names and invitations (20261203100000_staff.sql): staff_profile (own
-- names) and staff_role.display_name (names an operator gives), list_staff,
-- set_staff_display_name, add_staff_by_email with the invitation quotas, the
-- staff_role column privileges, the copy of metadata names and the clean-up.
begin;
create extension if not exists pgtap with schema extensions;
-- The quota counts the last hour; start from an empty log (rolled back).
delete from private.staff_invite_log;
select plan(84);

-- Operator A: owner O (a1), editor E (e1), drivers D (d1) and P (d2, also drives for B).
-- Operator B: owner X (b1).
-- Not staff yet: c1 (no name), c3 (own name from earlier, signed in a day
-- ago), c2 (nobody), c4 (deleted), f1 (anonymous rider with an email).
-- O, E, P and X have used their operators (seen_at); D has not.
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
insert into public.staff_role (operator_id, user_id, role, seen_at) values
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000a1', 'owner', now()),
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000e1', 'editor', now()),
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000d1', 'driver', null),
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000d2', 'driver', now()),
  ('a1500000-0000-4000-8000-000000000002', 'b1500000-0000-4000-8000-0000000000b1', 'owner', now()),
  ('a1500000-0000-4000-8000-000000000002', 'b1500000-0000-4000-8000-0000000000d2', 'driver', now());
insert into public.staff_profile (user_id, display_name) values
  ('b1500000-0000-4000-8000-0000000000a1', 'Owner Ota'),
  ('b1500000-0000-4000-8000-0000000000e1', 'Editor Endo'),
  ('b1500000-0000-4000-8000-0000000000d2', 'Both Baba'),
  ('b1500000-0000-4000-8000-0000000000c3', 'Private Name');

-- Tables and privileges --------------------------------------------------------
select throws_ok(
  $$ insert into public.staff_profile (user_id, display_name) values ('b1500000-0000-4000-8000-0000000000d1', ' padded ') $$,
  '23514', null, 'names are stored trimmed'
);
select throws_ok(
  $$ insert into public.staff_profile (user_id, display_name) values ('b1500000-0000-4000-8000-0000000000d1', repeat('x', 61)) $$,
  '23514', null, 'names have at most 60 characters'
);
select throws_ok(
  $$ update public.staff_role set display_name = 'a' || chr(10) || 'b'
      where user_id = 'b1500000-0000-4000-8000-0000000000d1' $$,
  '23514', null, 'operator-given names follow the same rules'
);
select ok(not has_function_privilege('anon', 'public.list_staff(uuid)', 'execute'), 'anon cannot call list_staff');
select ok(not has_function_privilege('anon', 'public.set_staff_display_name(uuid, text, uuid)', 'execute'), 'anon cannot call set_staff_display_name');
select ok(
  not has_function_privilege('authenticated', 'public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text, boolean)', 'execute'),
  'signed-in users cannot call add_staff_by_email'
);
select ok(
  not has_function_privilege('anon', 'public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text, boolean)', 'execute'),
  'anon cannot call add_staff_by_email'
);
select ok(not has_table_privilege('anon', 'public.staff_profile', 'select'), 'anon cannot read staff_profile');
select ok(not has_table_privilege('authenticated', 'public.staff_profile', 'insert'), 'signed-in users cannot insert profiles directly');
select ok(not has_table_privilege('authenticated', 'public.staff_profile', 'update'), 'signed-in users cannot update profiles directly');
select ok(
  not has_function_privilege('authenticated', 'private.import_metadata_display_names()', 'execute'),
  'signed-in users cannot run the metadata import'
);
select ok(not has_function_privilege('anon', 'public.mark_operator_seen(uuid)', 'execute'), 'anon cannot call mark_operator_seen');
select ok(not has_table_privilege('authenticated', 'public.staff_role', 'insert'), 'staff are added through invite-staff, not by inserting user ids');
select ok(
  has_column_privilege('authenticated', 'public.staff_role', 'role', 'update')
  and not has_column_privilege('authenticated', 'public.staff_role', 'created_at', 'update')
  and not has_column_privilege('authenticated', 'public.staff_role', 'display_name', 'update')
  and not has_column_privilege('authenticated', 'public.staff_role', 'seen_at', 'update')
  and not has_column_privilege('authenticated', 'public.staff_role', 'user_id', 'update'),
  'owners may change a role, but not created_at, seen_at, the name or the person'
);

-- Owners cannot backdate a role to reveal names (list_staff uses created_at).
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select throws_ok(
  $$ update public.staff_role set seen_at = now()
      where operator_id = 'a1500000-0000-4000-8000-000000000001' and user_id = 'b1500000-0000-4000-8000-0000000000d1' $$,
  '42501', null, 'owners cannot mark someone as having used the operator'
);
select throws_ok(
  $$ insert into public.staff_role (operator_id, user_id, role, created_at)
     values ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000c2', 'driver', '2000-01-01') $$,
  '42501', null, 'owners cannot insert roles directly'
);

-- staff_profile RLS: only one's own row ----------------------------------------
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
  'owners see everyone with names, emails, sign-in state and whether a name they give would show'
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

-- set_staff_display_name: own names --------------------------------------------
set local role authenticated;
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
select is(
  (select display_name from public.list_staff('a1500000-0000-4000-8000-000000000001')),
  'Daichi Doi', '… and always see it themselves'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d2', 'Hacked', 'a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'drivers cannot name others'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', repeat('x', 61)) $$,
  '22023', null, 'names over 60 characters are refused'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'a' || chr(7) || 'b') $$,
  '22023', null, 'names with control characters are refused'
);
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000c2", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000c2', 'Nobody') $$,
  '42501', null, 'non-staff cannot set a name for themselves'
);

-- set_staff_display_name: names an operator gives ------------------------------
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Renamed', 'a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'editors cannot name others'
);

select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Doi') $$,
  '42501', null, 'owners must say for which operator they name someone'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000c2', 'Nobody', 'a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'non-staff cannot be named'
);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Doi', 'a1500000-0000-4000-8000-000000000001'),
  'Doi', 'owners give a name'
);
select results_eq(
  $$ select display_name, signed_in, can_rename from public.list_staff('a1500000-0000-4000-8000-000000000001')
      where user_id = 'b1500000-0000-4000-8000-0000000000d1' $$,
  $$ values ('Doi'::text, false, true) $$,
  'until the person has used this operator, the given name shows (not their own)'
);
reset role;
select is(
  (select display_name from public.staff_profile where user_id = 'b1500000-0000-4000-8000-0000000000d1'),
  'Daichi Doi', '… and the person''s own name is untouched'
);
set local role authenticated;
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d2', 'Pat', 'a1500000-0000-4000-8000-000000000001'),
  'Pat', 'owners may give a name to someone who has their own'
);
select results_eq(
  $$ select display_name, can_rename from public.list_staff('a1500000-0000-4000-8000-000000000001')
      where user_id = 'b1500000-0000-4000-8000-0000000000d2' $$,
  $$ values ('Both Baba'::text, false) $$,
  '… but once they have used it, their own name shows and renaming is off'
);

-- Owner of B: only B's names.
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000b1", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Renamed', 'a1500000-0000-4000-8000-000000000001') $$,
  '42501', null, 'owners cannot name staff of other operators'
);
select throws_ok(
  $$ select public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', 'Renamed', 'a1500000-0000-4000-8000-000000000002') $$,
  '42501', null, '… nor people who are not their staff'
);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d2', 'Baba Bunta', 'a1500000-0000-4000-8000-000000000002'),
  'Baba Bunta', 'owners name their own staff'
);
reset role;
select is(
  (select display_name from public.staff_role
    where operator_id = 'a1500000-0000-4000-8000-000000000001' and user_id = 'b1500000-0000-4000-8000-0000000000d2'),
  'Pat', '… without touching the name another operator gave'
);
set local role authenticated;

select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000d1', '   ', 'a1500000-0000-4000-8000-000000000001'),
  null, 'a blank name clears the given name'
);
reset role;

-- The shift RPCs read the person's own name.
select is(private.staff_display_name('b1500000-0000-4000-8000-0000000000d2'), 'Both Baba', 'staff_display_name reads staff_profile');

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
select results_eq(
  $$ select role::text, display_name from public.staff_role
      where operator_id = 'a1500000-0000-4000-8000-000000000001' and user_id = 'b1500000-0000-4000-8000-0000000000c1' $$,
  $$ values ('editor'::text, 'Chie Chiba'::text) $$,
  '… with the chosen role and the given name'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'not-yet-staff@example.test', 'owner',
    'b1500000-0000-4000-8000-0000000000a1', 'Other Name'),
  'already_staff', 'adding existing staff reports already_staff'
);
select results_eq(
  $$ select role::text, display_name from public.staff_role
      where operator_id = 'a1500000-0000-4000-8000-000000000001' and user_id = 'b1500000-0000-4000-8000-0000000000c1' $$,
  $$ values ('editor'::text, 'Chie Chiba'::text) $$,
  '… and leaves role and name unchanged'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'private-staff@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000a1', 'Given Name'),
  'added', 'a person with a name of their own is added the same way'
);
reset role;

-- What adding someone shows: nothing about the account ------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select results_eq(
  $$ select user_id::text, display_name, signed_in, can_rename from public.list_staff('a1500000-0000-4000-8000-000000000001')
      where user_id in ('b1500000-0000-4000-8000-0000000000c1', 'b1500000-0000-4000-8000-0000000000c3')
      order by display_name $$,
  $$ values ('b1500000-0000-4000-8000-0000000000c1', 'Chie Chiba'::text, false, true),
            ('b1500000-0000-4000-8000-0000000000c3', 'Given Name'::text, false, true) $$,
  'with or without a name of their own and earlier sign-ins, added people look the same'
);
select is(
  public.set_staff_display_name('b1500000-0000-4000-8000-0000000000c3', 'Renamed', 'a1500000-0000-4000-8000-000000000001'),
  'Renamed', '… and owners can rename both'
);
-- A sign-in elsewhere does not count; opening this operator does.
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000c3", "role": "authenticated"}', true);
select lives_ok($$ select public.mark_operator_seen('a1500000-0000-4000-8000-000000000002') $$, 'marking an operator one is not staff of does nothing');
select lives_ok($$ select public.mark_operator_seen('a1500000-0000-4000-8000-000000000001') $$, 'staff mark the operator they open');
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select results_eq(
  $$ select display_name, signed_in, can_rename from public.list_staff('a1500000-0000-4000-8000-000000000001')
      where user_id = 'b1500000-0000-4000-8000-0000000000c3' $$,
  $$ values ('Private Name'::text, true, false) $$,
  'after they have used this operator, their own name shows'
);
reset role;

-- Quotas: 10 people added per operator, 15 in the project, per hour --------
-- Counted so far for A: three no_account and two added (c1, c3).
set local role service_role;
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000002', 'driver-staff@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000b1', 'Overwrite'),
  'added', 'a person can be added to a second operator'
);
select is(
  (select display_name from public.staff_profile where user_id = 'b1500000-0000-4000-8000-0000000000d1'),
  'Daichi Doi', '… without touching their own name'
);
select is(
  (select count(*)::int from (
     select public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'quota-' || i || '@example.test', 'driver',
       'b1500000-0000-4000-8000-0000000000a1') as r
       from generate_series(1, 5) i) x where r = 'no_account'),
  5, 'up to 10 people per operator and hour'
);
select throws_ok(
  $$ select public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'quota-11@example.test', 'driver',
       'b1500000-0000-4000-8000-0000000000a1') $$,
  'BP429', null, 'the 11th new address of an operator within an hour is refused'
);
select throws_ok(
  $$ select public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'nobody-staff@example.test', 'driver',
       'b1500000-0000-4000-8000-0000000000a1') $$,
  'BP429', null, '… and so is an existing account (the quota shows nothing about accounts)'
);
select is(
  public.add_staff_by_email('a1500000-0000-4000-8000-000000000001', 'nobody-staff@example.test', 'driver',
    'b1500000-0000-4000-8000-0000000000a1', null, true),
  'added', 'the call right after an invitation is not counted again'
);
select is(
  (select count(*)::int from (
     select public.add_staff_by_email('a1500000-0000-4000-8000-000000000002', 'quota-b' || i || '@example.test', 'driver',
       'b1500000-0000-4000-8000-0000000000b1') as r
       from generate_series(1, 4) i) x where r = 'no_account'),
  4, 'other operators have their own quota'
);
select throws_ok(
  $$ select public.add_staff_by_email('a1500000-0000-4000-8000-000000000002', 'quota-b5@example.test', 'driver',
       'b1500000-0000-4000-8000-0000000000b1') $$,
  'BP429', null, 'but the whole project stops at 15 per hour'
);
reset role;
select results_eq(
  $$ select operator_id::text, count(*)::int from private.staff_invite_log group by 1 order by 1 $$,
  $$ values ('a1500000-0000-4000-8000-000000000001', 10), ('a1500000-0000-4000-8000-000000000002', 5) $$,
  'the log holds only the counted additions'
);

-- seen_at from the vehicle app: a checklist record counts --------------------
insert into public.checklist_record (operator_id, user_id, checklist_name, vehicle_name, moment, answers, passed, blocking_failed)
values ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000d1', '{"en": "Check"}', 'V',
        'shift_start', '[]', true, false);
select isnt(
  (select seen_at from public.staff_role
    where operator_id = 'a1500000-0000-4000-8000-000000000001' and user_id = 'b1500000-0000-4000-8000-0000000000d1'),
  null, 'running a checklist marks the operator as used'
);
select has_trigger('public', 'shift_crew', 'mark_staff_seen', 'joining a shift marks it too');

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
select is(
  (select display_name from public.staff_profile where user_id = 'b1500000-0000-4000-8000-000000000102'),
  'Meta Two', '"name" is used without "display_name", cleaned'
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
  (select raw_user_meta_data ->> 'display_name' from auth.users where id = 'b1500000-0000-4000-8000-000000000104'),
  '   ', 'metadata that was not copied is left alone'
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
