-- Limits on rows per operator (server#135, 20261227100000_operator_row_limits.sql):
-- under, at and over a per-operator limit (routes) and a per-day limit
-- (posts), isolation between operators, the service role and direct
-- connections not limited, an update moving rows, the error the apps recognise, the advisory
-- locks app writes take, and trips per planned shift. The tests lower a
-- limit in private.operator_row_limit inside the transaction, so they do
-- not need thousands of rows. Uses the demo operator from seed.sql (one
-- route) and a second operator made here. Two writers at the same moment
-- cannot be tested in one session: the tests check that the locks are taken.
begin;
create extension if not exists pgtap with schema extensions;
select plan(41);

-- The hint of the error a statement raises, or null.
create function pg_temp.hint_of(p_sql text) returns text language plpgsql as $$
declare
  v_hint text;
begin
  execute p_sql;
  return null;
exception when others then
  get stacked diagnostics v_hint = pg_exception_hint;
  return v_hint;
end;
$$;
-- Advisory locks this transaction holds.
create function pg_temp.advisory_locks() returns bigint language sql as $$
  select count(*) from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()
$$;
grant execute on all functions in schema pg_temp to authenticated;

-- A second operator, and an editor for each.
insert into public.operator (id, slug, name) values
  ('e1350000-0000-4000-8000-000000000001', 'limits-other', '{"en": "Other"}');
insert into auth.users (id) values
  ('e1350000-0000-4000-8000-0000000000e1'),
  ('e1350000-0000-4000-8000-0000000000e2');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e1350000-0000-4000-8000-0000000000e1', 'editor'),
  ('e1350000-0000-4000-8000-000000000001', 'e1350000-0000-4000-8000-0000000000e2', 'editor');
-- e3 edits both operators (to move rows between them).
insert into auth.users (id) values ('e1350000-0000-4000-8000-0000000000e3');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e1350000-0000-4000-8000-0000000000e3', 'editor'),
  ('e1350000-0000-4000-8000-000000000001', 'e1350000-0000-4000-8000-0000000000e3', 'editor');

-- =============================================================================
-- The limits table and the triggers
-- =============================================================================

select is((select count(*)::integer from private.operator_row_limit), 22, '22 tables have a per-operator limit');
select is(
  (select count(*)::integer from private.operator_row_limit l
     join pg_trigger t on t.tgrelid = ('public.' || l.table_name)::regclass
                      and t.tgname in (l.table_name || '_operator_limit_ins', l.table_name || '_operator_limit_upd',
                                       l.table_name || '_operator_day_limit_ins')),
  17 * 2 + 5,
  'every limited table has its triggers (insert and update per operator, insert per day)'
);
select is(
  (select max_rows from private.operator_row_limit where table_name = 'stop'), 10000,
  'stops: 10000 per operator'
);
select is(
  (select max_rows from private.operator_row_limit where table_name = 'post'), 500,
  'posts: 500 per day'
);

-- Lower limits for the tests: the demo operator has one route.
update private.operator_row_limit set max_rows = 3 where table_name = 'route';
update private.operator_row_limit set max_rows = 2 where table_name = 'post';
create temp table locks_before as select pg_temp.advisory_locks() as n;
grant select on locks_before to authenticated;

-- =============================================================================
-- Who is limited
-- =============================================================================

select is(private.is_app_write(), false, 'a direct connection (engine, GTFS importer) is not an app write');
select set_config('request.jwt.claims', '{"role": "service_role"}', true);
select is(private.is_app_write(), false, 'the service role is not an app write');
select set_config('request.jwt.claims', '{"sub": "e1350000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is(private.is_app_write(), true, 'an authenticated request is an app write');

-- =============================================================================
-- Rows per operator (routes, limit lowered to 3)
-- =============================================================================

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1350000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);

select lives_ok(
  $$ insert into public.route (operator_id, name, slug) values ('d0000000-0000-4000-8000-000000000001', '{"en": "R2"}', 'limits-r2') $$,
  'under the limit: a second route is accepted'
);
select cmp_ok(
  pg_temp.advisory_locks(), '>=', (select n from locks_before) + 2,
  'an app write takes advisory locks (table, operator) before it counts'
);
select lives_ok(
  $$ insert into public.route (operator_id, name, slug) values ('d0000000-0000-4000-8000-000000000001', '{"en": "R3"}', 'limits-r3') $$,
  'at the limit: a third route is accepted'
);
select throws_ok(
  $$ insert into public.route (operator_id, name, slug) values ('d0000000-0000-4000-8000-000000000001', '{"en": "R4"}', 'limits-r4') $$,
  '54000', 'limit exceeded: routes per operator (at most 3)',
  'over the limit: a fourth route is refused'
);
select is(
  pg_temp.hint_of($$ insert into public.route (operator_id, name, slug) values ('d0000000-0000-4000-8000-000000000001', '{"en": "R4"}', 'limits-r4') $$),
  'limit:routes_per_operator:3',
  'the hint names the limit and its number'
);
select is(
  (select count(*)::integer from public.route where operator_id = 'd0000000-0000-4000-8000-000000000001'), 3,
  'the refused route was not added'
);
select lives_ok(
  $$ update public.route set name = '{"en": "R3 renamed"}' where slug = 'limits-r3' $$,
  'a route of an operator at the limit can still be edited'
);
select lives_ok(
  $$ delete from public.route where slug = 'limits-r3' $$,
  'and deleted'
);
select throws_ok(
  $$ insert into public.route (operator_id, name, slug) values
       ('d0000000-0000-4000-8000-000000000001', '{"en": "R5"}', 'limits-r5'),
       ('d0000000-0000-4000-8000-000000000001', '{"en": "R6"}', 'limits-r6') $$,
  '54000', null,
  'a statement that adds two routes with room for one is refused as a whole'
);
select is(
  (select count(*)::integer from public.route where operator_id = 'd0000000-0000-4000-8000-000000000001'), 2,
  'and adds neither'
);

-- Isolation: the other operator has its own count.
select set_config('request.jwt.claims', '{"sub": "e1350000-0000-4000-8000-0000000000e2", "role": "authenticated"}', true);
select lives_ok(
  $$ insert into public.route (operator_id, name, slug) values
       ('e1350000-0000-4000-8000-000000000001', '{"en": "O1"}', 'limits-o1'),
       ('e1350000-0000-4000-8000-000000000001', '{"en": "O2"}', 'limits-o2'),
       ('e1350000-0000-4000-8000-000000000001', '{"en": "O3"}', 'limits-o3') $$,
  'another operator can add up to its own limit'
);
select throws_ok(
  $$ insert into public.route (operator_id, name, slug) values ('e1350000-0000-4000-8000-000000000001', '{"en": "O4"}', 'limits-o4') $$,
  '54000', 'limit exceeded: routes per operator (at most 3)',
  'and no more'
);

-- An update that moves a row to an operator at the limit is refused.
select set_config('request.jwt.claims', '{"sub": "e1350000-0000-4000-8000-0000000000e3", "role": "authenticated"}', true);
select throws_ok(
  $$ update public.route set operator_id = 'e1350000-0000-4000-8000-000000000001' where slug = 'limits-r2' $$,
  '54000', 'limit exceeded: routes per operator (at most 3)',
  'moving a route to an operator at the limit is refused'
);

select set_config('request.jwt.claims', '{"sub": "e1350000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);

-- The service role and direct connections are not limited.
reset role;
select set_config('request.jwt.claims', '{"role": "service_role"}', true);
select lives_ok(
  $$ insert into public.route (operator_id, name, slug) values ('d0000000-0000-4000-8000-000000000001', '{"en": "S1"}', 'limits-s1') $$,
  'the service role can add a route over the limit'
);
select set_config('request.jwt.claims', '', true);
select lives_ok(
  $$ insert into public.route (operator_id, name, slug) values ('d0000000-0000-4000-8000-000000000001', '{"en": "S2"}', 'limits-s2') $$,
  'a direct connection (GTFS import) can add a route over the limit'
);
-- The operator is now over the limit: staff can still edit, not add.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1350000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select lives_ok(
  $$ update public.route set name = '{"en": "S1 renamed"}' where slug = 'limits-s1' $$,
  'staff can edit a route of an operator over the limit'
);
select throws_ok(
  $$ insert into public.route (operator_id, name, slug) values ('d0000000-0000-4000-8000-000000000001', '{"en": "R8"}', 'limits-r8') $$,
  '54000', null,
  'but not add one'
);

-- =============================================================================
-- Rows per operator and day (posts, limit lowered to 2)
-- =============================================================================

select lives_ok(
  $$ insert into public.post (operator_id, title, body) values ('d0000000-0000-4000-8000-000000000001', '{"en": "P1"}', '{"en": "x"}') $$,
  'under the day limit: a first post is accepted'
);
select lives_ok(
  $$ insert into public.post (operator_id, title, body) values ('d0000000-0000-4000-8000-000000000001', '{"en": "P2"}', '{"en": "x"}') $$,
  'at the day limit: a second post is accepted'
);
select throws_ok(
  $$ insert into public.post (operator_id, title, body) values ('d0000000-0000-4000-8000-000000000001', '{"en": "P3"}', '{"en": "x"}') $$,
  '54000', 'limit exceeded: posts per day (at most 2)',
  'over the day limit: a third post is refused'
);
select is(
  pg_temp.hint_of($$ insert into public.post (operator_id, title, body) values ('d0000000-0000-4000-8000-000000000001', '{"en": "P3"}', '{"en": "x"}') $$),
  'limit:posts_per_day:2',
  'the hint names the day limit'
);
select lives_ok(
  $$ delete from public.post where title ->> 'en' = 'P2' $$,
  'staff can delete a post'
);
select throws_ok(
  $$ insert into public.post (operator_id, title, body) values ('d0000000-0000-4000-8000-000000000001', '{"en": "P4"}', '{"en": "x"}') $$,
  '54000', null,
  'but a deleted post does not give the day''s quota back'
);

select set_config('request.jwt.claims', '{"sub": "e1350000-0000-4000-8000-0000000000e2", "role": "authenticated"}', true);
select lives_ok(
  $$ insert into public.post (operator_id, title, body) values ('e1350000-0000-4000-8000-000000000001', '{"en": "Q1"}', '{"en": "x"}') $$,
  'another operator can still post the same day'
);

reset role;
select set_config('request.jwt.claims', '{"role": "service_role"}', true);
select lives_ok(
  $$ insert into public.post (operator_id, title, body) values ('d0000000-0000-4000-8000-000000000001', '{"en": "S"}', '{"en": "x"}') $$,
  'the service role can post over the day limit'
);
select set_config('request.jwt.claims', '', true);
select lives_ok(
  $$ insert into public.post (operator_id, title, body) values ('d0000000-0000-4000-8000-000000000001', '{"en": "D"}', '{"en": "x"}') $$,
  'a direct connection can post over the day limit'
);
select is(
  (select created from private.operator_daily_rows
    where operator_id = 'd0000000-0000-4000-8000-000000000001' and table_name = 'post'),
  2,
  'the day counter holds the two posts from the app, not the refused ones, the service role''s or the direct connection''s'
);
select is(
  (select day from private.operator_daily_rows
    where operator_id = 'd0000000-0000-4000-8000-000000000001' and table_name = 'post'),
  (now() at time zone 'Asia/Tokyo')::date,
  'the day is the operator''s local day'
);

-- Old counters go on the next write.
insert into private.operator_daily_rows (operator_id, table_name, day, created) values
  ('e1350000-0000-4000-8000-000000000001', 'post', (now() at time zone 'Asia/Tokyo')::date - 5, 500);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1350000-0000-4000-8000-0000000000e2", "role": "authenticated"}', true);
insert into public.post (operator_id, title, body) values ('e1350000-0000-4000-8000-000000000001', '{"en": "Q2"}', '{"en": "x"}');
reset role;
select is(
  (select count(*)::integer from private.operator_daily_rows
    where operator_id = 'e1350000-0000-4000-8000-000000000001' and table_name = 'post'),
  1,
  'a counter from days before yesterday is removed on the next write'
);
select set_config('request.jwt.claims', '', true);

-- =============================================================================
-- Trips per planned shift (per parent, every writer): 200
-- =============================================================================

insert into public.planned_shift (id, operator_id, service_date, starts_at, ends_at) values
  ('e1350000-0000-4000-8000-000000000501', 'd0000000-0000-4000-8000-000000000001', current_date,
   now(), now() + interval '8 hours');
insert into public.trip_instance (id, operator_id, service_date, kind, started_by)
select ('e1350000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 'd0000000-0000-4000-8000-000000000001',
       current_date, 'live', 'driver'
  from generate_series(1001, 1201) g;

select lives_ok(
  $$ insert into public.planned_shift_trip (operator_id, planned_shift_id, trip_instance_id)
     select 'd0000000-0000-4000-8000-000000000001', 'e1350000-0000-4000-8000-000000000501',
            ('e1350000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid
       from generate_series(1001, 1200) g $$,
  'a planned shift with 200 trips is accepted'
);
select throws_ok(
  $$ insert into public.planned_shift_trip (operator_id, planned_shift_id, trip_instance_id)
     values ('d0000000-0000-4000-8000-000000000001', 'e1350000-0000-4000-8000-000000000501',
             'e1350000-0000-4000-8000-000000001201') $$,
  '54000', 'limit exceeded: trips per planned shift (at most 200)',
  'a 201st trip is refused'
);

-- Per-parent limits (input_limits.sql) still apply to direct connections,
-- and an app write there takes advisory locks too.
insert into public.checklist (id, operator_id, name, moment) values
  ('e1350000-0000-4000-8000-000000000601', 'd0000000-0000-4000-8000-000000000001', '{"en": "C"}', 'before_trip');
select throws_ok(
  $$ insert into public.checklist_item (operator_id, checklist_id, label, kind)
     select 'd0000000-0000-4000-8000-000000000001', 'e1350000-0000-4000-8000-000000000601',
            jsonb_build_object('en', 'i' || g), 'yes_no'
       from generate_series(1, 101) g $$,
  '54000', 'limit exceeded: items per checklist (at most 100)',
  'per-parent limits still apply to direct connections'
);
truncate locks_before;
insert into locks_before select pg_temp.advisory_locks();
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1350000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
insert into public.checklist_item (operator_id, checklist_id, label, kind) values
  ('d0000000-0000-4000-8000-000000000001', 'e1350000-0000-4000-8000-000000000601', '{"en": "i"}', 'yes_no');
select is(
  pg_temp.advisory_locks(), (select n from locks_before) + 2,
  'an app write with a per-parent limit takes advisory locks too'
);


-- A statement over more than 20 parents takes one lock for the whole table.
reset role;
insert into public.checklist (id, operator_id, name, moment)
select ('e1350000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 'd0000000-0000-4000-8000-000000000001',
       jsonb_build_object('en', 'C' || g), 'before_trip'
  from generate_series(2001, 2021) g;
set local role authenticated;
insert into public.checklist_item (operator_id, checklist_id, label, kind)
select 'd0000000-0000-4000-8000-000000000001', ('e1350000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
       '{"en": "i"}', 'yes_no'
  from generate_series(2001, 2021) g;
select ok(
  exists (select 1 from pg_locks
           where locktype = 'advisory' and pid = pg_backend_pid() and mode = 'ExclusiveLock' and objsubid = 1
             and ((classid::bigint << 32) | objid::bigint) = hashtextextended('row_limit:checklist_item', 0)),
  'an app write over 21 parents takes the table lock instead of one lock per parent'
);

select * from finish();
rollback;
