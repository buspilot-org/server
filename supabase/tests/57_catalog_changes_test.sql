-- Delta reads of an operator's catalog (20270122100000_catalog_changes.sql,
-- server#253): which rows the catalog_version triggers log (once per row and
-- statement, pattern stops by pattern, deletes marked, nothing where nothing
-- is counted), catalog_changes() (latest state per row, reset when the log
-- cannot tell, the cap), who may call it (hidden, unknown and imported
-- operators answer alike), the retention job and national holidays.
--
-- Fixture
--   d0…01 (seed, invite-only): access cases; an editor and a member device.
--   Made here: "office 1" (…11, a public route, a stop and a calendar): the
--   content cases, readable by anyone signed in; "office 2" (…12, a
--   route, stop, pattern, calendar and trip, so that deleting it cascades);
--   an imported operator (…01).
begin;
create extension if not exists pgtap with schema extensions;
select plan(70);

-- Counter of an operator's part.
create function pg_temp.cv(p_operator uuid, p_part text) returns bigint language sql as $$
  select coalesce((select case p_part when 'timetable' then timetable when 'places' then places else posts end
                     from public.catalog_version where operator_id = p_operator), 0)
$$;
-- Log rows of a statement version: table:row:deleted, sorted.
create function pg_temp.logged(p_operator uuid, p_part text, p_version bigint) returns text language sql as $$
  select coalesce(string_agg(table_name || ':' || coalesce(row_id::text, '-') || ':' || deleted, ',' order by table_name, row_id), '')
    from public.catalog_change where operator_id = p_operator and part = p_part and version = p_version
$$;
create function pg_temp.log_count(p_operator uuid) returns bigint language sql as $$
  select count(*) from public.catalog_change where operator_id = p_operator
$$;

insert into auth.users (id) values
  ('e5700000-0000-4000-8000-0000000000e1'),  -- editor of d0
  ('e5700000-0000-4000-8000-0000000000d1'),  -- member device of d0
  ('e5700000-0000-4000-8000-0000000000d2');  -- stranger device
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e5700000-0000-4000-8000-0000000000e1', 'editor');
insert into public.device (id) values ('e5700000-0000-4000-8000-0000000000d1'), ('e5700000-0000-4000-8000-0000000000d2');
insert into public.membership (operator_id, device_id, audience_id)
select a.operator_id, 'e5700000-0000-4000-8000-0000000000d1', a.id
  from public.audience a where a.operator_id = 'd0000000-0000-4000-8000-000000000001' order by a.id limit 1;
insert into public.operator (id, slug, name, source) values
  ('e5700000-0000-4000-8000-000000000001', 'changes-imported', '{"en": "Imported"}', 'import'),
  ('e5700000-0000-4000-8000-000000000011', 'changes-office-1', '{"en": "Office 1"}', 'office'),
  ('e5700000-0000-4000-8000-000000000012', 'changes-office-2', '{"en": "Office 2"}', 'office');
insert into public.route (id, operator_id, name, slug, visibility) values
  ('e5700000-0000-4000-8000-000000000111', 'e5700000-0000-4000-8000-000000000011', '{"en": "R1"}', 'r', 'public'),
  ('e5700000-0000-4000-8000-000000000112', 'e5700000-0000-4000-8000-000000000012', '{"en": "R2"}', 'r', 'public');
insert into public.stop (id, operator_id, name, slug, location) values
  ('e5700000-0000-4000-8000-000000000211', 'e5700000-0000-4000-8000-000000000011', '{"en": "S1"}', 's', 'SRID=4326;POINT(135.19 34.69)'),
  ('e5700000-0000-4000-8000-000000000212', 'e5700000-0000-4000-8000-000000000012', '{"en": "S2"}', 's', 'SRID=4326;POINT(135.19 34.69)');
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('e5700000-0000-4000-8000-000000000711', 'e5700000-0000-4000-8000-000000000011', 'C1', 127, '2026-01-01', '2099-12-31'),
  ('e5700000-0000-4000-8000-000000000712', 'e5700000-0000-4000-8000-000000000012', 'C2', 127, '2026-01-01', '2099-12-31');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('e5700000-0000-4000-8000-000000000312', 'e5700000-0000-4000-8000-000000000012', 'e5700000-0000-4000-8000-000000000112', 'P2');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('e5700000-0000-4000-8000-000000000012', 'e5700000-0000-4000-8000-000000000312', 1, 'e5700000-0000-4000-8000-000000000212', 0, 0);
insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time) values
  ('e5700000-0000-4000-8000-000000000012', 'e5700000-0000-4000-8000-000000000312', 'e5700000-0000-4000-8000-000000000712', 28800);
-- Start from an empty log, whatever ran before in this database.
delete from public.catalog_change;
-- And a version of each part that is not in the log (as after the migration).
select private.bump_catalog_version(array['e5700000-0000-4000-8000-000000000011'::uuid], p)
  from unnest(array['timetable', 'places', 'posts']) p;

-- =============================================================================
-- Table, access, job
-- =============================================================================

select has_table('public', 'catalog_change', 'catalog_change exists');
select ok((select relrowsecurity from pg_class where oid = 'public.catalog_change'::regclass), 'row-level security is on');
select is((select count(*)::integer from pg_policies where tablename = 'catalog_change'), 0, 'no policy: no client reads a row');
select ok(
  not has_table_privilege('anon', 'public.catalog_change', 'select')
  and not has_table_privilege('authenticated', 'public.catalog_change', 'select')
  and not has_table_privilege('authenticated', 'public.catalog_change', 'insert')
  and not has_table_privilege('authenticated', 'public.catalog_change', 'delete'),
  'anon and authenticated have no privileges on it'
);
select ok(has_function_privilege('authenticated', 'public.catalog_changes(uuid, text, bigint)', 'execute'), 'signed-in users may call catalog_changes');
select ok(not has_function_privilege('anon', 'public.catalog_changes(uuid, text, bigint)', 'execute'), '… anon may not');
select ok(
  not has_function_privilege('authenticated', 'private.log_catalog_changes(text, text, uuid[], uuid[], boolean)', 'execute')
  and not has_function_privilege('authenticated', 'private.purge_catalog_changes()', 'execute'),
  'clients cannot write or purge the log'
);
select is((select schedule from cron.job where jobname = 'buspilot-purge-catalog-changes'), '37 * * * *', 'the log is purged hourly');

-- =============================================================================
-- What is logged
-- =============================================================================

insert into public.route (id, operator_id, name, slug)
values ('e5700000-0000-4000-8000-000000000101', 'e5700000-0000-4000-8000-000000000011', '{"en": "New"}', 'changes-new');
select is(pg_temp.logged('e5700000-0000-4000-8000-000000000011', 'places', pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'places')),
  'route:e5700000-0000-4000-8000-000000000101:false', 'an insert logs the row with the new counter');

update public.route set short_name = coalesce(short_name, '') || 'x' where operator_id = 'e5700000-0000-4000-8000-000000000011';
select is(
  (select count(*)::integer from public.catalog_change
    where operator_id = 'e5700000-0000-4000-8000-000000000011' and version = pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'places')),
  (select count(*)::integer from public.route where operator_id = 'e5700000-0000-4000-8000-000000000011'),
  'an update of every route logs each once (old and new row deduplicated)');

create temp table n0 as select count(*) as n from public.catalog_change;
update public.route set updated_at = now() + interval '1 second' where operator_id = 'e5700000-0000-4000-8000-000000000011';
update public.route set short_name = short_name where operator_id = 'e5700000-0000-4000-8000-000000000011';
update public.trip set start_time = start_time where false;
select is((select count(*) from public.catalog_change), (select n from n0), 'no rows for updated_at touches, no-op updates or statements without rows');

update public.route set short_name = coalesce(short_name, '') || 'y'
 where operator_id in ('e5700000-0000-4000-8000-000000000011', 'e5700000-0000-4000-8000-000000000012');
select ok(
  pg_temp.logged('e5700000-0000-4000-8000-000000000012', 'places', pg_temp.cv('e5700000-0000-4000-8000-000000000012', 'places')) like 'route:%'
  and pg_temp.logged('e5700000-0000-4000-8000-000000000011', 'places', pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'places')) like 'route:%',
  'one statement over two operators logs each under its own version');

-- Pattern stops: by pattern.
insert into public.trip_pattern (id, operator_id, route_id, name)
values ('e5700000-0000-4000-8000-000000000301', 'e5700000-0000-4000-8000-000000000011', 'e5700000-0000-4000-8000-000000000101', 'p');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select 'e5700000-0000-4000-8000-000000000011', 'e5700000-0000-4000-8000-000000000301', g, s.id, g * 60, g * 60
  from generate_series(1, 50) g
  cross join lateral (select id from public.stop where operator_id = 'e5700000-0000-4000-8000-000000000011' order by id limit 1) s;
select is(pg_temp.logged('e5700000-0000-4000-8000-000000000011', 'timetable', pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'timetable')),
  'pattern_stop:e5700000-0000-4000-8000-000000000301:false', '50 pattern stops log one row: their pattern');
delete from public.pattern_stop where pattern_id = 'e5700000-0000-4000-8000-000000000301' and stop_sequence > 2;
select is(pg_temp.logged('e5700000-0000-4000-8000-000000000011', 'timetable', pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'timetable')),
  'pattern_stop:e5700000-0000-4000-8000-000000000301:false', '… deleting some of them too, not marked deleted (the pattern keeps others)');

insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time)
select 'e5700000-0000-4000-8000-000000000401', 'e5700000-0000-4000-8000-000000000011', 'e5700000-0000-4000-8000-000000000301', c.id, 3600
  from public.service_calendar c where c.operator_id = 'e5700000-0000-4000-8000-000000000011' order by c.id limit 1;
delete from public.trip where id = 'e5700000-0000-4000-8000-000000000401';
select is(pg_temp.logged('e5700000-0000-4000-8000-000000000011', 'timetable', pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'timetable')),
  'trip:e5700000-0000-4000-8000-000000000401:true', 'a delete is marked deleted');

-- Posts: published only.
create temp table n1 as select count(*) as n from public.catalog_change;
insert into public.post (id, operator_id, title, body)
values ('e5700000-0000-4000-8000-000000000501', 'e5700000-0000-4000-8000-000000000011', '{"en": "Draft"}', '{"en": "x"}');
update public.post set body = '{"en": "y"}' where id = 'e5700000-0000-4000-8000-000000000501';
select is((select count(*) from public.catalog_change), (select n from n1), 'a draft logs nothing');
update public.post set published_at = now() where id = 'e5700000-0000-4000-8000-000000000501';
select is(pg_temp.logged('e5700000-0000-4000-8000-000000000011', 'posts', pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'posts')),
  'post:e5700000-0000-4000-8000-000000000501:false', 'publishing logs the post');

-- Imported operators.
insert into public.route (operator_id, name, slug, visibility)
values ('e5700000-0000-4000-8000-000000000001', '{"en": "Imp"}', 'imp', 'public');
select is(pg_temp.log_count('e5700000-0000-4000-8000-000000000001'), 0::bigint, 'an imported operator logs nothing');

-- National holidays.
update public.service_calendar set skip_national_holidays = (operator_id = 'e5700000-0000-4000-8000-000000000011');
insert into public.national_holiday (date, name) values ('2099-01-02', '{"ja": "テスト"}'), ('2099-01-03', '{"ja": "テスト"}');
select is(pg_temp.logged('e5700000-0000-4000-8000-000000000011', 'timetable', pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'timetable')),
  'national_holiday:-:false', 'two new holidays log one row without a row id for an operator whose calendars skip them');
select is(
  (select count(*)::integer from public.catalog_change where table_name = 'national_holiday' and operator_id <> 'e5700000-0000-4000-8000-000000000011'), 0,
  '… none for others');

-- =============================================================================
-- catalog_changes(): content (office 1, public: anyone may see it)
-- =============================================================================

create temp table v as
select pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'timetable') as t,
       pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'places') as p;

select is(
  public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', (select t from v)),
  jsonb_build_object('version', (select t from v), 'reset', false, 'holidays', false, 'changed', '{}'::jsonb, 'deleted', '{}'::jsonb),
  'since the current version: nothing changed');

insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time)
select x.id::uuid, 'e5700000-0000-4000-8000-000000000011', 'e5700000-0000-4000-8000-000000000301', c.id, 7200
  from (values ('e5700000-0000-4000-8000-000000000411'), ('e5700000-0000-4000-8000-000000000412')) x(id),
       lateral (select id from public.service_calendar where operator_id = 'e5700000-0000-4000-8000-000000000011' order by id limit 1) c;
update public.trip set start_time = 7260 where id = 'e5700000-0000-4000-8000-000000000411';
delete from public.trip where id = 'e5700000-0000-4000-8000-000000000412';
update public.pattern_stop set arrival_offset = arrival_offset where false;
update public.pattern_stop set departure_offset = departure_offset + 1
 where pattern_id = 'e5700000-0000-4000-8000-000000000301' and stop_sequence = 2;

select is(
  public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', (select t from v)),
  jsonb_build_object(
    'version', (select t from v) + 4, 'reset', false, 'holidays', false,
    'changed', jsonb_build_object('trip', jsonb_build_array('e5700000-0000-4000-8000-000000000411'),
                                  'pattern_stop', jsonb_build_array('e5700000-0000-4000-8000-000000000301')),
    'deleted', jsonb_build_object('trip', jsonb_build_array('e5700000-0000-4000-8000-000000000412'))),
  'the latest state per row: inserted then changed, inserted then deleted, a pattern''s stops');
select is(
  public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', (select t from v) + 3) -> 'changed',
  jsonb_build_object('pattern_stop', jsonb_build_array('e5700000-0000-4000-8000-000000000301')),
  'since a later version: only what changed after it');
select is(
  public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', (select t from v) - 1) -> 'holidays',
  'true'::jsonb, 'a holiday change in the range sets holidays');
select is(
  public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'places', (select p from v)) -> 'changed',
  '{}'::jsonb, 'parts are separate: no timetable rows under places');

-- Reset cases.
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', null),
  jsonb_build_object('version', (select t from v) + 4, 'reset', true), 'since null: reset with the version (before a full load)');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', -1) -> 'reset', 'true'::jsonb, 'since negative: reset');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', (select t from v) + 5) -> 'reset', 'true'::jsonb,
  'since ahead of the counter: reset');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', 0) -> 'reset', 'true'::jsonb,
  'since a version older than the log (before the migration, raised by the versions migration only): reset');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'posts', 0) -> 'reset', 'true'::jsonb, '… the same per part');

-- A counter raised by hand (bulk migration with the triggers disabled) logs nothing: a gap.
create temp table v2 as select pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'places') as p;
select private.bump_catalog_version(array['e5700000-0000-4000-8000-000000000011'::uuid], 'places');
update public.route set short_name = short_name || 'g' where id = 'e5700000-0000-4000-8000-000000000101';
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'places', (select p from v2)) -> 'reset', 'true'::jsonb,
  'a version raised by hand in the range: reset');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'places', (select p from v2) + 1) -> 'changed',
  jsonb_build_object('route', jsonb_build_array('e5700000-0000-4000-8000-000000000101')), '… after it: the delta again');

-- Cap: more than 2,000 distinct rows.
create temp table v3 as select pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'timetable') as t;
insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time)
select 'e5700000-0000-4000-8000-000000000011', 'e5700000-0000-4000-8000-000000000301', c.id, g
  from generate_series(1, 2000) g,
       lateral (select id from public.service_calendar where operator_id = 'e5700000-0000-4000-8000-000000000011' order by id limit 1) c;
select is(jsonb_array_length(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', (select t from v3)) -> 'changed' -> 'trip'),
  2000, '2,000 rows: listed');
update public.trip set start_time = start_time + 1 where id = 'e5700000-0000-4000-8000-000000000411';
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', (select t from v3)),
  jsonb_build_object('version', (select t from v3) + 2, 'reset', true), '2,001: reset');

-- Cap: more than 20,000 log rows (1,000 trips saved 21 times).
create temp table k as
select id from public.trip where pattern_id = 'e5700000-0000-4000-8000-000000000301' and start_time between 1 and 1000;
create temp table v4 as select pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'timetable') as t;
do $$ begin for i in 1..21 loop
  update public.trip set start_time = start_time + 1 where id in (select id from k);
end loop; end $$;
select is(jsonb_array_length(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', (select t from v4) + 1) -> 'changed' -> 'trip'),
  1000, '20,000 log rows (1,000 rows saved 20 times): listed');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', (select t from v4)),
  jsonb_build_object('version', (select t from v4) + 21, 'reset', true), '20,001 or more log rows: reset, though only 1,000 rows');

-- Retention.
update public.catalog_change set changed_at = now() - interval '8 days'
 where operator_id = 'e5700000-0000-4000-8000-000000000011' and part = 'places' and version <= (select p from v2) + 1;
select private.purge_catalog_changes();
select is(
  (select count(*)::integer from public.catalog_change where changed_at < now() - interval '7 days'), 0, 'the job deletes rows older than 7 days');
select ok(pg_temp.log_count('e5700000-0000-4000-8000-000000000011') > 0, '… and keeps newer ones');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'places', (select p from v2) + 1) -> 'changed',
  jsonb_build_object('route', jsonb_build_array('e5700000-0000-4000-8000-000000000101')), 'since a kept version: the delta');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'places', (select p from v2)) -> 'reset', 'true'::jsonb,
  'since a pruned version: reset');

-- =============================================================================
-- Latest state per row
-- =============================================================================

create temp table v5 as select pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'places') as p;
insert into public.operator_link (id, operator_id, label, url)
values ('e5700000-0000-4000-8000-000000000601', 'e5700000-0000-4000-8000-000000000011', '{"en": "A"}', 'https://example.test/a');
delete from public.operator_link where id = 'e5700000-0000-4000-8000-000000000601';
insert into public.operator_link (id, operator_id, label, url)
values ('e5700000-0000-4000-8000-000000000601', 'e5700000-0000-4000-8000-000000000011', '{"en": "A"}', 'https://example.test/a');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'places', (select p from v5)) - 'version',
  jsonb_build_object('reset', false, 'holidays', false,
    'changed', jsonb_build_object('operator_link', jsonb_build_array('e5700000-0000-4000-8000-000000000601')), 'deleted', '{}'::jsonb),
  'deleted and inserted again: changed');
create temp table v6 as select pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'places') as p;
update public.operator_link set url = 'https://example.test/b' where id = 'e5700000-0000-4000-8000-000000000601';
delete from public.operator_link where id = 'e5700000-0000-4000-8000-000000000601';
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'places', (select p from v6)) - 'version',
  jsonb_build_object('reset', false, 'holidays', false,
    'changed', '{}'::jsonb, 'deleted', jsonb_build_object('operator_link', jsonb_build_array('e5700000-0000-4000-8000-000000000601'))),
  'changed and then deleted: deleted');

-- A pattern deleted: the pattern deleted, its stops (by cascade) changed.
insert into public.trip_pattern (id, operator_id, route_id, name)
values ('e5700000-0000-4000-8000-000000000302', 'e5700000-0000-4000-8000-000000000011', 'e5700000-0000-4000-8000-000000000101', 'q');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select 'e5700000-0000-4000-8000-000000000011', 'e5700000-0000-4000-8000-000000000302', g, s.id, g * 60, g * 60
  from generate_series(1, 2) g
  cross join lateral (select id from public.stop where operator_id = 'e5700000-0000-4000-8000-000000000011' order by id limit 1) s;
create temp table v7 as select pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'timetable') as t;
delete from public.trip_pattern where id = 'e5700000-0000-4000-8000-000000000302';
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'timetable', (select t from v7)) - 'version',
  jsonb_build_object('reset', false, 'holidays', false,
    'changed', jsonb_build_object('pattern_stop', jsonb_build_array('e5700000-0000-4000-8000-000000000302')),
    'deleted', jsonb_build_object('trip_pattern', jsonb_build_array('e5700000-0000-4000-8000-000000000302'))),
  'a pattern deleted: deleted.trip_pattern and changed.pattern_stop with its id');

-- A post moved to another operator: changed for both; then made a draft: changed.
create temp table v8 as
select pg_temp.cv('e5700000-0000-4000-8000-000000000011', 'posts') as p1, pg_temp.cv('e5700000-0000-4000-8000-000000000012', 'posts') as p2;
update public.post set operator_id = 'e5700000-0000-4000-8000-000000000012' where id = 'e5700000-0000-4000-8000-000000000501';
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'posts', (select p1 from v8)) -> 'changed',
  jsonb_build_object('post', jsonb_build_array('e5700000-0000-4000-8000-000000000501')), 'a row moved between operators: changed for the old one');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000012', 'posts', (select p2 from v8)) -> 'changed',
  jsonb_build_object('post', jsonb_build_array('e5700000-0000-4000-8000-000000000501')), '… and for the new one');
create temp table v9 as select pg_temp.cv('e5700000-0000-4000-8000-000000000012', 'posts') as p;
update public.post set published_at = null where id = 'e5700000-0000-4000-8000-000000000501';
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000012', 'posts', (select p from v9)) -> 'changed',
  jsonb_build_object('post', jsonb_build_array('e5700000-0000-4000-8000-000000000501')), 'a post made a draft: changed (riders no longer get it)');

-- =============================================================================
-- Who may call it
-- =============================================================================

select throws_ok($$ select public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'routes', 0) $$, '22023', null,
  'an unknown part is refused');

-- d0 is invite-only: a version and a log row to read.
update public.route set short_name = coalesce(short_name, '') || 'z' where operator_id = 'd0000000-0000-4000-8000-000000000001';
create temp table v0 as select pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'places') as p;
grant select on v0, v to authenticated;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e5700000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is(public.catalog_changes('d0000000-0000-4000-8000-000000000001', 'places', (select p from v0) - 1) -> 'reset', 'false'::jsonb,
  'staff read their operator''s changes');
select throws_ok($$ select * from public.catalog_change $$, '42501', null, '… but not the log itself');

select set_config('request.jwt.claims', '{"sub": "e5700000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select ok(public.catalog_changes('d0000000-0000-4000-8000-000000000001', 'places', (select p from v0) - 1) -> 'changed' ? 'route',
  'a member device reads its operator''s changes');

select set_config('request.jwt.claims', '{"sub": "e5700000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select is(public.catalog_changes('d0000000-0000-4000-8000-000000000001', 'places', (select p from v0) - 1), null::jsonb,
  'a stranger gets null for an invite-only operator');
select is(public.catalog_changes('d0000000-0000-4000-8000-000000000001', 'places', null), null::jsonb, '… also its version');
select is(public.catalog_changes('e5700000-0000-4000-8000-0000000000ff', 'places', 0), null::jsonb, '… the same as an unknown operator');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000001', 'places', 0), null::jsonb, '… and an imported one');
select is(public.catalog_changes(null, 'places', 0), null::jsonb, '… and no operator');
select ok(public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'places', null) is not null,
  'anyone signed in reads an operator with a public route');

select set_config('request.jwt.claims', '{"role": "anon"}', true);
set local role anon;
select throws_ok($$ select public.catalog_changes('e5700000-0000-4000-8000-000000000011', 'places', 0) $$, '42501', null,
  'anon cannot call it');
reset role;

-- A member whose membership is revoked loses it.
update public.membership set revoked_at = now() where device_id = 'e5700000-0000-4000-8000-0000000000d1';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e5700000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(public.catalog_changes('d0000000-0000-4000-8000-000000000001', 'places', (select p from v0) - 1), null::jsonb,
  'a revoked member gets null');
reset role;

-- An editor's write is logged (the trigger runs with its own rights).
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e5700000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select lives_ok($$ update public.route set short_name = 'E' where operator_id = 'd0000000-0000-4000-8000-000000000001' $$,
  'an editor''s write works');
reset role;
select ok(pg_temp.logged('d0000000-0000-4000-8000-000000000001', 'places', pg_temp.cv('d0000000-0000-4000-8000-000000000001', 'places')) like 'route:%',
  '… and is logged');

-- =============================================================================
-- Deleted operators, claimed operators
-- =============================================================================

select ok(pg_temp.log_count('e5700000-0000-4000-8000-000000000012') > 0, 'office 2 has log rows');
delete from public.operator where id = 'e5700000-0000-4000-8000-000000000012';
select is(pg_temp.log_count('e5700000-0000-4000-8000-000000000012'), 0::bigint, 'deleting an operator deletes its log');

-- Claiming an imported operator: its earlier writes were not logged, so
-- every part is raised once without a log row first; older versions reset.
update public.operator set source = 'office' where id = 'e5700000-0000-4000-8000-000000000001';
select is(
  (select timetable || '/' || places || '/' || posts from public.catalog_version where operator_id = 'e5700000-0000-4000-8000-000000000001'),
  '1/2/1', 'claiming an imported operator raises every part once, places once more for the operator row');
select is(pg_temp.logged('e5700000-0000-4000-8000-000000000001', 'places', 2), 'operator:e5700000-0000-4000-8000-000000000001:false',
  '… which is logged');
select is(pg_temp.log_count('e5700000-0000-4000-8000-000000000001'), 1::bigint, '… and nothing else');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000001', 'places', 0), jsonb_build_object('version', 2, 'reset', true),
  'since 0 (its route was added while imported): reset');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000001', 'timetable', 0) -> 'reset', 'true'::jsonb, '… in every part');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000001', 'places', 1) -> 'changed',
  jsonb_build_object('operator', jsonb_build_array('e5700000-0000-4000-8000-000000000001')), 'since the claim: the delta');

-- Office, imported for a while, Office again.
update public.operator set source = 'import' where id = 'e5700000-0000-4000-8000-000000000001';
update public.route set short_name = 'imported' where operator_id = 'e5700000-0000-4000-8000-000000000001';
update public.operator set source = 'office' where id = 'e5700000-0000-4000-8000-000000000001';
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000001', 'places', 2) -> 'reset', 'true'::jsonb,
  'a version from an earlier Office spell: reset');

-- An operator created in Office: its whole history is logged, 0 is a normal version.
insert into public.operator (id, slug, name) values ('e5700000-0000-4000-8000-000000000002', 'changes-office', '{"en": "Office"}');
insert into public.route (id, operator_id, name, slug, visibility)
values ('e5700000-0000-4000-8000-000000000102', 'e5700000-0000-4000-8000-000000000002', '{"en": "O"}', 'o', 'public');
select is(public.catalog_changes('e5700000-0000-4000-8000-000000000002', 'places', 0),
  jsonb_build_object('version', 2, 'reset', false, 'holidays', false,
    'changed', jsonb_build_object('operator', jsonb_build_array('e5700000-0000-4000-8000-000000000002'),
                                  'route', jsonb_build_array('e5700000-0000-4000-8000-000000000102')),
    'deleted', '{}'::jsonb),
  'a new Office operator: a delta from 0');

select * from finish();
rollback;
