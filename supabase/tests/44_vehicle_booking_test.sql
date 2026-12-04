-- Vehicle booking calendar (server#156, 20261231100000_vehicle_booking.sql):
-- no overlapping bookings or blocks per vehicle (23P01,
-- vehicle_booking_no_overlap), the booking role (owners, editors,
-- staff_role.can_book), staff read, drivers log their own trips, riders and
-- other operators see nothing.
begin;
create extension if not exists pgtap with schema extensions;
select plan(67);

-- =============================================================================
-- Setup
-- =============================================================================
-- Operator 1 is the seed operator (vehicle 0701); operator 2 is another one.
insert into public.operator (id, slug, name) values
  ('e1560000-0000-4000-8000-0000000000f2', 'booking-other', '{"en": "Other"}');
insert into public.vehicle (id, operator_id, name) values
  ('e1560000-0000-4000-8000-000000000702', 'd0000000-0000-4000-8000-000000000001', 'Bus 2'),
  ('e1560000-0000-4000-8000-000000000703', 'e1560000-0000-4000-8000-0000000000f2', 'Other bus');

insert into auth.users (id) values
  ('e1560000-0000-4000-8000-000000000001'),  -- owner
  ('e1560000-0000-4000-8000-000000000002'),  -- editor
  ('e1560000-0000-4000-8000-000000000003'),  -- driver with can_book (a coach)
  ('e1560000-0000-4000-8000-000000000004'),  -- driver
  ('e1560000-0000-4000-8000-000000000005'),  -- another driver
  ('e1560000-0000-4000-8000-000000000006');  -- owner of operator 2
insert into auth.users (id, is_anonymous) values ('e1560000-0000-4000-8000-00000000000a', true);  -- rider

insert into public.staff_role (operator_id, user_id, role, can_book) values
  ('d0000000-0000-4000-8000-000000000001', 'e1560000-0000-4000-8000-000000000001', 'owner', false),
  ('d0000000-0000-4000-8000-000000000001', 'e1560000-0000-4000-8000-000000000002', 'editor', false),
  ('d0000000-0000-4000-8000-000000000001', 'e1560000-0000-4000-8000-000000000003', 'driver', true),
  ('d0000000-0000-4000-8000-000000000001', 'e1560000-0000-4000-8000-000000000004', 'driver', false),
  ('d0000000-0000-4000-8000-000000000001', 'e1560000-0000-4000-8000-000000000005', 'driver', false),
  ('e1560000-0000-4000-8000-0000000000f2', 'e1560000-0000-4000-8000-000000000006', 'owner', false);

-- =============================================================================
-- Schema
-- =============================================================================
select ok(
  exists (select 1 from pg_extension where extname = 'btree_gist'),
  'btree_gist is installed'
);
select is(
  (select contype::text from pg_constraint
    where conrelid = 'public.vehicle_booking'::regclass and conname = 'vehicle_booking_no_overlap'),
  'x', 'vehicle_booking_no_overlap is an exclusion constraint'
);
select ok(
  not has_table_privilege('anon', 'public.vehicle_booking', 'select,insert,update,delete'),
  'anon holds no privilege on vehicle_booking'
);
select ok(
  exists (select 1 from private.operator_row_limit
           where table_name = 'vehicle_booking' and per_day and key = 'vehicle_bookings_per_day'),
  'bookings count towards a per-day row limit'
);

-- =============================================================================
-- Owner: book, clash, cancel
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-000000000001", "role": "authenticated"}', true);

select lives_ok(
  $$ insert into public.vehicle_booking (id, operator_id, vehicle_id, starts_at, ends_at, purpose, driver_id, contact, created_by)
     values ('e1560000-0000-4000-8000-0000000001b1', 'd0000000-0000-4000-8000-000000000001',
             'd0000000-0000-4000-8000-000000000701',
             '2030-05-10 10:00+09', '2030-05-10 12:00+09', 'U-15 away game, Kobe',
             'e1560000-0000-4000-8000-000000000004', 'Coach Tanaka',
             'e1560000-0000-4000-8000-000000000006') $$,
  'an owner books a vehicle'
);
select is(
  (select created_by from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b1'),
  'e1560000-0000-4000-8000-000000000001'::uuid,
  'created_by is the caller, not what the app sent'
);
select is(
  (select during from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b1'),
  tstzrange('2030-05-10 10:00+09', '2030-05-10 12:00+09', '[)'),
  'during is [starts_at, ends_at)'
);
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701',
             '2030-05-10 11:00+09', '2030-05-10 13:00+09', 'Choir trip') $$,
  '23P01', 'conflicting key value violates exclusion constraint "vehicle_booking_no_overlap"',
  'an overlapping booking of the same vehicle is refused with 23P01'
);
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701',
             '2030-05-10 09:00+09', '2030-05-10 15:00+09', 'Covers the whole booking') $$,
  '23P01', null,
  'a booking around an existing one is refused'
);
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, kind, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701', 'block',
             '2030-05-09 00:00+09', '2030-05-11 00:00+09', '車検') $$,
  '23P01', null,
  'a block over a booking is refused'
);
select lives_ok(
  $$ insert into public.vehicle_booking (id, operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('e1560000-0000-4000-8000-0000000001b2', 'd0000000-0000-4000-8000-000000000001',
             'd0000000-0000-4000-8000-000000000701',
             '2030-05-10 12:00+09', '2030-05-10 14:00+09', 'Afternoon trip') $$,
  'a booking that starts when the previous one ends is accepted'
);
select lives_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'e1560000-0000-4000-8000-000000000702',
             '2030-05-10 11:00+09', '2030-05-10 13:00+09', 'Choir trip') $$,
  'the same time on another vehicle is accepted'
);
select lives_ok(
  $$ insert into public.vehicle_booking (id, operator_id, vehicle_id, kind, starts_at, ends_at, purpose)
     values ('e1560000-0000-4000-8000-0000000001b3', 'd0000000-0000-4000-8000-000000000001',
             'd0000000-0000-4000-8000-000000000701', 'block',
             '2030-06-01 00:00+09', '2030-06-04 00:00+09', '車検') $$,
  'an owner blocks a vehicle for inspection'
);
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701',
             '2030-06-02 08:00+09', '2030-06-02 10:00+09', 'Trip during inspection') $$,
  '23P01', null,
  'a booking during a block is refused'
);
select throws_ok(
  $$ update public.vehicle_booking set ends_at = '2030-05-10 13:00+09'
      where id = 'e1560000-0000-4000-8000-0000000001b1' $$,
  '23P01', null,
  'moving a booking onto another one is refused'
);

-- Cancel: the slot is free again, the booking stays.
update public.vehicle_booking set cancelled_at = '2020-01-01 00:00+09' where id = 'e1560000-0000-4000-8000-0000000001b1';
select is(
  (select cancelled_at from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b1'),
  now(), 'cancelled_at is the server''s time, not what the app sent'
);
select is(
  (select cancelled_by from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b1'),
  'e1560000-0000-4000-8000-000000000001'::uuid,
  'cancelled_by is the caller'
);
select lives_ok(
  $$ insert into public.vehicle_booking (id, operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('e1560000-0000-4000-8000-0000000001b4', 'd0000000-0000-4000-8000-000000000001',
             'd0000000-0000-4000-8000-000000000701',
             '2030-05-10 10:00+09', '2030-05-10 11:00+09', 'Takes the cancelled slot') $$,
  'a cancelled booking no longer blocks the vehicle'
);
select throws_ok(
  $$ update public.vehicle_booking set cancelled_at = null where id = 'e1560000-0000-4000-8000-0000000001b1' $$,
  '23P01', null,
  'undoing a cancellation that now clashes is refused'
);

-- Checks.
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701',
             '2030-07-01 12:00+09', '2030-07-01 10:00+09', 'Backwards') $$,
  '23514', null, 'a booking must end after it starts'
);
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701',
             '2030-07-01 10:00+09', '2030-07-01 12:00+09', '   ') $$,
  '23514', null, 'a booking needs a purpose'
);
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701',
             '2030-07-01 10:00+09', '2030-07-01 12:00+09', repeat('x', 201)) $$,
  '23514', null, 'a purpose longer than 200 characters is refused'
);
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, kind, starts_at, ends_at, purpose, driver_id)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701', 'block',
             '2030-07-01 10:00+09', '2030-07-01 12:00+09', 'Repair', 'e1560000-0000-4000-8000-000000000004') $$,
  '23514', null, 'a block has no driver'
);
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose, driver_id)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701',
             '2030-07-01 10:00+09', '2030-07-01 12:00+09', 'Trip', 'e1560000-0000-4000-8000-000000000006') $$,
  '23503', null, 'the driver must be staff of the operator'
);
select throws_ok(
  $$ update public.vehicle_booking set operator_id = 'e1560000-0000-4000-8000-0000000000f2'
      where id = 'e1560000-0000-4000-8000-0000000001b2' $$,
  '23514', null, 'a booking cannot move to another operator'
);

update public.vehicle_booking
   set created_by = 'e1560000-0000-4000-8000-000000000006',
       logged_by = 'e1560000-0000-4000-8000-000000000006',
       logged_at = '2020-01-01 00:00+09',
       cancelled_by = 'e1560000-0000-4000-8000-000000000006'
 where id = 'e1560000-0000-4000-8000-0000000001b2';
select results_eq(
  $$ select created_by, logged_by, logged_at, cancelled_by from public.vehicle_booking
      where id = 'e1560000-0000-4000-8000-0000000001b2' $$,
  $$ values ('e1560000-0000-4000-8000-000000000001'::uuid, null::uuid, null::timestamptz, null::uuid) $$,
  'an update cannot set created_by, logged_by, logged_at or cancelled_by'
);
update public.vehicle_booking set cancelled_at = '2030-01-01 00:00+09'
 where id = 'e1560000-0000-4000-8000-0000000001b1';
select is(
  (select cancelled_at from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b1'),
  now(), 'a cancelled booking keeps its cancel time'
);

-- =============================================================================
-- Editor and a driver with can_book: book, edit, cancel; delete is the editor's
-- =============================================================================
select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select lives_ok(
  $$ insert into public.vehicle_booking (id, operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('e1560000-0000-4000-8000-0000000001b5', 'd0000000-0000-4000-8000-000000000001',
             'e1560000-0000-4000-8000-000000000702',
             '2030-05-11 08:00+09', '2030-05-11 18:00+09', 'Excursion') $$,
  'an editor books a vehicle'
);

select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-000000000003", "role": "authenticated"}', true);
select lives_ok(
  $$ insert into public.vehicle_booking (id, operator_id, vehicle_id, starts_at, ends_at, purpose, driver_id)
     values ('e1560000-0000-4000-8000-0000000001b6', 'd0000000-0000-4000-8000-000000000001',
             'e1560000-0000-4000-8000-000000000702',
             '2030-05-12 08:00+09', '2030-05-12 18:00+09', 'Team practice match',
             'e1560000-0000-4000-8000-000000000003') $$,
  'a driver with can_book books a vehicle'
);
update public.vehicle_booking set purpose = 'Practice match, Ashiya' where id = 'e1560000-0000-4000-8000-0000000001b5';
select is(
  (select purpose from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b5'),
  'Practice match, Ashiya', 'a driver with can_book edits a booking'
);
delete from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b5';
select is(
  (select count(*)::int from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b5'),
  1, 'a driver with can_book cannot delete (cancel instead)'
);
select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
delete from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b5';
select is(
  (select count(*)::int from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b5'),
  0, 'an editor deletes a booking'
);

-- =============================================================================
-- A driver without the booking role: reads, cannot write
-- =============================================================================
select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-000000000004", "role": "authenticated"}', true);
select is(
  (select count(*)::int from public.vehicle_booking),
  6, 'a driver reads the operator''s calendar (bookings and blocks, cancelled ones too)'
);
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701',
             '2030-08-01 10:00+09', '2030-08-01 12:00+09', 'Own trip') $$,
  '42501', null, 'a driver cannot book'
);
update public.vehicle_booking set purpose = 'changed by a driver' where id = 'e1560000-0000-4000-8000-0000000001b2';
delete from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b2';
select ok(
  not has_function_privilege('authenticated', 'private.vehicle_booking_stamp()', 'execute'),
  'the API roles cannot run the stamp trigger function directly'
);
-- A driver cannot give themself the booking role.
update public.staff_role set can_book = true
 where operator_id = 'd0000000-0000-4000-8000-000000000001' and user_id = 'e1560000-0000-4000-8000-000000000004';

reset role;
select is(
  (select purpose from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b2'),
  'Afternoon trip', 'a driver''s update changes nothing'
);
select is(
  (select count(*)::int from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001b2'),
  1, 'a driver''s delete changes nothing'
);
select is(
  (select can_book from public.staff_role
    where operator_id = 'd0000000-0000-4000-8000-000000000001' and user_id = 'e1560000-0000-4000-8000-000000000004'),
  false, 'a driver cannot set can_book on their own role'
);

-- =============================================================================
-- Trip log by the driver
-- =============================================================================
-- Past bookings, inserted as the service side (no JWT): what it sends is kept.
select set_config('request.jwt.claims', '', true);
insert into public.vehicle_booking (id, operator_id, vehicle_id, starts_at, ends_at, purpose, driver_id) values
  ('e1560000-0000-4000-8000-0000000001c5', 'd0000000-0000-4000-8000-000000000001',
   'd0000000-0000-4000-8000-000000000701', '2026-01-14 08:00+09', '2026-01-14 18:00+09', 'No driver yet', null),
  ('e1560000-0000-4000-8000-0000000001c1', 'd0000000-0000-4000-8000-000000000001',
   'd0000000-0000-4000-8000-000000000701', '2026-01-10 08:00+09', '2026-01-10 18:00+09', 'Away game',
   'e1560000-0000-4000-8000-000000000004'),
  ('e1560000-0000-4000-8000-0000000001c2', 'd0000000-0000-4000-8000-000000000001',
   'd0000000-0000-4000-8000-000000000701', '2026-01-11 08:00+09', '2026-01-11 18:00+09', 'Someone else''s trip',
   'e1560000-0000-4000-8000-000000000005');
insert into public.vehicle_booking (id, operator_id, vehicle_id, starts_at, ends_at, purpose, driver_id, cancelled_at) values
  ('e1560000-0000-4000-8000-0000000001c3', 'd0000000-0000-4000-8000-000000000001',
   'd0000000-0000-4000-8000-000000000701', '2026-01-12 08:00+09', '2026-01-12 18:00+09', 'Cancelled trip',
   'e1560000-0000-4000-8000-000000000004', '2026-01-05 10:00+09');
insert into public.vehicle_booking (id, operator_id, vehicle_id, kind, starts_at, ends_at, purpose) values
  ('e1560000-0000-4000-8000-0000000001c4', 'd0000000-0000-4000-8000-000000000001',
   'd0000000-0000-4000-8000-000000000701', 'block', '2026-01-13 08:00+09', '2026-01-13 18:00+09', 'Tyre change');
update public.vehicle_booking set driver_id = 'e1560000-0000-4000-8000-000000000004'
 where id = 'e1560000-0000-4000-8000-0000000001b2';
insert into public.vehicle_booking (id, operator_id, vehicle_id, starts_at, ends_at, purpose, created_by) values
  ('e1560000-0000-4000-8000-0000000001c6', 'd0000000-0000-4000-8000-000000000001',
   'e1560000-0000-4000-8000-000000000702', '2026-01-15 08:00+09', '2026-01-15 18:00+09', 'Imported',
   'e1560000-0000-4000-8000-000000000002');
select is(
  (select created_by from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001c6'),
  'e1560000-0000-4000-8000-000000000002'::uuid,
  'the service side keeps the created_by it sends'
);
select is(
  (select cancelled_at from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001c3'),
  '2026-01-05 10:00+09'::timestamptz,
  'the service side keeps the cancelled_at it sends'
);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-000000000004", "role": "authenticated"}', true);

select lives_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c1', 132.5, 18.2, '  left mirror scratched ') $$,
  'the driver logs their trip'
);
select results_eq(
  $$ select log_km, log_fuel_litres, log_notes, logged_by, logged_at is not null
       from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001c1' $$,
  $$ values (132.5::numeric, 18.2::numeric, 'left mirror scratched'::text,
             'e1560000-0000-4000-8000-000000000004'::uuid, true) $$,
  'the log is stored with who wrote it and when'
);
select is(
  (select purpose from public.vehicle_booking where id = 'e1560000-0000-4000-8000-0000000001c1'),
  'Away game', 'logging leaves the booking itself unchanged'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c2', 10, null, null) $$,
  '42501', 'booking not found or not allowed', 'a driver cannot log another driver''s trip'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c5', 10, null, null) $$,
  '42501', 'booking not found or not allowed', 'a driver cannot log a booking without a driver'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c4', 10, null, null) $$,
  '42501', 'booking not found or not allowed', 'a driver without the booking role gets 42501 for a block'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001ff', 10, null, null) $$,
  '42501', 'booking not found or not allowed', 'an unknown booking is refused like a foreign one'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001b2', 10, null, null) $$,
  '22023', 'the booking has not started yet', 'a future booking cannot be logged'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c3', 10, null, null) $$,
  '22023', 'the booking is cancelled', 'a cancelled booking cannot be logged'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c1', -5, null, null) $$,
  '23514', null, 'negative km are refused'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c1', 10, null, repeat('x', 2001)) $$,
  '23514', null, 'notes longer than 2000 characters are refused'
);

-- A booker logs any trip; a block has no log.
select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-000000000003", "role": "authenticated"}', true);
select lives_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c2', 40, 6, null) $$,
  'a driver with can_book logs another driver''s trip'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c4', 10, null, null) $$,
  '22023', 'only bookings have a trip log', 'a block has no trip log'
);

-- =============================================================================
-- Owners grant the booking role
-- =============================================================================
select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
update public.staff_role set can_book = true
 where operator_id = 'd0000000-0000-4000-8000-000000000001' and user_id = 'e1560000-0000-4000-8000-000000000005';
select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
select is(
  (select can_book from public.staff_role
    where operator_id = 'd0000000-0000-4000-8000-000000000001' and user_id = 'e1560000-0000-4000-8000-000000000005'),
  false, 'an editor cannot set can_book'
);
update public.staff_role set can_book = true
 where operator_id = 'd0000000-0000-4000-8000-000000000001' and user_id = 'e1560000-0000-4000-8000-000000000005';
select is(
  (select can_book from public.staff_role
    where operator_id = 'd0000000-0000-4000-8000-000000000001' and user_id = 'e1560000-0000-4000-8000-000000000005'),
  true, 'an owner sets can_book'
);
select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-000000000005", "role": "authenticated"}', true);
select lives_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'e1560000-0000-4000-8000-000000000702',
             '2030-09-01 08:00+09', '2030-09-01 18:00+09', 'Club outing') $$,
  'once granted, the driver books'
);

-- The app review account never gets the booking role.
reset role;
insert into auth.users (id) values ('e1560000-0000-4000-8000-000000000007');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e1560000-0000-4000-8000-000000000007', 'driver');
insert into private.review_account (user_id, operator_id) values
  ('e1560000-0000-4000-8000-000000000007', 'd0000000-0000-4000-8000-000000000001');
select throws_ok(
  $$ update public.staff_role set can_book = true
      where operator_id = 'd0000000-0000-4000-8000-000000000001' and user_id = 'e1560000-0000-4000-8000-000000000007' $$,
  '42501', 'an app review account cannot book vehicles', 'the app review account cannot get can_book'
);
set local role authenticated;

-- =============================================================================
-- Another operator's staff, riders, anon
-- =============================================================================
select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-000000000006", "role": "authenticated"}', true);
select is(
  (select count(*)::int from public.vehicle_booking where operator_id = 'd0000000-0000-4000-8000-000000000001'),
  0, 'staff of another operator see none of its bookings'
);
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701',
             '2030-10-01 08:00+09', '2030-10-01 18:00+09', 'Borrowing') $$,
  '42501', null, 'staff of another operator cannot book its vehicles'
);
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('e1560000-0000-4000-8000-0000000000f2', 'd0000000-0000-4000-8000-000000000701',
             '2030-10-01 08:00+09', '2030-10-01 18:00+09', 'Borrowing') $$,
  '23503', null, 'a booking cannot use another operator''s vehicle'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c1', 1, null, null) $$,
  '42501', 'booking not found or not allowed', 'staff of another operator cannot log its trips'
);
select lives_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('e1560000-0000-4000-8000-0000000000f2', 'e1560000-0000-4000-8000-000000000703',
             '2030-05-10 10:00+09', '2030-05-10 12:00+09', 'Own bus, same time') $$,
  'another operator books its own vehicle at the same time'
);

select set_config('request.jwt.claims', '{"sub": "e1560000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select is((select count(*)::int from public.vehicle_booking), 0, 'a rider sees no bookings');
select throws_ok(
  $$ insert into public.vehicle_booking (operator_id, vehicle_id, starts_at, ends_at, purpose)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000701',
             '2030-11-01 08:00+09', '2030-11-01 18:00+09', 'Rider') $$,
  '42501', null, 'a rider cannot book'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c1', 1, null, null) $$,
  '42501', 'booking not found or not allowed', 'a rider cannot log a trip'
);

reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);
select throws_ok(
  $$ select count(*) from public.vehicle_booking $$,
  '42501', null, 'anon cannot read bookings'
);
select throws_ok(
  $$ select public.log_vehicle_booking('e1560000-0000-4000-8000-0000000001c1', 1, null, null) $$,
  '42501', null, 'anon cannot call log_vehicle_booking'
);
reset role;

select * from finish();
rollback;
