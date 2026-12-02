-- Faster access checks for calendars, exceptions and stops (server#116):
-- 20261219100000_calendar_access_speed.sql.
--
-- Visibility must not change: for each kind of user, the new checks and
-- policies give the same answer as the previous definitions, copied here as
-- pg_temp.old_calendar_access and pg_temp.old_stop_access, for every
-- calendar, exception and stop.
--
-- Fixture, on top of the demo operator A from seed.sql (route 101, invited
-- ETA for audience 601, pattern 301, calendar 501 with trips and an
-- exception):
--   route 102  invited_map, audience 601 with map     pattern 312
--   route 103  no audience                            pattern 313
--   route 104  inactive, audience 601                 pattern 314
--   route 101                                         pattern 315, archived
--   calendar 511: trips on 313 only           (riders: none)
--   calendar 512: trips on 313 and 312        (member: map)
--   calendar 513: trips on 314 only           (inactive route)
--   calendar 514: trips on archived 315 only  (staff only)
--   calendar 515: no trips                    (staff only)
--   stops 211 (313), 212 (312, 313), 213 (315 archived), 214 (314)
--   audience 602: route 102 without map (arrival times only)
--   live trip on route 103 for audience 601, stopping at 211, running
-- Operator B, public: route 151, pattern 351, calendar 551, stop 251.
-- Operator C, imported (source 'import'): route 161, pattern 361, calendar
-- 561, stop 261.
-- Every calendar has one exception.
-- Users: anonymous (role anon), a rider in audience 601, a rider in 602, a
-- rider whose membership in 601 was revoked, a rider without membership,
-- editor and driver of A, owner of B.
begin;
create extension if not exists pgtap with schema extensions;
select plan(70);

-- -----------------------------------------------------------------------------
-- Previous definitions (20261123111629_row_level_security.sql,
-- 20261213100000_archive_pattern.sql), for comparison
-- -----------------------------------------------------------------------------
create function pg_temp.old_calendar_access(p_calendar_id uuid)
returns smallint language sql stable security definer set search_path = '' as $$
  select case
    when private.is_staff(c.operator_id) then 3
    else coalesce((
      select max(private.pattern_access(t.pattern_id))
      from public.trip t
      where t.service_calendar_id = c.id
    ), 0)
  end::smallint
  from public.service_calendar c
  where c.id = p_calendar_id
$$;

create function pg_temp.old_stop_access(p_stop_id uuid)
returns smallint language sql stable security definer set search_path = '' as $$
  select case
    when private.is_staff(s.operator_id) then 3
    else greatest(
      coalesce((
        select max(private.route_access(p.route_id))
        from public.pattern_stop ps
        join public.trip_pattern p on p.id = ps.pattern_id
        where ps.stop_id = s.id
          and p.archived_at is null
      ), 0),
      coalesce((
        select max(private.trip_instance_access(tis.trip_instance_id))
        from public.trip_instance_stop tis
        join public.trip_instance ti on ti.id = tis.trip_instance_id
        where tis.operator_id = s.operator_id and tis.stop_id = s.id
          and (ti.visible_until is null or ti.visible_until > now())
          and (
            ti.status = 'active'
            or (ti.status = 'planned' and ti.service_date >= current_date - 1)
            or ti.ended_at > now() - interval '1 day'
          )
      ), 0)
    )
  end::smallint
  from public.stop s
  where s.id = p_stop_id
$$;

-- -----------------------------------------------------------------------------
-- Fixture
-- -----------------------------------------------------------------------------
-- Pattern 315 is archived below although a trip uses it: the archive guard
-- refuses that, but the checks must still hide it from riders, as before.
-- (Off for this transaction only; the test rolls back.)
alter table public.trip_pattern disable trigger archive_guard;

insert into auth.users (id) values
  ('e9000000-0000-4000-8000-000000000001'),
  ('e9000000-0000-4000-8000-000000000002'),
  ('e9000000-0000-4000-8000-000000000003');
insert into auth.users (id, is_anonymous) values
  ('f9000000-0000-4000-8000-00000000000a', true),
  ('f9000000-0000-4000-8000-00000000000b', true),
  ('f9000000-0000-4000-8000-00000000000c', true),
  ('f9000000-0000-4000-8000-00000000000d', true);
insert into public.device (id) values
  ('f9000000-0000-4000-8000-00000000000a'),
  ('f9000000-0000-4000-8000-00000000000b'),
  ('f9000000-0000-4000-8000-00000000000c'),
  ('f9000000-0000-4000-8000-00000000000d');

insert into public.operator (id, slug, name, timezone, languages, default_visibility) values
  ('d9000000-0000-4000-8000-000000000002', 'test-public-b', '{"en": "Public B", "ja": "公開B"}', 'Asia/Tokyo', '{ja,en}', 'public');
insert into public.operator (id, slug, name, timezone, languages, default_visibility, source) values
  ('d9000000-0000-4000-8000-000000000003', 'test-import-c', '{"en": "Imported C", "ja": "取込C"}', 'Asia/Tokyo', '{ja,en}', 'public', 'import');
insert into public.audience (id, operator_id, name) values
  ('d9000000-0000-4000-8000-000000000602', 'd0000000-0000-4000-8000-000000000001', '{"en": "Times only", "ja": "時刻のみ"}');

insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e9000000-0000-4000-8000-000000000001', 'editor'),
  ('d0000000-0000-4000-8000-000000000001', 'e9000000-0000-4000-8000-000000000002', 'driver'),
  ('d9000000-0000-4000-8000-000000000002', 'e9000000-0000-4000-8000-000000000003', 'owner');
insert into public.membership (operator_id, device_id, audience_id, revoked_at) values
  ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-000000000601', null),
  ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000c', 'd0000000-0000-4000-8000-000000000601', now()),
  ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000d', 'd9000000-0000-4000-8000-000000000602', null);

insert into public.route (id, operator_id, name, short_name, visibility, active) values
  ('d9000000-0000-4000-8000-000000000102', 'd0000000-0000-4000-8000-000000000001', '{"en": "Map line", "ja": "地図線"}', 'M', 'invited_map', true),
  ('d9000000-0000-4000-8000-000000000103', 'd0000000-0000-4000-8000-000000000001', '{"en": "Staff line", "ja": "職員線"}', 'S', null, true),
  ('d9000000-0000-4000-8000-000000000104', 'd0000000-0000-4000-8000-000000000001', '{"en": "Old line", "ja": "旧線"}', 'O', null, false),
  ('d9000000-0000-4000-8000-000000000151', 'd9000000-0000-4000-8000-000000000002', '{"en": "Public line", "ja": "公開線"}', 'P', null, true),
  ('d9000000-0000-4000-8000-000000000161', 'd9000000-0000-4000-8000-000000000003', '{"en": "Imported line", "ja": "取込線"}', 'I', null, true);
insert into public.audience_route (operator_id, audience_id, route_id, can_see_map) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000601', 'd9000000-0000-4000-8000-000000000102', true),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000601', 'd9000000-0000-4000-8000-000000000104', true),
  ('d0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000602', 'd9000000-0000-4000-8000-000000000102', false);

insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('d9000000-0000-4000-8000-000000000312', 'd0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000102', 'Map'),
  ('d9000000-0000-4000-8000-000000000313', 'd0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000103', 'Staff'),
  ('d9000000-0000-4000-8000-000000000314', 'd0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000104', 'Old'),
  ('d9000000-0000-4000-8000-000000000315', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000101', 'Archived A'),
  ('d9000000-0000-4000-8000-000000000351', 'd9000000-0000-4000-8000-000000000002', 'd9000000-0000-4000-8000-000000000151', 'Public'),
  ('d9000000-0000-4000-8000-000000000361', 'd9000000-0000-4000-8000-000000000003', 'd9000000-0000-4000-8000-000000000161', 'Imported');

insert into public.stop (id, operator_id, name, location) values
  ('d9000000-0000-4000-8000-000000000211', 'd0000000-0000-4000-8000-000000000001', '{"en": "S1", "ja": "S1"}', 'SRID=4326;POINT(135.19 34.70)'),
  ('d9000000-0000-4000-8000-000000000212', 'd0000000-0000-4000-8000-000000000001', '{"en": "S2", "ja": "S2"}', 'SRID=4326;POINT(135.19 34.70)'),
  ('d9000000-0000-4000-8000-000000000213', 'd0000000-0000-4000-8000-000000000001', '{"en": "S3", "ja": "S3"}', 'SRID=4326;POINT(135.19 34.70)'),
  ('d9000000-0000-4000-8000-000000000214', 'd0000000-0000-4000-8000-000000000001', '{"en": "S4", "ja": "S4"}', 'SRID=4326;POINT(135.19 34.70)'),
  ('d9000000-0000-4000-8000-000000000251', 'd9000000-0000-4000-8000-000000000002', '{"en": "P1", "ja": "P1"}', 'SRID=4326;POINT(135.19 34.70)'),
  ('d9000000-0000-4000-8000-000000000261', 'd9000000-0000-4000-8000-000000000003', '{"en": "I1", "ja": "I1"}', 'SRID=4326;POINT(135.19 34.70)');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('d0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000313', 1, 'd9000000-0000-4000-8000-000000000211', 0, 0),
  ('d0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000313', 2, 'd9000000-0000-4000-8000-000000000212', 60, 60),
  ('d0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000312', 1, 'd9000000-0000-4000-8000-000000000212', 0, 0),
  ('d0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000315', 1, 'd9000000-0000-4000-8000-000000000213', 0, 0),
  ('d0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000314', 1, 'd9000000-0000-4000-8000-000000000214', 0, 0),
  ('d9000000-0000-4000-8000-000000000002', 'd9000000-0000-4000-8000-000000000351', 1, 'd9000000-0000-4000-8000-000000000251', 0, 0),
  ('d9000000-0000-4000-8000-000000000003', 'd9000000-0000-4000-8000-000000000361', 1, 'd9000000-0000-4000-8000-000000000261', 0, 0);

insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('d9000000-0000-4000-8000-000000000511', 'd0000000-0000-4000-8000-000000000001', 'Staff only', 31, '2026-04-01', '2027-03-31'),
  ('d9000000-0000-4000-8000-000000000512', 'd0000000-0000-4000-8000-000000000001', 'Mixed', 31, '2026-04-01', '2027-03-31'),
  ('d9000000-0000-4000-8000-000000000513', 'd0000000-0000-4000-8000-000000000001', 'Inactive', 31, '2026-04-01', '2027-03-31'),
  ('d9000000-0000-4000-8000-000000000514', 'd0000000-0000-4000-8000-000000000001', 'Archived', 31, '2026-04-01', '2027-03-31'),
  ('d9000000-0000-4000-8000-000000000515', 'd0000000-0000-4000-8000-000000000001', 'No trips', 31, '2026-04-01', '2027-03-31'),
  ('d9000000-0000-4000-8000-000000000551', 'd9000000-0000-4000-8000-000000000002', 'Public', 127, '2026-04-01', '2027-03-31'),
  ('d9000000-0000-4000-8000-000000000561', 'd9000000-0000-4000-8000-000000000003', 'Import', 127, '2026-04-01', '2027-03-31');
insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type, reason)
select operator_id, id, '2026-12-31', '2027-01-03', 'removed', 'New year'
  from public.service_calendar
 where id::text like 'd9000000-%';

insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time) values
  ('d9000000-0000-4000-8000-000000000811', 'd0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000313', 'd9000000-0000-4000-8000-000000000511', 3600),
  ('d9000000-0000-4000-8000-000000000812', 'd0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000313', 'd9000000-0000-4000-8000-000000000512', 3600),
  ('d9000000-0000-4000-8000-000000000813', 'd0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000312', 'd9000000-0000-4000-8000-000000000512', 7200),
  ('d9000000-0000-4000-8000-000000000814', 'd0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000314', 'd9000000-0000-4000-8000-000000000513', 3600),
  ('d9000000-0000-4000-8000-000000000815', 'd0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000315', 'd9000000-0000-4000-8000-000000000514', 3600),
  ('d9000000-0000-4000-8000-000000000851', 'd9000000-0000-4000-8000-000000000002', 'd9000000-0000-4000-8000-000000000351', 'd9000000-0000-4000-8000-000000000551', 3600),
  ('d9000000-0000-4000-8000-000000000861', 'd9000000-0000-4000-8000-000000000003', 'd9000000-0000-4000-8000-000000000361', 'd9000000-0000-4000-8000-000000000561', 3600);

-- A running live trip (no pattern) on the hidden route 103 for audience 601, stopping at
-- 211: its members see stop 211 through the live-trip part of stop_access.
insert into public.trip_instance (id, operator_id, service_date, kind, route_id, status) values
  ('d9000000-0000-4000-8000-000000000951', 'd0000000-0000-4000-8000-000000000001', current_date, 'live',
   'd9000000-0000-4000-8000-000000000103', 'active');
insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id, can_see_map) values
  ('d0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000951', 'd0000000-0000-4000-8000-000000000601', true);
insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id) values
  ('d0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000951', 1, 'd9000000-0000-4000-8000-000000000211');

update public.trip_pattern set archived_at = now() where id = 'd9000000-0000-4000-8000-000000000315';
set constraints all immediate;
set constraints all deferred;

-- All ids of operators A, B and C, read as postgres (no RLS). Other operators'
-- rows (e.g. a local import) are left out of the comparison.
create temp table all_calendar as select id from public.service_calendar
 where operator_id in ('d0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000002',
                     'd9000000-0000-4000-8000-000000000003');
create temp table all_exception as select id, calendar_id from public.calendar_exception
 where operator_id in ('d0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000002',
                     'd9000000-0000-4000-8000-000000000003');
create temp table all_stop as select id from public.stop
 where operator_id in ('d0000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000002',
                     'd9000000-0000-4000-8000-000000000003');
grant select on all_calendar, all_exception, all_stop to anon, authenticated;
grant execute on all functions in schema pg_temp to anon, authenticated;

-- Mismatches between the new and the previous answer, as the current user.
create function pg_temp.mismatches(p_kind text) returns integer language plpgsql as $$
declare n integer;
begin
  case p_kind
  when 'calendar_access' then
    select count(*) into n from pg_temp.all_calendar a
     where private.calendar_access(a.id) is distinct from pg_temp.old_calendar_access(a.id);
  when 'calendar_visible' then
    select count(*) into n from pg_temp.all_calendar a
     where private.calendar_visible(a.id) is distinct from (pg_temp.old_calendar_access(a.id) >= 1);
  when 'service_calendar' then
    select count(*) into n from (
      (select id from public.service_calendar where id in (select id from pg_temp.all_calendar)
       except select id from pg_temp.all_calendar a where pg_temp.old_calendar_access(a.id) >= 1)
      union all
      (select id from pg_temp.all_calendar a where pg_temp.old_calendar_access(a.id) >= 1
       except select id from public.service_calendar)) d;
  when 'calendar_exception' then
    select count(*) into n from (
      (select id from public.calendar_exception where id in (select id from pg_temp.all_exception)
       except select id from pg_temp.all_exception a where pg_temp.old_calendar_access(a.calendar_id) >= 1)
      union all
      (select id from pg_temp.all_exception a where pg_temp.old_calendar_access(a.calendar_id) >= 1
       except select id from public.calendar_exception)) d;
  when 'stop_access' then
    select count(*) into n from pg_temp.all_stop a
     where private.stop_access(a.id) is distinct from pg_temp.old_stop_access(a.id);
  when 'stop' then
    select count(*) into n from (
      (select id from public.stop where id in (select id from pg_temp.all_stop)
       except select id from pg_temp.all_stop a where pg_temp.old_stop_access(a.id) >= 1)
      union all
      (select id from pg_temp.all_stop a where pg_temp.old_stop_access(a.id) >= 1
       except select id from public.stop)) d;
  when 'stop_location' then
    select count(*) into n from (
      (select id from public.stop_location where id in (select id from pg_temp.all_stop)
       except select id from pg_temp.all_stop a where pg_temp.old_stop_access(a.id) >= 2)
      union all
      (select id from pg_temp.all_stop a where pg_temp.old_stop_access(a.id) >= 2
       except select id from public.stop_location)) d;
  end case;
  return n;
end;
$$;

create function pg_temp.as_user(p_role text, p_sub text) returns void language sql as $$
  select set_config('role', p_role, true),
         set_config('request.jwt.claims',
           case when p_sub is null then json_build_object('role', p_role)
                else json_build_object('sub', p_sub, 'role', p_role) end::text, true)
$$;

create function pg_temp.visible_calendars() returns text[] language sql as $$
  select array(select c.name from public.service_calendar c
                where c.id::text like 'd9000000-%' or c.id = 'd0000000-0000-4000-8000-000000000501'
                order by c.name)
$$;

-- -----------------------------------------------------------------------------
-- Same answers as before, for each kind of user (7 checks × 8 users)
-- -----------------------------------------------------------------------------
create function pg_temp.same_as_before(p_label text) returns setof text language plpgsql as $$
declare k text;
begin
  foreach k in array array['calendar_access', 'calendar_visible', 'service_calendar', 'calendar_exception',
                           'stop_access', 'stop', 'stop_location'] loop
    return next is(pg_temp.mismatches(k), 0, p_label || ': ' || k || ' as before');
  end loop;
end;
$$;
grant execute on all functions in schema pg_temp to anon, authenticated;

select pg_temp.as_user('anon', null);
select * from pg_temp.same_as_before('not signed in');
select is(pg_temp.visible_calendars(), '{Import,Public}', 'not signed in: only the public and imported operators'' calendars');
reset role;

select pg_temp.as_user('authenticated', 'f9000000-0000-4000-8000-00000000000a');
select * from pg_temp.same_as_before('member rider');
select is(pg_temp.visible_calendars(), '{Import,Mixed,Public,"School days 2026/27"}',
  'member rider: calendars of the audience''s active routes and the public one');
select is((select array_agg(c.name order by c.name) from public.calendar_exception e join public.service_calendar c on c.id = e.calendar_id
            where e.id in (select id from pg_temp.all_exception)),
  '{Import,Mixed,Public,"School days 2026/27"}', 'member rider: exceptions of those calendars only');
select is(private.calendar_access('d9000000-0000-4000-8000-000000000512'), 2::smallint, 'member rider: mixed calendar at map level');
select ok(exists (select 1 from public.stop_location where id = 'd9000000-0000-4000-8000-000000000212'),
  'member rider: location of a stop on the map route');
select ok(not exists (select 1 from public.stop where id in (
  'd9000000-0000-4000-8000-000000000213', 'd9000000-0000-4000-8000-000000000214')),
  'member rider: no stops of archived or inactive patterns');
select is(private.stop_access('d9000000-0000-4000-8000-000000000211'), 1::smallint,
  'member rider: stop of a hidden route seen through a running live trip (arrival times only)');
reset role;

select pg_temp.as_user('authenticated', 'f9000000-0000-4000-8000-00000000000d');
select * from pg_temp.same_as_before('rider of audience without map');
select is(private.calendar_access('d9000000-0000-4000-8000-000000000512'), 1::smallint,
  'rider without map: mixed calendar at arrival-times level');
select ok(exists (select 1 from public.stop where id = 'd9000000-0000-4000-8000-000000000212')
          and not exists (select 1 from public.stop_location where id = 'd9000000-0000-4000-8000-000000000212'),
  'rider without map: the stop, but not its location');
reset role;

select pg_temp.as_user('authenticated', 'f9000000-0000-4000-8000-00000000000c');
select * from pg_temp.same_as_before('rider with revoked membership');
select is(pg_temp.visible_calendars(), '{Import,Public}', 'rider with revoked membership: only public and imported calendars');
reset role;

select pg_temp.as_user('authenticated', 'f9000000-0000-4000-8000-00000000000b');
select * from pg_temp.same_as_before('rider without membership');
select is(pg_temp.visible_calendars(), '{Import,Public}', 'rider without membership: only public and imported calendars');
reset role;

select pg_temp.as_user('authenticated', 'e9000000-0000-4000-8000-000000000001');
select * from pg_temp.same_as_before('editor');
select is(pg_temp.visible_calendars(), '{Archived,Import,Inactive,Mixed,"No trips",Public,"School days 2026/27","Staff only"}',
  'editor: every calendar of the operator and the public one');
reset role;

select pg_temp.as_user('authenticated', 'e9000000-0000-4000-8000-000000000002');
select * from pg_temp.same_as_before('driver');
select is(private.calendar_access('d9000000-0000-4000-8000-000000000514'), 3::smallint, 'driver: calendar of an archived pattern at staff level');
reset role;

select pg_temp.as_user('authenticated', 'e9000000-0000-4000-8000-000000000003');
select * from pg_temp.same_as_before('staff of another operator');
select is(pg_temp.visible_calendars(), '{Import,Public}', 'staff of another operator: their own (public) and the imported calendar');
reset role;

select * from finish();
rollback;
