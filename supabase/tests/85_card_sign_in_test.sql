-- Signing in with a staff card (20270227100000_card_sign_in.sql, server#392):
-- PINs, start codes, wrong tries, recording the session, changing the PIN and
-- the access token hook. Parallel tries: supabase/scripts/card-sign-in-parallel.py.
--
-- Fixture: operator A with editor E and driver D (card C), operator O with
-- its own phone; phones P (A) and Q (O), made by hand.
begin;
create extension if not exists pgtap with schema extensions;
select plan(86);

insert into auth.users (id, email, is_anonymous) values
  ('b8500000-0000-4000-8000-0000000000e1', 'e-pin@example.test', false),
  ('b8500000-0000-4000-8000-0000000000d1', 'd-pin@example.test', false),
  ('b8500000-0000-4000-8000-0000000000f1', 'o-pin@example.test', false);
insert into public.operator (id, slug, name) values
  ('a8500000-0000-4000-8000-000000000001', 'pin-test', '{"en": "A"}'),
  ('a8500000-0000-4000-8000-000000000002', 'pin-other', '{"en": "O"}');
insert into public.staff_role (operator_id, user_id, role, self_signed_in_at) values
  ('a8500000-0000-4000-8000-000000000001', 'b8500000-0000-4000-8000-0000000000e1', 'editor', now()),
  ('a8500000-0000-4000-8000-000000000001', 'b8500000-0000-4000-8000-0000000000d1', 'driver', now()),
  ('a8500000-0000-4000-8000-000000000002', 'b8500000-0000-4000-8000-0000000000f1', 'owner', now());
insert into public.shared_phone (id, operator_id, name) values
  ('c8500000-0000-4000-8000-000000000001', 'a8500000-0000-4000-8000-000000000001', 'Shelf 1'),
  ('c8500000-0000-4000-8000-000000000002', 'a8500000-0000-4000-8000-000000000002', 'Other');
insert into private.shared_phone_secret (phone_id, secret_hash) values
  ('c8500000-0000-4000-8000-000000000001', encode(extensions.digest(repeat('ab', 32), 'sha256'), 'hex')),
  ('c8500000-0000-4000-8000-000000000002', encode(extensions.digest(repeat('cd', 32), 'sha256'), 'hex'));

create temporary table t (key text primary key, val jsonb);
grant all on t to service_role;
create function pg_temp.op() returns uuid language sql as $$ select 'a8500000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.d() returns uuid language sql as $$ select 'b8500000-0000-4000-8000-0000000000d1'::uuid $$;
create function pg_temp.sid(n int) returns uuid language sql as $$ select format('58500000-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.new_card() returns void language sql as $$
  insert into t values ('card', public.make_staff_card(pg_temp.op(), pg_temp.d(), 'b8500000-0000-4000-8000-0000000000e1') -> 'card')
  on conflict (key) do update set val = excluded.val;
$$;
create function pg_temp.new_code() returns void language sql as $$
  update t set val = val || (public.make_staff_card_start_code(pg_temp.op(), pg_temp.d(), 'b8500000-0000-4000-8000-0000000000e1') -> 'card') where key = 'card';
$$;
create function pg_temp.secret() returns text language sql as $$ select val ->> 'card_secret' from t where key = 'card' $$;
create function pg_temp.code() returns text language sql as $$ select val ->> 'start_code' from t where key = 'card' $$;
create function pg_temp.wrong_code() returns text language sql as $$ select lpad(((pg_temp.code()::int + 1) % 1000000)::text, 6, '0') $$;
create function pg_temp.sign_in(p_pin text default null, p_code text default null, p_new text default null, p_keep uuid default null)
returns jsonb language sql as $$
  select public.card_sign_in(repeat('ab', 32), pg_temp.secret(), p_pin, p_code, p_new, p_keep)
$$;
create function pg_temp.st(p_pin text default null, p_code text default null, p_new text default null) returns text language sql as $$
  select pg_temp.sign_in(p_pin, p_code, p_new) ->> 'status'
$$;
create function pg_temp.auth_session(p_id uuid) returns void language sql as $$
  insert into auth.sessions (id, user_id, created_at, updated_at) values (p_id, pg_temp.d(), now(), now())
$$;
create function pg_temp.record(p_id uuid, p_ok jsonb) returns boolean language sql as $$
  select public.record_card_session(p_id, (p_ok ->> 'card_id')::uuid, (p_ok ->> 'phone_id')::uuid, (p_ok ->> 'user_id')::uuid, (p_ok ->> 'pin_version')::uuid)
$$;
create function pg_temp.token(p_session uuid, p_method text default 'otp', p_exp bigint default null) returns jsonb language sql as $$
  select public.custom_access_token_hook(jsonb_build_object('user_id', pg_temp.d(), 'authentication_method', 'token_refresh',
    'claims', jsonb_build_object('session_id', p_session, 'exp', coalesce(p_exp, extract(epoch from now())::bigint + 3600),
      'is_anonymous', false, 'amr', jsonb_build_array(jsonb_build_object('method', p_method, 'timestamp', 1)))))
$$;
create function pg_temp.card() returns private.staff_card language sql as $$ select * from private.staff_card where user_id = pg_temp.d() $$;

select ok(not bool_or(has_function_privilege(r, f, 'execute')), 'none of it can be called without the service role')
  from unnest(array['anon', 'authenticated']) r,
       unnest(array['public.card_sign_in(text,text,text,text,text,uuid)', 'public.record_card_session(uuid,uuid,uuid,uuid,uuid)',
                    'public.end_card_session(uuid)']) f;

-- -----------------------------------------------------------------------------
-- PINs
-- -----------------------------------------------------------------------------

select ok(not bool_or(private.card_pin_ok(p)), 'easy PINs are refused')
  from unnest(array['0000', '7777', '1234', '0123', '6789', '7890', '9012', '9876', '3210', '2109', '1098', '1212', '4747', '1940', '1985', '2029']) p;
select ok(bool_and(private.card_pin_ok(p)), 'others are not')
  from unnest(array['4711', '1939', '2030', '1357', '0112', '1221', '8261']) p;
select ok(not private.card_pin_ok(null) and not private.card_pin_ok('471') and not private.card_pin_ok('47110') and not private.card_pin_ok('47 1'),
  'and it is 4 digits');

-- -----------------------------------------------------------------------------
-- First use
-- -----------------------------------------------------------------------------

select pg_temp.new_card();
select is(public.card_sign_in(repeat('00', 32), pg_temp.secret(), '4711') ->> 'status', 'phone_not_registered', 'an unknown phone');
select is(public.card_sign_in(null, pg_temp.secret()) ->> 'status', 'phone_not_registered', 'or none');
select is(public.card_sign_in(repeat('ab', 32), repeat('A', 26)) ->> 'status', 'card_not_valid', 'an unknown card');
select is(public.card_sign_in(repeat('cd', 32), pg_temp.secret()) ->> 'status', 'card_not_valid', 'another operator''s phone');
select is(pg_temp.st(), 'start_code_needed', 'a new card asks for the start code');
select is(pg_temp.st('4711'), 'start_code_needed', 'a PIN does not help yet');
select is(pg_temp.st(null, pg_temp.code(), '1234'), 'pin_too_easy', 'an easy PIN is refused');
select is((pg_temp.card()).start_code_tries, 0, 'and uses up nothing');
select is(pg_temp.st(null, pg_temp.wrong_code(), '4711'), 'wrong_start_code', 'a wrong start code');
select is((pg_temp.card()).start_code_tries, 1, 'is counted');
insert into t values ('ok', pg_temp.sign_in(null, pg_temp.code(), '4711'));
select is((select val ->> 'status' from t where key = 'ok'), 'ok', 'the right one sets the PIN and signs in');
select is((select val ->> 'email' from t where key = 'ok'), 'd-pin@example.test', 'with what the function needs');
select ok((pg_temp.card()).pin_hash like '$2a$10$%'
  and extensions.crypt('4711', (pg_temp.card()).pin_hash) <> (pg_temp.card()).pin_hash, 'the PIN is stored as bcrypt, keyed: the PIN alone does not match');
select is((pg_temp.card()).start_code_hash, null, 'the start code is used up');
select is(pg_temp.st(), 'pin_needed', 'from now on the PIN is asked for');
select is(pg_temp.st(null, pg_temp.code(), '8261'), 'pin_needed', 'the start code does not work twice');

-- -----------------------------------------------------------------------------
-- Recording the session, and the hook
-- -----------------------------------------------------------------------------

select pg_temp.auth_session(pg_temp.sid(1));
select ok(pg_temp.record(pg_temp.sid(1), (select val from t where key = 'ok')), 'the session is recorded');
select ok((select expires_at = now() + interval '16 hours' and ended_at is null from private.card_session where session_id = pg_temp.sid(1)), 'for 16 hours');
select ok((pg_temp.card()).last_used_at is not null
  and (select last_used_at is not null from public.shared_phone where id = 'c8500000-0000-4000-8000-000000000001'), 'card and phone were used');
select is((select array_agg(kind || ' ' || phone_name order by id) from private.staff_card_event where user_id = pg_temp.d() and phone_name = 'Shelf 1'),
  array['wrong_start_code Shelf 1', 'pin_set Shelf 1', 'signed_in Shelf 1'], 'all in the log, with the phone');
select is((pg_temp.token(pg_temp.sid(1)) -> 'claims' ->> 'exp')::bigint, floor(extract(epoch from now()) + 900)::bigint, 'its tokens live 15 minutes');
select is((pg_temp.token(pg_temp.sid(1), 'otp', 5) -> 'claims' ->> 'exp')::bigint, 5::bigint, 'never longer than Auth says');
update private.card_session set expires_at = now() + interval '5 minutes' where user_id = pg_temp.d();
select is((pg_temp.token(pg_temp.sid(1)) -> 'claims' ->> 'exp')::bigint, floor(extract(epoch from now()) + 300)::bigint, 'nor past the session''s end');
update private.card_session set expires_at = now() where user_id = pg_temp.d();
select is(pg_temp.token(pg_temp.sid(1)) -> 'error' ->> 'http_code', '403', 'after it: no token');
update private.card_session set expires_at = now() + interval '16 hours' where user_id = pg_temp.d();
select ok(pg_temp.token(pg_temp.sid(1)) ? 'claims', '(allowed again)');
select is(pg_temp.token(pg_temp.sid(1), 'password') -> 'error' ->> 'message', 'Sign in with the code sent by email.', 'the other refusals come first');
select ok(pg_temp.token(pg_temp.sid(99)) = jsonb_build_object('claims', jsonb_build_object('session_id', pg_temp.sid(99),
  'exp', extract(epoch from now())::bigint + 3600, 'is_anonymous', false, 'amr', '[{"method": "otp", "timestamp": 1}]'::jsonb)),
  'other sessions get their claims unchanged');
select ok(public.custom_access_token_hook('{"user_id": "b8500000-0000-4000-8000-0000000000d1", "claims": {"exp": 7}}') = '{"claims": {"exp": 7}}'
  and public.custom_access_token_hook('{"user_id": "b8500000-0000-4000-8000-0000000000d1", "claims": {"exp": 7, "session_id": "x"}}') = '{"claims": {"exp": 7, "session_id": "x"}}',
  'also without a session id');

-- Every other kind of session, with the session id that Auth sends.
create function pg_temp.passes(p_user uuid, p_method text, p_anonymous boolean default false) returns boolean language sql as $$
  select public.custom_access_token_hook(e) = jsonb_build_object('claims', e -> 'claims')
    from (select jsonb_build_object('user_id', p_user, 'authentication_method', 'token_refresh', 'claims',
      jsonb_build_object('session_id', pg_temp.sid(98), 'exp', extract(epoch from now())::bigint + 3600, 'is_anonymous', p_anonymous,
        'amr', jsonb_build_array(jsonb_build_object('method', p_method, 'timestamp', 1)))) as e) x
$$;
insert into auth.users (id, email, is_anonymous) values
  ('b8500000-0000-4000-8000-0000000000a1', null, true),
  ('b8500000-0000-4000-8000-0000000000b1', 'bus-pin@example.test', false),
  ('b8500000-0000-4000-8000-0000000000c1', 'review-pin@example.test', false);
insert into public.vehicle (id, operator_id, name) values
  ('d8500000-0000-4000-8000-000000000001', 'a8500000-0000-4000-8000-000000000001', '{"en": "Bus"}');
select public.attach_bus_screen('b8500000-0000-4000-8000-0000000000b1', 'd8500000-0000-4000-8000-000000000001', 'b8500000-0000-4000-8000-0000000000e1');
insert into public.staff_role (operator_id, user_id, role) values
  ('a8500000-0000-4000-8000-000000000001', 'b8500000-0000-4000-8000-0000000000c1', 'driver');
insert into private.review_account (user_id, operator_id) values
  ('b8500000-0000-4000-8000-0000000000c1', 'a8500000-0000-4000-8000-000000000001');
select ok(pg_temp.passes('b8500000-0000-4000-8000-0000000000e1', 'otp'), 'email code: unchanged');
select ok(pg_temp.passes('b8500000-0000-4000-8000-0000000000e1', 'passkey'), 'passkey: unchanged');
select ok(pg_temp.passes('b8500000-0000-4000-8000-0000000000a1', 'anonymous', true), 'rider: unchanged');
select ok(exists (select 1 from private.bus_account where user_id = 'b8500000-0000-4000-8000-0000000000b1')
  and pg_temp.passes('b8500000-0000-4000-8000-0000000000b1', 'otp'), 'bus screen: unchanged');
select ok(pg_temp.passes('b8500000-0000-4000-8000-0000000000c1', 'password'), 'app review: unchanged');
select ok(not pg_temp.passes('b8500000-0000-4000-8000-0000000000c1', 'otp') and not pg_temp.passes('b8500000-0000-4000-8000-0000000000e1', 'password'),
  'app review by email code and staff by password: still refused');
select ok(not pg_temp.passes('b8500000-0000-4000-8000-0000000000a1', 'anonymous', false), 'an anonymous session of an account with an address: still refused');

-- Each thing the hook looks at, changed behind the triggers' back.
savepoint s;
set local session_replication_role = replica;
delete from public.shared_phone where id = 'c8500000-0000-4000-8000-000000000001';
select ok(pg_temp.token(pg_temp.sid(1)) ? 'error', 'no phone: no token');
rollback to s;
set local session_replication_role = replica;
delete from private.staff_card where user_id = pg_temp.d();
select ok(pg_temp.token(pg_temp.sid(1)) ? 'error', 'no card: no token');
rollback to s;
set local session_replication_role = replica;
insert into public.staff_role (operator_id, user_id, role) values ('a8500000-0000-4000-8000-000000000002', pg_temp.d(), 'driver');
select ok(pg_temp.token(pg_temp.sid(1)) ? 'error', 'a role elsewhere: no token');
rollback to s;
set local session_replication_role = replica;
delete from public.staff_role where user_id = pg_temp.d();
select ok(pg_temp.token(pg_temp.sid(1)) ? 'error', 'no role: no token');
rollback to s;
update private.staff_card set locked_at = now() where user_id = pg_temp.d();
select ok(pg_temp.token(pg_temp.sid(1)) ? 'claims', 'a card locked by wrong PINs: the running session goes on');
rollback to s;
select private.end_card_sessions(array[pg_temp.sid(1)]);
select ok(pg_temp.token(pg_temp.sid(1)) ? 'error', 'ended: no token');
rollback to s;

-- Changed between the check and the recording: no session.
-- plpgsql: each statement sees what the one before it did.
create function pg_temp.refused(p_id uuid) returns boolean language plpgsql as $$
begin
  if pg_temp.record(p_id, (select val from t where key = 'now')) then
    return false;
  end if;
  return not exists (select 1 from auth.sessions where id = p_id)
     and not exists (select 1 from private.card_session where session_id = p_id);
end
$$;
insert into t values ('now', pg_temp.sign_in('4711'));
select pg_temp.auth_session(pg_temp.sid(2));
savepoint r;
select private.cancel_card((pg_temp.card()).id, 'cancelled', null);
select ok(pg_temp.refused(pg_temp.sid(2)), 'card cancelled meanwhile: the session is deleted');
rollback to r;
delete from public.shared_phone where id = 'c8500000-0000-4000-8000-000000000001';
select ok(pg_temp.refused(pg_temp.sid(2)), 'phone removed meanwhile');
rollback to r;
select pg_temp.new_code();
select ok(pg_temp.refused(pg_temp.sid(2)), 'new start code meanwhile');
rollback to r;
select pg_temp.sign_in('4711', null, '8261');
select ok(pg_temp.refused(pg_temp.sid(2)), 'PIN changed meanwhile');
rollback to r;
update private.staff_card set locked_at = now() where user_id = pg_temp.d();
select ok(pg_temp.refused(pg_temp.sid(2)), 'card locked meanwhile');
rollback to r;
insert into public.staff_role (operator_id, user_id, role) values ('a8500000-0000-4000-8000-000000000002', pg_temp.d(), 'driver');
select ok(pg_temp.refused(pg_temp.sid(2)), 'a role elsewhere meanwhile');
rollback to r;
delete from auth.sessions where id = pg_temp.sid(2);
select ok(pg_temp.refused(pg_temp.sid(2)), 'signed out meanwhile');
rollback to r;
update auth.sessions set user_id = 'b8500000-0000-4000-8000-0000000000e1' where id = pg_temp.sid(2);
select ok(pg_temp.refused(pg_temp.sid(2)), 'nor someone else''s session');
rollback to r;
select ok(pg_temp.record(pg_temp.sid(2), (select val from t where key = 'now')), 'unchanged: recorded');
select public.end_card_session(pg_temp.sid(2));
select ok(not exists (select 1 from auth.sessions where id = pg_temp.sid(2)) and pg_temp.token(pg_temp.sid(2)) ? 'error', 'a sign-in that failed later is ended');

-- -----------------------------------------------------------------------------
-- A role elsewhere
-- -----------------------------------------------------------------------------

savepoint e;
insert into public.staff_role (operator_id, user_id, role) values ('a8500000-0000-4000-8000-000000000002', pg_temp.d(), 'driver');
select is(pg_temp.st(), 'pin_needed', 'before the PIN the card looks as usual');
select is(pg_temp.st('0815'), 'wrong_pin', 'also with a wrong one');
select is(pg_temp.sign_in('4711'), '{"status": "use_email"}'::jsonb, 'only the right PIN tells to use the email code');
rollback to e;

-- -----------------------------------------------------------------------------
-- Changing the PIN
-- -----------------------------------------------------------------------------

select pg_temp.auth_session(pg_temp.sid(3));
select pg_temp.record(pg_temp.sid(3), pg_temp.sign_in('4711'));
select is(pg_temp.st('4711', null, '1111'), 'pin_too_easy', 'not to an easy one');
select is(pg_temp.st('0815', null, '8261'), 'wrong_pin', 'not without the old one');
select is((pg_temp.card()).wrong_in_a_row, 1, 'which counts as a wrong try');
select is(pg_temp.sign_in('4711', null, '8261', pg_temp.sid(3)), '{"status": "changed"}'::jsonb, 'changed');
select ok(exists (select 1 from auth.sessions where id = pg_temp.sid(3)) and not exists (select 1 from auth.sessions where id = pg_temp.sid(1)),
  'the session it was changed from goes on, the others end');
select is(pg_temp.st('4711'), 'wrong_pin', 'the old PIN is gone');
select is(pg_temp.st('8261'), 'ok', 'the new one works');
select is((pg_temp.card()).wrong_in_a_row, 0, 'and resets the count in a row');

-- -----------------------------------------------------------------------------
-- Wrong tries
-- -----------------------------------------------------------------------------

select is((select array_agg(pg_temp.st('0815')) from generate_series(1, 4)), array_fill('wrong_pin'::text, array[4]), '4 wrong PINs');
select is(pg_temp.sign_in('0815'), '{"status": "waiting", "retry_after": 900}'::jsonb, 'the 5th in a row: 15 minutes');
select is(pg_temp.st('8261'), 'waiting', 'meanwhile not even the right one');
select is(pg_temp.st(), 'waiting', 'nor the question what to type');
select is((pg_temp.card()).wrong_in_a_row, 5, 'and nothing is counted');
update private.staff_card set wait_until = now() where user_id = pg_temp.d();
select is((select array_agg(pg_temp.st('0815')) from generate_series(1, 4)), array_fill('wrong_pin'::text, array[4]), 'then 4 more');
select is(pg_temp.st('0815'), 'locked', 'the 10th in a row locks the card');
select is(pg_temp.st('8261'), 'locked', 'for the right PIN too');
select is((select array_agg(kind order by id) from private.staff_card_event where user_id = pg_temp.d() and kind in ('waiting', 'locked')), array['waiting', 'locked'], 'in the log');
select pg_temp.new_code();
select is(pg_temp.st(null, pg_temp.code(), '5093'), 'ok', 'a new start code unlocks it');

-- 20 in 30 days, with right ones between; those before the start code are
-- not counted (all of this test runs at one now()).
update private.staff_card set first_pin_at = now() - interval '40 days' where user_id = pg_temp.d();
update private.staff_card_event set at = now() - interval '31 days' where user_id = pg_temp.d() and kind = 'wrong_pin';
insert into private.staff_card_event (operator_id, kind, user_id, at)
select pg_temp.op(), 'wrong_pin', pg_temp.d(), now() - interval '3 days' from generate_series(1, 18);
select is(pg_temp.st('0815'), 'wrong_pin', 'the 19th in 30 days');
select is(pg_temp.st('5093'), 'ok', 'a right one between');
savepoint w;
update private.staff_card set first_pin_at = now() - interval '2 days' where user_id = pg_temp.d();
select is(pg_temp.st('0815'), 'wrong_pin', 'those before the last start code do not count');
rollback to w;
select is(pg_temp.st('0815'), 'locked', 'the 20th locks the card');

-- Start codes: 5 tries, 7 days.
select pg_temp.new_code();
select is((select array_agg(pg_temp.st(null, pg_temp.wrong_code(), '5093')) from generate_series(1, 5)),
  array_fill('wrong_start_code'::text, array[4]) || 'start_code_ended'::text, 'a start code takes 5 tries');
select is(pg_temp.st(null, pg_temp.code(), '5093'), 'start_code_ended', 'then not even the right one works');
select pg_temp.new_code();
update private.staff_card set start_code_expires_at = now() where user_id = pg_temp.d();
select is(pg_temp.st(null, pg_temp.code(), '5093'), 'start_code_ended', 'nor after its 7 days');

-- A new card: the old one is not valid any more, and needs a new PIN.
insert into t values ('old', jsonb_build_object('secret', pg_temp.secret()));
select pg_temp.new_card();
select is(public.card_sign_in(repeat('ab', 32), (select val ->> 'secret' from t where key = 'old'), '5093') ->> 'status', 'card_not_valid', 'a replaced card');
select is(pg_temp.st('5093'), 'start_code_needed', 'the new one starts again');
select ok(not exists (select 1 from private.staff_card_event e where e::text ~ pg_temp.secret()
  or concat_ws(' ', e.reason, e.by_name, e.phone_name, e.card_number) ~ '(4711|8261|5093|0815)'), 'no PIN or secret in the log');

select * from finish();
rollback;
