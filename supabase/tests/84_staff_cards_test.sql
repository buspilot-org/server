-- Staff cards (20270226100000_staff_cards.sql, server#391): who can have one,
-- making and cancelling, start codes, what ends a card's sessions, the guards
-- on the account, the log and its retention.
--
-- Fixture: operator A with owner OW, editor E, drivers D ("Sato", signed in
-- themself) and D2 (not yet), a bus account B; operator O with owner U;
-- support agent S with open access to A. Card sessions are inserted by hand
-- (card-sign-in, server#392, will do it).
begin;
create extension if not exists pgtap with schema extensions;
select plan(108);

insert into auth.users (id, email, is_anonymous) values
  ('b8400000-0000-4000-8000-0000000000a1', 'ow-card@example.test', false),
  ('b8400000-0000-4000-8000-0000000000e1', 'e-card@example.test', false),
  ('b8400000-0000-4000-8000-0000000000d1', 'd-card@example.test', false),
  ('b8400000-0000-4000-8000-0000000000d2', 'd2-card@example.test', false),
  ('b8400000-0000-4000-8000-0000000000b1', 'b-card@bus-screen.buspilot.invalid', false),
  ('b8400000-0000-4000-8000-0000000000f1', 'u-card@example.test', false),
  ('b8400000-0000-4000-8000-000000000051', 's-card@example.test', false);
insert into public.operator (id, slug, name) values
  ('a8400000-0000-4000-8000-000000000001', 'card-test', '{"en": "A"}'),
  ('a8400000-0000-4000-8000-000000000002', 'card-other', '{"en": "O"}');
insert into private.bus_account (user_id) values ('b8400000-0000-4000-8000-0000000000b1');
insert into public.staff_role (operator_id, user_id, role) values
  ('a8400000-0000-4000-8000-000000000001', 'b8400000-0000-4000-8000-0000000000a1', 'owner'),
  ('a8400000-0000-4000-8000-000000000001', 'b8400000-0000-4000-8000-0000000000e1', 'editor'),
  ('a8400000-0000-4000-8000-000000000001', 'b8400000-0000-4000-8000-0000000000d1', 'driver'),
  ('a8400000-0000-4000-8000-000000000001', 'b8400000-0000-4000-8000-0000000000d2', 'driver'),
  ('a8400000-0000-4000-8000-000000000001', 'b8400000-0000-4000-8000-0000000000b1', 'driver'),
  ('a8400000-0000-4000-8000-000000000002', 'b8400000-0000-4000-8000-0000000000f1', 'owner');
insert into public.staff_profile (user_id, display_name) values
  ('b8400000-0000-4000-8000-0000000000e1', 'Ito'), ('b8400000-0000-4000-8000-0000000000d1', 'Sato');
insert into private.support_agent (user_id) values ('b8400000-0000-4000-8000-000000000051');
insert into public.support_access (operator_id, granted_by, valid_until) values
  ('a8400000-0000-4000-8000-000000000001', 'b8400000-0000-4000-8000-0000000000a1', now() + interval '7 days');

create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated, service_role;
create function pg_temp.as_user(p_id text, p_session text default null) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_id, 'role', 'authenticated', 'session_id', p_session)::text, true);
$$;
create function pg_temp.op() returns uuid language sql as $$ select 'a8400000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.d() returns uuid language sql as $$ select 'b8400000-0000-4000-8000-0000000000d1'::uuid $$;
create function pg_temp.e() returns uuid language sql as $$ select 'b8400000-0000-4000-8000-0000000000e1'::uuid $$;
create function pg_temp.card(p_key text, p_field text) returns text language sql as $$
  select val -> 'card' ->> p_field from t where key = p_key
$$;
-- An Auth session of D, opened with their card on the given phone.
create function pg_temp.open_session(p_id uuid, p_phone uuid default 'c8400000-0000-4000-8000-000000000001', p_op uuid default pg_temp.op())
returns void language sql as $$
  insert into auth.sessions (id, user_id, created_at, updated_at) values (p_id, pg_temp.d(), now(), now());
  insert into private.card_session (session_id, user_id, operator_id, card_id, phone_id, expires_at)
  values (p_id, pg_temp.d(), p_op,
          coalesce((select id from private.staff_card where operator_id = p_op and user_id = pg_temp.d()), gen_random_uuid()),
          p_phone, now() + interval '16 hours');
$$;
-- Ended: the Auth session gone and the row marked, not deleted.
create function pg_temp.ended(p_id uuid) returns boolean language sql as $$
  select not exists (select 1 from auth.sessions where id = p_id)
     and exists (select 1 from private.card_session where session_id = p_id and ended_at is not null)
$$;
create function pg_temp.running(p_id uuid) returns boolean language sql as $$
  select exists (select 1 from auth.sessions where id = p_id)
     and exists (select 1 from private.card_session where session_id = p_id and ended_at is null)
$$;
create function pg_temp.sid(n int) returns uuid language sql as $$ select format('58400000-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.old_guard() returns void language sql as $$
  update private.card_session set ended_at = now() - interval '11 minutes' where ended_at is not null
$$;
grant execute on all functions in schema pg_temp to authenticated, service_role;

select ok(not has_function_privilege('authenticated', 'public.make_staff_card(uuid, uuid, uuid)', 'execute')
  and not has_function_privilege('anon', 'public.make_staff_card(uuid, uuid, uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.make_staff_card_start_code(uuid, uuid, uuid)', 'execute')
  and not has_function_privilege('anon', 'public.make_staff_card_start_code(uuid, uuid, uuid)', 'execute'),
  'making a card or a start code is the Edge Function''s');
select ok(not has_function_privilege('anon', 'public.cancel_staff_card(uuid, uuid)', 'execute')
  and not has_function_privilege('anon', 'public.list_staff_cards(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.staff_card_log(uuid, uuid, bigint, integer)', 'execute')
  and not has_function_privilege('anon', 'public.mark_own_sign_in(uuid)', 'execute'), 'nothing is callable without an account');
set local role authenticated;
select throws_ok('select * from private.staff_card', '42501', null, 'staff cannot read the cards'' hashes');
select throws_ok('select * from private.card_session', '42501', null, 'nor the sessions');
select throws_ok('select * from private.staff_card_event', '42501', null, 'nor the log table');
select pg_temp.as_user(pg_temp.d()::text);
select throws_ok($$update public.staff_role set self_signed_in_at = now()$$, '42501', null, 'the mark cannot be written directly');
reset role;

-- -----------------------------------------------------------------------------
-- The person's own sign-in
-- -----------------------------------------------------------------------------

-- As a shift on a bus screen does.
update public.staff_role set seen_at = now() where operator_id = pg_temp.op();
set local role service_role;
select throws_ok($$select public.make_staff_card(pg_temp.op(), pg_temp.d(), pg_temp.e())$$, 'BP409', null,
  'seen (a shift on a bus screen) is not enough for a card');
reset role;

insert into auth.sessions (id, user_id, created_at, updated_at) values
  (pg_temp.sid(1), pg_temp.d(), now(), now()),
  (pg_temp.sid(2), pg_temp.d(), now(), now()),
  (pg_temp.sid(3), pg_temp.e(), now(), now());
insert into private.card_session (session_id, user_id, operator_id, card_id, phone_id, expires_at)
values (pg_temp.sid(2), pg_temp.d(), pg_temp.op(), gen_random_uuid(), gen_random_uuid(), now() + interval '1 hour');
set local role authenticated;
select pg_temp.as_user(pg_temp.d()::text);
select is(public.mark_own_sign_in(pg_temp.op()), false, 'a token without a session does not count');
select pg_temp.as_user(pg_temp.d()::text, 'x');
select is(public.mark_own_sign_in(pg_temp.op()), false, 'nor a malformed one');
select pg_temp.as_user(pg_temp.d()::text, pg_temp.sid(9)::text);
select is(public.mark_own_sign_in(pg_temp.op()), false, 'nor a session Auth does not know');
select pg_temp.as_user(pg_temp.d()::text, pg_temp.sid(3)::text);
select is(public.mark_own_sign_in(pg_temp.op()), false, 'nor someone else''s');
select pg_temp.as_user(pg_temp.d()::text, pg_temp.sid(2)::text);
select is(public.mark_own_sign_in(pg_temp.op()), false, 'nor a session opened with a card');
select is((select self_signed_in_at from public.staff_role where operator_id = pg_temp.op() and user_id = pg_temp.d()), null, 'no mark yet');
select pg_temp.as_user(pg_temp.d()::text, pg_temp.sid(1)::text);
select is(public.mark_own_sign_in('a8400000-0000-4000-8000-000000000002'), false, 'not staff there: no');
select is(public.mark_own_sign_in(pg_temp.op()), true, 'the person''s own session counts');
select isnt((select self_signed_in_at from public.staff_role where operator_id = pg_temp.op() and user_id = pg_temp.d()), null, 'and leaves the mark');
reset role;
delete from private.card_session;
delete from auth.sessions;

-- -----------------------------------------------------------------------------
-- Making a card
-- -----------------------------------------------------------------------------

set local role service_role;
select throws_ok($$select public.make_staff_card(pg_temp.op(), pg_temp.d(), pg_temp.d())$$, '42501', null, 'a driver cannot make one');
select throws_ok($$select public.make_staff_card(pg_temp.op(), pg_temp.d(), 'b8400000-0000-4000-8000-0000000000f1')$$, '42501', null,
  'nor another operator''s owner');
select throws_ok($$select public.make_staff_card(pg_temp.op(), pg_temp.d(), 'b8400000-0000-4000-8000-000000000051')$$, '42501', null,
  'nor support with open access');
select throws_ok($$select public.make_staff_card(pg_temp.op(), pg_temp.d(), null)$$, '42501', null, 'nor nobody');
select throws_ok($$select public.make_staff_card(pg_temp.op(), 'b8400000-0000-4000-8000-0000000000d2', pg_temp.e())$$, 'BP409', null,
  'not for a driver who has not signed in themself');
select throws_ok($$select public.make_staff_card(pg_temp.op(), 'b8400000-0000-4000-8000-0000000000f1', pg_temp.e())$$, 'BP409', null,
  'nor for someone who is not staff here');
reset role;
update public.staff_role set self_signed_in_at = now() where user_id in
  ('b8400000-0000-4000-8000-0000000000a1', 'b8400000-0000-4000-8000-0000000000b1');
set local role service_role;
select throws_ok($$select public.make_staff_card(pg_temp.op(), 'b8400000-0000-4000-8000-0000000000a1', pg_temp.e())$$, 'BP409', null,
  'nor for an owner');
select throws_ok($$select public.make_staff_card(pg_temp.op(), 'b8400000-0000-4000-8000-0000000000b1', pg_temp.e())$$, 'BP409', null,
  'nor for a bus account');
insert into t values ('c1', public.make_staff_card(pg_temp.op(), pg_temp.d(), pg_temp.e()));
select matches(pg_temp.card('c1', 'card_secret'), '^[A-HJ-NP-Z2-9]{26}$', 'an editor makes a card: a secret of 130 bits');
select matches(pg_temp.card('c1', 'card_number'), '^[A-HJ-NP-Z2-9]{4}$', 'a number');
select matches(pg_temp.card('c1', 'start_code'), '^[0-9]{6}$', 'and a start code');
select ok(pg_temp.card('c1', 'start_code_expires_at')::timestamptz = now() + interval '7 days', 'valid for 7 days');
select is((select val -> 'notice' from t where key = 'c1'),
  '{"email": "d-card@example.test", "by_name": "Ito", "operator_name": {"en": "A"}}'::jsonb, 'with what the notice needs');
reset role;
select is((select secret_hash from private.staff_card where user_id = pg_temp.d()),
  encode(sha256(convert_to(pg_temp.card('c1', 'card_secret'), 'UTF8')), 'hex'), 'only the secret''s hash is stored');
select ok((select start_code_hash = extensions.crypt(pg_temp.card('c1', 'start_code'), start_code_hash) and start_code_hash like '$2a$10$%'
  from private.staff_card where user_id = pg_temp.d()), 'and the start code as bcrypt');

-- A second one replaces it.
select pg_temp.open_session(pg_temp.sid(10));
set local role service_role;
insert into t values ('c2', public.make_staff_card(pg_temp.op(), pg_temp.d(), 'b8400000-0000-4000-8000-0000000000a1'));
reset role;
select is((select array_agg(id::text) from private.staff_card where user_id = pg_temp.d()), array[pg_temp.card('c2', 'id')], 'a new card: the old one stops');
select ok(pg_temp.ended(pg_temp.sid(10)), 'and its sessions end');

-- -----------------------------------------------------------------------------
-- A new start code
-- -----------------------------------------------------------------------------

update private.staff_card set pin_hash = 'x', start_code_hash = null, start_code_tries = 3, wrong_in_a_row = 10, wait_until = now() + interval '5 minutes', locked_at = now();
select pg_temp.open_session(pg_temp.sid(11));
set local role service_role;
select throws_ok($$select public.make_staff_card_start_code(pg_temp.op(), pg_temp.d(), 'b8400000-0000-4000-8000-000000000051')$$, '42501', null,
  'support cannot make a start code');
select throws_ok($$select public.make_staff_card_start_code(pg_temp.op(), 'b8400000-0000-4000-8000-0000000000d2', pg_temp.e())$$, 'BP409', null,
  'no card, no start code');
insert into t values ('s1', public.make_staff_card_start_code(pg_temp.op(), pg_temp.d(), pg_temp.e()));
select is(pg_temp.card('s1', 'id'), pg_temp.card('c2', 'id'), 'a new start code for the same card');
select is(pg_temp.card('s1', 'card_secret'), null, 'without the secret');
reset role;
select ok((select pin_hash is null and wrong_in_a_row = 0 and wait_until is null and locked_at is null and start_code_tries = 0
  from private.staff_card where user_id = pg_temp.d()), 'the PIN is gone, the counters and the lock too');
select ok(pg_temp.ended(pg_temp.sid(11)), 'and the card''s sessions end');

-- At most 10 a day.
insert into private.staff_card_event (operator_id, kind, user_id) select pg_temp.op(), 'start_code_made', pg_temp.d() from generate_series(1, 7);
set local role service_role;
select throws_ok($$select public.make_staff_card(pg_temp.op(), pg_temp.d(), pg_temp.e())$$, 'BP429', null, 'at most 10 a day for one person');
select throws_ok($$select public.make_staff_card_start_code(pg_temp.op(), pg_temp.d(), pg_temp.e())$$, 'BP429', null, 'start codes included');
reset role;
delete from private.staff_card_event where by_user_id is null;

-- -----------------------------------------------------------------------------
-- What Office sees
-- -----------------------------------------------------------------------------

set local role authenticated;
select pg_temp.as_user(pg_temp.e()::text);
select is((select array_agg(user_id order by user_id) from public.list_staff_cards(pg_temp.op())),
  array[pg_temp.d(), 'b8400000-0000-4000-8000-0000000000d2'], 'the drivers, no bus account');
select is((select array_agg(can_make::text || ' ' || state order by user_id) from public.list_staff_cards(pg_temp.op())),
  array['true not_used_yet', 'false none'], 'who can have a card, and its state');
reset role;
create function pg_temp.state() returns text language sql as $$
  select state from public.list_staff_cards(pg_temp.op()) where user_id = pg_temp.d()
$$;
update private.staff_card set start_code_expires_at = now();
select is(pg_temp.state(), 'start_code_ended', 'a start code past its time');
update private.staff_card set start_code_expires_at = now() + interval '1 day', start_code_tries = 5;
select is(pg_temp.state(), 'start_code_ended', 'or tried 5 times');
update private.staff_card set pin_hash = 'x', start_code_hash = null;
select is(pg_temp.state(), 'active', 'a PIN: active');
update private.staff_card set wait_until = now() + interval '1 minute';
select is(pg_temp.state(), 'waiting', 'waiting');
update private.staff_card set locked_at = now();
select is(pg_temp.state(), 'locked', 'locked');
update private.staff_card set locked_at = null, wait_until = null;
select pg_temp.as_user(pg_temp.d()::text);
select throws_ok($$select * from public.list_staff_cards(pg_temp.op())$$, '42501', null, 'a driver does not see the list');
select pg_temp.as_user('b8400000-0000-4000-8000-0000000000f1');
select throws_ok($$select * from public.list_staff_cards(pg_temp.op())$$, '42501', null, 'nor another operator');
select pg_temp.as_user('b8400000-0000-4000-8000-000000000051');
select throws_ok($$select * from public.list_staff_cards(pg_temp.op())$$, '42501', null, 'nor support with open access');
select throws_ok($$select * from public.staff_card_log(pg_temp.op())$$, '42501', null, 'which does not read the log either');
select throws_ok($$select public.cancel_staff_card(pg_temp.op(), pg_temp.d())$$, '42501', null, 'and cancels no card');
select pg_temp.as_user(pg_temp.d()::text);
select throws_ok($$select public.cancel_staff_card(pg_temp.op(), pg_temp.d())$$, '42501', null, 'nor does a driver');
select pg_temp.as_user('b8400000-0000-4000-8000-0000000000f1');
select throws_ok($$select public.cancel_staff_card(pg_temp.op(), pg_temp.d())$$, '42501', null, 'nor another operator''s owner');

-- -----------------------------------------------------------------------------
-- What ends a card or its sessions
-- -----------------------------------------------------------------------------

-- A role elsewhere: the sessions end, the card stays, and Office sees nothing.
select set_config('request.jwt.claims', '', true);
select pg_temp.open_session(pg_temp.sid(20));
create temporary table before_log as select count(*) as n from private.staff_card_event;
insert into public.staff_role (operator_id, user_id, role) values ('a8400000-0000-4000-8000-000000000002', pg_temp.d(), 'driver');
select ok(pg_temp.ended(pg_temp.sid(20)), 'a second role ends the card''s sessions');
select ok(not private.card_person_ok(pg_temp.op(), pg_temp.d()), 'and the card opens none');
select pg_temp.as_user(pg_temp.e()::text);
select is(pg_temp.state(), 'active', 'Office still sees an active card');
select is((select count(*) from private.staff_card_event), (select n from before_log), 'and no entry in the log');
select set_config('request.jwt.claims', '', true);
delete from public.staff_role where operator_id = 'a8400000-0000-4000-8000-000000000002' and user_id = pg_temp.d();
select ok(private.card_person_ok(pg_temp.op(), pg_temp.d()), 'without it the card works again');
select ok(pg_temp.ended(pg_temp.sid(20)), 'but the old session stays over');

-- Special accounts.
select pg_temp.open_session(pg_temp.sid(21));
insert into private.support_agent (user_id) values (pg_temp.d());
select ok(pg_temp.ended(pg_temp.sid(21)) and not private.card_person_ok(pg_temp.op(), pg_temp.d()), 'becoming a support account ends them too');
select throws_ok($$select public.make_staff_card(pg_temp.op(), pg_temp.d(), pg_temp.e())$$, 'BP409', null, 'and a support account gets no card');
delete from private.support_agent where user_id = pg_temp.d();
select pg_temp.open_session(pg_temp.sid(26));
insert into private.bus_account (user_id) values (pg_temp.d());
select ok(pg_temp.ended(pg_temp.sid(26)), 'a bus account too');
delete from private.bus_account where user_id = pg_temp.d();
select pg_temp.open_session(pg_temp.sid(27));
insert into private.review_account (user_id, operator_id) values (pg_temp.d(), pg_temp.op());
select ok(pg_temp.ended(pg_temp.sid(27)), 'an app review account too');
select throws_ok($$select public.make_staff_card(pg_temp.op(), pg_temp.d(), pg_temp.e())$$, 'BP409', null, 'which gets no card either');
delete from private.review_account where user_id = pg_temp.d();

-- Changes that are none.
select pg_temp.open_session(pg_temp.sid(22));
update public.staff_role set can_book = true, role = 'driver' where user_id = pg_temp.d();
select ok(pg_temp.running(pg_temp.sid(22)), 'other changes to the role leave the session alone');

-- A phone removed; another phone's session goes on.
insert into public.shared_phone (id, operator_id, name, created_by) values
  ('c8400000-0000-4000-8000-000000000002', pg_temp.op(), 'Shelf 2', pg_temp.e());
select pg_temp.open_session(pg_temp.sid(23), 'c8400000-0000-4000-8000-000000000002');
select pg_temp.as_user('b8400000-0000-4000-8000-000000000051');
select public.remove_shared_phone('c8400000-0000-4000-8000-000000000002');
select ok(pg_temp.ended(pg_temp.sid(23)) and pg_temp.running(pg_temp.sid(22)), 'removing a phone ends the sessions on it, only those');
select is((select array_agg(kind || ' ' || phone_name || ' ' || by_support order by id) from private.staff_card_event where phone_id is not null),
  array['phone_registered Shelf 2 false', 'phone_removed Shelf 2 true'], 'phones are in the log, support marked');

-- Signing out in Auth.
delete from auth.sessions where id = pg_temp.sid(22);
select ok(pg_temp.ended(pg_temp.sid(22)), 'signing out marks the card session as over');

-- Editor: the card is cancelled.
select pg_temp.open_session(pg_temp.sid(24));
select pg_temp.as_user('b8400000-0000-4000-8000-0000000000a1');
set local role authenticated;
update public.staff_role set role = 'editor' where operator_id = pg_temp.op() and user_id = pg_temp.d();
reset role;
select ok(pg_temp.ended(pg_temp.sid(24)) and not exists (select 1 from private.staff_card where user_id = pg_temp.d()),
  'becoming an editor cancels the card');
update public.staff_role set role = 'driver' where user_id = pg_temp.d();
select is((select array_agg(reason order by id) from private.staff_card_event where kind = 'card_cancelled'), array['replaced', 'role_changed'], 'with the reason in the log');

-- Cancelled by the office.
insert into t values ('c3', public.make_staff_card(pg_temp.op(), pg_temp.d(), pg_temp.e()));
select pg_temp.open_session(pg_temp.sid(25));
select pg_temp.as_user(pg_temp.e()::text);
set local role authenticated;
select is(public.cancel_staff_card(pg_temp.op(), pg_temp.d()) ->> 'status', 'cancelled', 'an editor cancels a card');
select is(public.cancel_staff_card(pg_temp.op(), pg_temp.d()) ->> 'status', 'none', 'once');
reset role;
select ok(pg_temp.ended(pg_temp.sid(25)), 'its sessions end');

-- -----------------------------------------------------------------------------
-- The guards on the account
-- -----------------------------------------------------------------------------

create function pg_temp.passkey() returns text language sql as $$
  select format('insert into auth.webauthn_credentials (user_id, credential_id, public_key) values (%L, %L, %L)', pg_temp.d(), gen_random_uuid()::text, 'k')
$$;
create function pg_temp.factor() returns text language sql as $$
  select format('insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at) values (gen_random_uuid(), %L, ''totp'', ''unverified'', now(), now())', pg_temp.d())
$$;
select pg_temp.old_guard();
select lives_ok(pg_temp.passkey(), 'without a card session: a passkey can be added');
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at) values
  (pg_temp.sid(91), pg_temp.d(), 'totp', 'verified', now(), now()), (pg_temp.sid(92), pg_temp.d(), 'phone', 'unverified', now(), now());
select pg_temp.open_session(pg_temp.sid(30));
select throws_ok(pg_temp.passkey(), '42501', null, 'during one: no new passkey');
select throws_ok(format('delete from auth.webauthn_credentials where user_id = %L', pg_temp.d()), '42501', null, 'none deleted');
select lives_ok(format('update auth.webauthn_credentials set sign_count = 2, last_used_at = now() where user_id = %L', pg_temp.d()), 'signing in with one works');
select throws_ok(pg_temp.factor(), '42501', null, 'no second factor');
select throws_ok($$update auth.mfa_factors set status = 'verified' where id = pg_temp.sid(92)$$, '42501', null, 'none confirmed');
select throws_ok($$delete from auth.mfa_factors where id = pg_temp.sid(91)$$, '42501', null, 'none removed');
select lives_ok($$update auth.mfa_factors set last_challenged_at = now(), updated_at = now() where id = pg_temp.sid(91)$$, 'signing in with one works');
select lives_ok($$delete from auth.mfa_factors where id = pg_temp.sid(92)$$, 'Auth can clear an unfinished one');
select throws_ok(format('update auth.users set phone = ''81900000000'' where id = %L', pg_temp.d()), '42501', null, 'no phone number set at once');
select throws_ok(format('update auth.users set encrypted_password = ''x'' where id = %L', pg_temp.d()), '42501', null, 'no password');
select throws_ok(format('update auth.users set phone_change = ''81900000000'' where id = %L', pg_temp.d()), '42501', null, 'no phone number');
select lives_ok(format('update auth.users set last_sign_in_at = now(), recovery_token = ''x'' where id = %L', pg_temp.d()), 'signing in by email code works');
select lives_ok(format('update auth.users set encrypted_password = ''x'' where id = %L', pg_temp.e()), 'other people are not affected');
select private.end_card_sessions(array[pg_temp.sid(30)]);
select throws_ok(pg_temp.passkey(), '42501', null, 'nor in the 10 minutes after it');
select pg_temp.old_guard();
select lives_ok(pg_temp.passkey(), 'after that it works again');

-- -----------------------------------------------------------------------------
-- The log
-- -----------------------------------------------------------------------------

select pg_temp.as_user(pg_temp.d()::text);
set local role authenticated;
select ok((select count(*) > 0 and bool_and(user_id = pg_temp.d()) from public.staff_card_log(pg_temp.op())), 'a driver reads their own entries only');
select throws_ok($$select * from public.staff_card_log(pg_temp.op(), pg_temp.e())$$, '42501', null, 'not someone else''s');
select pg_temp.as_user('b8400000-0000-4000-8000-0000000000f1');
select throws_ok($$select * from public.staff_card_log(pg_temp.op())$$, '42501', null, 'another operator reads none');
select pg_temp.as_user(pg_temp.e()::text);
select is((select array[kind, by_name] from public.staff_card_log(pg_temp.op(), p_limit => 1)), array['card_cancelled', 'Ito'], 'an editor reads all, newest first, with who did it');
reset role;
select ok(not exists (select 1 from private.staff_card_event x, t where x::text like '%' || pg_temp.card(t.key, 'start_code') || '%'
  or x::text like '%' || pg_temp.card(t.key, 'card_secret') || '%'), 'no secret or code in it');

-- -----------------------------------------------------------------------------
-- The hourly job
-- -----------------------------------------------------------------------------

select pg_temp.open_session(pg_temp.sid(40));
update private.card_session set expires_at = now() where session_id = pg_temp.sid(40);
select pg_temp.open_session(pg_temp.sid(41));
delete from private.card_session where ended_at is not null;
insert into private.card_session (session_id, user_id, operator_id, card_id, phone_id, started_at, expires_at, ended_at) values
  (pg_temp.sid(42), pg_temp.d(), pg_temp.op(), gen_random_uuid(), gen_random_uuid(), now() - interval '2 days', now() - interval '1 day', now() - interval '25 hours'),
  (pg_temp.sid(43), pg_temp.d(), pg_temp.op(), gen_random_uuid(), gen_random_uuid(), now() - interval '2 days', now() - interval '1 day', now() - interval '23 hours');
insert into private.staff_card_event (operator_id, kind, user_id, at) values
  (pg_temp.op(), 'wrong_pin', pg_temp.d(), now() - interval '31 days'),
  (pg_temp.op(), 'waiting', pg_temp.d(), now() - interval '31 days'),
  (pg_temp.op(), 'locked', pg_temp.d(), now() - interval '31 days'),
  (pg_temp.op(), 'signed_in', pg_temp.d(), now() - interval '31 days'),
  (pg_temp.op(), 'signed_in', pg_temp.d(), now() - interval '367 days');
-- Marked as over, but Auth still has the session: the row must stay.
insert into auth.sessions (id, user_id, created_at, updated_at) values (pg_temp.sid(44), pg_temp.d(), now(), now());
insert into private.card_session (session_id, user_id, operator_id, card_id, phone_id, started_at, expires_at, ended_at) values
  (pg_temp.sid(44), pg_temp.d(), pg_temp.op(), gen_random_uuid(), gen_random_uuid(), now() - interval '2 days', now() - interval '1 day', now() - interval '25 hours');
select private.purge_staff_cards();
select ok(pg_temp.ended(pg_temp.sid(40)) and pg_temp.running(pg_temp.sid(41)), 'a session past its 16 hours ends, others go on');
select is((select array_agg(session_id order by session_id) from private.card_session), array[pg_temp.sid(40), pg_temp.sid(41), pg_temp.sid(43), pg_temp.sid(44)],
  'rows go 24 hours after the end, never while Auth has the session');
select is((select array_agg(kind) from private.staff_card_event where at < now() - interval '30 days'), array['signed_in'],
  'wrong tries go after 30 days, the rest after a year');

-- -----------------------------------------------------------------------------
-- People and operators that go
-- -----------------------------------------------------------------------------

insert into t values ('c4', public.make_staff_card(pg_temp.op(), pg_temp.d(), pg_temp.e()));
select lives_ok(format('update auth.users set deleted_at = now(), encrypted_password = ''x'', phone = null where id = %L', pg_temp.d()), 'soft deletion works during a card session');
select ok(not private.card_person_ok(pg_temp.op(), pg_temp.d()), 'after it the card opens no session');
select throws_ok($$select public.make_staff_card(pg_temp.op(), pg_temp.d(), pg_temp.e())$$, 'BP409', null, 'and no new card is made');
update auth.users set deleted_at = null where id = pg_temp.d();
select lives_ok(format('delete from auth.users where id = %L', pg_temp.d()), 'an account with a card, a session and a passkey can be deleted');
select is((select count(*)::int from private.staff_card) + (select count(*)::int from private.staff_card_event where user_id = pg_temp.d()), 0,
  'its card and log go with it');
update public.staff_role set self_signed_in_at = now() where user_id = 'b8400000-0000-4000-8000-0000000000d2';
insert into t values ('c5', public.make_staff_card(pg_temp.op(), 'b8400000-0000-4000-8000-0000000000d2', pg_temp.e()));
delete from public.staff_role where user_id = 'b8400000-0000-4000-8000-0000000000d2';
select is((select reason from private.staff_card_event where kind = 'card_cancelled' order by id desc limit 1), 'left', 'leaving cancels the card');
insert into public.staff_role (operator_id, user_id, role) values (pg_temp.op(), 'b8400000-0000-4000-8000-0000000000d2', 'driver');
select throws_ok($$select public.make_staff_card(pg_temp.op(), 'b8400000-0000-4000-8000-0000000000d2', pg_temp.e())$$, 'BP409', null,
  'added again, the person has to sign in themself again');
update public.staff_role set self_signed_in_at = now() where user_id = 'b8400000-0000-4000-8000-0000000000d2';
insert into t values ('c6', public.make_staff_card(pg_temp.op(), 'b8400000-0000-4000-8000-0000000000d2', pg_temp.e()));
insert into public.shared_phone (id, operator_id, name) values (gen_random_uuid(), pg_temp.op(), 'Shelf 3');
select lives_ok($$delete from public.operator where id = pg_temp.op()$$, 'an operator with cards and phones can be deleted');
select is((select count(*)::int from private.staff_card) + (select count(*)::int from private.staff_card_event), 0, 'nothing is left of them');

select * from finish();
rollback;
