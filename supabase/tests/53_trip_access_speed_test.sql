-- Faster access checks for trip instances and their stop events (server#221):
-- 20270118100000_trip_access_speed.sql.
--
-- Visibility must not change: for each kind of user, the new
-- private.trip_instance_access and private.route_access give the same answer
-- as the previous definitions, copied here as pg_temp.old_trip_instance_access
-- and pg_temp.old_route_access, and trip_instance, stop_event and
-- trip_instance_stop show the same rows.
--
-- Fixture, on top of the demo operator A from seed.sql (route 101, invited
-- ETA, audience 601 without map; pattern 301, calendar 501, trips 801 and 802
-- on vehicle 701):
--   route 102  invited_map: audience 601 with map, 602 without   pattern 312
--   route 103  operator default (not public), no audience        pattern 313
--   route 104  inactive, audience 601 with map                   pattern 314
--   scheduled instances of trips 801, 802, 812 (102), 813 (103), 814 (104,
--   vehicle 701)
--   live 961  route 103, audience 601 with map, running
--   live 962  route 101 (invited ETA), audience 601 with map
--   live 963  route 102, audience 601, no longer visible
--   live 964  no route, audience 602 with map
--   live 965  route 104 (inactive), audience 601 without map
-- Operator B, public: route 151, pattern 351, calendar 551, trip 851
-- (scheduled instance 951) and live 966 without audience.
-- Operator C, default visibility invited_map: route 171 (visibility from the
-- default), audience 671 with map, pattern 371, trip 871 (scheduled
-- instance 971). Operator B also has audience 652 (with map) on live 966.
-- The member rider is also in audience 602 (route 102 without map), 671 and
-- 652. B also has a support grant that ran out (not ended).
-- Scheduled instances are 20 days ahead (the engine may have made today's).
-- Every instance has a stop event; the live ones a trip_instance_stop.
-- Users: anonymous (role anon), riders in audience 601, in 602, with a
-- revoked membership in 601 and without membership, editor of A, a driver of
-- A with vehicle 701, a driver of A without a vehicle, owner of B, and a
-- support agent with open support access to A (and ended or run-out access
-- to B), and a signed-in role without a user id. Unknown ids are compared too.
begin;
create extension if not exists pgtap with schema extensions;
select plan(65);

-- -----------------------------------------------------------------------------
-- Previous definitions (20261123111629_row_level_security.sql,
-- 20261126100300_trip_access.sql and later audience rules), for comparison
-- -----------------------------------------------------------------------------
create function pg_temp.old_route_access(p_route_id uuid)
returns smallint language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_operator_id uuid;
  v_active boolean;
  v_visibility public.route_visibility;
  v_can_see_map boolean;
begin
  select r.operator_id, r.active, coalesce(r.visibility, o.default_visibility)
    into v_operator_id, v_active, v_visibility
    from public.route r
    join public.operator o on o.id = r.operator_id
   where r.id = p_route_id;
  if not found then
    return 0;
  end if;
  if v_uid is not null and private.is_staff(v_operator_id) then
    return 3;
  end if;
  if not v_active then
    return 0;
  end if;
  if v_visibility = 'public' then
    return 2;
  end if;
  if v_uid is null then
    return 0;
  end if;
  select bool_or(ar.can_see_map)
    into v_can_see_map
    from public.audience_route ar
    join public.membership m on m.audience_id = ar.audience_id
   where ar.route_id = p_route_id
     and m.device_id = v_uid
     and m.revoked_at is null;
  if v_can_see_map is null then
    return 0;
  end if;
  if v_can_see_map and v_visibility = 'invited_map' then
    return 2;
  end if;
  return 1;
end;
$$;

create function pg_temp.old_trip_instance_access(p_trip_instance_id uuid)
returns smallint language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_ti record;
  v_level smallint := 0;
  v_can_see_map boolean;
  v_eta_only boolean;
begin
  select ti.operator_id, ti.kind, ti.trip_id, ti.route_id, ti.vehicle_id, ti.visible_until
    into v_ti
    from public.trip_instance ti
   where ti.id = p_trip_instance_id;
  if not found then
    return 0;
  end if;
  if v_uid is not null and private.is_staff(v_ti.operator_id) then
    return case when private.staff_trip_access(v_ti.operator_id, v_ti.vehicle_id, v_ti.trip_id) then 3 else 0 end;
  end if;
  if v_ti.visible_until is not null and v_ti.visible_until <= now() then
    return 0;
  end if;
  if v_ti.route_id is not null then
    v_level := pg_temp.old_route_access(v_ti.route_id);
  end if;
  if v_ti.kind = 'live' and v_uid is not null then
    select coalesce(r.visibility, o.default_visibility) = 'invited_eta'
      into v_eta_only
      from public.route r
      join public.operator o on o.id = r.operator_id
     where r.id = v_ti.route_id;
    select bool_or(tia.can_see_map)
      into v_can_see_map
      from public.trip_instance_audience tia
      join public.membership m on m.audience_id = tia.audience_id
     where tia.trip_instance_id = p_trip_instance_id
       and m.device_id = v_uid
       and m.revoked_at is null;
    if v_can_see_map is not null then
      v_level := greatest(v_level, case when v_can_see_map and not coalesce(v_eta_only, false) then 2 else 1 end);
    end if;
  end if;
  return v_level;
end;
$$;

-- -----------------------------------------------------------------------------
-- Fixture
-- -----------------------------------------------------------------------------
insert into auth.users (id) values
  ('e5300000-0000-4000-8000-000000000001'),
  ('e5300000-0000-4000-8000-000000000002'),
  ('e5300000-0000-4000-8000-000000000003'),
  ('e5300000-0000-4000-8000-000000000004'),
  ('e5300000-0000-4000-8000-000000000005');
insert into auth.users (id, is_anonymous) values
  ('f5300000-0000-4000-8000-00000000000a', true),
  ('f5300000-0000-4000-8000-00000000000b', true),
  ('f5300000-0000-4000-8000-00000000000c', true),
  ('f5300000-0000-4000-8000-00000000000d', true);
insert into public.device (id) values
  ('f5300000-0000-4000-8000-00000000000a'),
  ('f5300000-0000-4000-8000-00000000000b'),
  ('f5300000-0000-4000-8000-00000000000c'),
  ('f5300000-0000-4000-8000-00000000000d');

insert into public.operator (id, slug, name, timezone, languages, default_visibility) values
  ('d5300000-0000-4000-8000-000000000002', 'test-public-b53', '{"en": "Public B", "ja": "公開B"}', 'Asia/Tokyo', '{ja,en}', 'public');
insert into public.audience (id, operator_id, name) values
  ('d5300000-0000-4000-8000-000000000602', 'd0000000-0000-4000-8000-000000000001', '{"en": "Times only", "ja": "時刻のみ"}');

insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e5300000-0000-4000-8000-000000000001', 'editor'),
  ('d0000000-0000-4000-8000-000000000001', 'e5300000-0000-4000-8000-000000000002', 'driver'),
  ('d0000000-0000-4000-8000-000000000001', 'e5300000-0000-4000-8000-000000000003', 'driver'),
  ('d5300000-0000-4000-8000-000000000002', 'e5300000-0000-4000-8000-000000000004', 'owner');
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('d0000000-0000-4000-8000-000000000001', 'e5300000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000701');
insert into private.support_agent (user_id) values ('e5300000-0000-4000-8000-000000000005');
insert into public.support_access (operator_id, granted_at, valid_until, ended_at) values
  ('d0000000-0000-4000-8000-000000000001', now() - interval '1 day', now() + interval '6 days', null),
  ('d5300000-0000-4000-8000-000000000002', now() - interval '2 days', now() + interval '5 days', now() - interval '1 hour'),
  ('d5300000-0000-4000-8000-000000000002', now() - interval '9 days', now() - interval '2 days', null);
insert into public.operator (id, slug, name, timezone, languages, default_visibility) values
  ('d5300000-0000-4000-8000-000000000003', 'test-map-c53', '{"en": "Map C", "ja": "地図C"}', 'Asia/Tokyo', '{ja,en}', 'invited_map');
insert into public.audience (id, operator_id, name) values
  ('d5300000-0000-4000-8000-000000000671', 'd5300000-0000-4000-8000-000000000003', '{"en": "Map", "ja": "地図"}'),
  ('d5300000-0000-4000-8000-000000000652', 'd5300000-0000-4000-8000-000000000002', '{"en": "Tour", "ja": "ツアー"}');

insert into public.membership (operator_id, device_id, audience_id, revoked_at) values
  ('d0000000-0000-4000-8000-000000000001', 'f5300000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-000000000601', null),
  ('d0000000-0000-4000-8000-000000000001', 'f5300000-0000-4000-8000-00000000000c', 'd0000000-0000-4000-8000-000000000601', now()),
  ('d0000000-0000-4000-8000-000000000001', 'f5300000-0000-4000-8000-00000000000d', 'd5300000-0000-4000-8000-000000000602', null),
  ('d0000000-0000-4000-8000-000000000001', 'f5300000-0000-4000-8000-00000000000a', 'd5300000-0000-4000-8000-000000000602', null),
  ('d5300000-0000-4000-8000-000000000003', 'f5300000-0000-4000-8000-00000000000a', 'd5300000-0000-4000-8000-000000000671', null),
  ('d5300000-0000-4000-8000-000000000002', 'f5300000-0000-4000-8000-00000000000a', 'd5300000-0000-4000-8000-000000000652', null);

insert into public.route (id, operator_id, name, short_name, visibility, active) values
  ('d5300000-0000-4000-8000-000000000102', 'd0000000-0000-4000-8000-000000000001', '{"en": "Map line", "ja": "地図線"}', 'M', 'invited_map', true),
  ('d5300000-0000-4000-8000-000000000103', 'd0000000-0000-4000-8000-000000000001', '{"en": "Staff line", "ja": "職員線"}', 'S', null, true),
  ('d5300000-0000-4000-8000-000000000104', 'd0000000-0000-4000-8000-000000000001', '{"en": "Old line", "ja": "旧線"}', 'O', null, false),
  ('d5300000-0000-4000-8000-000000000151', 'd5300000-0000-4000-8000-000000000002', '{"en": "Public line", "ja": "公開線"}', 'P', null, true),
  ('d5300000-0000-4000-8000-000000000171', 'd5300000-0000-4000-8000-000000000003', '{"en": "Default line", "ja": "既定線"}', 'D', null, true);
insert into public.audience_route (operator_id, audience_id, route_id, can_see_map) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000601', 'd5300000-0000-4000-8000-000000000102', true),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000601', 'd5300000-0000-4000-8000-000000000104', true),
  ('d0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000602', 'd5300000-0000-4000-8000-000000000102', false),
  ('d5300000-0000-4000-8000-000000000003', 'd5300000-0000-4000-8000-000000000671', 'd5300000-0000-4000-8000-000000000171', true);

insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('d5300000-0000-4000-8000-000000000312', 'd0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000102', 'Map'),
  ('d5300000-0000-4000-8000-000000000313', 'd0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000103', 'Staff'),
  ('d5300000-0000-4000-8000-000000000314', 'd0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000104', 'Old'),
  ('d5300000-0000-4000-8000-000000000351', 'd5300000-0000-4000-8000-000000000002', 'd5300000-0000-4000-8000-000000000151', 'Public'),
  ('d5300000-0000-4000-8000-000000000371', 'd5300000-0000-4000-8000-000000000003', 'd5300000-0000-4000-8000-000000000171', 'Default');
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('d5300000-0000-4000-8000-000000000511', 'd0000000-0000-4000-8000-000000000001', 'All days', 127, '2026-04-01', '2027-12-31'),
  ('d5300000-0000-4000-8000-000000000551', 'd5300000-0000-4000-8000-000000000002', 'All days', 127, '2026-04-01', '2027-12-31'),
  ('d5300000-0000-4000-8000-000000000571', 'd5300000-0000-4000-8000-000000000003', 'All days', 127, '2026-04-01', '2027-12-31');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id) values
  ('d5300000-0000-4000-8000-000000000812', 'd0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000312', 'd5300000-0000-4000-8000-000000000511', 3600, null),
  ('d5300000-0000-4000-8000-000000000813', 'd0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000313', 'd5300000-0000-4000-8000-000000000511', 3600, null),
  ('d5300000-0000-4000-8000-000000000814', 'd0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000314', 'd5300000-0000-4000-8000-000000000511', 3600, 'd0000000-0000-4000-8000-000000000701'),
  ('d5300000-0000-4000-8000-000000000851', 'd5300000-0000-4000-8000-000000000002', 'd5300000-0000-4000-8000-000000000351', 'd5300000-0000-4000-8000-000000000551', 3600, null),
  ('d5300000-0000-4000-8000-000000000871', 'd5300000-0000-4000-8000-000000000003', 'd5300000-0000-4000-8000-000000000371', 'd5300000-0000-4000-8000-000000000571', 3600, null);

insert into public.trip_instance (id, operator_id, service_date, kind, trip_id) values
  ('d5300000-0000-4000-8000-000000000901', 'd0000000-0000-4000-8000-000000000001', current_date + 20, 'scheduled', 'd0000000-0000-4000-8000-000000000801'),
  ('d5300000-0000-4000-8000-000000000902', 'd0000000-0000-4000-8000-000000000001', current_date + 20, 'scheduled', 'd0000000-0000-4000-8000-000000000802'),
  ('d5300000-0000-4000-8000-000000000912', 'd0000000-0000-4000-8000-000000000001', current_date + 20, 'scheduled', 'd5300000-0000-4000-8000-000000000812'),
  ('d5300000-0000-4000-8000-000000000913', 'd0000000-0000-4000-8000-000000000001', current_date + 20, 'scheduled', 'd5300000-0000-4000-8000-000000000813'),
  ('d5300000-0000-4000-8000-000000000914', 'd0000000-0000-4000-8000-000000000001', current_date + 20, 'scheduled', 'd5300000-0000-4000-8000-000000000814'),
  ('d5300000-0000-4000-8000-000000000951', 'd5300000-0000-4000-8000-000000000002', current_date + 20, 'scheduled', 'd5300000-0000-4000-8000-000000000851'),
  ('d5300000-0000-4000-8000-000000000971', 'd5300000-0000-4000-8000-000000000003', current_date + 20, 'scheduled', 'd5300000-0000-4000-8000-000000000871');
insert into public.trip_instance (id, operator_id, service_date, kind, route_id, status, visible_until) values
  ('d5300000-0000-4000-8000-000000000961', 'd0000000-0000-4000-8000-000000000001', current_date, 'live', 'd5300000-0000-4000-8000-000000000103', 'active', null),
  ('d5300000-0000-4000-8000-000000000962', 'd0000000-0000-4000-8000-000000000001', current_date, 'live', 'd0000000-0000-4000-8000-000000000101', 'active', null),
  ('d5300000-0000-4000-8000-000000000963', 'd0000000-0000-4000-8000-000000000001', current_date, 'live', 'd5300000-0000-4000-8000-000000000102', 'active', now() - interval '1 minute'),
  ('d5300000-0000-4000-8000-000000000964', 'd0000000-0000-4000-8000-000000000001', current_date, 'live', null, 'active', null),
  ('d5300000-0000-4000-8000-000000000965', 'd0000000-0000-4000-8000-000000000001', current_date, 'live', 'd5300000-0000-4000-8000-000000000104', 'active', null),
  ('d5300000-0000-4000-8000-000000000966', 'd5300000-0000-4000-8000-000000000002', current_date, 'live', 'd5300000-0000-4000-8000-000000000151', 'active', null);
insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id, can_see_map) values
  ('d0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000961', 'd0000000-0000-4000-8000-000000000601', true),
  ('d0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000962', 'd0000000-0000-4000-8000-000000000601', true),
  ('d0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000963', 'd0000000-0000-4000-8000-000000000601', true),
  ('d0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000964', 'd5300000-0000-4000-8000-000000000602', true),
  ('d0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000965', 'd0000000-0000-4000-8000-000000000601', false),
  ('d5300000-0000-4000-8000-000000000002', 'd5300000-0000-4000-8000-000000000966', 'd5300000-0000-4000-8000-000000000652', true);

insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
select operator_id, id, 1 from public.trip_instance where id::text like 'd5300000-%'
on conflict do nothing;
insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id)
select ti.operator_id, ti.id, 1, s.id
  from public.trip_instance ti
  join lateral (select id from public.stop s where s.operator_id = ti.operator_id limit 1) s on true
 where ti.id::text like 'd5300000-0000-4000-8000-00000000096%'
   and ti.operator_id = 'd0000000-0000-4000-8000-000000000001';
set constraints all immediate;
set constraints all deferred;

-- The fixture's rows, read as postgres (no RLS). Other operators' rows are
-- left out of the comparison.
create temp table all_route as select id from public.route
 where operator_id in ('d0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000002',
                     'd5300000-0000-4000-8000-000000000003');
create temp table all_ti as select id from public.trip_instance
 where operator_id in ('d0000000-0000-4000-8000-000000000001', 'd5300000-0000-4000-8000-000000000002',
                     'd5300000-0000-4000-8000-000000000003');
create temp table all_se as select trip_instance_id, stop_sequence from public.stop_event
 where trip_instance_id in (select id from all_ti);
create temp table all_tis as select trip_instance_id, stop_sequence from public.trip_instance_stop
 where trip_instance_id in (select id from all_ti);
insert into all_route values ('d5300000-0000-4000-8000-0000000001ff');
insert into all_ti values ('d5300000-0000-4000-8000-0000000009ff');
grant select on all_route, all_ti, all_se, all_tis to anon, authenticated;

-- Mismatches between the new and the previous answer, as the current user.
create function pg_temp.mismatches(p_kind text) returns integer language plpgsql as $$
declare n integer;
begin
  case p_kind
  when 'route_access' then
    select count(*) into n from pg_temp.all_route a
     where private.route_access(a.id) is distinct from pg_temp.old_route_access(a.id);
  when 'trip_instance_access' then
    select count(*) into n from pg_temp.all_ti a
     where private.trip_instance_access(a.id) is distinct from pg_temp.old_trip_instance_access(a.id);
  when 'trip_instance' then
    select count(*) into n from (
      (select id from public.trip_instance where id in (select id from pg_temp.all_ti)
       except select id from pg_temp.all_ti a where pg_temp.old_trip_instance_access(a.id) >= 1)
      union all
      (select id from pg_temp.all_ti a where pg_temp.old_trip_instance_access(a.id) >= 1
       except select id from public.trip_instance)) d;
  when 'stop_event' then
    select count(*) into n from (
      (select trip_instance_id, stop_sequence from public.stop_event where trip_instance_id in (select id from pg_temp.all_ti)
       except select trip_instance_id, stop_sequence from pg_temp.all_se a where pg_temp.old_trip_instance_access(a.trip_instance_id) >= 1)
      union all
      (select trip_instance_id, stop_sequence from pg_temp.all_se a where pg_temp.old_trip_instance_access(a.trip_instance_id) >= 1
       except select trip_instance_id, stop_sequence from public.stop_event)) d;
  when 'trip_instance_stop' then
    select count(*) into n from (
      (select trip_instance_id, stop_sequence from public.trip_instance_stop where trip_instance_id in (select id from pg_temp.all_ti)
       except select trip_instance_id, stop_sequence from pg_temp.all_tis a where pg_temp.old_trip_instance_access(a.trip_instance_id) >= 1)
      union all
      (select trip_instance_id, stop_sequence from pg_temp.all_tis a where pg_temp.old_trip_instance_access(a.trip_instance_id) >= 1
       except select trip_instance_id, stop_sequence from public.trip_instance_stop)) d;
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

-- -----------------------------------------------------------------------------
-- Same answers as before, for each kind of user (5 checks × 11 users)
-- -----------------------------------------------------------------------------
create function pg_temp.same_as_before(p_label text) returns setof text language plpgsql as $$
declare k text;
begin
  foreach k in array array['route_access', 'trip_instance_access', 'trip_instance', 'stop_event',
                           'trip_instance_stop'] loop
    return next is(pg_temp.mismatches(k), 0, p_label || ': ' || k || ' as before');
  end loop;
end;
$$;
grant execute on all functions in schema pg_temp to anon, authenticated;

select pg_temp.as_user('anon', null);
select * from pg_temp.same_as_before('not signed in');
select is(private.trip_instance_access('d5300000-0000-4000-8000-000000000951'), 2::smallint,
  'not signed in: a trip on a public route, with the map');
select is(private.trip_instance_access('d5300000-0000-4000-8000-000000000913'), 0::smallint,
  'not signed in: nothing of an invited route');
reset role;

select pg_temp.as_user('authenticated', 'f5300000-0000-4000-8000-00000000000a');
select * from pg_temp.same_as_before('member rider');
select is(private.trip_instance_access('d5300000-0000-4000-8000-000000000961'), 1::smallint,
  'member rider: a live trip for the audience on a route with the operator''s default (invited ETA), arrival times only');
select is(private.trip_instance_access('d5300000-0000-4000-8000-000000000962'), 1::smallint,
  'member rider: a live trip on an invited-ETA route, arrival times only');
select is(private.trip_instance_access('d5300000-0000-4000-8000-000000000963'), 0::smallint,
  'member rider: nothing of a trip no longer visible');
select is(private.trip_instance_access('d5300000-0000-4000-8000-000000000971'), 2::smallint,
  'member rider: map on a route that is invited_map by the operator''s default');
select is(private.trip_instance_access('d5300000-0000-4000-8000-000000000966'), 2::smallint,
  'member rider: a live trip with audiences on a public route');
reset role;

select pg_temp.as_user('authenticated', 'f5300000-0000-4000-8000-00000000000d');
select * from pg_temp.same_as_before('rider of audience without map');
select is(private.trip_instance_access('d5300000-0000-4000-8000-000000000964'), 2::smallint,
  'rider without map: a live trip without route for the audience, with the map');
reset role;

select pg_temp.as_user('authenticated', 'f5300000-0000-4000-8000-00000000000c');
select * from pg_temp.same_as_before('rider with revoked membership');
reset role;

select pg_temp.as_user('authenticated', null);
select * from pg_temp.same_as_before('signed-in role without user id');
reset role;

select pg_temp.as_user('authenticated', 'f5300000-0000-4000-8000-00000000000b');
select * from pg_temp.same_as_before('rider without membership');
reset role;

select pg_temp.as_user('authenticated', 'e5300000-0000-4000-8000-000000000001');
select * from pg_temp.same_as_before('editor');
reset role;

select pg_temp.as_user('authenticated', 'e5300000-0000-4000-8000-000000000002');
select * from pg_temp.same_as_before('driver with a vehicle');
reset role;

select pg_temp.as_user('authenticated', 'e5300000-0000-4000-8000-000000000003');
select * from pg_temp.same_as_before('driver without a vehicle');
reset role;

select pg_temp.as_user('authenticated', 'e5300000-0000-4000-8000-000000000004');
select * from pg_temp.same_as_before('owner of another operator');
reset role;

select pg_temp.as_user('authenticated', 'e5300000-0000-4000-8000-000000000005');
select * from pg_temp.same_as_before('support agent');
select is(private.trip_instance_access('d5300000-0000-4000-8000-000000000913'), 3::smallint,
  'support agent: staff level while the operator''s support access is open');
select is(private.trip_instance_access('d5300000-0000-4000-8000-000000000951'), 2::smallint,
  'support agent: rider level once the support access has ended or run out');
reset role;

select * from finish();
rollback;
