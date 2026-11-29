-- vehicle_state stores coordinates only on a trip or after it, inside the
-- trip window (20261129200000_privacy_windows.sql, server#17).
begin;
create extension if not exists pgtap with schema extensions;
select plan(9);

insert into public.operator (id, slug, name) values
  ('ad000000-0000-4000-8000-000000000001', 'privacy-test', '{"en": "Privacy test"}');
insert into public.stop (id, operator_id, name, location) values
  ('ad000000-0000-4000-8000-0000000000b1', 'ad000000-0000-4000-8000-000000000001', '{"en": "Start"}', 'SRID=4326;POINT(135.7 35.0)');
insert into public.vehicle (id, operator_id, name) values
  ('ad000000-0000-4000-8000-0000000000c1', 'ad000000-0000-4000-8000-000000000001', 'V1');

select lives_ok(
  $$insert into public.vehicle_state (vehicle_id, operator_id, phase, recorded_at)
    values ('ad000000-0000-4000-8000-0000000000c1', 'ad000000-0000-4000-8000-000000000001', 'off_duty', now())$$,
  'off duty: last seen only'
);

select throws_ok(
  $$update public.vehicle_state set location = 'SRID=4326;POINT(135.7 35.0)'
     where vehicle_id = 'ad000000-0000-4000-8000-0000000000c1'$$,
  '23514', null, 'off duty: no location'
);

select throws_ok(
  $$update public.vehicle_state set speed_kmh = 20
     where vehicle_id = 'ad000000-0000-4000-8000-0000000000c1'$$,
  '23514', null, 'off duty: no motion either'
);

select throws_ok(
  $$update public.vehicle_state set phase = 'at_start_stop', location = 'SRID=4326;POINT(135.7 35.0)'
     where vehicle_id = 'ad000000-0000-4000-8000-0000000000c1'$$,
  '23514', null, 'at the start stop: the stop, not coordinates'
);

select lives_ok(
  $$update public.vehicle_state set phase = 'at_start_stop', at_stop_id = 'ad000000-0000-4000-8000-0000000000b1'
     where vehicle_id = 'ad000000-0000-4000-8000-0000000000c1'$$,
  'at the start stop: names the stop'
);

select throws_ok(
  $$update public.vehicle_state set phase = 'on_trip'
     where vehicle_id = 'ad000000-0000-4000-8000-0000000000c1'$$,
  '23514', null, 'a stop only while at the start stop'
);

select lives_ok(
  $$update public.vehicle_state set phase = 'on_trip', at_stop_id = null, location = 'SRID=4326;POINT(135.7 35.0)', speed_kmh = 20
     where vehicle_id = 'ad000000-0000-4000-8000-0000000000c1'$$,
  'on a trip: location'
);

select throws_ok(
  $$update public.vehicle_state set phase = 'unknown' where vehicle_id = 'ad000000-0000-4000-8000-0000000000c1'$$,
  '23514', null, 'only known phases'
);

select throws_ok(
  $$insert into public.vehicle_state (vehicle_id, operator_id, recorded_at)
    values ('ad000000-0000-4000-8000-0000000000c1', 'ad000000-0000-4000-8000-000000000001', now())
    on conflict (vehicle_id) do nothing$$,
  '23502', null, 'the phase is required'
);

select * from finish();
rollback;
