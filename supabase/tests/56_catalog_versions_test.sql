-- Catalog versions per operator (20270121100000_catalog_versions.sql,
-- server#253): which writes raise which counter, once per operator and
-- statement; nothing for statements without rows, updates of columns riders
-- do not see, drafts and imported operators; no client access. The engine's
-- reading and the notification are checked by
-- engine/test/db/catalog-versions.test.ts (notifications arrive on commit).
--
-- Fixture
--   Demo operator (d0…01, seed) and an editor of it. Made here: two more
--   Office operators (…11, …12), each with a route, stop, shape, pattern,
--   calendar and trip; an imported operator (…01).
begin;
create extension if not exists pgtap with schema extensions;
select plan(48);

-- A counter of an operator (0 without a row).
create function pg_temp.cv(p_operator uuid, p_part text) returns bigint language sql as $$
  select coalesce((select case p_part when 'timetable' then timetable when 'places' then places else posts end
                     from public.catalog_version where operator_id = p_operator), 0)
$$;
-- All counters of all operators, to see that a statement raised nothing.
create function pg_temp.all_counters() returns text language sql as $$
  select coalesce(string_agg(operator_id || ':' || timetable || '/' || places || '/' || posts, ',' order by operator_id), '')
    from public.catalog_version
$$;

-- Counters since the last pg_temp.mark().
create temp table mark (operator_id uuid, part text, n bigint);
create function pg_temp.mark() returns void language sql as $$
  delete from mark;
  insert into mark select o.id, p, pg_temp.cv(o.id, p) from public.operator o, unnest(array['timetable', 'places', 'posts']) p;
$$;
create function pg_temp.since(p_operator uuid, p_part text) returns bigint language sql as $$
  select pg_temp.cv(p_operator, p_part) - coalesce((select n from mark where operator_id = p_operator and part = p_part), 0)
$$;

insert into auth.users (id) values ('e5600000-0000-4000-8000-0000000000e1');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e5600000-0000-4000-8000-0000000000e1', 'editor');
insert into public.operator (id, slug, name, source) values
  ('e5600000-0000-4000-8000-000000000001', 'catalog-imported', '{"en": "Imported"}', 'import'),
  ('e5600000-0000-4000-8000-000000000011', 'catalog-office-1', '{"en": "Office 1"}', 'office'),
  ('e5600000-0000-4000-8000-000000000012', 'catalog-office-2', '{"en": "Office 2"}', 'office');
insert into public.route (id, operator_id, name, slug) values
  ('e5600000-0000-4000-8000-000000000111', 'e5600000-0000-4000-8000-000000000011', '{"en": "R1"}', 'r'),
  ('e5600000-0000-4000-8000-000000000112', 'e5600000-0000-4000-8000-000000000012', '{"en": "R2"}', 'r');
insert into public.stop (id, operator_id, name, slug, location) values
  ('e5600000-0000-4000-8000-000000000211', 'e5600000-0000-4000-8000-000000000011', '{"en": "S1"}', 's', 'SRID=4326;POINT(135.19 34.69)'),
  ('e5600000-0000-4000-8000-000000000212', 'e5600000-0000-4000-8000-000000000012', '{"en": "S2"}', 's', 'SRID=4326;POINT(135.19 34.69)');
insert into public.shape (id, operator_id, geom, source) values
  ('e5600000-0000-4000-8000-000000000611', 'e5600000-0000-4000-8000-000000000011', 'SRID=4326;LINESTRING(135.19 34.69, 135.20 34.70)', 'drawn'),
  ('e5600000-0000-4000-8000-000000000612', 'e5600000-0000-4000-8000-000000000012', 'SRID=4326;LINESTRING(135.19 34.69, 135.20 34.70)', 'drawn');
insert into public.trip_pattern (id, operator_id, route_id, shape_id, name) values
  ('e5600000-0000-4000-8000-000000000311', 'e5600000-0000-4000-8000-000000000011',
   'e5600000-0000-4000-8000-000000000111', 'e5600000-0000-4000-8000-000000000611', 'P1'),
  ('e5600000-0000-4000-8000-000000000312', 'e5600000-0000-4000-8000-000000000012',
   'e5600000-0000-4000-8000-000000000112', 'e5600000-0000-4000-8000-000000000612', 'P2');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('e5600000-0000-4000-8000-000000000011', 'e5600000-0000-4000-8000-000000000311', 1, 'e5600000-0000-4000-8000-000000000211', 0, 0),
  ('e5600000-0000-4000-8000-000000000012', 'e5600000-0000-4000-8000-000000000312', 1, 'e5600000-0000-4000-8000-000000000212', 0, 0);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('e5600000-0000-4000-8000-000000000511', 'e5600000-0000-4000-8000-000000000011', 'C1', 127, '2026-01-01', '2099-12-31'),
  ('e5600000-0000-4000-8000-000000000512', 'e5600000-0000-4000-8000-000000000012', 'C2', 127, '2026-01-01', '2099-12-31');
insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time) values
  ('e5600000-0000-4000-8000-000000000011', 'e5600000-0000-4000-8000-000000000311', 'e5600000-0000-4000-8000-000000000511', 28800),
  ('e5600000-0000-4000-8000-000000000012', 'e5600000-0000-4000-8000-000000000312', 'e5600000-0000-4000-8000-000000000512', 28800);
-- Start from no rows, whatever ran before in this database.
delete from public.catalog_version;

-- =============================================================================
-- Table, access and triggers
-- =============================================================================

select has_table('public', 'catalog_version', 'catalog_version exists');
select ok((select relrowsecurity from pg_class where oid = 'public.catalog_version'::regclass), 'row-level security is on');
select is((select count(*)::integer from pg_policies where tablename = 'catalog_version'), 0, 'no policy: no client reads a row');
select ok(
  not has_table_privilege('anon', 'public.catalog_version', 'select')
  and not has_table_privilege('authenticated', 'public.catalog_version', 'select')
  and not has_table_privilege('authenticated', 'public.catalog_version', 'insert')
  and not has_table_privilege('authenticated', 'public.catalog_version', 'update'),
  'anon and authenticated have no privileges on it'
);
select is(
  (select count(*)::integer from pg_trigger t
    where t.tgname in ('catalog_version_ins', 'catalog_version_upd', 'catalog_version_del')
      and t.tgrelid::regclass::text in ('operator', 'operator_link', 'route', 'stop', 'trip_pattern', 'pattern_stop', 'trip',
                                        'service_calendar', 'calendar_exception', 'shape', 'post')),
  33,
  'eleven tables raise counters on insert, update and delete'
);
select has_trigger('public', 'catalog_version', 'notify_live_change_update', 'counter changes notify the engine');
select ok(
  not has_function_privilege('authenticated', 'private.bump_catalog_version(uuid[], text)', 'execute'),
  'clients cannot raise counters themselves'
);

-- =============================================================================
-- Places
-- =============================================================================

update public.route set name = '{"en": "Renamed"}' where operator_id = 'd0000000-0000-4000-8000-000000000001';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'places'), 1::bigint, 'a route rename raises places');
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'timetable'), 0::bigint, '… not timetable');
select is(pg_temp.cv('e5600000-0000-4000-8000-000000000011', 'places'), 0::bigint, '… nor another operator');

update public.route set updated_at = now() + interval '1 second' where operator_id = 'd0000000-0000-4000-8000-000000000001';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'places'), 1::bigint, 'touching updated_at raises nothing');

update public.route set active = not active where operator_id = 'd0000000-0000-4000-8000-000000000001';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'places'), 2::bigint, 'route active raises places');

update public.stop set location = 'SRID=4326;POINT(135.1 34.6)'
 where id = (select id from public.stop where operator_id = 'd0000000-0000-4000-8000-000000000001' order by id limit 1);
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'places'), 3::bigint, 'a stop move raises places');

update public.operator set shift_end_margin_minutes = shift_end_margin_minutes + 1, plan = plan
 where id = 'd0000000-0000-4000-8000-000000000001';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'places'), 3::bigint, 'a staff setting of the operator raises nothing');
update public.operator set default_visibility = 'invited_map' where id = 'd0000000-0000-4000-8000-000000000001';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'places'), 4::bigint, 'the default visibility raises places');

insert into public.operator_link (operator_id, label, url)
values ('d0000000-0000-4000-8000-000000000001', '{"en": "Site"}', 'https://example.test/');
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'places'), 5::bigint, 'an operator link raises places');

-- =============================================================================
-- Timetable: once per operator and statement
-- =============================================================================

create temp table before as select pg_temp.all_counters() as v;
update public.trip set start_time = start_time where false;
delete from public.pattern_stop where false;
select is(pg_temp.all_counters(), (select v from before), 'statements without rows raise nothing');

update public.trip set start_time = start_time + 60;
select is(
  (select count(*)::integer from public.catalog_version where timetable = 1),
  (select count(distinct t.operator_id)::integer from public.trip t join public.operator o on o.id = t.operator_id where o.source = 'office'),
  'one bulk update of every trip raises timetable by exactly 1 for each operator with trips'
);
select ok((select count(*) from public.catalog_version where timetable = 1) >= 2, '… of several operators');

update public.trip set vehicle_id = null, updated_at = now() + interval '1 second'
 where operator_id = 'd0000000-0000-4000-8000-000000000001' and vehicle_id is not null;
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'timetable'), 1::bigint, 'a trip''s default vehicle raises nothing');

insert into public.trip_pattern (id, operator_id, route_id, name)
select 'e5600000-0000-4000-8000-000000000301', r.operator_id, r.id, 'bulk'
  from public.route r where r.operator_id = 'd0000000-0000-4000-8000-000000000001' order by r.id limit 1;
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'timetable'), 2::bigint, 'a new pattern raises timetable');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select 'd0000000-0000-4000-8000-000000000001', 'e5600000-0000-4000-8000-000000000301', g, s.id, g * 60, g * 60
  from generate_series(1, 50) g
  cross join lateral (select id from public.stop where operator_id = 'd0000000-0000-4000-8000-000000000001' order by id limit 1) s;
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'timetable'), 3::bigint, '50 pattern stops in one statement: +1');
delete from public.trip_pattern where id = 'e5600000-0000-4000-8000-000000000301';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'timetable'), 5::bigint, 'deleting the pattern: +1 for it, +1 for its stops (cascade)');

update public.service_calendar set name = name || ' x' where operator_id = 'd0000000-0000-4000-8000-000000000001';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'timetable'), 6::bigint, 'a calendar raises timetable');
insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type)
select operator_id, id, current_date, current_date, 'removed' from public.service_calendar
 where operator_id = 'd0000000-0000-4000-8000-000000000001' order by id limit 1;
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'timetable'), 7::bigint, 'a calendar exception raises timetable');

-- =============================================================================
-- Posts: published ones only
-- =============================================================================

insert into public.post (id, operator_id, title, body)
values ('e5600000-0000-4000-8000-000000000401', 'd0000000-0000-4000-8000-000000000001', '{"en": "Draft"}', '{"en": "x"}');
update public.post set body = '{"en": "y"}' where id = 'e5600000-0000-4000-8000-000000000401';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'posts'), 0::bigint, 'writing a draft raises nothing');
update public.post set published_at = now() where id = 'e5600000-0000-4000-8000-000000000401';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'posts'), 1::bigint, 'publishing raises posts');
update public.post set send_push = not send_push where id = 'e5600000-0000-4000-8000-000000000401';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'posts'), 1::bigint, 'the push flag raises nothing');
update public.post set title = '{"en": "Published"}' where id = 'e5600000-0000-4000-8000-000000000401';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'posts'), 2::bigint, 'editing a published post raises posts');
delete from public.post where id = 'e5600000-0000-4000-8000-000000000401';
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'posts'), 3::bigint, 'deleting a published post raises posts');

-- =============================================================================
-- Imported operators, editors, deleted operators
-- =============================================================================

insert into public.route (operator_id, name, slug) values ('e5600000-0000-4000-8000-000000000001', '{"en": "Imp"}', 'imp');
select is(
  (select count(*)::integer from public.catalog_version where operator_id = 'e5600000-0000-4000-8000-000000000001'), 0,
  'an imported operator has no counters (its catalog is in the timetable files)'
);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e5600000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select lives_ok(
  $$ update public.route set short_name = 'E' where operator_id = 'd0000000-0000-4000-8000-000000000001' $$,
  'an editor''s write raises the counter (the trigger runs with its own rights)'
);
select throws_ok($$ select * from public.catalog_version $$, '42501', null, 'an editor cannot read the counters');
reset role;
select is(pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'places'), 6::bigint, '… raised once');

-- =============================================================================
-- More cases
-- =============================================================================

select pg_temp.mark();
insert into public.post (id, operator_id, title, body, published_at)
values ('e5600000-0000-4000-8000-000000000402', 'd0000000-0000-4000-8000-000000000001', '{"en": "Now"}', '{"en": "x"}', now());
select is(pg_temp.since('d0000000-0000-4000-8000-000000000001', 'posts'), 1::bigint, 'inserting a published post raises posts');
select pg_temp.mark();
update public.post set published_at = null where id = 'e5600000-0000-4000-8000-000000000402';
select is(pg_temp.since('d0000000-0000-4000-8000-000000000001', 'posts'), 1::bigint, 'making a published post a draft raises posts');

select pg_temp.mark();
update public.shape set gtfs_id = coalesce(gtfs_id, '') || 'x' where operator_id = 'e5600000-0000-4000-8000-000000000011';
select is(pg_temp.since('e5600000-0000-4000-8000-000000000011', 'timetable'), 1::bigint, 'a shape update raises timetable');

select pg_temp.mark();
update public.route set short_name = coalesce(short_name, '') || 'z'
 where operator_id in ('e5600000-0000-4000-8000-000000000011', 'e5600000-0000-4000-8000-000000000012');
select is(pg_temp.since('e5600000-0000-4000-8000-000000000011', 'places'), 1::bigint, 'one statement over two operators: +1 for the first');
select is(pg_temp.since('e5600000-0000-4000-8000-000000000012', 'places'), 1::bigint, '… +1 for the second');
select is(pg_temp.since('d0000000-0000-4000-8000-000000000001', 'places'), 0::bigint, '… nothing for a third');

-- An imported operator claimed for Office: from then on it is counted.
update public.operator set source = 'office' where id = 'e5600000-0000-4000-8000-000000000001';
-- Every part is raised once (unlogged, so older delta reads reset:
-- 20270122100000_catalog_changes.sql), places once more for the operator row.
select is(pg_temp.cv('e5600000-0000-4000-8000-000000000001', 'places'), 2::bigint, 'claiming an imported operator raises places (its first counters)');
update public.route set name = '{"en": "Claimed"}' where operator_id = 'e5600000-0000-4000-8000-000000000001';
select is(pg_temp.cv('e5600000-0000-4000-8000-000000000001', 'places'), 3::bigint, '… and its routes count from then on');

-- National holidays: calendars that skip them.
update public.service_calendar set skip_national_holidays = (operator_id = 'd0000000-0000-4000-8000-000000000001');
select pg_temp.mark();
insert into public.national_holiday (date, name) values ('2099-01-02', '{"ja": "テスト"}');
select is(pg_temp.since('d0000000-0000-4000-8000-000000000001', 'timetable'), 1::bigint, 'a new national holiday raises timetable of an operator whose calendar skips holidays');
select is(pg_temp.since('e5600000-0000-4000-8000-000000000011', 'timetable'), 0::bigint, '… not of one whose calendars do not');
update public.service_calendar set run_on_national_holidays = true where operator_id = 'e5600000-0000-4000-8000-000000000011';
select pg_temp.mark();
insert into public.national_holiday (date, name) values ('2099-01-04', '{"ja": "テスト"}');
select is(pg_temp.since('e5600000-0000-4000-8000-000000000011', 'timetable'), 1::bigint, '… but of one whose calendars run on holidays (server#484)');
delete from public.national_holiday where date = '2099-01-04';
update public.service_calendar set run_on_national_holidays = false;
select pg_temp.mark();
delete from public.national_holiday where date = '2099-01-03';
delete from public.national_holiday where date = '2099-01-02';
select is(pg_temp.since('d0000000-0000-4000-8000-000000000001', 'timetable'), 1::bigint, 'deleting it: +1; a delete without rows: nothing');

select lives_ok(
  $$ delete from public.operator where id = 'e5600000-0000-4000-8000-000000000012' $$,
  'deleting an operator with routes, stops and trips works'
);
select is(
  (select count(*)::integer from public.catalog_version where operator_id = 'e5600000-0000-4000-8000-000000000012'), 0,
  'its counters are gone with it'
);

select * from finish();
rollback;
