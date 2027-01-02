-- Timetable drafts: form, checks, preview, apply, take back
-- (20270322100000_timetable_drafts.sql, server#486).
--
-- The main check is pg_temp.service(): which trips run on which day, by the
-- scheduler's own rule. Before the first day it must stay as it was, from the
-- first day on it must be the draft, and on other routes nothing may change.
begin;
create extension if not exists pgtap with schema extensions;
select plan(113);

insert into auth.users (id, email, is_anonymous) values
  ('ed486000-0000-4000-8000-0000000000e1', 'editor-draft@example.test', false),
  ('ed486000-0000-4000-8000-0000000000d1', 'driver-draft@example.test', false),
  ('ed486000-0000-4000-8000-0000000000e2', 'editor2-draft@example.test', false),
  ('ed486000-0000-4000-8000-0000000000a1', 'support-draft@example.test', false);
insert into public.operator (id, slug, name, default_visibility) values
  ('d4860000-0000-4000-8000-000000000001', 'timetable-drafts', '{"ja": "O"}', 'public'),
  ('d4860000-0000-4000-8000-000000000002', 'timetable-drafts-2', '{"ja": "O2"}', 'public');
insert into public.staff_role (operator_id, user_id, role) values
  ('d4860000-0000-4000-8000-000000000001', 'ed486000-0000-4000-8000-0000000000e1', 'editor'),
  ('d4860000-0000-4000-8000-000000000001', 'ed486000-0000-4000-8000-0000000000d1', 'driver'),
  ('d4860000-0000-4000-8000-000000000002', 'ed486000-0000-4000-8000-0000000000e2', 'editor');
insert into private.support_agent (user_id) values ('ed486000-0000-4000-8000-0000000000a1');
insert into public.support_access (operator_id, granted_by, valid_until) values
  ('d4860000-0000-4000-8000-000000000001', 'ed486000-0000-4000-8000-0000000000e1', now() + interval '1 day');
-- The list of holidays never ends before these tests' dates.
insert into public.national_holiday (date, name) values ('2099-01-01', '{"ja": "元日"}') on conflict do nothing;

create function pg_temp.act_as(p_user text) returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims', json_build_object('sub', 'ed486000-0000-4000-8000-0000000000' || p_user, 'role', 'authenticated')::text, true)
$$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Tokyo')::date $$;
create function pg_temp.op() returns uuid language sql immutable as $$ select 'd4860000-0000-4000-8000-000000000001'::uuid $$;
-- One row per day and running trip: route, stops by name and clock times.
create function pg_temp.service(p_from integer, p_to integer) returns table (day integer, route text, what text)
language sql stable as $$
  select g, r.name ->> 'ja',
         (select string_agg((s.name ->> 'ja') || ' ' || (t.start_time + ps.arrival_offset) || '-' || (t.start_time + ps.departure_offset), ', ' order by ps.stop_sequence)
            from public.pattern_stop ps join public.stop s on s.id = ps.stop_id where ps.pattern_id = p.id)
    from generate_series(p_from, p_to) g
   cross join public.trip t
    join public.service_calendar c on c.id = t.service_calendar_id
    join public.trip_pattern p on p.id = t.pattern_id
    join public.route r on r.id = p.route_id
   where t.operator_id = pg_temp.op() and r.active and p.archived_at is null
     and private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, c.run_on_national_holidays, pg_temp.today() + g)
$$;
create function pg_temp.keep(p_name text, p_sql text) returns void language plpgsql as $$
begin
  execute format('create temp table %I as %s', p_name, p_sql);
end $$;
-- A document. Trips as 'route|days|key time, key time, …'.
create function pg_temp.doc(p_stops jsonb, p_routes jsonb, p_days jsonb, variadic p_trips text[]) returns jsonb language sql as $$
  select jsonb_build_object('version', 1, 'stops', p_stops, 'routes', p_routes, 'days', p_days, 'trips', (
    select coalesce(jsonb_agg(jsonb_build_object('route', split_part(t, '|', 1), 'days', split_part(t, '|', 2), 'stops', (
             select jsonb_agg(to_jsonb(string_to_array(btrim(s), ' ')) order by n)
               from unnest(string_to_array(split_part(t, '|', 3), ',')) with ordinality x (s, n))) order by o), '[]')
      from unnest(p_trips) with ordinality y (t, o)))
$$;
create function pg_temp.draft(p_id integer, p_from integer, p_until integer, p_content jsonb) returns void language sql as $$
  insert into public.timetable_draft (id, operator_id, valid_from, valid_until, content, source)
  values (('d486d000-0000-4000-8000-' || lpad(p_id::text, 12, '0'))::uuid, pg_temp.op(), pg_temp.today() + p_from, pg_temp.today() + p_until, p_content, 'template')
$$;
create function pg_temp.id(p_id integer) returns uuid language sql immutable as $$ select ('d486d000-0000-4000-8000-' || lpad(p_id::text, 12, '0'))::uuid $$;
create function pg_temp.apply(p_id integer) returns jsonb language sql volatile as $$
  select public.apply_timetable_draft(pg_temp.id(p_id), public.preview_timetable_draft(pg_temp.id(p_id)) ->> 'fingerprint')
$$;
-- Codes of a level in the preview, each once.
create function pg_temp.codes(p_id integer, p_level text) returns text language sql volatile as $$
  select string_agg(distinct c ->> 'code', ' ' order by c ->> 'code')
    from jsonb_array_elements(public.preview_timetable_draft(pg_temp.id(p_id)) -> 'checks') c where c ->> 'level' = p_level
$$;

-- Reading times and days --------------------------------------------------------
select is(array(select private.timetable_time(t) from unnest(array['8:30', '08:30:15', '８：３０', '24:10', '47:59', '48:00', '8:60', '8.30', 'レ', '']) t),
  array[30600, 30615, 30600, 87000, 172740, null, null, null, null, null], 'clock times, also in full width and after midnight');
select is(private.timetable_name_key('{"ja": "市役所 （ヶ丘）ＡＢ"}'), private.timetable_name_key('{"ja": "市役所(ケ丘)ab"}'), 'names compare without width, case and spaces');
select results_eq(
  $$ select trip, seq, arrival, departure from private.timetable_stop_times(
       '{"trips": [{"stops": [["a", "23:50"], ["b", "23:58", "0:02"], ["c", "0:10"], ["d", "1:00"]]},
                   {"stops": [["a", "23:50"], ["b", "24:10"], ["c", "24:20"]]}, {"stops": [["a", "9:00"], ["b", "8:00"]]}]}') $$,
  $$ values (0, 1, 85800, 85800), (0, 2, 86280, 86520), (0, 3, 87000, 87000), (0, 4, 90000, 90000),
            (1, 1, 85800, 85800), (1, 2, 87000, 87000), (1, 3, 87600, 87600), (2, 1, 32400, 32400), (2, 2, 28800, 28800) $$,
  'after midnight counts on, by day the times stay as they are');
select results_eq(
  $$ select trip, seq, arrival, departure from private.timetable_stop_times(
       '{"trips": [{"stops": [["a", "23:50"], ["b", "0:10"], ["c", "24:20"], ["d", "0:30"]]}, {"stops": [["a", "23:50"], ["b", "24:05", "0:07"], ["c", "24:20"]]},
                   {"stops": [["a", "24:10"], ["b", "0:20"], ["c", "24:30"]]}, {"stops": [["a", "17:00"], ["b", "24:10"], ["c", "0:20"]]}]}') $$,
  $$ values (0, 1, 85800, 85800), (0, 2, 87000, 87000), (0, 3, 87600, 87600), (0, 4, 88200, 88200), (1, 1, 85800, 85800), (1, 2, 86700, 86820), (1, 3, 87600, 87600),
            (2, 1, 87000, 87000), (2, 2, 87600, 87600), (2, 3, 88200, 88200), (3, 1, 61200, 61200), (3, 2, 87000, 87000), (3, 3, 87600, 87600) $$,
  'a trip may mix 0:10 and 24:10');
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays, run_on_national_holidays)
select ('d486c000-0000-4000-8000-00000000000' || n)::uuid, 'd4860000-0000-4000-8000-000000000002', 'k', w, '2026-01-01', '2027-12-31', h = 'skip', h = 'also'
  from (values (1, 31, 'skip'), (2, 96, 'also'), (3, 127, 'weekday'), (4, 0, 'also')) v (n, w, h);
insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type)
select 'd4860000-0000-4000-8000-000000000002', c.id, e.f::date, e.t::date, e.y::public.calendar_exception_type
  from public.service_calendar c cross join (values ('2027-01-01', '2027-01-05', 'added'), ('2027-01-03', '2027-02-11', 'removed')) e (f, t, y)
 where c.operator_id = 'd4860000-0000-4000-8000-000000000002';
select is((
  select count(*) from public.service_calendar c cross join generate_series('2026-01-01'::timestamp, '2027-12-31', '1 day') g
   where c.operator_id = 'd4860000-0000-4000-8000-000000000002'
     and private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, c.run_on_national_holidays, g::date)
         is distinct from private.timetable_day_runs(jsonb_build_object('weekdays', c.weekdays,
           'holidays', case when c.skip_national_holidays then 'skip' when c.run_on_national_holidays then 'also' else 'weekday' end,
           'extra', '[{"from": "2027-01-01", "to": "2027-01-05"}]'::jsonb, 'closed', '[{"from": "2027-01-03", "to": "2027-02-11"}]'::jsonb), g::date)),
  0::bigint, 'a kind of day runs on the same dates as the calendar made from it');

-- Rights ------------------------------------------------------------------------
select ok(not has_function_privilege('anon', f, 'execute'), 'anon may not run ' || f)
  from unnest(array['public.preview_timetable_draft(uuid)', 'public.apply_timetable_draft(uuid, text)',
                    'public.take_back_timetable_draft(uuid)', 'public.discard_timetable_draft(uuid)']) f;
select is((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace cross join unnest(array['anon', 'authenticated']) r
            where n.nspname = 'private' and (p.proname like '%timetable_%' or p.proname = 'lock_timetable')
              and p.proname not in ('replace_listed_timetable') and p.prosrc ~ 'timetable' and has_function_privilege(r, p.oid, 'execute')
              and p.proname ~ 'draft|plan|checks|content|undo|applied|lock_'), 0::bigint, 'the parts are not callable');
select ok(not has_table_privilege('anon', 'public.timetable_draft', 'select'), 'anon reads no draft');
select ok(not has_column_privilege('authenticated', 'public.timetable_draft', c, 'update'), 'no direct write of ' || c)
  from unnest(array['status', 'changes', 'route_ids', 'operator_id']) c;

-- A first timetable -------------------------------------------------------------
-- 本線: three trips, two with the same running times. 夜: past midnight.
select pg_temp.act_as('e1');
select pg_temp.draft(1, 0, 60, pg_temp.doc(
  '[{"key": "a", "name": {"ja": "駅", "en": "Station"}, "lat": 35.0, "lng": 135.70}, {"key": "b", "name": {"ja": "学校"}, "lat": 35.0, "lng": 135.71},
    {"key": "c", "name": {"ja": "病院"}, "lat": 35.0, "lng": 135.72}, {"key": "z", "name": {"ja": "使わない"}}]',
  '[{"key": "r", "name": {"ja": "本線"}}, {"key": "n", "name": {"ja": "夜"}}]',
  jsonb_build_array(
    '{"key": "all", "name": "毎日", "weekdays": 127, "holidays": "weekday"}'::jsonb,
    jsonb_build_object('key', 'wk', 'name', '毎日', 'weekdays', 127, 'holidays', 'weekday',
      'closed', jsonb_build_array(jsonb_build_object('from', pg_temp.today() + 20, 'to', pg_temp.today() + 25, 'reason', '休校')))),
  'r|wk|a 8:00, b 8:10 8:12, c 8:20', 'r|wk|a 9:00, b 9:10 9:12, c 9:20', 'r|all|a 10:00, c 10:15', 'n|all|a 23:50, b 0:10'));
select is(pg_temp.codes(1, 'must_fix'), null, 'nothing to fix');
select is(pg_temp.codes(1, 'question'), null, 'nothing to ask');
select is(pg_temp.codes(1, 'hint'), 'stop_without_english stop_without_reading', 'hints; a stop no trip uses is not looked at');
select is((select count(*) from public.trip where operator_id = pg_temp.op()), 0::bigint, 'a preview writes nothing');
select throws_ok($$ select public.apply_timetable_draft(pg_temp.id(1), 'x') $$, '40001', null, 'apply needs the fingerprint of the preview');
select is(pg_temp.apply(1) - 'id', '{"new": 4, "unchanged": 0, "ending": 0, "taken_back": []}', 'applied');
select throws_ok($$ select public.preview_timetable_draft(pg_temp.id(1)) $$, '55000', null, 'an applied draft is closed');
select throws_ok($$ select public.apply_timetable_draft(pg_temp.id(1), 'x') $$, '55000', null, 'and is not applied twice');
update public.timetable_draft set name = 'x' where id = pg_temp.id(1);
select is((select name from public.timetable_draft where id = pg_temp.id(1)), null, 'an applied draft can''t be edited');
reset role;
select is((select count(*) from public.stop where operator_id = pg_temp.op()), 3::bigint, 'only stops in use are made');
select is((select count(*) from public.trip_pattern where operator_id = pg_temp.op()), 3::bigint, 'trips with the same running times share a pattern');
select results_eq($$ select day, route, what from pg_temp.service(20, 20) order by 2, 3 $$,
  $$ values (20, '夜', '駅 85800-85800, 学校 87000-87000'), (20, '本線', '駅 36000-36000, 病院 36900-36900') $$, 'closed days are kept');
select is((select count(*) from pg_temp.service(-3, 70)), (4 * 61 - 2 * 6)::bigint, 'and it runs from the first to the last day only');
select is((select count(*) from public.trip_instance where operator_id = pg_temp.op()), 8::bigint, 'today''s and tomorrow''s runs are there at once');
select is((select array_length(route_ids, 1) from public.timetable_draft where id = pg_temp.id(1)), 2, 'its new routes belong to it');

-- Lines for the trunk's patterns, as from a drive.
insert into public.shape (id, operator_id, geom, source) values
  ('d4867000-0000-4000-8000-000000000001', pg_temp.op(), 'SRID=4326;LINESTRING(135.70 35.0, 135.72 35.0)', 'drawn');
update public.trip_pattern p set shape_id = 'd4867000-0000-4000-8000-000000000001'
 where p.operator_id = pg_temp.op() and (select count(*) from public.pattern_stop ps where ps.pattern_id = p.id) = 3;
update public.pattern_stop ps set dist_along_shape = (ps.stop_sequence - 1) * 900
 where ps.pattern_id in (select id from public.trip_pattern where shape_id is not null and operator_id = pg_temp.op());
-- The driver's plan of a trip, and a trip of another route on a shared calendar.
create temp table base as
select t.id, t.pattern_id, t.service_calendar_id, t.start_time, p.route_id, r.name ->> 'ja' as route
  from public.trip t join public.trip_pattern p on p.id = t.pattern_id join public.route r on r.id = p.route_id where t.operator_id = pg_temp.op();
create temp table ids as select max(route_id::text) filter (where route = '本線') as main, max(route_id::text) filter (where route = '夜') as night from base;
grant select on base, ids to authenticated;
select is((select count(distinct service_calendar_id) from base), 2::bigint, 'trunk and night share the calendar of every day');

-- A route that runs -------------------------------------------------------------
create function pg_temp.next_doc() returns jsonb language sql as $$
  -- 8:00 stays, 9:00 becomes 9:05 with the same running times, 10:00 goes,
  -- 11:00 has new running times on the trunk's stops, 12:00 a new stop.
  select pg_temp.doc(
    '[{"key": "a", "name": {"ja": "駅"}}, {"key": "b", "name": {"ja": " 学 校"}}, {"key": "c", "name": {"ja": "病院"}},
      {"key": "d", "name": {"ja": "図書館", "en": "Library", "ja-Hrkt": "としょかん"}, "lat": 35.01, "lng": 135.72}]',
    jsonb_build_array(jsonb_build_object('key', 'r', 'name', '{"ja": "本線"}'::jsonb, 'route_id', (select main from ids))),
    jsonb_build_array(jsonb_build_object('key', 'wk', 'name', '毎日', 'weekdays', 127, 'holidays', 'weekday',
      'closed', jsonb_build_array(jsonb_build_object('from', pg_temp.today() + 20, 'to', pg_temp.today() + 25),
                                  jsonb_build_object('from', pg_temp.today() + 80, 'to', pg_temp.today() + 200)))),
    'r|wk|a 8:00, b 8:10 8:12, c 8:20', 'r|wk|a 9:05, b 9:15 9:17, c 9:25', 'r|wk|a 11:00, b 11:12, c 11:30', 'r|wk|a 12:00, d 12:20')
$$;
select is(private.timetable_changeover_ready(), true, 'a route that already runs may get a new timetable (server#523)');
-- Switched off again: refused.
create or replace function private.timetable_changeover_ready() returns boolean language sql immutable set search_path = '' as $$ select false $$;
select pg_temp.act_as('e1');
select pg_temp.draft(2, 5, 90, pg_temp.next_doc());
select is(pg_temp.codes(2, 'must_fix'), 'running_route_not_yet', 'switched off, a route that runs is refused');
select throws_ok($$ select public.apply_timetable_draft(pg_temp.id(2), 'x') $$, '23514', null, 'and is not applied');
reset role;
create or replace function private.timetable_changeover_ready() returns boolean language sql immutable set search_path = '' as $$ select true $$;

select pg_temp.keep('before2', 'select * from pg_temp.service(0, 120)');
select pg_temp.keep('calendars2', 'select id, private.timetable_calendar(id) as c from public.service_calendar where operator_id = pg_temp.op()');
select pg_temp.keep('trips2', 'select id, pattern_id, start_time from public.trip where operator_id = pg_temp.op()');
select pg_temp.keep('patterns2', 'select ps.* from public.pattern_stop ps where operator_id = pg_temp.op()');
grant select on before2, calendars2, trips2, patterns2 to authenticated;
select pg_temp.act_as('e1');
update public.timetable_draft set valid_from = pg_temp.today() + 1 where id = pg_temp.id(2);
select is((select c ->> 'earliest' from jsonb_array_elements(public.preview_timetable_draft(pg_temp.id(2)) -> 'checks') c where c ->> 'code' = 'date_too_early'),
  (pg_temp.today() + 2)::text, 'the day after tomorrow at the earliest');
update public.timetable_draft set valid_from = pg_temp.today() + 5 where id = pg_temp.id(2);
create temp table preview2 as select public.preview_timetable_draft(pg_temp.id(2)) as p;
select is((select (p -> 'routes' -> 0) - 'route_id' from preview2), '{"key": "r", "new": 3, "unchanged": 1, "ending": 2}', 'the preview counts');
select is((select p -> 'trips' -> 0 ->> 'trip_id' from preview2), (select id::text from base where start_time = 28800), 'and names the trip that stays');
select is((select p ->> 'new_stops' from preview2), '["d"]', 'one new stop, the others by name');
select is((select count(*) from jsonb_object_keys((select p -> 'stops' from preview2))), 3::bigint, 'three known ones');
select is(public.apply_timetable_draft(pg_temp.id(2), (select p ->> 'fingerprint' from preview2)) - 'id', '{"new": 3, "unchanged": 1, "ending": 2, "taken_back": []}', 'applied');
reset role;
select is_empty($$ (select * from pg_temp.service(0, 4) except all select * from before2 where day <= 4)
                   union all (select * from before2 where day <= 4 except all select * from pg_temp.service(0, 4)) $$, 'until the day before, every day is as it was');
select is_empty($$ (select * from pg_temp.service(5, 120) where route = '夜' except all select * from before2 where day >= 5 and route = '夜')
                   union all (select * from before2 where day >= 5 and route = '夜' except all select * from pg_temp.service(5, 120) where route = '夜') $$,
  'the other route is untouched, though it shares a calendar');
select results_eq($$ select what, min(day), max(day), count(*) from pg_temp.service(5, 120) where route = '本線' group by 1 order by 1 $$,
  $$ values ('駅 28800-28800, 学校 29400-29520, 病院 30000-30000', 5, 79, 69::bigint), ('駅 32700-32700, 学校 33300-33420, 病院 33900-33900', 5, 79, 69::bigint),
            ('駅 39600-39600, 学校 40320-40320, 病院 41400-41400', 5, 79, 69::bigint), ('駅 43200-43200, 図書館 44400-44400', 5, 79, 69::bigint) $$,
  'from the first day on it is the draft, to its last day and without its closed days');
select is_empty($$ select id, pattern_id, start_time from trips2 except select id, pattern_id, start_time from public.trip $$, 'no trip is deleted or moved to another pattern');
select is_empty($$ select * from patterns2 except select * from public.pattern_stop $$, 'no existing pattern changes');
select is((select t.pattern_id from public.trip t where t.operator_id = pg_temp.op() and t.start_time = 32700), (select pattern_id from base where start_time = 28800),
  'the same running times use the pattern in use');
select results_eq($$ select p.shape_id, ps.dist_along_shape from public.trip t join public.trip_pattern p on p.id = t.pattern_id join public.pattern_stop ps on ps.pattern_id = p.id
                      where t.operator_id = pg_temp.op() and t.start_time = 39600 order by ps.stop_sequence $$,
  $$ values ('d4867000-0000-4000-8000-000000000001'::uuid, 0::double precision), ('d4867000-0000-4000-8000-000000000001', 900), ('d4867000-0000-4000-8000-000000000001', 1800) $$,
  'a new pattern with the same stops takes over the line');
select is((select count(*) from public.trip_pattern p join public.trip t on t.pattern_id = p.id where t.start_time = 43200 and t.operator_id = pg_temp.op() and p.shape_id is null), 1::bigint,
  'one with other stops has none yet');

-- Taking it back ----------------------------------------------------------------
select pg_temp.act_as('a1');
select throws_ok($$ select public.take_back_timetable_draft(pg_temp.id(2)) $$, '42501', null, 'support may not take back');
select pg_temp.act_as('e1');
select lives_ok($$ select public.take_back_timetable_draft(pg_temp.id(2)) $$, 'taken back');
select throws_ok($$ select public.take_back_timetable_draft(pg_temp.id(2)) $$, '55000', null, 'once');
reset role;
select is_empty($$ (select * from pg_temp.service(0, 120) except all select * from before2) union all (select * from before2 except all select * from pg_temp.service(0, 120)) $$,
  'every day is as before');
select is_empty($$ (select id, private.timetable_calendar(id) from public.service_calendar where operator_id = pg_temp.op() except select * from calendars2)
                   union all (select * from calendars2 except select id, private.timetable_calendar(id) from public.service_calendar) $$, 'the calendars too, and no copy is left');
select is((select count(*) from public.stop where operator_id = pg_temp.op()), 4::bigint, 'the new stop stays');

-- What stops taking back
select pg_temp.act_as('e1');
select pg_temp.draft(3, 5, 90, pg_temp.next_doc());
select ok(pg_temp.apply(3) is not null, 'applied again');
reset role;
savepoint s;
update public.trip set start_time = start_time + 60 where operator_id = pg_temp.op() and start_time = 32700;
select pg_temp.act_as('e1');
select throws_ok($$ select public.take_back_timetable_draft(pg_temp.id(3)) $$, '55000', 'timetable draft can''t be taken back: edited', 'not after an edit of a new trip');
rollback to s;
insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time)
select operator_id, pattern_id, service_calendar_id, 70000 from public.trip where operator_id = pg_temp.op() and start_time = 43200;
select pg_temp.act_as('e1');
select throws_ok($$ select public.take_back_timetable_draft(pg_temp.id(3)) $$, '55000', 'timetable draft can''t be taken back: edited', 'nor with another trip on its pattern');
rollback to s;
insert into public.trip_instance (operator_id, service_date, kind, trip_id)
select operator_id, pg_temp.today() + 5, 'scheduled', id from public.trip where operator_id = pg_temp.op() and start_time = 43200;
select pg_temp.act_as('e1');
select throws_ok($$ select public.take_back_timetable_draft(pg_temp.id(3)) $$, '55000', 'timetable draft can''t be taken back: has_runs', 'nor once a new trip has a run');
rollback to s;
update public.timetable_draft set valid_from = pg_temp.today() + 1 where id = pg_temp.id(3);
select pg_temp.act_as('e1');
select throws_ok($$ select public.take_back_timetable_draft(pg_temp.id(3)) $$, '55000', 'timetable draft can''t be taken back: too_late', 'nor from two days before');
rollback to s;
-- The original of a copied calendar changed meanwhile: its trips keep the
-- copy, with the days they had.
update public.service_calendar set end_date = pg_temp.today() + 30
 where id = (select service_calendar_id from public.trip where id = (select id from base where route = '夜'));
select pg_temp.keep('before3', 'select * from pg_temp.service(0, 120) where route = ''夜''');
select pg_temp.act_as('e1');
select lives_ok($$ select public.take_back_timetable_draft(pg_temp.id(3)) $$, 'taken back although the shared calendar changed');
reset role;
select is_empty($$ (select * from pg_temp.service(0, 120) where route = '本線' except all select * from before2 where route = '本線')
                   union all (select * from before2 where route = '本線' except all select * from pg_temp.service(0, 120) where route = '本線') $$, 'the trunk is as before');
select is_empty($$ (select * from pg_temp.service(0, 120) where route = '夜' except all select * from before3) $$, 'and the edit of the other route stays');
rollback to s;

-- A newer draft before the first one starts -------------------------------------
select pg_temp.act_as('e1');
select pg_temp.draft(4, 4, 40, jsonb_set(pg_temp.next_doc(), '{trips}', (pg_temp.next_doc() -> 'trips') - 3));
select is((select p -> 'takes_back' from (select public.preview_timetable_draft(pg_temp.id(4)) as p) x), to_jsonb(array[pg_temp.id(3)]), 'the preview says that the waiting one goes');
select is((select status from public.timetable_draft where id = pg_temp.id(3)), 'applied', 'but leaves it');
select is(pg_temp.apply(4) - 'id', jsonb_build_object('new', 2, 'unchanged', 1, 'ending', 2, 'taken_back', array[pg_temp.id(3)]), 'apply takes it back first');
reset role;
select is((select status from public.timetable_draft where id = pg_temp.id(3)), 'taken_back', 'the waiting one is taken back');
select is_empty($$ (select * from pg_temp.service(0, 3) except all select * from before2 where day <= 3) union all (select * from before2 where day <= 3 except all select * from pg_temp.service(0, 3)) $$,
  'until then the old timetable');
select results_eq($$ select day, count(*) from pg_temp.service(4, 120) where route = '本線' group by 1 having count(*) <> 3 $$, $$ select 1, 1::bigint where false $$, 'then only the newer one');
select is((select max(day) from pg_temp.service(4, 120) where route = '本線'), 40, 'which ends earlier, also for the trip that stays');
-- A later one waits behind it; then the first can't go back alone.
select pg_temp.act_as('e1');
select pg_temp.draft(5, 10, 60, pg_temp.next_doc());
select is(pg_temp.apply(5) -> 'taken_back', '[]', 'a later start leaves the earlier one');
select throws_ok($$ select public.take_back_timetable_draft(pg_temp.id(4)) $$, '55000', 'timetable draft can''t be taken back: newer', 'the newest goes first');
reset role;
select is((select string_agg(day || ':' || n, ' ' order by day) from (select day, count(*) as n from pg_temp.service(8, 11) where route = '本線' group by 1) x), '8:3 9:3 10:4 11:4', 'one after the other');
select pg_temp.act_as('e1');
select lives_ok($$ select public.take_back_timetable_draft(pg_temp.id(5)); $$, 'the later one');
select lives_ok($$ select public.take_back_timetable_draft(pg_temp.id(4)); $$, 'then the earlier one');
reset role;
select is_empty($$ (select * from pg_temp.service(0, 120) except all select * from before2) union all (select * from before2 except all select * from pg_temp.service(0, 120)) $$, 'and all is as at first');
-- A waiting one for two routes is not dropped by one for one of them.
select pg_temp.act_as('e1');
select pg_temp.draft(6, 10, 60, jsonb_set(pg_temp.next_doc(), '{routes,1}', jsonb_build_object('key', 'n', 'name', '{"ja": "夜"}'::jsonb, 'route_id', (select night from ids)), true));
select is(pg_temp.codes(6, 'question'), 'route_without_trips', 'a route without trips would lose all: asked');
select throws_ok($$ select pg_temp.apply(6) $$, '23514', null, 'an open question stops it');
update public.timetable_draft set answers = jsonb_build_object('route_without_trips:n', 'yes') where id = pg_temp.id(6);
select is(pg_temp.apply(6) -> 'ending', '3', 'an answered one doesn''t');
select pg_temp.draft(7, 5, 60, pg_temp.next_doc());
select is((select c ->> 'reason' from jsonb_array_elements(public.preview_timetable_draft(pg_temp.id(7)) -> 'checks') c where c ->> 'code' = 'waiting_timetable'), 'other_routes',
  'a waiting timetable of more routes must be taken back by hand');
select lives_ok($$ select public.take_back_timetable_draft(pg_temp.id(6)) $$, 'which works');
-- Something changed after the preview.
create temp table preview7 as select public.preview_timetable_draft(pg_temp.id(7)) as p;
update public.trip set start_time = 36060 where operator_id = pg_temp.op() and start_time = 36000;
select throws_ok($$ select public.apply_timetable_draft(pg_temp.id(7), (select p ->> 'fingerprint' from preview7)) $$, '40001', null, 'an edit since the preview: look again');

-- Checks ------------------------------------------------------------------------
select pg_temp.draft(8, 0, 90, pg_temp.doc(
  '[{"key": "a", "name": {"ja": "駅前"}}, {"key": "b", "name": {"ja": "山"}, "lat": 36.5, "lng": 135.7}, {"key": "c", "name": {"ja": "山"}, "lat": 35, "lng": 135.7, "new": true},
    {"key": "x", "name": {"ja": "x"}, "stop_id": "d2000000-0000-4000-8000-00000000dead"}]',
  '[{"key": "r", "name": {"ja": "新"}}, {"key": "g", "name": {"ja": "消"}, "route_id": "d1000000-0000-4000-8000-00000000dead"}]',
  jsonb_build_array('{"key": "u", "name": "A", "weekdays": null, "holidays": "weekday"}'::jsonb,
    jsonb_build_object('key', 'w', 'name', '平日', 'weekdays', 31, 'holidays', 'weekday', 'extra', jsonb_build_array(jsonb_build_object('from', pg_temp.today() - 9, 'to', pg_temp.today() - 9)))),
  'r|w|a 8:00', 'r|w|b 8:00, c 8:05', 'r|w|b 8:00, c 7:00', 'r|w|b x, c 9:00', 'r|w|b 48:00, x 9:00', 'r|w|b 8:30, c 8:35', 'r|w|b 8:30, c 8:35', 'r|w|b 9:00, c 9:05', 'r|w|b 19:30, c 19:35', 'g|u|b 47:00, c 47:30'));
select is(pg_temp.codes(8, 'must_fix'), 'days_empty route_gone stop_gone stop_without_place time_backwards time_unreadable trip_too_short', 'what must be fixed');
select is(pg_temp.codes(8, 'question'), 'days_unknown stops_same_name trip_far_from_others trips_twice', 'what is asked');
select is(pg_temp.codes(8, 'hint'), 'dates_outside stop_without_english stop_without_reading too_fast', 'what is worth knowing');
select ok(not (public.preview_timetable_draft(pg_temp.id(8)) ? 'fingerprint'), 'no plan while something must be fixed');
select pg_temp.draft(9, 0, 90, pg_temp.doc('[{"key": "a", "name": {"ja": "病院前"}, "lat": 35, "lng": 135}, {"key": "b", "name": {"ja": "駅"}}]', '[{"key": "r", "name": {"ja": "新"}}]',
  '[{"key": "w", "name": "平日", "weekdays": 31, "holidays": "skip"}]', 'r|w|a 8:00, b 9:00'));
select is(pg_temp.codes(9, 'question'), 'stop_similar', 'a similar name is asked, the same name is taken');
update public.timetable_draft set content = jsonb_set(content, '{stops,0,new}', 'true') where id = pg_temp.id(9);
select is(pg_temp.codes(9, 'question'), null, 'until the document says that it is new');
update public.timetable_draft set valid_from = null where id = pg_temp.id(9);
select is(pg_temp.codes(9, 'must_fix'), 'no_dates', 'dates may come later');
reset role;
insert into public.stop (operator_id, name, location) values (pg_temp.op(), '{"ja": "駅"}', 'SRID=4326;POINT(135 35)');
insert into public.gtfs_publication (operator_id, feed_code, enabled) values (pg_temp.op(), 'timetable-drafts', true);
delete from public.national_holiday where date >= date_trunc('year', pg_temp.today());
insert into public.national_holiday (date, name) values (date_trunc('year', pg_temp.today())::date - 40, '{"ja": "勤労感謝の日"}');
update public.timetable_draft set valid_from = pg_temp.today() where id = pg_temp.id(9);
select pg_temp.act_as('e1');
update public.timetable_draft set answers = '{"stop_several:b": "x"}' where id = pg_temp.id(9);
select is(pg_temp.codes(9, 'must_fix'), 'stop_several stop_without_reading until_beyond_holidays',
  'two stops of that name: only the document says which; a published feed needs readings, holidays must be known');

-- Form, others, limits, retention -------------------------------------------------
select throws_like(format($$ insert into public.timetable_draft (operator_id, content, source) values (%L, %L, 'template') $$, pg_temp.op(), c), 'timetable draft: %', 'refused: ' || w)
  from (values ('{}', 'no version'), ('{"version": 1, "stops": [], "routes": [], "days": []}', 'no trips'),
               ('{"version": 1, "stops": [{"key": "a", "name": "x"}], "routes": [], "days": [], "trips": []}', 'a name without language'),
               ('{"version": 1, "stops": [], "routes": [], "days": [], "trips": [{"route": "r", "days": "d", "stops": []}]}', 'an unknown route'),
               ('{"version": 1, "stops": [], "routes": [], "days": [{"key": "d", "name": "x", "weekdays": 1, "holidays": "skip", "closed": [{"from": "2027-02-30", "to": "2027-03-01"}]}], "trips": []}', 'a day that does not exist')) v (c, w);
select pg_temp.act_as('d1');
select is((select count(*) from public.timetable_draft), 0::bigint, 'drivers see no drafts');
select throws_ok($$ select public.preview_timetable_draft(pg_temp.id(9)) $$, 'P0002', null, 'and get no preview');
select pg_temp.act_as('e2');
select throws_ok($$ select public.preview_timetable_draft(pg_temp.id(9)) $$, 'P0002', null, 'nor does another operator');
select throws_ok($$ select pg_temp.draft(99, 0, 9, '{"version": 1, "stops": [], "routes": [], "days": [], "trips": []}') $$, '42501', null, 'or make one here');
select pg_temp.act_as('a1');
select lives_ok($$ select pg_temp.draft(10, 0, 9, '{"version": 1, "stops": [], "routes": [], "days": [], "trips": []}'); select public.preview_timetable_draft(pg_temp.id(10)) $$, 'support may prepare');
select throws_ok($$ select public.apply_timetable_draft(pg_temp.id(10), 'x') $$, '42501', null, 'but not apply');
select lives_ok($$ select public.discard_timetable_draft(pg_temp.id(10)) $$, 'and may discard');
select pg_temp.act_as('e1');
select throws_ok($$ select pg_temp.draft(100 + n, 0, 9, '{"version": 1, "stops": [], "routes": [], "days": [], "trips": []}') from generate_series(1, 21) n $$, '54000', null, 'at most 20 open drafts');
reset role;
insert into public.timetable_draft (operator_id, content, source)
select pg_temp.op(), '{"version": 1, "stops": [], "routes": [], "days": [], "trips": []}', 'template'
  from generate_series(1, 20 - (select count(*)::integer from public.timetable_draft where operator_id = pg_temp.op() and status = 'open'));
select pg_temp.act_as('e2');
select throws_ok($$ select pg_temp.draft(99, 0, 9, '{"version": 1, "stops": [], "routes": [], "days": [], "trips": []}') $$, '42501', null, 'another operator''s full list shows nothing');
reset role;
update private.operator_row_limit set max_rows = 1 where table_name = 'timetable_draft';
select pg_temp.act_as('e2');
create temp table second (id uuid);
with d as (insert into public.timetable_draft (operator_id, valid_from, valid_until, content, source)
  select 'd4860000-0000-4000-8000-000000000002', pg_temp.today() + 10, pg_temp.today() + 90, pg_temp.doc(
    '[{"key": "a", "name": {"ja": "山"}, "lat": 35, "lng": 135}, {"key": "b", "name": {"ja": "川"}, "lat": 35, "lng": 135.01}]', '[{"key": "r", "name": {"ja": "山線"}}]',
    '[{"key": "w", "name": "平日", "weekdays": 31, "holidays": "weekday"}]', 'r|w|a 8:00, b 8:10', 'r|w|a 8:00, b 8:10', 'r|w|a 9:00, b 14:10'), 'template' returning id)
insert into second select id from d;
select throws_ok($$ insert into public.timetable_draft (operator_id, content, source) values ('d4860000-0000-4000-8000-000000000002', '{"version": 1, "stops": [], "routes": [], "days": [], "trips": []}', 'template') $$,
  '54000', null, 'a day''s number of drafts is limited');
reset role;
delete from private.operator_row_limit where table_name = 'timetable_draft';
create function pg_temp.look() returns jsonb language sql volatile as $$ select public.preview_timetable_draft(id) from second $$;
create function pg_temp.look_codes(p_level text) returns text language sql volatile as $$
  select string_agg(distinct c ->> 'code', ' ' order by c ->> 'code') from jsonb_array_elements(pg_temp.look() -> 'checks') c where c ->> 'level' = p_level $$;
create function pg_temp.answer_all() returns void language sql volatile as $$
  update public.timetable_draft d set answers = (select jsonb_object_agg(c ->> 'id', 'yes') from jsonb_array_elements(pg_temp.look() -> 'checks') c where c ->> 'level' = 'question')
   where d.id in (select id from second) $$;

-- Two trips at the same time, with two headsigns
update public.timetable_draft set content = jsonb_set(jsonb_set(content, '{trips,0,headsign}', '{"ja": "北"}'), '{trips,1,headsign}', '{"ja": "南"}') where id in (select id from second);
select pg_temp.act_as('e2');
select is(pg_temp.look_codes('question'), 'long_wait trips_twice', 'five hours between two stops: asked');
select pg_temp.answer_all();
reset role;
update private.operator_row_limit set max_rows = (select count(*) from public.trip where operator_id = 'd4860000-0000-4000-8000-000000000002') + 2 where table_name = 'trip';
select pg_temp.act_as('e2');
select is(pg_temp.look_codes('must_fix'), 'too_many', 'the preview knows the limits that apply would run into');
reset role;
update private.operator_row_limit set max_rows = 100000 where table_name = 'trip';
select pg_temp.act_as('e2');
select ok(public.apply_timetable_draft((select id from second), pg_temp.look() ->> 'fingerprint') is not null, 'a first timetable that starts later');
-- Its line is driven before it starts, and then a time is corrected.
reset role;
insert into public.shape (id, operator_id, geom, source) values
  ('d4867000-0000-4000-8000-000000000002', 'd4860000-0000-4000-8000-000000000002', 'SRID=4326;LINESTRING(135 35, 135.01 35)', 'recording');
update public.trip_pattern set shape_id = 'd4867000-0000-4000-8000-000000000002' where operator_id = 'd4860000-0000-4000-8000-000000000002';
update public.pattern_stop set dist_along_shape = (stop_sequence - 1) * 910 where operator_id = 'd4860000-0000-4000-8000-000000000002';
insert into public.trip_instance (id, operator_id, service_date, kind, route_id, title, visible_until, ended_at, status)
values ('d4868000-0000-4000-8000-000000000001', 'd4860000-0000-4000-8000-000000000002', pg_temp.today(), 'live',
        (select id from public.route where operator_id = 'd4860000-0000-4000-8000-000000000002'), '{"ja": "x"}', now(), now(), 'completed');
insert into public.route_recording (operator_id, status, pattern_id, trip_instance_id)
select operator_id, 'review', id, 'd4868000-0000-4000-8000-000000000001' from public.trip_pattern
 where operator_id = 'd4860000-0000-4000-8000-000000000002' order by id limit 1;
create temp table first_one as select id, content from public.timetable_draft where id in (select id from second);
grant select on first_one to authenticated;
select pg_temp.act_as('e2');
update second set id = gen_random_uuid();
insert into public.timetable_draft (id, operator_id, valid_from, valid_until, content, source)
select (select id from second), 'd4860000-0000-4000-8000-000000000002', pg_temp.today() + 10, pg_temp.today() + 90, content, 'template' from first_one;
select ok(pg_temp.look_codes('question') like '%route_same_name%', 'the same file again: is it the same route?');
reset role;
update public.timetable_draft set content = jsonb_set(content, '{routes,0,route_id}', (select to_jsonb(id) from public.route where operator_id = 'd4860000-0000-4000-8000-000000000002'))
 where id in (select id from second);
select pg_temp.act_as('e2');
select pg_temp.answer_all();
reset role;
savepoint same_again;
update public.timetable_draft set valid_from = valid_from + 1 where id in (select id from second);
select pg_temp.act_as('e2');
select is(pg_temp.look() -> 'routes' -> 0 ->> 'unchanged', '3', 'the same timetable again changes no trip, whatever the headsigns');
rollback to same_again;
update public.timetable_draft set content = jsonb_set(content, '{trips,2,stops,1,1}', '"9:12"') where id in (select id from second);
select pg_temp.act_as('e2');
select is(public.apply_timetable_draft((select id from second), pg_temp.look() ->> 'fingerprint') -> 'taken_back', (select jsonb_agg(id) from first_one), 'the corrected one replaces it');
reset role;
select is((select count(*) from public.trip t join public.trip_pattern p on p.id = t.pattern_id join public.pattern_stop ps on ps.pattern_id = p.id and ps.stop_sequence = 2
            where t.operator_id = 'd4860000-0000-4000-8000-000000000002' and p.archived_at is null and p.shape_id = 'd4867000-0000-4000-8000-000000000002' and ps.dist_along_shape = 910),
  3::bigint, 'and keeps the line that was driven for the first');
select is((select p.archived_at from public.route_recording rr join public.trip_pattern p on p.id = rr.pattern_id where rr.trip_instance_id = 'd4868000-0000-4000-8000-000000000001'),
  null, 'and a drive that nobody has looked at yet');
update public.timetable_draft set closed_at = now() - interval '31 days' where id = pg_temp.id(10);
select is(private.purge_timetable_drafts(), 1, 'closed drafts go after 30 days, the others stay');

select * from finish();
rollback;
