-- Constraints that encode the design (data-model.md, arrival-alerts.md).
-- Uses the demo operator from seed.sql.
begin;
create extension if not exists pgtap with schema extensions;
select plan(26);

-- Every table in public has RLS; anon has no write privileges.
select is_empty(
  $$ select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity $$,
  'RLS is enabled on every table in public'
);
select is_empty(
  $$ select table_name, privilege_type from information_schema.role_table_grants
     where table_schema = 'public' and grantee in ('anon', 'authenticated')
       and privilege_type in ('TRUNCATE', 'TRIGGER', 'REFERENCES')
     union all
     select table_name, privilege_type from information_schema.role_table_grants
     where table_schema = 'public' and grantee = 'anon'
       and privilege_type in ('INSERT', 'UPDATE', 'DELETE') $$,
  'anon cannot write; nobody but the owner can truncate'
);

-- Seed: the loop serves Kitano-zaka twice.
select is(
  (select count(*) - count(distinct stop_id) from public.pattern_stop
    where pattern_id = 'd0000000-0000-4000-8000-000000000301'),
  1::bigint,
  'seed pattern serves one stop twice'
);

-- Seed: the loop follows roads, and every stop is at its place on the line.
select cmp_ok(
  (select extensions.st_npoints(geom::extensions.geometry) from public.shape
    where id = 'd0000000-0000-4000-8000-000000000401'),
  '>', 50, 'the seed line is more than straight pieces between the stops'
);
select is_empty(
  $$ with point as (
       select n, extensions.st_pointn(g, n)::extensions.geography as place,
              case when n = 1 then 0 else extensions.st_length(extensions.st_makeline(array(
                select extensions.st_pointn(g, i) from generate_series(1, n) i))::extensions.geography) end as m
         from (select geom::extensions.geometry as g from public.shape
                where id = 'd0000000-0000-4000-8000-000000000401') line,
              generate_series(1, extensions.st_npoints(g)) n
     )
     select ps.stop_sequence
       from public.pattern_stop ps join public.stop s on s.id = ps.stop_id
      where ps.pattern_id = 'd0000000-0000-4000-8000-000000000301'
        and not exists (select 1 from point p
                         where abs(p.m - ps.dist_along_shape) < 1 and extensions.st_distance(p.place, s.location) < 8) $$,
  'every seed stop is beside the line at its dist_along_shape'
);

-- trip_instance: unique (service_date, trip_id); route and pattern from the trip.
insert into public.trip_instance (id, operator_id, service_date, kind, trip_id)
values ('d0000000-0000-4000-8000-00000000a001', 'd0000000-0000-4000-8000-000000000001',
        '2026-11-24', 'scheduled', 'd0000000-0000-4000-8000-000000000801');

select is(
  (select route_id from public.trip_instance where id = 'd0000000-0000-4000-8000-00000000a001'),
  'd0000000-0000-4000-8000-000000000101'::uuid,
  'scheduled trip instance gets route_id from its trip'
);

select throws_ok(
  $$ insert into public.trip_instance (operator_id, service_date, kind, trip_id)
     values ('d0000000-0000-4000-8000-000000000001', '2026-11-24', 'scheduled',
             'd0000000-0000-4000-8000-000000000801') $$,
  '23505', null, 'one trip instance per trip and service date'
);

select lives_ok(
  $$ insert into public.trip_instance (operator_id, service_date, kind, trip_id)
     values ('d0000000-0000-4000-8000-000000000001', '2026-11-24', 'scheduled',
             'd0000000-0000-4000-8000-000000000802') $$,
  'the second trip of the day is a separate instance'
);

select throws_ok(
  $$ insert into public.trip_instance (operator_id, service_date, kind, trip_id)
     values ('d0000000-0000-4000-8000-000000000001', '2026-11-25', 'live',
             'd0000000-0000-4000-8000-000000000801') $$,
  '23514', null, 'a live trip instance has no trip_id'
);

update public.trip_instance set progress_m = 500 where id = 'd0000000-0000-4000-8000-00000000a001';
select throws_ok(
  $$ update public.trip_instance set progress_m = 400 where id = 'd0000000-0000-4000-8000-00000000a001' $$,
  '23514', null, 'progress_m only increases'
);

-- stop_event: states move forward only.
insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
select 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000a001', s
from generate_series(1, 6) s;

update public.stop_event set state = 'arrived', arrived_at = now()
 where trip_instance_id = 'd0000000-0000-4000-8000-00000000a001' and stop_sequence = 1;
select throws_ok(
  $$ update public.stop_event set state = 'approaching'
      where trip_instance_id = 'd0000000-0000-4000-8000-00000000a001' and stop_sequence = 1 $$,
  '23514', null, 'stop event cannot go back from arrived to approaching'
);

update public.stop_event set state = 'departed', departed_at = now()
 where trip_instance_id = 'd0000000-0000-4000-8000-00000000a001' and stop_sequence = 1;
select throws_ok(
  $$ update public.stop_event set state = 'passed', passed_at = now(), arrived_at = null
      where trip_instance_id = 'd0000000-0000-4000-8000-00000000a001' and stop_sequence = 1 $$,
  '23514', null, 'departed is final'
);

select throws_ok(
  $$ update public.stop_event set state = 'passed', passed_at = now(), arrived_at = now()
      where trip_instance_id = 'd0000000-0000-4000-8000-00000000a001' and stop_sequence = 2 $$,
  '23514', null, 'passed means never arrived'
);

select throws_ok(
  $$ update public.stop_event set state = 'departed', departed_at = now()
      where trip_instance_id = 'd0000000-0000-4000-8000-00000000a001' and stop_sequence = 3 $$,
  '23514', null, 'departed requires arrived_at'
);

update public.stop_event set state = 'arrived', arrived_at = now()
 where trip_instance_id = 'd0000000-0000-4000-8000-00000000a001' and stop_sequence = 4;
select throws_ok(
  $$ update public.stop_event set state = 'passed', passed_at = now(), arrived_at = null
      where trip_instance_id = 'd0000000-0000-4000-8000-00000000a001' and stop_sequence = 4 $$,
  '23514', null, 'an arrived stop cannot become passed, even when arrived_at is cleared'
);
select is_empty(
  $$ select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'private' and (p.proacl is null or array_to_string(p.proacl, ',') ~ '(^|,)=') $$,
  'no function in private is executable by PUBLIC'
);

-- alert_delivery: one alert per subscription, trip instance, stop and kind.
insert into auth.users (id, is_anonymous) values ('f0000000-0000-4000-8000-0000000000c1', true);
insert into public.device (id) values ('f0000000-0000-4000-8000-0000000000c1');
insert into public.subscription (id, operator_id, device_id, stop_id)
values ('d0000000-0000-4000-8000-00000000b001', 'd0000000-0000-4000-8000-000000000001',
        'f0000000-0000-4000-8000-0000000000c1', 'd0000000-0000-4000-8000-000000000202');

insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, stop_sequence, kind, sent_at)
values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000b001',
        'd0000000-0000-4000-8000-00000000a001', 5, 'approaching', now());

select throws_ok(
  $$ insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, stop_sequence, kind)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000b001',
             'd0000000-0000-4000-8000-00000000a001', 5, 'approaching') $$,
  '23505', null, 'duplicate alert is rejected'
);

select lives_ok(
  $$ insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, stop_sequence, kind)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000b001',
             'd0000000-0000-4000-8000-00000000a001', 5, 'passed') $$,
  'another kind for the same stop is allowed'
);

select throws_ok(
  $$ insert into public.subscription (operator_id, device_id, stop_id)
     values ('d0000000-0000-4000-8000-000000000001', 'f0000000-0000-4000-8000-0000000000c1',
             'd0000000-0000-4000-8000-0000000002ff') $$,
  '23503', null, 'subscription must point to an existing stop'
);

-- i18n text and times of day.
select throws_ok(
  $$ insert into public.route (operator_id, name) values ('d0000000-0000-4000-8000-000000000001', '{"en": 1}') $$,
  '23514', null, 'i18n values must be strings'
);
select throws_ok(
  $$ insert into public.route (operator_id, name) values ('d0000000-0000-4000-8000-000000000001', '"Route"') $$,
  '23514', null, 'i18n text must be an object keyed by language'
);
select throws_ok(
  $$ insert into public.route (operator_id, name) values ('d0000000-0000-4000-8000-000000000001', '{"English": "Route"}') $$,
  '23514', null, 'i18n keys must be language tags'
);
select throws_ok(
  $$ insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000301',
             'd0000000-0000-4000-8000-000000000501', 48 * 3600) $$,
  '23514', null, 'start_time is seconds since midnight, below 48 h'
);

-- Tenant integrity: no references to another operator's rows.
insert into public.operator (id, slug, name) values ('d0000000-0000-4000-8000-0000000000ff', 'other', '{"en": "Other"}');
select throws_ok(
  $$ insert into public.trip_pattern (operator_id, route_id, name)
     values ('d0000000-0000-4000-8000-0000000000ff', 'd0000000-0000-4000-8000-000000000101', 'stolen') $$,
  '23503', null, 'a pattern cannot use another operator''s route'
);

-- Invite code hash is case and dash insensitive.
select is(
  private.hash_invite_code('demo kobe-2026'),
  private.hash_invite_code('DEMO-KOBE-2026'),
  'invite code hash ignores case, spaces and dashes'
);

-- Deleting a whole operator cascades through everything.
delete from public.operator where id = 'd0000000-0000-4000-8000-000000000001';
select is_empty(
  $$ select 1 from public.stop where operator_id = 'd0000000-0000-4000-8000-000000000001' $$,
  'an operator with schedule data can be deleted'
);

select * from finish();
rollback;
