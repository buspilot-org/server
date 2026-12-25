-- Notices through the public API (server#454, 20270311100000_api_notices.sql):
-- what a key may create, change, withdraw and read, the limits, the same
-- request twice, what happens once a person took a notice over, the log, and
-- releasing exactly the version that was read. The engine's part:
-- engine/test/unit/public-api-notices.test.ts and
-- engine/test/db/public-api-notices.test.ts.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

-- Operator 1: owner a1, editor a3, driver a4. Operator 2: editor a5. Routes
-- r1, r2 and r4 (not in use) of operator 1, r3 of operator 2.
insert into public.operator (id, slug, name, timezone, plan) values
  ('e4540000-0000-4000-8000-000000000001', 'api-notices-one', '{"en": "One"}', 'Asia/Tokyo', 'large'),
  ('e4540000-0000-4000-8000-000000000002', 'api-notices-two', '{"en": "Two"}', 'Asia/Tokyo', 'large');
insert into auth.users (id, email) values
  ('e4540000-0000-4000-8000-0000000000a1', 'n1@example.org'), ('e4540000-0000-4000-8000-0000000000a3', 'n3@example.org'),
  ('e4540000-0000-4000-8000-0000000000a4', 'n4@example.org'), ('e4540000-0000-4000-8000-0000000000a5', 'n5@example.org');
insert into public.staff_role (operator_id, user_id, role) values
  ('e4540000-0000-4000-8000-000000000001', 'e4540000-0000-4000-8000-0000000000a1', 'owner'),
  ('e4540000-0000-4000-8000-000000000001', 'e4540000-0000-4000-8000-0000000000a3', 'editor'),
  ('e4540000-0000-4000-8000-000000000001', 'e4540000-0000-4000-8000-0000000000a4', 'driver'),
  ('e4540000-0000-4000-8000-000000000002', 'e4540000-0000-4000-8000-0000000000a5', 'editor');
insert into public.route (id, operator_id, name, visibility, active) values
  ('e4540000-0000-4000-8000-0000000000b1', 'e4540000-0000-4000-8000-000000000001', '{"en": "R1"}', 'public', true),
  ('e4540000-0000-4000-8000-0000000000b2', 'e4540000-0000-4000-8000-000000000001', '{"en": "R2"}', 'invited_eta', true),
  ('e4540000-0000-4000-8000-0000000000b3', 'e4540000-0000-4000-8000-000000000002', '{"en": "R3"}', 'public', true),
  ('e4540000-0000-4000-8000-0000000000b4', 'e4540000-0000-4000-8000-000000000001', '{"en": "R4"}', 'public', false);
insert into public.audience (id, operator_id, name) values ('e4540000-0000-4000-8000-0000000000c1', 'e4540000-0000-4000-8000-000000000001', '{"en": "Team"}');

-- Keys d1: all routes, everything about notices. d2: drafts on r1 only. d3:
-- operator 2. d4: may only read, r2 only. d5: publishes, r1 only.
insert into private.api_key (id, operator_id, name, prefix, key_hash, permissions, all_routes) values
  ('e4540000-0000-4000-8000-0000000000d1', 'e4540000-0000-4000-8000-000000000001', 'Dispatch', 'bpk_e4540001', repeat('b1', 32), '{notices:read,notices:draft,notices:publish}', true),
  ('e4540000-0000-4000-8000-0000000000d2', 'e4540000-0000-4000-8000-000000000001', 'Drafts', 'bpk_e4540002', repeat('b2', 32), '{notices:read,notices:draft}', false),
  ('e4540000-0000-4000-8000-0000000000d3', 'e4540000-0000-4000-8000-000000000002', 'Other', 'bpk_e4540003', repeat('b3', 32), '{notices:read,notices:publish}', true),
  ('e4540000-0000-4000-8000-0000000000d4', 'e4540000-0000-4000-8000-000000000001', 'Board', 'bpk_e4540004', repeat('b4', 32), '{trips:read,notices:read}', false),
  ('e4540000-0000-4000-8000-0000000000d5', 'e4540000-0000-4000-8000-000000000001', 'One route', 'bpk_e4540005', repeat('b5', 32), '{notices:read,notices:publish}', false);
insert into private.api_key_route (key_id, operator_id, route_id) values
  ('e4540000-0000-4000-8000-0000000000d2', 'e4540000-0000-4000-8000-000000000001', 'e4540000-0000-4000-8000-0000000000b1'),
  ('e4540000-0000-4000-8000-0000000000d4', 'e4540000-0000-4000-8000-000000000001', 'e4540000-0000-4000-8000-0000000000b2'),
  ('e4540000-0000-4000-8000-0000000000d5', 'e4540000-0000-4000-8000-000000000001', 'e4540000-0000-4000-8000-0000000000b1');

create function pg_temp.id(p text) returns uuid language sql immutable as $$ select ('e4540000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.sha(p text) returns text language sql immutable as $$ select encode(extensions.digest(p, 'sha256'), 'hex') $$;
create temp table made (label text primary key, r jsonb);
create function pg_temp.post_id(p_label text) returns uuid language sql stable as $$ select (r -> 'notice' ->> 'id')::uuid from made where label = p_label $$;
-- Creates a notice; the request's hash is made of its text. Remembers the
-- answer under the label, which is also the Idempotency-Key.
create function pg_temp.create_it(
  p_label text, p_key text, p_route text default 'b1', p_publish boolean default false, p_push boolean default false,
  p_category public.post_category default 'delay', p_ends_at timestamptz default null, p_title text default 'T', p_idem text default null)
returns text language plpgsql volatile as $$
declare v jsonb;
begin
  v := private.api_create_notice(pg_temp.id(p_key), pg_temp.sha(coalesce(p_idem, p_label)), pg_temp.sha(p_title), case when p_route is not null then pg_temp.id(p_route) end,
    p_category, jsonb_build_object('ja', p_title), '{"ja": "B"}', p_ends_at, p_push, p_publish);
  insert into made values (p_label, v) on conflict (label) do update set r = excluded.r;
  return v ->> 'status';
end;
$$;
create function pg_temp.change_it(p_label text, p_key text, p_title text) returns text language sql volatile as $$
  select private.api_change_notice(pg_temp.id(p_key), pg_temp.post_id(p_label), jsonb_build_object('ja', p_title), null, false, null) ->> 'status'
$$;
create function pg_temp.withdraw_it(p_label text, p_key text) returns text language sql volatile as $$
  select private.api_withdraw_notice(pg_temp.id(p_key), pg_temp.post_id(p_label)) ->> 'status'
$$;
-- The titles a key reads, sorted.
create function pg_temp.reads(p_key text) returns text language sql volatile as $$
  select coalesce(string_agg(n -> 'title' ->> 'ja', ',' order by n -> 'title' ->> 'ja'), '') from private.api_notices(pg_temp.id(p_key)) n
$$;
create function pg_temp.as_user(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub": "e4540000-0000-4000-8000-0000000000%s", "role": "authenticated"}', p_user), true)
$$;
create function pg_temp.nobody() returns void language sql as $$ select set_config('request.jwt.claims', '', true) $$;
-- Takes the notices written so far out of the limits.
create function pg_temp.later() returns void language sql as $$ update private.api_key_event set at = at - interval '25 hours' where notice_id is not null $$;

-- =============================================================================
-- Who may reach it
-- =============================================================================

select is((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace cross join unnest(array['anon', 'authenticated']) r
            where n.nspname = 'private' and (p.proname like 'api\_%' or p.proname = 'log_api_notice') and has_function_privilege(r, p.oid, 'execute')), 0::bigint,
  'the apps can call none of the functions');
select ok(not has_table_privilege(r, 'private.api_notice_request', 'select'), r || ' cannot read the remembered requests') from unnest(array['anon', 'authenticated']) r;
select is((select count(*) from unnest(array['anon', 'authenticated']) r cross join unnest(array['insert', 'update', 'delete']) p
            where has_table_privilege(r, 'public.api_notice', p)), 0::bigint, 'and write no origin of a notice');
select ok(not has_any_column_privilege('anon', 'public.api_notice', 'select'), 'riders without a session do not read it');
select ok(not has_column_privilege('authenticated', 'public.api_notice', 'key_family', 'select'), 'the line of keys is told to nobody');
select ok((select bool_and(relrowsecurity) from pg_class where oid in ('public.api_notice'::regclass, 'private.api_notice_request'::regclass)), 'row level security is on');

-- =============================================================================
-- Creating
-- =============================================================================

select is(pg_temp.create_it('draft', 'd2'), 'ok', 'a key with notices:draft makes a draft');
select results_eq($$ select published_at, send_push, created_by, category::text, route_id, operator_id from public.post where id = pg_temp.post_id('draft') $$,
  $$ values (null::timestamptz, false, null::uuid, 'delay', pg_temp.id('b1'), pg_temp.id('01')) $$, '… not published, without an author');
select results_eq($$ select key_name, person_at from public.api_notice where post_id = pg_temp.post_id('draft') $$, $$ values ('Drafts', null::timestamptz) $$, '… Office can say where it came from');
select results_eq($$ select kind, key_name, with_push, by_user_id from private.api_key_event where notice_id = pg_temp.post_id('draft') $$, $$ values ('notice_created', 'Drafts', false, null::uuid) $$, '… and it is in the log');
select is((select r -> 'notice' ->> 'state' from made where label = 'draft'), 'draft', '… the answer says draft');

select is(pg_temp.create_it('x', 'd2', p_publish => true), 'permission_required', 'notices:draft cannot publish');
select is(pg_temp.create_it('x', 'd4', 'b2'), 'permission_required', 'nor can a key write that only reads');
select is(pg_temp.create_it('now', 'd1', p_publish => true, p_push => true), 'ok', 'notices:publish sends at once');
select results_eq($$ select published_at, send_push from public.post where id = pg_temp.post_id('now') $$, $$ values (now(), true) $$, '… published now, with its push');
select is((select count(*) from private.claim_post_pushes() c where c.post_id = pg_temp.post_id('now')), 1::bigint, '… which goes out like one from Office');
select is(pg_temp.create_it('members', 'd1', null, true), 'ok', 'to all members with a key for all routes');
select is(pg_temp.create_it('x', 'd5', null, true), 'not_found', 'not with a key for chosen routes');
select is(pg_temp.create_it('x', 'd5', r, true), 'not_found', 'no notice on ' || what)
  from (values ('b2', 'a route the key does not cover'), ('b3', 'a route of another operator'), ('ff', 'no route at all')) v(r, what);
select is(pg_temp.create_it('x', 'd1', r, true), 'not_found', 'also with all routes: not on ' || what) from (values ('b3', 'a route of another operator'), ('b4', 'a route that is not in use')) v(r, what);

select is(pg_temp.create_it('x', 'd1', p_category => 'cancellation'), 'invalid_end', 'a cancellation needs an end');
select is(pg_temp.create_it('x', 'd1', p_ends_at => e), 'invalid_end', 'an end ' || what)
  from (values (now(), 'now is refused'), (now() - interval '1 day', 'in the past is refused'), (now() + interval '1 year 1 day', 'more than a year away is refused'), ('infinity'::timestamptz, 'that never comes is refused')) v(e, what);
select is(pg_temp.create_it('snow', 'd1', p_category => 'cancellation', p_ends_at => now() + interval '1 day', p_publish => true, p_title => 'Snow'), 'ok', 'with one it is made');
select is((select count(*) from private.api_notice_request where idempotency_hash = pg_temp.sha('x')), 0::bigint, 'a request that was refused is not remembered');
select throws_ok($$ select private.api_create_notice(pg_temp.id('d1'), pg_temp.sha('big'), pg_temp.sha('big'), pg_temp.id('b1'), 'delay', jsonb_build_object('ja', repeat('x', 201)), '{"ja": "B"}', null, false, false) $$,
  '23514', null, 'the size limits of Office hold');

-- =============================================================================
-- The same request twice
-- =============================================================================

select is(pg_temp.create_it('again', 'd2', p_idem => 'draft'), 'ok', 'the same request again: ok');
select ok((select r from made where label = 'again') = (select r || '{"repeated": true}' from made where label = 'draft'), '… the first answer');
select is((select count(*) from private.api_key_event where kind = 'notice_created' and key_name = 'Drafts'), 1::bigint, '… no second notice');
select is(pg_temp.create_it('y', 'd2', p_idem => 'draft', p_title => 'Other'), 'idempotency_key_reused', 'with other content: refused');
select is(pg_temp.create_it('own', 'd5', p_idem => 'draft', p_title => 'Five'), 'ok', 'another key has its own memory');
update public.route set active = false where id = pg_temp.id('b1');
select is(pg_temp.create_it('y', 'd2', p_idem => 'draft'), 'not_found', 'not repeated for a route the key no longer covers');
update public.route set active = true where id = pg_temp.id('b1');
update private.api_notice_request set created_at = now() - interval '24 hours' where idempotency_hash = pg_temp.sha('draft') and key_family = pg_temp.id('d2');
select is(pg_temp.create_it('day', 'd2', p_idem => 'draft', p_title => 'Next day'), 'ok', 'after 24 hours it is a new request');
select isnt(pg_temp.post_id('day'), pg_temp.post_id('draft'), '… with a new notice');
update private.api_notice_request set created_at = now() - interval '25 hours' where idempotency_hash = pg_temp.sha('snow');
select lives_ok('select private.purge_api_keys()', 'the daily purge');
select is((select count(*) from private.api_notice_request where idempotency_hash = pg_temp.sha('snow')), 0::bigint, '… forgets old requests');

-- =============================================================================
-- Changing and withdrawing
-- =============================================================================

select is(pg_temp.change_it('draft', 'd2', 'T2'), 'ok', 'a key changes its draft');
select is((select title ->> 'ja' from public.post where id = pg_temp.post_id('draft')), 'T2', '… to the new text');
select is((select person_at from public.api_notice where post_id = pg_temp.post_id('draft')), null, '… and is no person');
select is(pg_temp.change_it('draft', 'd2', 'T2'), 'ok', 'the same again: ok');
select is((select count(*) from private.api_key_event where kind = 'notice_changed'), 1::bigint, '… without a second entry in the log');
select is(pg_temp.change_it('draft', k, 'X'), 'not_found', 'key ' || k || ' cannot change it, although it covers the route') from unnest(array['d1', 'd5']) k;
select is(pg_temp.withdraw_it('draft', 'd1'), 'not_found', '… nor withdraw it');
select is(pg_temp.change_it('draft', 'd3', 'X'), 'not_found', 'nor can a key of another operator');
insert into public.post (id, operator_id, route_id, title, body, published_at) values (pg_temp.id('e1'), pg_temp.id('01'), pg_temp.id('b1'), '{"ja": "Office"}', '{"ja": "B"}', now());
insert into made values ('office', jsonb_build_object('notice', jsonb_build_object('id', pg_temp.id('e1'))));
select is(pg_temp.change_it('office', 'd1', 'X'), 'not_found', 'nobody changes one from Office');
select is(pg_temp.withdraw_it('office', 'd1'), 'not_found', '… or withdraws it');

select is(private.api_change_notice(pg_temp.id('d1'), pg_temp.post_id('snow'), null, null, true, null) ->> 'status', 'invalid_end', 'a cancellation keeps an end');
select is(private.api_change_notice(pg_temp.id('d1'), pg_temp.post_id('snow'), null, null, true, now() + interval '2 days') -> 'notice' ->> 'state', 'published', 'a published one gets another end');
select is((select body ->> 'ja' from public.post where id = pg_temp.post_id('snow')), 'B', '… and keeps the rest');
delete from public.post_push where post_id = pg_temp.post_id('snow');
select is(pg_temp.withdraw_it('now', 'd1'), 'ok', 'a published one is withdrawn');
select ok((select expires_at <= now() + interval '1 microsecond' from public.post where id = pg_temp.post_id('now')), '… it ends now');
update public.post set published_at = now() - interval '1 minute', expires_at = now() where id = pg_temp.post_id('now');
select is(pg_temp.withdraw_it('now', 'd1'), 'ok', 'asked again: ok');
select is((select count(*) from private.api_key_event where kind = 'notice_withdrawn'), 1::bigint, '… and in the log once');
select is(pg_temp.change_it('now', 'd1', 'Back'), 'notice_ended', 'an ended one does not come back');
select is(pg_temp.withdraw_it('day', 'd2'), 'ok', 'a draft is withdrawn');
select is((select count(*) from public.post where id = pg_temp.post_id('day')), 0::bigint, '… deleted');
select is(pg_temp.withdraw_it('day', 'd2'), 'not_found', '… and gone');
select is(pg_temp.create_it('quick', 'd1', p_publish => true, p_push => true, p_title => 'Quick'), 'ok', 'published with a push');
select is(pg_temp.withdraw_it('quick', 'd1'), 'ok', '… and withdrawn at once');
update public.post set published_at = now() - interval '1 minute', expires_at = now() where id = pg_temp.post_id('quick');
select is((select count(*) from private.claim_post_pushes() c where c.post_id = pg_temp.post_id('quick')), 0::bigint, '… no push goes out');

-- =============================================================================
-- Once a person took it over
-- =============================================================================

do $do$ begin perform pg_temp.create_it(l, 'd2', p_title => l) from unnest(array['saved', 'scheduled', 'released', 'grouped', 'free']) l; end $do$;
do $do$ begin perform pg_temp.create_it('strong', 'd5', p_title => 'strong'); end $do$;
select pg_temp.as_user('a3');
set local role authenticated;
select results_eq($$ select key_name from public.api_notice where operator_id = 'e4540000-0000-4000-8000-000000000001' and key_name = 'One route' limit 1 $$, $$ values ('One route') $$, 'an editor reads the name of the key');
reset role;
update public.post set title = title where id in (pg_temp.post_id('saved'), pg_temp.post_id('strong'));
update public.post set published_at = now() + interval '1 hour' where id = pg_temp.post_id('scheduled');
select public.publish_post_now(pg_temp.post_id('released'));
update public.post set audience_id = pg_temp.id('c1') where id = pg_temp.post_id('grouped');
select pg_temp.nobody();
select isnt((select person_at from public.api_notice where post_id = pg_temp.post_id('saved')), null, 'a save in Office is noted, also one that changed nothing');
select is(pg_temp.change_it(l, 'd2', 'X'), 'notice_locked', l || ': notices:draft can no longer change it') from unnest(array['saved', 'scheduled', 'released']) l;
select is(pg_temp.withdraw_it(l, 'd2'), 'notice_locked', l || ': nor withdraw it') from unnest(array['saved', 'scheduled', 'released']) l;
select is(pg_temp.change_it('free', 'd2', 'free2'), 'ok', 'one that nobody touched is still the key''s');
select is(pg_temp.change_it('strong', 'd5', 'strong2'), 'ok', 'notices:publish still can');
select is(pg_temp.change_it('grouped', 'd2', 'X'), 'not_found', 'given to a group: out of reach');
select is(private.api_change_notice(pg_temp.id('d2'), pg_temp.post_id('scheduled'), null, null, true, null) ->> 'status', 'notice_locked', 'nor is the end of a scheduled one changed');
update private.api_key set permissions = '{notices:read,notices:publish}' where id = pg_temp.id('d2');
select is(private.api_change_notice(pg_temp.id('d2'), pg_temp.post_id('scheduled'), null, null, true, now() + interval '30 minutes') ->> 'status', 'invalid_end', 'no end before the time a person set');
select is(pg_temp.change_it('grouped', 'd2', 'X'), 'not_found', 'given to a group: also with notices:publish');
select is(pg_temp.withdraw_it('scheduled', 'd2'), 'ok', 'a scheduled one is withdrawn with notices:publish');
select is((select count(*) from public.post where id = pg_temp.post_id('scheduled')), 0::bigint, '… and deleted: no rider has seen it');
update private.api_key set permissions = '{notices:read,notices:draft}' where id = pg_temp.id('d2');

-- =============================================================================
-- Releasing the version that was read (office#209)
-- =============================================================================

create temp table seen as select updated_at from public.post where id = pg_temp.post_id('free');
select pg_temp.as_user('a3');
select throws_ok($$ select public.publish_post_now(pg_temp.post_id('free'), (select updated_at - interval '1 second' from seen)) $$, 'BP409', null, 'another version than the one read is not published');
select throws_ok($$ select public.publish_post_now(pg_temp.post_id('free'), null) $$, 'BP409', null, 'nor without saying which');
select is((select published_at from public.post where id = pg_temp.post_id('free')), null, '… it is still a draft');
select pg_temp.as_user('a5');
set local role authenticated;
select throws_ok($$ select public.publish_post_now('e4540000-0000-4000-8000-0000000000e1', now()) $$, 'P0002', null, 'an editor of another operator: not found');
select is((select count(*) from public.api_notice where operator_id = 'e4540000-0000-4000-8000-000000000001'), 0::bigint, '… and reads no origin of its notices');
reset role;
select pg_temp.as_user('a4');
set local role authenticated;
select is((select count(*) from public.api_notice), 0::bigint, 'nor does a driver');
reset role;
select pg_temp.as_user('a3');
select is((select (public.publish_post_now(pg_temp.post_id('free'), (select updated_at from seen))).published_at), now(), 'the version that was read is published');
select pg_temp.nobody();
select ok(not has_function_privilege('anon', 'public.publish_post_now(uuid, timestamptz)', 'execute') and has_function_privilege('authenticated', 'public.publish_post_now(uuid, timestamptz)', 'execute'),
  'only signed-in users may run it');
select ok(not (select prosecdef from pg_proc where oid = 'public.publish_post_now(uuid, timestamptz)'::regprocedure), 'with their own rights');

-- =============================================================================
-- Reading
-- =============================================================================

delete from public.post where operator_id = pg_temp.id('01');
select pg_temp.later();
insert into public.trip_instance (id, operator_id, service_date, kind, route_id, started_by, status) values
  (pg_temp.id('f1'), pg_temp.id('01'), current_date, 'live', pg_temp.id('b1'), 'driver', 'active');
insert into public.post (operator_id, route_id, audience_id, trip_instance_id, title, body, published_at, expires_at) values
  (pg_temp.id('01'), pg_temp.id('b1'), null, null, '{"ja": "r1"}', '{"ja": "B"}', now(), null),
  (pg_temp.id('01'), pg_temp.id('b2'), null, null, '{"ja": "r2"}', '{"ja": "B"}', now(), null),
  (pg_temp.id('01'), pg_temp.id('b4'), null, null, '{"ja": "r4 not in use"}', '{"ja": "B"}', now(), null),
  (pg_temp.id('01'), null, null, null, '{"ja": "all"}', '{"ja": "B"}', now(), null),
  (pg_temp.id('01'), pg_temp.id('b1'), null, null, '{"ja": "office draft"}', '{"ja": "B"}', null, null),
  (pg_temp.id('01'), pg_temp.id('b1'), null, null, '{"ja": "office later"}', '{"ja": "B"}', now() + interval '1 hour', null),
  (pg_temp.id('01'), pg_temp.id('b1'), null, null, '{"ja": "office over"}', '{"ja": "B"}', now() - interval '2 hours', now() - interval '1 hour'),
  (pg_temp.id('01'), pg_temp.id('b1'), pg_temp.id('c1'), null, '{"ja": "group r1"}', '{"ja": "B"}', now(), null),
  (pg_temp.id('01'), null, pg_temp.id('c1'), null, '{"ja": "group"}', '{"ja": "B"}', now(), null),
  (pg_temp.id('01'), pg_temp.id('b1'), null, pg_temp.id('f1'), '{"ja": "late"}', '{"ja": "B"}', now(), null),
  (pg_temp.id('01'), null, null, pg_temp.id('f1'), '{"ja": "late, no route"}', '{"ja": "B"}', now(), null);
select is(pg_temp.reads('d1'), 'all,late,r1,r2', 'a key for all routes: what riders see now, never drafts, groups or what is over');
select is(pg_temp.reads('d2'), 'late,r1', 'a key for one route: only of that');
select is(pg_temp.reads('d3'), '', 'another operator: nothing');
select is((select count(*) from private.api_notices(pg_temp.id('d1')) n where (n ->> 'own')::boolean or n ->> 'phones' is not null), 0::bigint, 'none of them is its own, none tells of phones');
select is((select count(*) from private.api_notices(pg_temp.id('d1')) n where n::text like '%created_by%'), 0::bigint, 'nor who wrote it');
select is((select array_agg(k order by k) from (select distinct jsonb_object_keys(n) k from private.api_notices(pg_temp.id('d1')) n) x),
  array['body', 'category', 'endsAt', 'id', 'own', 'phones', 'publishedAt', 'push', 'routeId', 'state', 'title', 'tripId', 'updatedAt'], 'exactly these fields');

do $do$ begin perform pg_temp.create_it('mine', 'd2', p_title => 'mine', p_idem => 'mine-2'); end $do$;
do $do$ begin perform pg_temp.create_it('theirs', 'd5', p_title => 'theirs', p_publish => true, p_push => true); end $do$;
select is(pg_temp.reads('d2'), 'late,mine,r1,theirs', 'its own draft too');
select is(pg_temp.reads('d5'), 'late,r1,theirs', 'and not that of another key');
select is((select count(*) from private.api_notices(pg_temp.id('d5'), pg_temp.post_id('mine'))), 0::bigint, '… also when asked for by its ID');
select is((select count(*) from private.api_notices(pg_temp.id('d2'), pg_temp.post_id('mine'))), 1::bigint, 'one by its ID');
insert into public.post_push (post_id, recipients) values (pg_temp.post_id('theirs'), 12);
select is((select n ->> 'phones' from private.api_notices(pg_temp.id('d5'), pg_temp.post_id('theirs')) n), '12', 'the phones of its own push');
select is((select n ->> 'phones' from private.api_notices(pg_temp.id('d2'), pg_temp.post_id('theirs')) n), null, '… not of another key''s');
select is((select n ->> 'push' from private.api_notices(pg_temp.id('d2'), pg_temp.post_id('theirs')) n), 'false', '… nor that there was one');
update public.post set published_at = now() - interval '40 days', expires_at = now() - interval '29 days' where id = pg_temp.post_id('theirs');
select is((select n ->> 'state' from private.api_notices(pg_temp.id('d5'), pg_temp.post_id('theirs')) n), 'ended', 'its own ended one');
select is(pg_temp.reads('d2'), 'late,mine,r1', '… only for the key that made it');
update public.post set expires_at = now() - interval '30 days' where id = pg_temp.post_id('theirs');
select is(pg_temp.reads('d5'), 'late,r1', '… for 30 days');
update private.api_key set permissions = '{notices:draft}' where id = pg_temp.id('d2');
select is(pg_temp.reads('d2'), '', 'nothing without notices:read');
update private.api_key set permissions = '{notices:read,notices:draft}' where id = pg_temp.id('d2');
delete from private.api_key_route where key_id = pg_temp.id('d2');
select is(pg_temp.reads('d2'), '', 'nothing without a route, not even its own');
select is(pg_temp.change_it('mine', 'd2', 'X'), 'not_found', '… and it cannot change that any more');
insert into private.api_key_route (key_id, operator_id, route_id) values (pg_temp.id('d2'), pg_temp.id('01'), pg_temp.id('b1'));
insert into public.post (operator_id, route_id, title, body, published_at)
  select pg_temp.id('01'), pg_temp.id('b2'), jsonb_build_object('ja', 'n' || n), '{"ja": "B"}', now() - n * interval '1 minute' from generate_series(1, 250) n;
select is((select count(*) from private.api_notices(pg_temp.id('d4'))), 200::bigint, 'at most 200');
select is((select n -> 'title' ->> 'ja' from private.api_notices(pg_temp.id('d4')) n offset 1 limit 1), 'n1', '… the newest');
select is((select count(*) from public.post p cross join lateral private.api_notices(pg_temp.id('d4'), p.id) where p.title ->> 'ja' = 'n250'), 1::bigint, '… older ones by their ID');

update public.post set body = jsonb_build_object('ja', repeat('x', 10000), 'en', repeat('x', 10000)) where route_id = pg_temp.id('b2');
select is((select count(*) from private.api_notices(pg_temp.id('d4'))), 50::bigint, 'fewer when the texts are long: about 1 MB together');

-- =============================================================================
-- Keys that end or are replaced
-- =============================================================================

select pg_temp.as_user('a1');
insert into made select 'replaced', public.replace_api_key(pg_temp.id('d2'), false, null);
select pg_temp.nobody();
create function pg_temp.next_key() returns uuid language sql stable as $$ select (r ->> 'id')::uuid from made where label = 'replaced' $$;
select is(private.api_change_notice(pg_temp.next_key(), pg_temp.post_id('mine'), '{"ja": "mine by the new key"}', null, false, null) ->> 'status', 'ok', 'the new key changes what the old one made');
select is(pg_temp.change_it('mine', 'd2', 'mine by the old key'), 'ok', 'the old one still can, until it ends');
select is(private.api_create_notice(pg_temp.next_key(), pg_temp.sha('mine-2'), pg_temp.sha('mine'), pg_temp.id('b1'), 'delay', '{"ja": "mine"}', '{"ja": "B"}', null, false, false) ->> 'repeated',
  'true', 'they share the memory for repeated requests');
select pg_temp.as_user('a1');
insert into made select 'replaced2', public.replace_api_key(pg_temp.next_key(), true, null);
select pg_temp.nobody();
select is((select count(distinct coalesce(family_id, id)) from private.api_key where id in (pg_temp.id('d2'), pg_temp.next_key(), (select (r ->> 'id')::uuid from made where label = 'replaced2'))),
  1::bigint, 'one line, however often a key is replaced');
select is(private.api_change_notice(pg_temp.next_key(), pg_temp.post_id('mine'), '{"ja": "X"}', null, false, null) ->> 'status', 'key_invalid', 'one that ended at once writes nothing');
update private.api_key set expires_at = now() where id = pg_temp.id('d2');
select is(pg_temp.create_it('x', 'd2'), 'key_invalid', 'nor does an expired one');
select is(pg_temp.withdraw_it('mine', 'd2'), 'key_invalid', '… or take back');
select is(pg_temp.reads('d2'), '', '… or read');
select is((select count(*) from public.post where id = pg_temp.post_id('mine')), 1::bigint, 'its notices stay');
select is(private.api_create_notice(gen_random_uuid(), pg_temp.sha('z'), pg_temp.sha('z'), null, 'delay', '{"ja": "x"}', '{"ja": "B"}', null, false, false) ->> 'status', 'key_invalid', 'nor an unknown key');
update private.billing_setting set enforce_limits = true;
insert into public.operator_entitlement_override (operator_id, key, value, reason) values (pg_temp.id('01'), 'public_api', 'false', 'test');
select is(pg_temp.create_it('x', 'd1'), 'plan_required', 'without the plan nothing is written');
delete from public.operator_entitlement_override where operator_id = pg_temp.id('01');

-- =============================================================================
-- Limits, for all keys of the operator together
-- =============================================================================

select pg_temp.later();
select is((select count(*) from generate_series(1, 10) n where pg_temp.create_it('p' || n, case when n % 2 = 0 then 'd1' else 'd5' end, p_push => true) = 'ok'), 10::bigint, '10 with a push');
select is(pg_temp.create_it('p11', 'd1', p_push => true), 'notice_limit', '… then no more in the hour, whichever key');
select is((select (r ->> 'retryAfter')::integer from made where label = 'p11'), 3600, '… and how long to wait');
select is(pg_temp.create_it('p1', 'd5', p_push => true), 'ok', 'a repeated request is not refused by a limit');
select is((select count(*) from generate_series(1, 20) n where pg_temp.create_it('q' || n, 'd1') = 'ok'), 20::bigint, '20 more without a push');
select is(pg_temp.create_it('q21', 'd5'), 'notice_limit', '… then 30 are reached');
select is(pg_temp.withdraw_it('q1', 'd1'), 'ok', 'withdrawing still works');
select is(pg_temp.create_it('q21', 'd5'), 'notice_limit', '… and gives nothing back');
select is(pg_temp.create_it('other', 'd3', 'b3'), 'ok', 'another operator is not affected');
update private.api_key_event set at = at - interval '20 minutes' where notice_id is not null;
do $do$ begin perform pg_temp.create_it('q21', 'd5'); end $do$;
select is((select (r ->> 'retryAfter')::integer from made where label = 'q21'), 2400, 'the wait is until the oldest is an hour old');
update private.api_key_event set at = now() - interval '2 hours' where notice_id is not null and at > now() - interval '24 hours';
select is((select count(*) from generate_series(1, 30) n where pg_temp.create_it('s' || n, 'd1') = 'ok'), 30::bigint, '30 an hour later');
update private.api_key_event set at = now() - interval '2 hours' where notice_id is not null and at > now() - interval '24 hours';
select is((select count(*) from generate_series(1, 30) n where pg_temp.create_it('t' || n, 'd1') = 'ok'), 30::bigint, '30 more');
update private.api_key_event set at = now() - interval '2 hours' where notice_id is not null and at > now() - interval '24 hours';
select is((select count(*) from generate_series(1, 30) n where pg_temp.create_it('u' || n, 'd1') = 'ok'), 10::bigint, '100 in 24 hours');
select is((select (r ->> 'retryAfter')::integer from made where label = 'u11'), 22 * 3600, '… and then a long wait');
select is((select count(*) from generate_series(1, 40) n where pg_temp.change_it('s1', 'd1', 'c' || n) = 'ok'), 30::bigint, '30 changes an hour');
select is(pg_temp.withdraw_it('s1', 'd1'), 'ok', 'withdrawing works also then');

-- The log takes no push for anything but a new notice.
select throws_ok($$ update private.api_key_event set with_push = true where kind = 'made' $$, '23514', null, 'with_push only for a new notice');

select * from finish();
rollback;
