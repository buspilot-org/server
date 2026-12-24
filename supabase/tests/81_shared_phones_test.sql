-- Shared phones (20270225100000_shared_phones.sql, server#390): one-time
-- codes, registering, the list and removing.
--
-- Fixture: operator A with owner OW, editor E, driver D; operator O with
-- owner U; support agent S with open access to A.
begin;
create extension if not exists pgtap with schema extensions;
select plan(48);

insert into auth.users (id, email, is_anonymous) values
  ('b8100000-0000-4000-8000-0000000000a1', 'ow-phone@example.test', false),
  ('b8100000-0000-4000-8000-0000000000e1', 'e-phone@example.test', false),
  ('b8100000-0000-4000-8000-0000000000d1', 'd-phone@example.test', false),
  ('b8100000-0000-4000-8000-0000000000f1', 'u-phone@example.test', false),
  ('b8100000-0000-4000-8000-000000000051', 's-phone@example.test', false);
insert into public.operator (id, slug, name) values
  ('a8100000-0000-4000-8000-000000000001', 'phone-test', '{"en": "A"}'),
  ('a8100000-0000-4000-8000-000000000002', 'phone-other', '{"en": "O"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a8100000-0000-4000-8000-000000000001', 'b8100000-0000-4000-8000-0000000000a1', 'owner'),
  ('a8100000-0000-4000-8000-000000000001', 'b8100000-0000-4000-8000-0000000000e1', 'editor'),
  ('a8100000-0000-4000-8000-000000000001', 'b8100000-0000-4000-8000-0000000000d1', 'driver'),
  ('a8100000-0000-4000-8000-000000000002', 'b8100000-0000-4000-8000-0000000000f1', 'owner');

insert into private.support_agent (user_id) values ('b8100000-0000-4000-8000-000000000051');
insert into public.support_access (operator_id, granted_by, valid_until) values
  ('a8100000-0000-4000-8000-000000000001', 'b8100000-0000-4000-8000-0000000000a1', now() + interval '7 days');

create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated, service_role;
create function pg_temp.as_user(p_id text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_id, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.v(p_key text, p_field text) returns text language sql as $$
  select val ->> p_field from t where key = p_key
$$;
grant execute on function pg_temp.as_user(text), pg_temp.v(text, text) to authenticated, service_role;

select ok(not has_function_privilege('anon', 'public.register_shared_phone(text)', 'execute')
  and not has_function_privilege('authenticated', 'public.register_shared_phone(text)', 'execute')
  and not has_function_privilege('anon', 'public.issue_shared_phone_code(uuid, text)', 'execute')
  and not has_function_privilege('anon', 'public.remove_shared_phone(uuid)', 'execute'),
  'registering is the service role''s; without an account nothing is callable');

-- Issuing.
set local role authenticated;
select pg_temp.as_user('b8100000-0000-4000-8000-0000000000d1');
select throws_ok($$select public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'P')$$,
  '42501', null, 'a driver cannot issue a code');
select pg_temp.as_user('b8100000-0000-4000-8000-0000000000f1');
select throws_ok($$select public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'P')$$,
  '42501', null, 'nor another operator''s owner');
select pg_temp.as_user('b8100000-0000-4000-8000-0000000000e1');
select throws_ok($$select public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', '  ')$$,
  '22023', null, 'a phone needs a name');
select throws_ok($$select public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', repeat('x', 61))$$,
  '22023', null, 'of at most 60 characters');
select throws_ok($$select public.issue_shared_phone_code(null, 'P')$$, '42501', null, 'and an operator');
insert into t values ('c1', public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', '  Shelf   1 '));
insert into t values ('c2', public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'Shelf 2'));
select matches(pg_temp.v('c1', 'code'), '^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$', 'an editor gets a code');
select ok(pg_temp.v('c1', 'expires_at')::timestamptz = now() + interval '30 minutes', 'valid for 30 minutes');
select throws_ok('select * from private.shared_phone_code', '42501', null, 'staff cannot read the codes');
select throws_ok('select * from private.shared_phone_secret', '42501', null, 'nor the secrets'' hashes');
select throws_ok($$select public.register_shared_phone('x')$$, '42501', null, 'nor register a phone directly');
select is((select count(*)::int from public.shared_phone), 0, 'no phone before the code is used');

-- Registering.
reset role;
select is((select count(*)::int from private.shared_phone_code c where c::text like '%' || replace(pg_temp.v('c1', 'code'), '-', '') || '%'
  or c::text like '%' || pg_temp.v('c1', 'code') || '%'), 0, 'the code is not stored');
set local role service_role;
select is(public.register_shared_phone('AAAA-AAAA-AAAA'), null, 'a wrong code: nothing');
select is(public.register_shared_phone(null), null, 'no code: nothing');
insert into t values ('p1', public.register_shared_phone(lower(replace(pg_temp.v('c1', 'code'), '-', ' '))));
select is(pg_temp.v('p1', 'phone_id'), pg_temp.v('c1', 'id'), 'the phone has the ID Office waits for');
select is(pg_temp.v('p1', 'name'), 'Shelf 1', 'and the name, tidied');
select is(pg_temp.v('p1', 'operator_id'), 'a8100000-0000-4000-8000-000000000001', 'and the operator');
select matches(pg_temp.v('p1', 'phone_secret'), '^[0-9a-f]{64}$', 'and a secret of 256 bits');
select is(public.register_shared_phone(pg_temp.v('c1', 'code')), null, 'a code works once');
insert into t values ('p2', public.register_shared_phone(pg_temp.v('c2', 'code')));
select isnt(pg_temp.v('p2', 'phone_secret'), pg_temp.v('p1', 'phone_secret'), 'every phone has its own secret; two codes can be open');
reset role;
select is((select secret_hash from private.shared_phone_secret where phone_id = pg_temp.v('p1', 'phone_id')::uuid),
  encode(sha256(convert_to(pg_temp.v('p1', 'phone_secret'), 'UTF8')), 'hex'), 'only the secret''s hash is stored');

-- An expired code.
set local role authenticated;
insert into t values ('c3', public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'Late'));
insert into t values ('c4', public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'Cancelled'));
reset role;
update private.shared_phone_code set expires_at = now() where id = pg_temp.v('c3', 'id')::uuid;
set local role service_role;
select is(public.register_shared_phone(pg_temp.v('c3', 'code')), null, 'an expired code: nothing');
reset role;

-- Who sees the list.
set local role authenticated;
select is((select array_agg(name order by name) from public.shared_phone), array['Shelf 1', 'Shelf 2'], 'editors see the phones');
select throws_ok($$delete from public.shared_phone$$, '42501', null, 'and change them only through functions');
select pg_temp.as_user('b8100000-0000-4000-8000-0000000000d1');
select is((select count(*)::int from public.shared_phone), 0, 'drivers do not see them');
select throws_ok(format('select public.remove_shared_phone(%L)', pg_temp.v('p1', 'phone_id')), '42501', null, 'nor remove them');
select pg_temp.as_user('b8100000-0000-4000-8000-0000000000f1');
select is((select count(*)::int from public.shared_phone), 0, 'nor does another operator');
select throws_ok(format('select public.remove_shared_phone(%L)', pg_temp.v('p1', 'phone_id')), '42501', null, 'or remove them');

select throws_ok(format('select public.remove_shared_phone(%L)', pg_temp.v('c4', 'id')), '42501', null, 'or cancel their codes');

-- Removing.
select pg_temp.as_user('b8100000-0000-4000-8000-0000000000a1');
select is(public.remove_shared_phone(pg_temp.v('p1', 'phone_id')::uuid) ->> 'status', 'removed', 'an owner removes a phone');
select is(public.remove_shared_phone(pg_temp.v('c4', 'id')::uuid) ->> 'status', 'removed', 'or a code not used yet');
reset role;
select is((select count(*)::int from private.shared_phone_secret where phone_id = pg_temp.v('p1', 'phone_id')::uuid), 0, 'the secret is gone with the phone');
set local role service_role;
select is(public.register_shared_phone(pg_temp.v('c4', 'code')), null, 'a cancelled code: nothing');
reset role;

-- Support with open access: sees and removes, registers none.
set local role authenticated;
select pg_temp.as_user('b8100000-0000-4000-8000-000000000051');
select throws_ok($$select public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'P')$$,
  '42501', null, 'support cannot issue a code');
select is((select count(*)::int from public.shared_phone), 1, 'support sees the phones');
select is(public.remove_shared_phone(pg_temp.v('p2', 'phone_id')::uuid) ->> 'status', 'removed', 'support can remove one');
reset role;
select pg_temp.as_user('b8100000-0000-4000-8000-0000000000e1');
set local role authenticated;
insert into t values ('c5', public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'Support cancels'));
select pg_temp.as_user('b8100000-0000-4000-8000-000000000051');
select is(public.remove_shared_phone(pg_temp.v('c5', 'id')::uuid) ->> 'status', 'removed', 'or cancel a code');
reset role;
select is((select count(*)::int from public.support_change where table_name = 'shared_phone' and row_id = pg_temp.v('c5', 'id')), 1,
  'also logged');
select is((select array[action, row_id] from public.support_change where table_name = 'shared_phone' and row_id = pg_temp.v('p2', 'phone_id')),
  array['delete', pg_temp.v('p2', 'phone_id')], 'which is logged for the owners');

-- A code dies with its maker's rights.
select pg_temp.as_user('b8100000-0000-4000-8000-0000000000e1');
set local role authenticated;
insert into t values ('c6', public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'Lowered'));
insert into t values ('c7', public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'Removed'));
reset role;
update public.staff_role set role = 'driver' where user_id = 'b8100000-0000-4000-8000-0000000000e1';
set local role service_role;
select is(public.register_shared_phone(pg_temp.v('c6', 'code')), null, 'the maker is only a driver now: nothing');
reset role;
delete from public.staff_role where user_id = 'b8100000-0000-4000-8000-0000000000e1';
set local role service_role;
select is(public.register_shared_phone(pg_temp.v('c7', 'code')), null, 'the maker left: nothing');
reset role;
select is((select count(*)::int from public.shared_phone), 0, 'and no phone');

-- Expired codes are cleaned up.
insert into private.shared_phone_code (code_hash, operator_id, name, expires_at)
values ('old', 'a8100000-0000-4000-8000-000000000001', 'x', now());
select private.purge_shared_phone_codes();
select is((select count(*)::int from private.shared_phone_code), 0, 'expired codes are removed');

-- Limits: phones with open codes, open codes.
insert into public.shared_phone (id, operator_id, name)
select gen_random_uuid(), 'a8100000-0000-4000-8000-000000000001', 'x' from generate_series(1, 999);
select pg_temp.as_user('b8100000-0000-4000-8000-0000000000a1');
set local role authenticated;
select lives_ok($$select public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'P')$$, 'the 1000th phone');
select throws_like($$select public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'P')$$,
  '%shared phones per operator (at most 1000)%', 'not one more, its open code counts');
reset role;
delete from public.shared_phone;
delete from private.shared_phone_code;
select pg_temp.as_user('b8100000-0000-4000-8000-0000000000a1');
insert into private.shared_phone_code (code_hash, operator_id, name, expires_at)
select 'x' || i, 'a8100000-0000-4000-8000-000000000001', 'x', now() + interval '1 minute' from generate_series(1, 50) i;
set local role authenticated;
select throws_like($$select public.issue_shared_phone_code('a8100000-0000-4000-8000-000000000001', 'P')$$,
  '%open phone codes per operator (at most 50)%', 'at most 50 open codes');
reset role;

-- Everything goes with the operator.
delete from public.operator where id = 'a8100000-0000-4000-8000-000000000001';
select is((select count(*)::int from private.shared_phone_code) + (select count(*)::int from public.shared_phone)
  + (select count(*)::int from private.shared_phone_secret), 0, 'nothing is left when the operator is deleted');

select * from finish();
rollback;
