-- Keys of the public API (server#451, 20270308110000_api_keys.sql): who may
-- make, change, replace and end them, what is stored, the log, the usage, the
-- plan switch, what the engine reads and the emails to owners. The engine's
-- part of the emails: engine/test/unit/api-key-mail.test.ts and
-- engine/test/db/api-key-mail.test.ts.
begin;
create extension if not exists pgtap with schema extensions;
select plan(147);

-- Operator 1: owners a1 (with a name) and a2, editor a3, driver a4; support
-- account a6. Operator 2: owner a5. Routes r1, r2 of operator 1, r3 of 2.
insert into public.operator (id, slug, name, timezone, plan) values
  ('e4510000-0000-4000-8000-000000000001', 'api-one', '{"ja": "北野", "en": "Kitano"}', 'Asia/Tokyo', 'large'),
  ('e4510000-0000-4000-8000-000000000002', 'api-two', '{"en": "Two"}', 'Europe/Berlin', 'medium');
insert into auth.users (id, email) values
  ('e4510000-0000-4000-8000-0000000000a1', 'a1@example.org'),
  ('e4510000-0000-4000-8000-0000000000a2', 'a2@example.org'),
  ('e4510000-0000-4000-8000-0000000000a3', 'a3@example.org'),
  ('e4510000-0000-4000-8000-0000000000a4', 'a4@example.org'),
  ('e4510000-0000-4000-8000-0000000000a5', 'a5@example.org'),
  ('e4510000-0000-4000-8000-0000000000a6', 'a6@example.org');
-- a7: a rider's anonymous account; a8: the account of a bus screen.
insert into auth.users (id, is_anonymous) values
  ('e4510000-0000-4000-8000-0000000000a7', true), ('e4510000-0000-4000-8000-0000000000a8', false);
insert into private.bus_account (user_id) values ('e4510000-0000-4000-8000-0000000000a8');
insert into public.staff_role (operator_id, user_id, role) values
  ('e4510000-0000-4000-8000-000000000001', 'e4510000-0000-4000-8000-0000000000a1', 'owner'),
  ('e4510000-0000-4000-8000-000000000001', 'e4510000-0000-4000-8000-0000000000a2', 'owner'),
  ('e4510000-0000-4000-8000-000000000001', 'e4510000-0000-4000-8000-0000000000a3', 'editor'),
  ('e4510000-0000-4000-8000-000000000001', 'e4510000-0000-4000-8000-0000000000a4', 'driver'),
  ('e4510000-0000-4000-8000-000000000002', 'e4510000-0000-4000-8000-0000000000a5', 'owner');
insert into public.staff_profile (user_id, display_name) values ('e4510000-0000-4000-8000-0000000000a1', '山田 花子')
  on conflict (user_id) do update set display_name = excluded.display_name;
insert into private.support_agent (user_id) values ('e4510000-0000-4000-8000-0000000000a6');
insert into public.support_access (operator_id, valid_until) values ('e4510000-0000-4000-8000-000000000001', now() + interval '7 days');
insert into public.route (id, operator_id, name) values
  ('e4510000-0000-4000-8000-0000000000b1', 'e4510000-0000-4000-8000-000000000001', '{"en": "R1"}'),
  ('e4510000-0000-4000-8000-0000000000b2', 'e4510000-0000-4000-8000-000000000001', '{"en": "R2"}'),
  ('e4510000-0000-4000-8000-0000000000b3', 'e4510000-0000-4000-8000-000000000002', '{"en": "R3"}');

create function pg_temp.as_user(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub": "e4510000-0000-4000-8000-0000000000%s", "role": "authenticated"}', p_user), true)
$$;
-- Results of the functions, readable in every role.
create temp table made (label text primary key, r jsonb);
grant all on made to authenticated;
create function pg_temp.key_id(p_label text) returns uuid language sql stable as $$ select (r ->> 'id')::uuid from made where label = p_label $$;
-- The updated_at that Office would send.
create function pg_temp.stamp(p_label text) returns timestamptz language sql stable as $$
  select l.updated_at from public.list_api_keys('e4510000-0000-4000-8000-000000000001') l where l.id = pg_temp.key_id(p_label)
$$;
create function pg_temp.state(p_label text) returns text language sql stable as $$
  select l.state from public.list_api_keys('e4510000-0000-4000-8000-000000000001') l where l.id = pg_temp.key_id(p_label)
$$;
-- "a1:made a2:made", sorted; then the outbox is emptied.
create function pg_temp.mails() returns text language sql volatile as $$
  with gone as (delete from private.api_key_mail returning *)
  select coalesce(string_agg(right(user_id::text, 2) || ':' || kind || coalesce('(' || array_to_string(added, ',') || ')', ''), ' ' order by id), '') from gone
$$;

-- =============================================================================
-- Who may reach it
-- =============================================================================

select is((select count(*) from unnest(array['api_key', 'api_key_route', 'api_key_event', 'api_key_usage', 'api_key_mail']) t
            cross join unnest(array['anon', 'authenticated']) r
            cross join unnest(array['select', 'insert', 'update', 'delete']) p
           where has_table_privilege(r, 'private.' || t, p)), 0::bigint, 'the apps cannot touch the tables');
select is((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            cross join unnest(array['anon', 'authenticated']) r
           where n.nspname = 'private' and p.proname like '%api\_%' and has_function_privilege(r, p.oid, 'execute')), 0::bigint,
  'nor run any of the private functions');
select is((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname in ('create_api_key', 'update_api_key', 'replace_api_key', 'end_api_key', 'list_api_keys', 'api_key_log', 'api_key_usage')
             and has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute')), 7::bigint,
  'the seven functions are for signed-in people only');
select ok(has_function_privilege('service_role', 'private.api_keys_in_use(uuid)', 'execute'), 'the service role reads the keys in use');
select hasnt_column('private', 'api_key_mail', 'email', 'the outbox holds no addresses');

-- =============================================================================
-- Making a key
-- =============================================================================

select pg_temp.as_user('a1');
set local role authenticated;
select lives_ok($$ insert into made select 'k1', public.create_api_key('e4510000-0000-4000-8000-000000000001', '  Hotel   app ', true) $$, 'an owner makes a key');
select matches((select r ->> 'key' from made where label = 'k1'), '^bpk_[0-9a-f]{8}_[0-9a-f]{48}$', 'bpk_, a public part and 192 random bits');
select results_eq(
  $$ select name, state, permissions, all_routes, route_ids, expires_at, created_by_name, last_used_on
       from public.list_api_keys('e4510000-0000-4000-8000-000000000001') $$,
  $$ values ('Hotel app', 'active', array['trips:read'], true, '{}'::uuid[], null::timestamptz, '山田 花子', null::date) $$,
  'it reads trips only, unless more is chosen');
select is((select prefix from public.list_api_keys('e4510000-0000-4000-8000-000000000001')), (select left(r ->> 'key', 12) from made where label = 'k1'), 'Office shows the public part');
reset role;
select is((select key_hash from private.api_key), (select encode(sha256(convert_to(r ->> 'key', 'UTF8')), 'hex') from made where label = 'k1'), 'the hash is the SHA-256 of the whole key');
select is((select count(*) from private.api_key k, made m where to_jsonb(k)::text like '%' || right(m.r ->> 'key', 48) || '%'), 0::bigint, 'the secret is stored nowhere');
select is(pg_temp.mails(), 'a1:made a2:made', 'every owner gets an email, nobody else');

set local role authenticated;
select lives_ok($$ insert into made select 'k2', public.create_api_key('e4510000-0000-4000-8000-000000000001', 'Board', false,
  array['e4510000-0000-4000-8000-0000000000b1', 'e4510000-0000-4000-8000-0000000000b1']::uuid[], array['notices:publish', 'trips:read', 'trips:read'], now() + interval '1 year') $$,
  'one with a chosen route, permissions and an end');
select results_eq(
  $$ select permissions, all_routes, route_ids from public.list_api_keys('e4510000-0000-4000-8000-000000000001') where id = pg_temp.key_id('k2') $$,
  $$ values (array['trips:read', 'notices:publish'], false, array['e4510000-0000-4000-8000-0000000000b1']::uuid[]) $$,
  'each permission and route once');

-- Wrong input
create function pg_temp.try(p_args text) returns text language sql immutable as $$
  select 'select public.create_api_key(''e4510000-0000-4000-8000-000000000001'', ' || p_args || ')'
$$;
select throws_ok(pg_temp.try($$''::text, true$$), '22023', null, 'no name');
select throws_ok(pg_temp.try($$repeat('x', 61), true$$), '22023', null, 'a name that is too long');
select throws_ok(pg_temp.try($$'x', null$$), '22023', null, 'neither all routes nor chosen ones');
select throws_ok(pg_temp.try($$'x', false$$), '22023', null, 'chosen routes, but none');
select throws_ok(pg_temp.try($$'x', true, array['e4510000-0000-4000-8000-0000000000b1']::uuid[]$$), '22023', null, 'all routes and chosen ones');
select throws_ok(pg_temp.try($$'x', false, array['e4510000-0000-4000-8000-0000000000b3']::uuid[]$$), '22023', 'route not found', 'a route of another operator');
select throws_ok(pg_temp.try($$'x', false, array['e4510000-0000-4000-8000-0000000000bf']::uuid[]$$), '22023', 'route not found', 'the same answer for an unknown route');
select throws_ok(pg_temp.try($$'x', false, array[null]::uuid[]$$), '22023', 'route not found', 'a null route');
select throws_ok(pg_temp.try($$'x', true, '{}', '{}'$$), '22023', null, 'no permission');
select throws_ok(pg_temp.try($$'x', true, '{}', null$$), '22023', null, 'permissions null');
select throws_ok(pg_temp.try($$'x', true, '{}', '{trips:read,admin}'$$), '22023', null, 'an unknown permission');
select throws_ok(pg_temp.try($$'x', true, '{}', array['trips:read', null]$$), '22023', null, 'a null permission');
select throws_ok(pg_temp.try($$'x', true, '{}', '{notices:read,positions:read}'$$), '22023', null, 'positions without trips');
select throws_ok(pg_temp.try($$'x', true, '{}', '{trips:read}', now()$$), '22023', null, 'an end that is not in the future');
select throws_ok(pg_temp.try($$'x', true, '{}', '{trips:read}', 'infinity'$$), '22023', null, 'an endless end (null means no end)');
select throws_ok(pg_temp.try($$'x', true, '{}', '{trips:read}', now() + interval '10 years 1 day'$$), '22023', null, 'an end more than 10 years away');
select is((select count(*) from public.list_api_keys('e4510000-0000-4000-8000-000000000001')), 2::bigint, 'none of them left a key');

-- =============================================================================
-- Only owners of the operator: each function, each other person
-- =============================================================================

create function pg_temp.refused(p_who text) returns setof text language plpgsql as $$
declare
  v_op constant text := '''e4510000-0000-4000-8000-000000000001''';
  v_key text := quote_literal(pg_temp.key_id('k2'));
begin
  return next throws_ok(format('select public.create_api_key(%s, ''x'', true)', v_op), '42501', null, p_who || ' cannot make a key');
  return next throws_ok(format('select public.update_api_key(%s, now(), ''x'', true, ''{}'', ''{trips:read}'', null)', v_key), '42501', 'key not found or not allowed', p_who || ' cannot change one');
  return next throws_ok(format('select public.replace_api_key(%s, true)', v_key), '42501', 'key not found or not allowed', p_who || ' cannot replace one');
  return next throws_ok(format('select public.end_api_key(%s)', v_key), '42501', 'key not found or not allowed', p_who || ' cannot end one');
  return next throws_ok(format('select * from public.list_api_keys(%s)', v_op), '42501', null, p_who || ' cannot list them');
  return next throws_ok(format('select * from public.api_key_log(%s)', v_op), '42501', null, p_who || ' cannot read the log');
  return next throws_ok(format('select * from public.api_key_usage(%s)', v_op), '42501', null, p_who || ' cannot read the usage');
end;
$$;
select pg_temp.as_user('a3');
select pg_temp.refused('an editor');
select pg_temp.as_user('a4');
select pg_temp.refused('a driver');
select pg_temp.as_user('a5');
select pg_temp.refused('an owner of another operator');
select pg_temp.as_user('a6');
select ok((select count(*) = 1 from public.my_support_operators()), 'support has open access');
select pg_temp.refused('support with open access');
select pg_temp.as_user('a7');
select pg_temp.refused('a rider');
select pg_temp.as_user('a8');
select pg_temp.refused('a bus screen');
select throws_ok($$ select public.end_api_key('e4510000-0000-4000-8000-0000000000ff') $$, '42501', 'key not found or not allowed', 'an unknown key gets the same answer');
select pg_temp.as_user('a1');
select throws_ok($$ select public.end_api_key(null) $$, '42501', 'key not found or not allowed', 'also for an owner');
select throws_ok($$ select public.create_api_key(null, 'x', true) $$, '42501', null, 'no operator');
reset role;
select is((select count(*) from private.api_key_event), 2::bigint, 'refused calls are not logged as done');

-- =============================================================================
-- Changing
-- =============================================================================

select pg_temp.mails();
set local role authenticated;
select pg_temp.as_user('a2');
insert into made select 'old stamp', jsonb_build_object('at', pg_temp.stamp('k2'));
select lives_ok($$ select public.update_api_key(pg_temp.key_id('k2'), pg_temp.stamp('k2'), 'Lobby', false,
  array['e4510000-0000-4000-8000-0000000000b1']::uuid[], '{trips:read}', now() + interval '1 year') $$, 'the other owner renames it and takes a permission away');
select throws_ok($$ select public.update_api_key(pg_temp.key_id('k2'), (select (r ->> 'at')::timestamptz from made where label = 'old stamp'), 'Board', false,
  array['e4510000-0000-4000-8000-0000000000b1']::uuid[], '{trips:read,notices:publish}', now() + interval '1 year') $$, 'BP409', null, 'an older form cannot give it back');
select lives_ok($$ select public.update_api_key(pg_temp.key_id('k2'), pg_temp.stamp('k2'), 'Lobby', false,
  array['e4510000-0000-4000-8000-0000000000b1']::uuid[], '{trips:read}', now() + interval '1 year') $$, 'saved again without a change');
reset role;
select is(pg_temp.mails(), '', 'less, a new name or nothing new: no email');
select results_eq($$ select kind, changes, key_name, by_name from private.api_key_event order by id desc limit 1 $$,
  $$ values ('changed', array['name', 'permissions'], 'Lobby', null::text) $$, 'one log entry says what changed');

set local role authenticated;
select public.update_api_key(pg_temp.key_id('k2'), pg_temp.stamp('k2'), 'Lobby', false,
  array['e4510000-0000-4000-8000-0000000000b1', 'e4510000-0000-4000-8000-0000000000b2']::uuid[], '{trips:read,positions:read,notices:publish}', now() + interval '1 year');
reset role;
select is(pg_temp.mails(), 'a1:widened(positions:read,notices:publish,routes) a2:widened(positions:read,notices:publish,routes)', 'more permissions and routes: every owner is told what was added');
set local role authenticated;
select public.update_api_key(pg_temp.key_id('k2'), pg_temp.stamp('k2'), 'Lobby', true, '{}', '{trips:read}', now() + interval '1 year');
reset role;
select is(pg_temp.mails(), 'a1:widened(routes) a2:widened(routes)', 'chosen routes to all routes is more');
select is((select count(*) from private.api_key_route), 0::bigint, 'the choice is gone');
set local role authenticated;
select public.update_api_key(pg_temp.key_id('k2'), pg_temp.stamp('k2'), 'Lobby', false, array['e4510000-0000-4000-8000-0000000000b2']::uuid[], '{trips:read}', now() + interval '1 year');
reset role;
select is(pg_temp.mails(), '', 'all routes to a chosen one is less');

-- =============================================================================
-- Replacing
-- =============================================================================

set local role authenticated;
select lives_ok($$ insert into made select 'k3', public.replace_api_key(pg_temp.key_id('k2'), false) $$, 'an owner replaces a key');
select isnt((select r ->> 'key' from made where label = 'k3'), (select r ->> 'key' from made where label = 'k2'), 'the new one has another secret');
select results_eq(
  $$ select name, state, permissions, all_routes, route_ids, expires_at from public.list_api_keys('e4510000-0000-4000-8000-000000000001') where id = pg_temp.key_id('k3') $$,
  $$ values ('Lobby', 'active', array['trips:read'], false, array['e4510000-0000-4000-8000-0000000000b2']::uuid[], null::timestamptz) $$,
  'with the same name, permissions and routes, and the end the owner chose (none)');
select results_eq(
  $$ select state, expires_at, replaced_by from public.list_api_keys('e4510000-0000-4000-8000-000000000001') where id = pg_temp.key_id('k2') $$,
  $$ select 'replaced', now() + interval '7 days', pg_temp.key_id('k3') $$, 'the old one works for 7 more days');
select throws_ok($$ select public.replace_api_key(pg_temp.key_id('k2'), true) $$, '55000', null, 'it cannot be replaced twice');
select throws_ok($$ select public.update_api_key(pg_temp.key_id('k2'), pg_temp.stamp('k2'), 'x', true, '{}', '{trips:read}', null) $$, '55000', null, 'or get its end back');
select throws_ok($$ select public.replace_api_key(pg_temp.key_id('k3'), null) $$, '22023', null, 'the owner must say what happens to the old key');
reset role;
select is(pg_temp.mails(), 'a1:replaced a2:replaced', 'every owner is told');
select is((select count(*) from private.api_keys_in_use('e4510000-0000-4000-8000-000000000001')), 3::bigint, 'the engine still gets old and new');
set local role authenticated;
select is(public.end_api_key(pg_temp.key_id('k2')), true, 'the old one can be ended before its 7 days are over');
select is(public.end_api_key(pg_temp.key_id('k2')), false, 'a second time ends nothing');
insert into made select 'k4', public.replace_api_key(pg_temp.key_id('k3'), true, now() + interval '3 days');
select is(pg_temp.state('k3'), 'ended', 'replaced and ended at once');
insert into made select 'k5', public.replace_api_key(pg_temp.key_id('k4'), false, now() + interval '1 year');
select is((select expires_at from public.list_api_keys('e4510000-0000-4000-8000-000000000001') where id = pg_temp.key_id('k4')), now() + interval '3 days',
  'a key that ends sooner than in 7 days doesn''t live longer by being replaced');

-- =============================================================================
-- What the engine reads
-- =============================================================================

reset role;
select results_eq(
  $$ select id, key_hash, permissions, all_routes, route_ids, plan_allows from private.api_keys_in_use() where id = pg_temp.key_id('k5') $$,
  $$ select pg_temp.key_id('k5'), encode(sha256(convert_to(r ->> 'key', 'UTF8')), 'hex'), array['trips:read'], false, array['e4510000-0000-4000-8000-0000000000b2']::uuid[], true from made where label = 'k5' $$,
  'the engine gets the hash, the permissions and the routes');
select is((select count(*) from private.api_keys_in_use() where id in (pg_temp.key_id('k2'), pg_temp.key_id('k3'))), 0::bigint, 'ended keys are not in the list');
select is((select count(*) from private.api_keys_in_use('e4510000-0000-4000-8000-000000000002')), 0::bigint, 'nor keys of another operator, when asked for one');
delete from public.route where id = 'e4510000-0000-4000-8000-0000000000b2';
select results_eq($$ select all_routes, route_ids from private.api_keys_in_use() where id = pg_temp.key_id('k5') $$, $$ values (false, '{}'::uuid[]) $$,
  'after its last route was deleted a key covers none, not all');
set local role authenticated;
select lives_ok($$ select public.update_api_key(pg_temp.key_id('k5'), pg_temp.stamp('k5'), 'No routes', false, '{}', '{trips:read}', null) $$, 'it can be renamed without giving it a route');
select lives_ok($$ insert into made select 'k6', public.replace_api_key(pg_temp.key_id('k5'), true) $$, 'it can still be replaced');
reset role;
update private.api_key set expires_at = now() where id = pg_temp.key_id('k6');
select is((select count(*) from private.api_keys_in_use() where id = pg_temp.key_id('k6')), 0::bigint, 'a key stops at its end');
set local role authenticated;
select is(pg_temp.state('k6'), 'expired', 'and shows as expired');
select throws_ok($$ select public.update_api_key(pg_temp.key_id('k6'), pg_temp.stamp('k6'), 'x', true, '{}', '{trips:read}', null) $$, '55000', null, 'an expired key cannot be brought back');
reset role;

-- =============================================================================
-- Usage and log
-- =============================================================================

select private.add_api_key_requests(jsonb_build_array(
  jsonb_build_object('key', pg_temp.key_id('k1'), 'requests', 12), jsonb_build_object('key', pg_temp.key_id('k1'), 'requests', 1),
  jsonb_build_object('key', gen_random_uuid(), 'requests', 5), jsonb_build_object('key', pg_temp.key_id('k4'), 'requests', 0)));
select private.add_api_key_requests(jsonb_build_array(jsonb_build_object('key', pg_temp.key_id('k1'), 'requests', 7)));
insert into private.api_key_usage (key_id, day, requests) values (pg_temp.key_id('k1'), (now() at time zone 'Asia/Tokyo')::date - 30, 3);
set local role authenticated;
select results_eq($$ select key_id, day, requests from public.api_key_usage('e4510000-0000-4000-8000-000000000001') $$,
  $$ select pg_temp.key_id('k1'), (now() at time zone 'Asia/Tokyo')::date, 20::bigint $$, 'requests per key and local day, added up; unknown keys and zeros left out; 30 days');
select is((select count(*) from public.api_key_usage('e4510000-0000-4000-8000-000000000001', 31)), 2::bigint, 'more days when asked');
select is((select last_used_on from public.list_api_keys('e4510000-0000-4000-8000-000000000001') where id = pg_temp.key_id('k1')), (now() at time zone 'Asia/Tokyo')::date, 'the last day used');
select is((select string_agg(kind, ' ' order by id) from public.api_key_log('e4510000-0000-4000-8000-000000000001', pg_temp.key_id('k2'))),
  'made changed changed changed changed replaced ended', 'the log of one key');
select is((select string_agg(kind, ' ' order by id) from public.api_key_log('e4510000-0000-4000-8000-000000000001', pg_temp.key_id('k6'))), 'made', 'a new key from replacing is in the log too');
select is((select created_by from public.list_api_keys('e4510000-0000-4000-8000-000000000001') where id = pg_temp.key_id('k1')), 'e4510000-0000-4000-8000-0000000000a1'::uuid, 'the list says who made a key, also without a name');
select is((select count(*) from public.api_key_log('e4510000-0000-4000-8000-000000000001', null, null, 3)), 3::bigint, 'the log in pages');
select is((select count(*) from public.api_key_log('e4510000-0000-4000-8000-000000000001', null, (select min(id) from public.api_key_log('e4510000-0000-4000-8000-000000000001')))), 0::bigint, 'nothing before the first entry');
select results_eq($$ select by_user_id, by_name from public.api_key_log('e4510000-0000-4000-8000-000000000001', pg_temp.key_id('k1')) $$,
  $$ values ('e4510000-0000-4000-8000-0000000000a1'::uuid, '山田 花子') $$, 'with who did it');
reset role;
select lives_ok($$ insert into private.api_key_event (operator_id, kind, key_id, key_name, notice_id)
  values ('e4510000-0000-4000-8000-000000000001', 'notice_created', pg_temp.key_id('k1'), 'Hotel app', gen_random_uuid()) $$, 'the log has room for the notices a key writes');

-- =============================================================================
-- Limits and the plan
-- =============================================================================

set local role authenticated;
select lives_ok($$ select public.create_api_key('e4510000-0000-4000-8000-000000000001', 'n' || n, true) from generate_series(1, 9) n $$, 'ten active keys (replaced and ended ones don''t count)');
select throws_ok($$ select public.create_api_key('e4510000-0000-4000-8000-000000000001', 'n10', true) $$, '54000', null, 'not eleven');
select lives_ok($$ insert into made select 'k7', public.replace_api_key(pg_temp.key_id('k1'), false) $$, 'but replacing still works');
reset role;
update private.api_key set ended_at = now() where name like 'n%';
insert into private.api_key (operator_id, name, prefix, key_hash, permissions, all_routes, ended_at)
select 'e4510000-0000-4000-8000-000000000001', 'f', 'bpk_00000000', encode(sha256(n::text::bytea), 'hex'), '{trips:read}', true, now()
  from generate_series(1, 30 - (select count(*)::integer from private.api_key)) n;
set local role authenticated;
select throws_ok($$ select public.replace_api_key(pg_temp.key_id('k7'), true) $$, 'BP429', null, 'at most 30 new keys a day, replaced ones too');
reset role;
update private.api_key set created_at = now() - interval '2 days' where name = 'f';
insert into private.api_key_mail (key_id, user_id, kind, added, event_at)
select pg_temp.key_id('k7'), 'e4510000-0000-4000-8000-0000000000a1', 'widened', '{routes}', now() - n * interval '1 minute' from generate_series(1, 30) n;
set local role authenticated;
select throws_ok($$ select public.update_api_key(pg_temp.key_id('k7'), pg_temp.stamp('k7'), 'Hotel', true, '{}', x.p, null) from (select '{trips:read,positions:read,vehicles:read,notices:read,notices:draft,notices:publish}'::text[] as p) x $$, 'BP429', null, 'given more 30 times a day at most: each is an email');
select lives_ok($$ select public.update_api_key(pg_temp.key_id('k7'), pg_temp.stamp('k7'), 'Fewer', true, '{}', '{trips:read}', null) $$, 'taking away still works');
reset role;
delete from private.api_key_mail where kind = 'widened';

select is((select string_agg(key, ' ' order by key) from public.plan where (entitlements ->> 'public_api')::boolean and key in ('free', 'small', 'medium', 'large', 'public_transport')),
  'large public_transport', 'the plans with the API');
update private.billing_setting set enforce_limits = true;
select is((select bool_and(plan_allows) from private.api_keys_in_use('e4510000-0000-4000-8000-000000000001')), true, 'large: the keys work with limits on');
update public.operator set plan = 'medium' where id = 'e4510000-0000-4000-8000-000000000001';
select results_eq($$ select id, plan_allows from private.api_keys_in_use('e4510000-0000-4000-8000-000000000001') where id = pg_temp.key_id('k7') $$,
  $$ select pg_temp.key_id('k7'), false $$, 'without the plan a key is kept but refused');
set local role authenticated;
select throws_ok($$ select public.create_api_key('e4510000-0000-4000-8000-000000000001', 'x', true) $$, '54000', null, 'no new key without the plan');
select throws_ok($$ select public.replace_api_key(pg_temp.key_id('k7'), true) $$, '54000', null, 'and no replacing');
select lives_ok($$ select public.update_api_key(pg_temp.key_id('k7'), pg_temp.stamp('k7'), 'Hotel', true, '{}', '{trips:read}', null) $$, 'changing works');
select is(public.end_api_key(pg_temp.key_id('k1')), true, 'and ending');
reset role;
update public.operator set plan = 'public_transport' where id = 'e4510000-0000-4000-8000-000000000001';
select is((select plan_allows from private.api_keys_in_use() where id = pg_temp.key_id('k7')), true, 'with the plan it works again');
update private.billing_setting set enforce_limits = false;

-- =============================================================================
-- Emails: the reminder, what the engine gets, cleaning up
-- =============================================================================

select pg_temp.mails();
set local role authenticated;
select public.update_api_key(pg_temp.key_id('k7'), pg_temp.stamp('k7'), 'Hotel', true, '{}', '{trips:read}', now() + interval '20 days');
reset role;
select private.queue_ending_api_key_mails();
select is(pg_temp.mails(), '', 'no reminder 20 days before the end');
update private.api_key set expires_at = now() + interval '13 days' where id = pg_temp.key_id('k7');
select private.queue_ending_api_key_mails();
select private.queue_ending_api_key_mails();
select is(pg_temp.mails(), 'a1:ending a2:ending', 'one reminder each, two weeks before');
update private.api_key set expires_at = now() + interval '12 days' where id = pg_temp.key_id('k7');
select private.queue_ending_api_key_mails();
set local role authenticated;
select public.update_api_key(pg_temp.key_id('k7'), pg_temp.stamp('k7'), 'Hotel', true, '{}', '{trips:read}', now() + interval '1 year');
reset role;
select private.queue_ending_api_key_mails();
select is(pg_temp.mails(), '', 'a reminder still waiting is dropped when the key was extended');
set local role authenticated;
select public.update_api_key(pg_temp.key_id('k7'), pg_temp.stamp('k7'), 'Hotel', true, '{}', '{trips:read}', now() + interval '10 days');
reset role;
select private.queue_ending_api_key_mails();
select is(pg_temp.mails(), '', 'none for an end that an owner has just set that close');

set local role authenticated;
select pg_temp.as_user('a1');
insert into made select 'k8', public.replace_api_key(pg_temp.key_id('k7'), false, now() + interval '1 year');
reset role;
-- Both owners' emails are queued at the same moment, in no fixed order: here a1 comes first.
update private.api_key_mail set event_at = event_at - interval '1 second' where user_id = 'e4510000-0000-4000-8000-0000000000a1';
select results_eq(
  $$ select kind, added, attempts, email, operator_name ->> 'en', timezone, actor, key_name, key_prefix, permissions, all_routes, expires_at, ended_at, old_key_until from private.claim_api_key_mail() $$,
  $$ select 'replaced', null::text[], 1, 'a1@example.org', 'Kitano', 'Asia/Tokyo', '山田 花子', 'Hotel', left(r ->> 'key', 12), array['trips:read'], true, now() + interval '1 year', null::timestamptz, now() + interval '7 days'
       from made where label = 'k8' $$, 'the claim has all that the email says');
select is((select email from private.claim_api_key_mail()), 'a2@example.org', 'then the next owner');
select is((select count(*) from private.claim_api_key_mail()), 0::bigint, 'each only once');
select private.finish_api_key_mail(id, 'queued', interval '5 minutes') from private.api_key_mail;
select is((select count(*) from private.claim_api_key_mail()), 0::bigint, 'a retry waits');
update private.api_key_mail set not_before = now();
update public.staff_role set role = 'editor' where user_id = 'e4510000-0000-4000-8000-0000000000a1';
select results_eq($$ select email, attempts from private.claim_api_key_mail() $$, $$ values ('a2@example.org', 2) $$, 'nothing goes to a person who is no longer an owner');

-- The daily cleaning: emails after 7 days; log, usage and ended keys after a year.
update private.api_key set ended_at = now() - interval '13 months' where id = pg_temp.key_id('k1');
update private.api_key set ended_at = now() - interval '11 months' where id = pg_temp.key_id('k7');
insert into private.api_key_usage (key_id, day, requests) values
  (pg_temp.key_id('k8'), current_date - 400, 1), (pg_temp.key_id('k8'), current_date - 300, 1);
update private.api_key_event set at = now() - interval '13 months' where kind = 'made';
update private.api_key_mail set event_at = now() - interval '8 days' where kind = 'ending';
select private.purge_api_keys();
select results_eq($$ select label from made where label in ('k1', 'k7', 'k8') and exists (select 1 from private.api_key k where k.id = pg_temp.key_id(label)) order by 1 $$,
  $$ values ('k7'), ('k8') $$, 'a key is deleted one year after its end, others stay');
select results_eq($$ select day from private.api_key_usage where key_id = pg_temp.key_id('k8') $$, $$ values (current_date - 300) $$, 'usage after a year');
select is((select count(*) from private.api_key_event where kind = 'made'), 0::bigint, 'log entries after a year');
select isnt((select count(*) from private.api_key_event), 0::bigint, 'not the newer ones');
select results_eq($$ select distinct kind from private.api_key_mail $$, $$ values ('replaced') $$, 'emails after 7 days');

select * from finish();
rollback;
