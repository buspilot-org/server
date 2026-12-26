-- "Listed in search" (server#113, 20270306100000_listed_in_search.sql): the
-- defaults, who may change it, and that only listed, public, active routes
-- are ever in the scope.
begin;
create extension if not exists pgtap with schema extensions;
select plan(43);

insert into auth.users (id, email, is_anonymous) values
  ('fd000000-0000-4000-8000-0000000000a1', 'owner-listed@example.test', false),
  ('fd000000-0000-4000-8000-0000000000e1', 'editor-listed@example.test', false),
  ('fd000000-0000-4000-8000-0000000000a2', 'other-listed@example.test', false);
insert into public.operator (id, slug, name, default_visibility) values
  ('fd000000-0000-4000-8000-000000000001', 'listed-town', '{"ja": "町"}', 'public'),
  ('fd000000-0000-4000-8000-000000000002', 'listed-school', '{"ja": "園"}', 'invited_eta');
insert into public.staff_role (operator_id, user_id, role) values
  ('fd000000-0000-4000-8000-000000000001', 'fd000000-0000-4000-8000-0000000000a1', 'owner'),
  ('fd000000-0000-4000-8000-000000000001', 'fd000000-0000-4000-8000-0000000000e1', 'editor'),
  ('fd000000-0000-4000-8000-000000000002', 'fd000000-0000-4000-8000-0000000000a2', 'owner');

-- Town (default public): 1 null visibility, 2 school route, 3 inactive,
-- 4 public. School (default invited): 5 null visibility, 6 public.
insert into public.route (id, operator_id, name, visibility, active)
select ('fd100000-0000-4000-8000-00000000000' || n)::uuid, ('fd000000-0000-4000-8000-00000000000' || op)::uuid,
       jsonb_build_object('ja', 'R' || n), vis::public.route_visibility, act
  from (values (1, 1, null, true), (2, 1, 'invited_eta', true), (3, 1, 'public', false), (4, 1, 'public', true),
               (5, 2, null, true), (6, 2, 'public', true)) v(n, op, vis, act);
insert into public.trip_pattern (id, operator_id, route_id, name)
select ('fd300000-0000-4000-8000-00000000000' || right(id::text, 1))::uuid, operator_id, id, 'P' from public.route where id::text like 'fd100000-%';
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('fd400000-0000-4000-8000-000000000001', 'fd000000-0000-4000-8000-000000000001', '毎日', 127, '2026-04-01', '2099-12-31'),
  ('fd400000-0000-4000-8000-000000000002', 'fd000000-0000-4000-8000-000000000002', '毎日', 127, '2026-04-01', '2099-12-31');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time)
select ('fd500000-0000-4000-8000-00000000000' || right(p.id::text, 1))::uuid, p.operator_id, p.id,
       ('fd400000-0000-4000-8000-00000000000' || right(p.operator_id::text, 1))::uuid, 28800
  from public.trip_pattern p where p.id::text like 'fd300000-%';
set constraints all immediate;

create function pg_temp.scope(n integer) returns text[] language sql as $$
  select coalesce(array_agg(right(route_id::text, 1) order by route_id), '{}')
    from private.search_scope(('fd000000-0000-4000-8000-00000000000' || n)::uuid)
$$;
create function pg_temp.places(n integer) returns bigint language sql as $$
  select places from public.catalog_version where operator_id = ('fd000000-0000-4000-8000-00000000000' || n)::uuid
$$;

-- Off by default.
select is((select array_agg(distinct listed_in_search) from public.operator where id::text like 'fd000000-%'), '{f}', 'a new operator is not listed');
select is((select array_agg(distinct hide_from_search) from public.route where operator_id::text like 'fd000000-%'), '{f}', 'no route is left out to begin with');
select is(pg_temp.scope(1), '{}', 'nothing of an unlisted town');
select is(pg_temp.scope(2), '{}', 'nothing of an unlisted school');

-- Listed: public and active routes only.
create temporary table was as select pg_temp.places(1) as places;
update public.operator set listed_in_search = true where id::text like 'fd000000-%';
select is(pg_temp.scope(1), '{1,4}', 'a listed town: its public, active routes');
select is(pg_temp.scope(2), '{6}', 'a listed school: only what it made public');
set constraints all immediate;
select cmp_ok(pg_temp.places(1), '>', (select places from was), 'the engine hears of the switch');
update was set places = pg_temp.places(1);
update public.route set hide_from_search = true where id = 'fd100000-0000-4000-8000-000000000004';
select is(pg_temp.scope(1), '{1}', 'a hidden route is left out');
set constraints all immediate;
select cmp_ok(pg_temp.places(1), '>', (select places from was), 'the engine hears of a hidden route');
select ok(exists (select 1 from private.gtfs_export_scope('fd000000-0000-4000-8000-000000000001') where route_id = 'fd100000-0000-4000-8000-000000000004'),
  'a hidden route is still published as open data');
select ok(private.route_is_public('fd100000-0000-4000-8000-000000000004'), 'and still open to anyone with the link');
update public.operator set default_visibility = 'invited_eta' where id = 'fd000000-0000-4000-8000-000000000001';
select is(pg_temp.scope(1), '{}', 'a route without its own visibility follows the operator');
update public.operator set default_visibility = 'public' where id = 'fd000000-0000-4000-8000-000000000001';
update public.route set active = false where id = 'fd100000-0000-4000-8000-000000000001';
select is(pg_temp.scope(1), '{}', 'an inactive route is left out');
update public.route set active = true, hide_from_search = false where operator_id = 'fd000000-0000-4000-8000-000000000001';
select is(pg_temp.scope(1), '{1,3,4}', 'all public routes are back');
delete from public.trip where id = 'fd500000-0000-4000-8000-000000000003';
update public.trip_pattern set archived_at = now() where id = 'fd300000-0000-4000-8000-000000000003';
select is(pg_temp.scope(1), '{1,4}', 'an archived pattern is left out');
update public.operator set listed_in_search = false where id = 'fd000000-0000-4000-8000-000000000001';
select is(pg_temp.scope(1), '{}', 'off means off');

-- Imported operators are always listed.
insert into public.operator (id, slug, name, source) values ('fd000000-0000-4000-8000-000000000003', 'listed-import', '{"ja": "市"}', 'import');
select ok((select listed_in_search from public.operator where id = 'fd000000-0000-4000-8000-000000000003'), 'an imported operator is listed');
update public.operator set listed_in_search = false where id = 'fd000000-0000-4000-8000-000000000003';
select ok((select listed_in_search from public.operator where id = 'fd000000-0000-4000-8000-000000000003'), 'and stays listed');
update public.operator set source = 'office' where id = 'fd000000-0000-4000-8000-000000000003';
select ok((select listed_in_search from public.operator where id = 'fd000000-0000-4000-8000-000000000003'), 'also when it is claimed: riders found it before');
update public.operator set listed_in_search = false where id = 'fd000000-0000-4000-8000-000000000003';
select ok(not (select listed_in_search from public.operator where id = 'fd000000-0000-4000-8000-000000000003'), 'then its owner may switch it off');
select ok((select convalidated from pg_constraint where conname = 'operator_import_listed'), 'the check holds for all rows');

-- Who may change it.
create function pg_temp.act_as(u text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true), set_config('role', 'authenticated', true)
$$;
select pg_temp.act_as('fd000000-0000-4000-8000-0000000000e1');
update public.operator set listed_in_search = true where id = 'fd000000-0000-4000-8000-000000000001';
reset role;
select ok(not (select listed_in_search from public.operator where id = 'fd000000-0000-4000-8000-000000000001'), 'an editor may not list the operator');
select pg_temp.act_as('fd000000-0000-4000-8000-0000000000a2');
update public.operator set listed_in_search = true where id = 'fd000000-0000-4000-8000-000000000001';
reset role;
select ok(not (select listed_in_search from public.operator where id = 'fd000000-0000-4000-8000-000000000001'), 'nor the owner of another operator');
select pg_temp.act_as('fd000000-0000-4000-8000-0000000000a1');
update public.operator set listed_in_search = true where id = 'fd000000-0000-4000-8000-000000000001';
reset role;
select ok((select listed_in_search from public.operator where id = 'fd000000-0000-4000-8000-000000000001'), 'its owner may');
select pg_temp.act_as('fd000000-0000-4000-8000-0000000000e1');
update public.route set hide_from_search = true where id = 'fd100000-0000-4000-8000-000000000001';
reset role;
select ok((select hide_from_search from public.route where id = 'fd100000-0000-4000-8000-000000000001'), 'an editor may leave a route out');
select pg_temp.act_as('fd000000-0000-4000-8000-0000000000a2');
update public.route set hide_from_search = true where id = 'fd100000-0000-4000-8000-000000000004';
reset role;
select ok(not (select hide_from_search from public.route where id = 'fd100000-0000-4000-8000-000000000004'), 'staff of another operator may not');

-- Ended timetables (server#525). Route 1 of the town, by its calendar 1;
-- the other routes keep a calendar of their own.
update public.route set hide_from_search = false where operator_id = 'fd000000-0000-4000-8000-000000000001';
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('fd400000-0000-4000-8000-000000000003', 'fd000000-0000-4000-8000-000000000001', '続く', 127, '2026-04-01', '2099-12-31');
update public.trip set service_calendar_id = 'fd400000-0000-4000-8000-000000000003' where id = 'fd500000-0000-4000-8000-000000000004';
set constraints all immediate;
create function pg_temp.today(tz text) returns date language sql as $$ select (now() at time zone tz)::date $$;
create function pg_temp.runs(p_from date, p_to date) returns void language sql as $$
  update public.service_calendar set start_date = p_from, end_date = p_to where id = 'fd400000-0000-4000-8000-000000000001'
$$;
create function pg_temp.until() returns timestamptz language sql as $$
  select shown_until from private.search_scope('fd000000-0000-4000-8000-000000000001') where trip_id = 'fd500000-0000-4000-8000-000000000001'
$$;
select pg_temp.runs(pg_temp.today('Asia/Tokyo') - 30, pg_temp.today('Asia/Tokyo'));
select is(pg_temp.scope(1), '{1,4}', 'on its last day a timetable is in search');
select is(pg_temp.until(), (pg_temp.today('Asia/Tokyo') + 2)::timestamp at time zone 'Asia/Tokyo', 'until the end of the next day there');
select pg_temp.runs(pg_temp.today('Asia/Tokyo') - 30, pg_temp.today('Asia/Tokyo') - 1);
select is(pg_temp.scope(1), '{1,4}', 'also the day after: its trips can run past midnight');
select pg_temp.runs(pg_temp.today('Asia/Tokyo') - 30, pg_temp.today('Asia/Tokyo') - 2);
select is(pg_temp.scope(1), '{4}', 'then it is gone, and only it');
select ok(exists (select 1 from private.gtfs_export_scope('fd000000-0000-4000-8000-000000000001') where route_id = 'fd100000-0000-4000-8000-000000000001'),
  'the export chooses its days itself');
insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type) values
  ('fd000000-0000-4000-8000-000000000001', 'fd400000-0000-4000-8000-000000000001', pg_temp.today('Asia/Tokyo') + 5, pg_temp.today('Asia/Tokyo') + 5, 'removed');
select is(pg_temp.scope(1), '{4}', 'a closed day later does not bring it back');
update public.calendar_exception set type = 'added' where calendar_id = 'fd400000-0000-4000-8000-000000000001';
select is(pg_temp.until(), (pg_temp.today('Asia/Tokyo') + 7)::timestamp at time zone 'Asia/Tokyo', 'an extra day after the end counts as its last day');
delete from public.calendar_exception where calendar_id = 'fd400000-0000-4000-8000-000000000001';
select pg_temp.runs(pg_temp.today('Asia/Tokyo') + 30, pg_temp.today('Asia/Tokyo') + 60);
select is(pg_temp.scope(1), '{1,4}', 'a timetable that starts later is in search already');

-- By the operator's day: these two zones are 25 hours apart, so never on the same one.
select pg_temp.runs(pg_temp.today('Pacific/Kiritimati') - 30, pg_temp.today('Pacific/Kiritimati') - 2);
update public.operator set timezone = 'Pacific/Kiritimati' where id = 'fd000000-0000-4000-8000-000000000001';
select is(pg_temp.scope(1), '{4}', 'over by the day of an operator far in the east');
update public.operator set timezone = 'Pacific/Pago_Pago' where id = 'fd000000-0000-4000-8000-000000000001';
select is(pg_temp.scope(1), '{1,4}', 'and not yet for one far in the west');
update public.operator set timezone = 'Nowhere/Town' where id = 'fd000000-0000-4000-8000-000000000001';
select lives_ok($$select pg_temp.scope(1)$$, 'an unknown time zone is no error');

-- Only the engine reads the scope.
select ok(not has_function_privilege('anon', 'private.search_scope(uuid)', 'execute'), 'anon may not run search_scope');
select ok(not has_function_privilege('authenticated', 'private.search_scope(uuid)', 'execute'), 'nor signed-in users');
select ok(not has_function_privilege('authenticated', 'private.timezone_or_default(text)', 'execute'), 'nor the time zone helper');
select ok(not has_function_privilege('authenticated', 'private.list_imported_operator()', 'execute'), 'nor the trigger function');
select ok(not has_column_privilege('anon', 'public.operator', 'listed_in_search', 'update'), 'anon may not list an operator');
select ok(not has_column_privilege('authenticated', 'public.operator', 'source', 'update'), 'nobody signed in can make an operator an imported one');
select * from finish();
rollback;
