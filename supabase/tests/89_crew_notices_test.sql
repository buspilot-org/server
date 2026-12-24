-- Notices from the office to the crew and their pushes (server#425,
-- 20270304130000_crew_notices.sql).
--
-- Operator X: owner O, drivers A and B (A on the open shift), driver C with a
-- staff card session. Operator Y: owner U. Support agent S with access to X.
begin;
create extension if not exists pgtap with schema extensions;
select plan(42);

create function pg_temp.u(p text) returns uuid language sql immutable as $$ select ('b9100000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.s(p text) returns uuid language sql immutable as $$ select ('b9110000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.x() returns uuid language sql immutable as $$ select 'a9100000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.y() returns uuid language sql immutable as $$ select 'a9100000-0000-4000-8000-000000000002'::uuid $$;
-- Signed in as a person, in their session (same two characters).
create function pg_temp.as_user(p text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(p), 'role', 'authenticated', 'session_id', pg_temp.s(p))::text, true);
  set local role authenticated;
end $$;

insert into auth.users (id, email, is_anonymous)
select pg_temp.u(k), k || '-91@example.test', false from unnest(array['01', '0a', '0b', '0c', '0f', '05']) k;
insert into auth.sessions (id, user_id, created_at, updated_at)
select pg_temp.s(k), pg_temp.u(k), now(), now() from unnest(array['01', '0a', '0b', '0c', '0f', '05']) k;
insert into public.operator (id, slug, name) values (pg_temp.x(), 'crew-notices-x', '{"en": "X"}'), (pg_temp.y(), 'crew-notices-y', '{"en": "Y"}');
insert into public.staff_role (operator_id, user_id, role) values
  (pg_temp.x(), pg_temp.u('01'), 'owner'), (pg_temp.x(), pg_temp.u('0a'), 'driver'), (pg_temp.x(), pg_temp.u('0b'), 'driver'),
  (pg_temp.x(), pg_temp.u('0c'), 'driver'), (pg_temp.y(), pg_temp.u('0f'), 'owner');
insert into private.support_agent (user_id) values (pg_temp.u('05'));
insert into public.support_access (operator_id, granted_by, valid_until) values (pg_temp.x(), pg_temp.u('01'), now() + interval '1 day');
insert into private.card_session (session_id, user_id, operator_id, card_id, phone_id, expires_at) values
  (pg_temp.s('0c'), pg_temp.u('0c'), pg_temp.x(), gen_random_uuid(), gen_random_uuid(), now() + interval '1 hour');
insert into public.vehicle (id, operator_id, name, sign_in_required) values ('a9110000-0000-4000-8000-000000000001', pg_temp.x(), 'B1', true);
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by) values
  ('a9120000-0000-4000-8000-000000000001', pg_temp.x(), 'a9110000-0000-4000-8000-000000000001', 'B1', pg_temp.u('0a'));
insert into public.shift_crew (operator_id, shift_id, user_id, role) values
  (pg_temp.x(), 'a9120000-0000-4000-8000-000000000001', pg_temp.u('0a'), 'driver');

-- ---------------------------------------------------------------- tokens
select pg_temp.as_user('0a');
select lives_ok($$ select public.register_crew_push(pg_temp.x(), 'tok-a', 'ja') $$, 'a driver registers their phone');
select throws_ok($$ select public.register_crew_push(pg_temp.y(), 'tok-a', 'ja') $$, '42501', null, 'not for an operator they do not work at');
select throws_ok($$ select public.register_crew_push(pg_temp.x(), '', 'ja') $$, '22023', null, 'an empty token is refused');
select throws_ok($$ select * from private.crew_push_token $$, '42501', null, 'nobody reads tokens');
select pg_temp.as_user('0b');
select public.register_crew_push(pg_temp.x(), 'tok-b', 'not a language');
select pg_temp.as_user('0c');
select public.register_crew_push(pg_temp.x(), 'tok-c', 'en');
select pg_temp.as_user('01');
select public.register_crew_push(pg_temp.x(), 'tok-o', 'ja');
select pg_temp.as_user('05');
select throws_ok($$ select public.register_crew_push(pg_temp.x(), 'tok-s', 'ja') $$, '42501', null, 'support access gets no crew pushes');
reset role;
select set_config('request.jwt.claims', '{"role": "authenticated"}', true);
select throws_ok($$ select public.register_crew_push(pg_temp.x(), 'tok-n', 'ja') $$, '42501', null, 'nobody signed in: refused');
select is((select string_agg(token || '=' || coalesce(language, '-'), ' ' order by token) from private.crew_push_token),
  'tok-a=ja tok-b=- tok-c=en tok-o=ja', 'one token per sign-in; an unreadable language is left out');

-- ---------------------------------------------------------------- writing
select pg_temp.as_user('01');
select lives_ok($$ insert into public.crew_notice (operator_id, body) values (pg_temp.x(), 'Road works on route A') $$, 'an owner writes to all crew');
select lives_ok($$ insert into public.crew_notice (operator_id, user_id, body) values (pg_temp.x(), pg_temp.u('0b'), 'For B') $$, '… and to one person');
select throws_ok($$ insert into public.crew_notice (operator_id, user_id, body) values (pg_temp.x(), pg_temp.u('0f'), 'x') $$, '23503', null, 'not to someone who does not work there');
select throws_ok($$ insert into public.crew_notice (operator_id, body) values (pg_temp.y(), 'x') $$, '42501', null, 'not at another operator');
select throws_ok($$ insert into public.crew_notice (operator_id, body) values (pg_temp.x(), '  ') $$, '23514', null, 'not empty');
select throws_ok($$ insert into public.crew_notice (operator_id, body, created_by) values (pg_temp.x(), 'x', pg_temp.u('0a')) $$, '42501', null, 'not in another name');
select pg_temp.as_user('0a');
select throws_ok($$ insert into public.crew_notice (operator_id, body) values (pg_temp.x(), 'x') $$, '42501', null, 'a driver writes no notices');
select pg_temp.as_user('05');
select throws_ok($$ insert into public.crew_notice (operator_id, body) values (pg_temp.x(), 'x') $$, '42501', null, 'nor does support');

-- ---------------------------------------------------------------- reading
select is((select count(*) from public.crew_notice)::int, 0, 'support reads none');
select pg_temp.as_user('0a');
select is((select string_agg(body, ',') from public.crew_notice), 'Road works on route A', 'A reads the one to all, not B''s');
select pg_temp.as_user('0b');
select is((select string_agg(body, ',' order by body) from public.crew_notice), 'For B,Road works on route A', 'B reads both');
select pg_temp.as_user('0f');
select is((select count(*) from public.crew_notice)::int, 0, 'another operator reads none');

-- ---------------------------------------------------------------- claiming
reset role;
create temporary table t_claim as select * from private.claim_crew_notice_pushes();
select is((select string_agg(c.token || ':' || left(n.body, 5), ' ' order by c.token, n.body) from t_claim c join public.crew_notice n on n.id = c.notice_id),
  'tok-b:For B tok-b:Road  tok-c:Road ', 'claimed for B and C; not for A (on a shift) and not for the owner who wrote them');
select is((select count(*) from private.claim_crew_notice_pushes())::int, 0, 'claimed once');
select private.finish_crew_notice_push(notice_id, session_id, 'retry', interval '1 minute') from t_claim where token = 'tok-c';
select is((select count(*) from private.claim_crew_notice_pushes())::int, 0, 'a retry waits for its time');
update private.crew_notice_push set not_before = now() where result = 'retry';
select is((select string_agg(token || attempts, ',') from private.claim_crew_notice_pushes()), 'tok-c2', '… and is claimed again then, as the second attempt');

-- The shift ends: the notice still unread is pushed now.
update public.shift set ended_at = now(), ended_how = 'by_hand' where id = 'a9120000-0000-4000-8000-000000000001';
savepoint shift_ended;
select is((select string_agg(token, ',') from private.claim_crew_notice_pushes()), 'tok-a', 'after the shift, A is told');
rollback to shift_ended;
select pg_temp.as_user('0a');
select lives_ok($$ insert into public.crew_notice_read (operator_id, notice_id) select operator_id, id from public.crew_notice $$, 'A reads it in the app');
select throws_ok($$ insert into public.crew_notice_read (operator_id, notice_id)
  select pg_temp.x(), notice_id from (select '00000000-0000-4000-8000-000000000000'::uuid as notice_id) x $$, '42501', null, 'only notices they can see');
reset role;
select is((select count(*) from private.claim_crew_notice_pushes())::int, 0, 'read in the app: no push');
select pg_temp.as_user('01');
select is((select count(*) from public.crew_notice_read)::int, 1, 'the office sees who has read it');
select pg_temp.as_user('0b');
select is((select count(*) from public.crew_notice_read)::int, 0, 'other drivers do not');

-- ---------------------------------------------------------------- withdrawing
select is_empty($$ update public.crew_notice set withdrawn_at = now() returning id $$, 'a driver withdraws nothing');
select pg_temp.as_user('01');
select throws_ok($$ update public.crew_notice set body = 'changed' $$, '42501', null, 'the text cannot be changed');
update public.crew_notice set withdrawn_at = '2000-01-01' where user_id is null;
update public.crew_notice set withdrawn_at = null where user_id is null;
select is((select withdrawn_at from public.crew_notice where user_id is null), now(), 'withdrawn at the database''s time, for good');
select pg_temp.as_user('0b');
select is((select string_agg(body, ',') from public.crew_notice), 'For B', 'gone from the crew''s list');

-- ---------------------------------------------------------------- whose token
reset role;
delete from private.crew_notice_push;
update public.crew_notice set withdrawn_at = null;
alter table public.crew_notice disable trigger crew_notice_withdraw;
update public.crew_notice set withdrawn_at = null;
delete from public.crew_notice_read;
update private.card_session set ended_at = now() where session_id = pg_temp.s('0c');
delete from auth.sessions where id = pg_temp.s('0a');
savepoint before_claim;
select is((select string_agg(distinct token, ',') from private.claim_crew_notice_pushes()), 'tok-b', 'no push to a cancelled card or an ended session');
rollback to before_claim;
-- B leaves the shared phone, C signs in on it.
update private.card_session set ended_at = null where session_id = pg_temp.s('0c');
select pg_temp.as_user('0c');
select public.register_crew_push(pg_temp.x(), 'tok-b', 'ja');
reset role;
select is((select string_agg(right(user_id::text, 2), ',') from private.crew_push_token where token = 'tok-b'), '0c', 'a phone''s token is the last one''s who signed in');
select pg_temp.as_user('0c');
select public.remove_crew_push();
reset role;
select is((select string_agg(token, ',' order by token) from private.crew_push_token), 'tok-a,tok-o', 'removed at sign-out');

-- FCM no longer knew the phone; the app registers a new target.
savepoint before_new_target;
delete from private.crew_notice_push;
insert into private.crew_push_token (session_id, user_id, operator_id, token) values (pg_temp.s('0c'), pg_temp.u('0c'), pg_temp.x(), 'tok-c');
select private.finish_crew_notice_push(notice_id, session_id, 'invalid_token') from private.claim_crew_notice_pushes();
select private.clear_crew_push_token(pg_temp.s('0c'), 'tok-c');
select pg_temp.as_user('0c');
select public.register_crew_push(pg_temp.x(), 'tok-c2', 'ja');
reset role;
select isnt((select count(*) from private.claim_crew_notice_pushes() where token = 'tok-c2')::int, 0, 'a new target gets what the old one could not');
rollback to before_new_target;

-- ---------------------------------------------------------------- leaving, retention
select private.purge_crew_messages();
select is((select string_agg(token, ',') from private.crew_push_token), 'tok-o', 'the purge deletes tokens of ended sessions');
-- Signed out without a connection: the session stays, but nobody uses it
-- (server#460). B's app has run for long and refreshes its session, C's has
-- just registered, O's was last used 89 days ago.
savepoint before_unused;
update private.card_session set expires_at = now() + interval '1 hour' where session_id = pg_temp.s('0c');
insert into auth.sessions (id, user_id, created_at, updated_at) values (pg_temp.s('0a'), pg_temp.u('0a'), now(), now());
insert into private.crew_push_token (session_id, user_id, operator_id, token)
select pg_temp.s(k), pg_temp.u(k), pg_temp.x(), 'tok-' || right(k, 1) from unnest(array['0a', '0b', '0c']) k;
update private.crew_push_token set updated_at = now() - interval '91 days' where token <> 'tok-c';
update auth.sessions set updated_at = now() - interval '91 days', refreshed_at = null where id in (pg_temp.s('0a'), pg_temp.s('0b'), pg_temp.s('0c'), pg_temp.s('01'));
update auth.sessions set refreshed_at = now() at time zone 'UTC' where id = pg_temp.s('0b');
update auth.sessions set refreshed_at = (now() - interval '89 days') at time zone 'UTC' where id = pg_temp.s('01');
select private.purge_expired_data();
select is((select string_agg(token, ',' order by token) from private.crew_push_token), 'tok-b,tok-c,tok-o', 'the daily purge deletes a token whose sign-in was not used for 90 days, and only that');
select pg_temp.as_user('0a');
select public.register_crew_push(pg_temp.x(), 'tok-a', 'ja');
reset role;
select private.purge_crew_messages();
select is((select count(*) from private.crew_push_token where token = 'tok-a')::int, 1, '… and the app gets it back when it registers again');
rollback to before_unused;
delete from public.staff_role where user_id = pg_temp.u('0b') and operator_id = pg_temp.x();
select is((select count(*) from public.crew_notice where user_id is not null)::int, 0, 'a notice to one person goes when they leave');
update public.crew_notice set created_at = now() - interval '366 days';
select private.purge_crew_messages();
select is((select count(*) from public.crew_notice where operator_id = pg_temp.x())::int, 0, 'notices go with the shift log''s time');

select * from finish();
rollback;
