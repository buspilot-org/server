-- Route patterns with dates (20270323100000_pattern_dates.sql, server#485).
begin;
create extension if not exists pgtap with schema extensions;
select plan(50);

create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Tokyo')::date $$;
create function pg_temp.noon(p_days integer) returns timestamptz language sql stable as $$ select (pg_temp.today() + p_days + time '12:00') at time zone 'Asia/Tokyo' $$;
create function pg_temp.id(p text) returns uuid language sql immutable as $$ select ('d4850000-0000-4000-8000-' || lpad(p, 12, '0'))::uuid $$;
insert into auth.users (id, is_anonymous) values (pg_temp.id('e1'), false), (pg_temp.id('f1'), true);
insert into public.device (id) values (pg_temp.id('f1'));
insert into public.operator (id, slug, name, default_visibility) values (pg_temp.id('1'), 'pattern-dates', '{"ja": "O"}', 'public');
insert into public.staff_role (operator_id, user_id, role) values (pg_temp.id('1'), pg_temp.id('e1'), 'owner');
insert into public.stop (id, operator_id, name, location)
select pg_temp.id('2' || n), pg_temp.id('1'), jsonb_build_object('ja', '停' || n), 'SRID=4326;POINT(135 35)' from generate_series(1, 5) n;
insert into public.route (id, operator_id, name) values (pg_temp.id('31'), pg_temp.id('1'), '{"ja": "本線"}'), (pg_temp.id('32'), pg_temp.id('1'), '{"ja": "支線"}');
-- 41: main line 1–2–3; 42: branch 2–4; 43: main line 1–5, without trips.
insert into public.trip_pattern (id, operator_id, route_id, name) values
  (pg_temp.id('41'), pg_temp.id('1'), pg_temp.id('31'), 'A'), (pg_temp.id('42'), pg_temp.id('1'), pg_temp.id('32'), 'B'), (pg_temp.id('43'), pg_temp.id('1'), pg_temp.id('31'), 'C');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select pg_temp.id('1'), pg_temp.id(p), n, pg_temp.id(s), (n - 1) * 600, (n - 1) * 600
  from (values ('41', 1, '21'), ('41', 2, '22'), ('41', 3, '23'), ('42', 1, '22'), ('42', 2, '24'), ('43', 1, '21'), ('43', 2, '25')) v (p, n, s);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  (pg_temp.id('51'), pg_temp.id('1'), 'k', 127, pg_temp.today() - 100, pg_temp.today() + 100), (pg_temp.id('52'), pg_temp.id('1'), 'l', 127, pg_temp.today() - 100, pg_temp.today() + 200);
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time) values
  (pg_temp.id('61'), pg_temp.id('1'), pg_temp.id('41'), pg_temp.id('51'), 28800), (pg_temp.id('62'), pg_temp.id('1'), pg_temp.id('42'), pg_temp.id('52'), 28800);
set constraints all immediate;
set constraints all deferred;

create function pg_temp.as_rider() returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims', json_build_object('sub', pg_temp.id('f1'), 'role', 'authenticated', 'is_anonymous', true)::text, true) $$;
create function pg_temp.dates(p text) returns text language sql stable as $$
  select concat(valid_from - pg_temp.today(), '..', valid_until - pg_temp.today()) from public.trip_pattern where id = pg_temp.id(p) $$;
create function pg_temp.routes_of(p text) returns bigint language sql stable as $$ select cardinality(private.public_routes_of_stop(pg_temp.id(p)))::bigint $$;

-- The dates cover the trips -----------------------------------------------------
select is(pg_temp.dates('41'), '..', 'without dates a pattern is always valid');
update public.trip set start_time = 28860 where id = pg_temp.id('61');
select is(pg_temp.dates('41'), '..', 'and trips give it none');
update public.trip_pattern set valid_from = pg_temp.today(), valid_until = pg_temp.today() + 10 where id = pg_temp.id('41');
select is(pg_temp.dates('41'), '-100..101', 'dates that leave out a trip are widened, one day longer than the last');
update public.service_calendar set end_date = pg_temp.today() + 120 where id = pg_temp.id('51');
select is(pg_temp.dates('41'), '-100..121', 'a longer calendar widens them');
update public.service_calendar set end_date = pg_temp.today() + 20 where id = pg_temp.id('51');
select is(pg_temp.dates('41'), '-100..121', 'a shorter one leaves them');
insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type) values
  (pg_temp.id('1'), pg_temp.id('51'), pg_temp.today() + 130, pg_temp.today() + 131, 'added'), (pg_temp.id('1'), pg_temp.id('51'), pg_temp.today() + 140, pg_temp.today() + 141, 'removed');
select is(pg_temp.dates('41'), '-100..132', 'an extra day too, a day off not');
insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time) values (pg_temp.id('1'), pg_temp.id('41'), pg_temp.id('52'), 30000);
select is(pg_temp.dates('41'), '-100..201', 'and a trip added by hand');
update public.trip_pattern set valid_from = pg_temp.today() + 50, valid_until = pg_temp.today() + 60 where id = pg_temp.id('43');
savepoint moved;
update public.trip set pattern_id = pg_temp.id('43') where pattern_id = pg_temp.id('41') and start_time = 30000;
select is(pg_temp.dates('43'), '-100..201', 'a trip moved to another pattern widens that one');
update public.calendar_exception set end_date = pg_temp.today() + 300 where calendar_id = pg_temp.id('51') and type = 'added';
select is(pg_temp.dates('41'), '-100..301', 'and a longer extra time its own');
rollback to moved;
update public.trip_pattern set valid_from = null, valid_until = null where id = pg_temp.id('43');
delete from public.trip where pattern_id = pg_temp.id('41') and start_time = 30000;
delete from public.calendar_exception where calendar_id = pg_temp.id('51');
select throws_ok($$ update public.trip_pattern set valid_from = pg_temp.today() + 5, valid_until = pg_temp.today() + 4 where id = pg_temp.id('43') $$, '23514', null, 'not backwards');

-- Which routes stop here ----------------------------------------------------------
update public.trip_pattern set valid_from = null, valid_until = null where id = pg_temp.id('41');
update public.service_calendar set end_date = pg_temp.today() - 2 where id = pg_temp.id('51');
select is(pg_temp.routes_of('23'), 1::bigint, 'the timetable ran out, the stop is still served');
update public.trip_pattern set valid_until = pg_temp.today() where id = pg_temp.id('41');
select is(pg_temp.routes_of('23'), 1::bigint, 'on its last day too');
update public.trip_pattern set valid_from = pg_temp.today() + 9 where id = pg_temp.id('43');
select is(pg_temp.routes_of('25'), 1::bigint, 'an upcoming pattern counts already');

select pg_temp.as_rider();
create temp table follow as
select (public.follow_stop(pg_temp.id('23'), 'routes', array[pg_temp.id('31')])).id as gone,
       (public.follow_stop(pg_temp.id('22'), 'routes', array[pg_temp.id('31'), pg_temp.id('32')])).id as narrowed,
       (public.follow_stop(pg_temp.id('23'))).id as any_route,
       (public.follow_stop(pg_temp.id('24'))).id as other,
       (public.follow_stop(pg_temp.id('25'), 'routes', array[pg_temp.id('31')])).id as upcoming;
select is((select count(*) from public.trip_pattern where operator_id = pg_temp.id('1')), 3::bigint, 'riders read all patterns');
reset role;
select is(private.end_follows_of_ended_patterns(pg_temp.noon(0)), 0, 'nothing ends on the last day');
select is(private.end_follows_of_ended_patterns(pg_temp.noon(1) + interval '14 hours'), 0, 'nor at night');
select is((select count(*) from public.subscription where device_id = pg_temp.id('f1')), 5::bigint, 'all follows are there');

-- As if the last day was yesterday
update public.trip_pattern set valid_until = pg_temp.today() - 1 where id = pg_temp.id('41');
select is(pg_temp.routes_of('23'), 0::bigint, 'then nothing stops there');
select is(pg_temp.routes_of('22'), 1::bigint, 'where another route stops, that one stays');
select pg_temp.as_rider();
select is((select count(*) from public.trip_pattern where id = pg_temp.id('41')), 1::bigint, 'an ended pattern is still readable');
select throws_ok($$ select public.follow_stop(pg_temp.id('23'), 'routes', array[pg_temp.id('31')]) $$, null, null, 'but its stop can''t be followed for the route');
reset role;
select set_config('request.jwt.claims', '', true);
-- An extra trip on the ended pattern, or one with a planned stop there.
insert into public.trip_instance (id, operator_id, service_date, kind, pattern_id) values (pg_temp.id('81'), pg_temp.id('1'), pg_temp.today() + 5, 'live', pg_temp.id('41'));
select is(private.stop_dropped(pg_temp.id('23')), false, 'an extra trip on the ended pattern still comes');
delete from public.trip_instance where id = pg_temp.id('81');
insert into public.trip_instance (id, operator_id, service_date, kind, route_id, title, visible_until) values (pg_temp.id('82'), pg_temp.id('1'), pg_temp.today() + 5, 'live', pg_temp.id('31'), '{"ja": "臨時"}', now() + interval '9 days');
insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id) values (pg_temp.id('1'), pg_temp.id('82'), 1, pg_temp.id('23'));
savepoint extra;
select private.end_follows_of_ended_patterns(pg_temp.noon(0));
select is((select count(*) from public.subscription where id = (select any_route from follow)), 1::bigint, 'while an extra trip comes, a follow of the stop stays');
-- Long after the last day: that trip is over.
update public.trip_pattern set valid_from = null, valid_until = pg_temp.today() - 40 where id = pg_temp.id('41');
update public.trip_instance set status = 'cancelled' where id = pg_temp.id('82');
select private.end_follows_of_ended_patterns(pg_temp.noon(0));
select is((select count(*) from public.subscription where id = (select any_route from follow)), 0::bigint, 'and ends once it is over, however long after the last day');
rollback to extra;
delete from public.trip_instance where id = pg_temp.id('82');
select pg_temp.as_rider();
select lives_ok($$ update public.subscription set muted_until = now() + interval '1 hour' where id = (select any_route from follow) $$, 'a follow of a dropped stop can be paused until it ends');
savepoint own;
delete from public.subscription where id = (select any_route from follow);
select throws_ok($$ select public.follow_stop(pg_temp.id('23')) $$, '42501', null, 'but a new one is refused');
rollback to own;
reset role;
savepoint archived;
insert into public.trip_pattern (id, operator_id, route_id, name) values (pg_temp.id('45'), pg_temp.id('1'), pg_temp.id('31'), 'D');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  (pg_temp.id('1'), pg_temp.id('45'), 1, pg_temp.id('23'), 0, 0), (pg_temp.id('1'), pg_temp.id('45'), 2, pg_temp.id('22'), 60, 60);
update public.trip_pattern set archived_at = now() + interval '1 day' where id = pg_temp.id('45');
select is(private.stop_dropped(pg_temp.id('23')), false, 'a pattern archived after the last day may come back');
update public.trip_pattern set archived_at = now() - interval '9 days' where id = pg_temp.id('45');
select is(private.stop_dropped(pg_temp.id('23')), true, 'one archived before it does not count');
rollback to archived;
reset role;
select set_config('request.jwt.claims', '', true);
select is(private.end_follows_of_ended_patterns(pg_temp.noon(0)), 2, 'its stops with follows are looked at');
select is((select array_agg(id::text order by id) from public.subscription where device_id = pg_temp.id('f1')),
  (select array(select unnest(array[narrowed, other, upcoming])::text order by 1) from follow), 'follows that nothing serves any more end');
select is((select array_agg(route_id) from public.subscription_route where subscription_id = (select narrowed from follow)), array[pg_temp.id('32')], 'one of two routes is narrowed to the other');
select results_eq($$ select kind::text, reason::text, count(*) from public.follow_notice where device_id = pg_temp.id('f1') group by 1, 2 order by 1, 2 $$,
  $$ values ('ended', 'routes_gone', 2::bigint), ('narrowed', 'route_removed', 1::bigint) $$, 'and the rider is told, once each');
select lives_ok($$ select private.end_follows_of_ended_patterns(pg_temp.noon(0)) $$, 'the job may run again');
select is((select count(*) from public.follow_notice where device_id = pg_temp.id('f1')), 3::bigint, 'without telling twice');

-- Drafts set the dates --------------------------------------------------------------
create or replace function private.timetable_changeover_ready() returns boolean language sql immutable set search_path = '' as $$ select true $$;
insert into public.national_holiday (date, name) values ('2099-01-01', '{"ja": "元日"}') on conflict do nothing;
update public.trip_pattern set valid_from = null, valid_until = null where operator_id = pg_temp.id('1');
update public.service_calendar set end_date = pg_temp.today() + 100 where id = pg_temp.id('51');
insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time) values (pg_temp.id('1'), pg_temp.id('43'), pg_temp.id('52'), 36000);
insert into public.timetable_draft (id, operator_id, valid_from, valid_until, source, content) values (pg_temp.id('71'), pg_temp.id('1'), pg_temp.today() + 10, pg_temp.today() + 60, 'template', jsonb_build_object(
  'version', 1, 'stops', jsonb_build_array(jsonb_build_object('key', 'a', 'name', '{"ja": "停1"}'::jsonb, 'stop_id', pg_temp.id('21')), jsonb_build_object('key', 'b', 'name', '{"ja": "停2"}'::jsonb, 'stop_id', pg_temp.id('22')),
    jsonb_build_object('key', 'e', 'name', '{"ja": "停5"}'::jsonb, 'stop_id', pg_temp.id('25'))),
  'routes', jsonb_build_array(jsonb_build_object('key', 'r', 'name', '{"ja": "本線"}'::jsonb, 'route_id', pg_temp.id('31'))),
  'days', '[{"key": "d", "name": "毎日", "weekdays": 127, "holidays": "weekday"}]'::jsonb,
  'trips', '[{"route": "r", "days": "d", "stops": [["a", "8:00"], ["b", "8:10"]]}, {"route": "r", "days": "d", "stops": [["a", "12:00"], ["e", "12:10"]]}]'::jsonb));
insert into public.trip_pattern (id, operator_id, route_id, name) values (pg_temp.id('44'), pg_temp.id('1'), pg_temp.id('31'), 'unused');
create temp table draft as select id, pg_temp.id('e1') as staff, pg_temp.id('1') as op from public.timetable_draft where id = pg_temp.id('71');
grant select on draft to authenticated;
select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', staff, 'role', 'authenticated')::text, true) from draft;
select is(public.apply_timetable_draft(id, public.preview_timetable_draft(id) ->> 'fingerprint') ->> 'new', '2', 'a new timetable from a date') from draft;
reset role;
set constraints all immediate;
set constraints all deferred;
select is(pg_temp.dates('41'), '..10', 'a pattern without trips from then on ends, one day after the last old day');
select is(pg_temp.dates('44'), '..10', 'also one that had none');
select is(pg_temp.dates('42'), '..', 'another route''s pattern stays');
select is(pg_temp.dates('43'), '..', 'and one whose times are used again');
select is((select count(*) from public.trip_pattern where operator_id = pg_temp.id('1') and valid_from = pg_temp.today() + 10 and valid_until is null), 1::bigint, 'the new one starts on the first day');
select is(pg_temp.routes_of('23'), 1::bigint, 'the dropped stop is served until then');
-- The next timetable, with the first one's old times: 41 has a last day.
savepoint s;
insert into public.timetable_draft (id, operator_id, valid_from, valid_until, source, content)
select pg_temp.id('72'), operator_id, valid_from + 10, valid_until, source, jsonb_set(jsonb_set(content, '{trips,0,stops}', '[["a", "8:01"], ["b", "8:11"], ["c", "8:21"]]'),
  '{stops,3}', jsonb_build_object('key', 'c', 'name', '{"ja": "停3"}'::jsonb, 'stop_id', pg_temp.id('23')), true) from public.timetable_draft where id = pg_temp.id('71');
create temp table later as select pg_temp.id('72') as id;
grant select on later to authenticated;
select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', staff, 'role', 'authenticated')::text, true) from draft;
select ok(public.apply_timetable_draft(id, public.preview_timetable_draft(id) ->> 'fingerprint') is not null, 'and the one after that') from later;
reset role;
select results_eq($$ select valid_from - pg_temp.today(), valid_until - pg_temp.today() from public.trip_pattern
                      where operator_id = pg_temp.id('1') and route_id = pg_temp.id('31') and id not in (pg_temp.id('43'), pg_temp.id('44')) order by valid_from nulls first $$,
  $$ values (null::integer, 10), (10, 20), (20, null) $$, 'a pattern that ended is not used again');
select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', staff, 'role', 'authenticated')::text, true) from draft;
select public.take_back_timetable_draft(id) from later;
select public.take_back_timetable_draft(id) from draft;
reset role;
select is((select string_agg(pg_temp.dates(n), ' ' order by n) from unnest(array['41', '42', '43', '44']) n), '.. .. .. ..', 'both taken back, one after the other');
rollback to s;
update public.trip_pattern set valid_until = pg_temp.today() + 200 where id = pg_temp.id('44');
insert into public.timetable_draft (id, operator_id, valid_from, valid_until, source, content)
select pg_temp.id('72'), operator_id, valid_from + 10, valid_until, source, content from public.timetable_draft where id = pg_temp.id('71');
create temp table later as select pg_temp.id('72') as id;
grant select on later to authenticated;
select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', staff, 'role', 'authenticated')::text, true) from draft;
select public.apply_timetable_draft(id, public.preview_timetable_draft(id) ->> 'fingerprint') from later;
reset role;
select is(pg_temp.dates('44'), '..20', 'a later last day is brought forward');
select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', staff, 'role', 'authenticated')::text, true) from draft;
select public.take_back_timetable_draft(id) from later;
reset role;
select is(pg_temp.dates('44'), '..200', 'and put back');
select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', staff, 'role', 'authenticated')::text, true) from draft;
select public.take_back_timetable_draft(id) from draft;
reset role;
select is(pg_temp.dates('44') || ' ' || pg_temp.dates('41'), '..200 ..', 'a last day set by hand stays');
rollback to s;
select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', staff, 'role', 'authenticated')::text, true) from draft;
select lives_ok($$ select public.take_back_timetable_draft(id) from draft $$, 'taken back');
reset role;
select is((select string_agg(pg_temp.dates(n), ' ' order by n) from unnest(array['41', '42', '43', '44']) n), '.. .. .. ..', 'nothing ends any more');
select ok(not has_function_privilege('authenticated', 'private.end_follows_of_ended_patterns(timestamptz)', 'execute')
      and not has_function_privilege('authenticated', 'private.widen_pattern_dates(uuid[])', 'execute'), 'the parts are not callable');

select * from finish();
rollback;
