-- Trip instance changes notify buspilot_live with the instance id
-- (20270120100000_live_trip_instance_ids.sql, server#241). Notifications are
-- only delivered on commit, so the payloads are checked by the engine's
-- database test (engine/test/db/live-instance-ids.test.ts); here: the
-- triggers, and that every one of them runs.
--
-- Fixture
--   Demo operator, its pattern and stops from seed.sql; live trip LT with
--   two planned stops.
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

select has_trigger('public', 'trip_instance', 'notify_live_change_insert', 'trip instance inserts notify');
select has_trigger('public', 'trip_instance', 'notify_live_change_delete', 'trip instance deletes notify');
select has_trigger('public', 'trip_instance', 'notify_live_change_truncate', 'trip instance truncates notify');
select has_trigger('public', 'trip_instance', 'notify_live_change_update', 'trip instance updates notify');
select hasnt_trigger('public', 'trip_instance', 'notify_live_change_insert_delete', 'the table-name trigger is gone');
select ok(
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_live_change_update' and tgrelid = 'public.trip_instance'::regclass))
    ~ 'notify_live_trip_instance\(\)' and
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_live_change_update' and tgrelid = 'public.trip_instance'::regclass))
    !~ 'progress_m',
  'updates notify the id, not on progress'
);
select ok(
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_live_change_insert' and tgrelid = 'public.trip_instance'::regclass))
    ~ 'REFERENCING NEW TABLE AS new_rows',
  'inserts read the ids from the transition table'
);
select hasnt_trigger('public', 'trip_instance_stop', 'notify_live_change', 'the planned stops'' table-name trigger is gone');
select has_trigger('public', 'trip_instance_stop', 'notify_live_change_update', 'planned stop updates notify');

select lives_ok($$
  insert into public.trip_instance (id, operator_id, service_date, kind, started_by, title)
  values ('b5500000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', current_date + 1, 'live', 'driver', '{"en": "LT"}')
$$, 'insert runs');
select lives_ok($$
  insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id)
  select 'd0000000-0000-4000-8000-000000000001', 'b5500000-0000-4000-8000-000000000001', ps.stop_sequence, ps.stop_id
    from public.pattern_stop ps
   where ps.pattern_id = 'd0000000-0000-4000-8000-000000000301'
   order by ps.stop_sequence limit 2
$$, 'planned stop insert runs');
select lives_ok($$
  update public.trip_instance_stop set planned_arrival = now() + interval '1 day'
   where trip_instance_id = 'b5500000-0000-4000-8000-000000000001';
  update public.trip_instance set title = '{"en": "LT2"}' where id = 'b5500000-0000-4000-8000-000000000001'
$$, 'updates run');
select lives_ok($$
  delete from public.trip_instance_stop where trip_instance_id = 'b5500000-0000-4000-8000-000000000001'
$$, 'planned stop delete runs');
select lives_ok($$
  delete from public.trip_instance where id = 'b5500000-0000-4000-8000-000000000001'
$$, 'delete runs');

select * from finish();
rollback;
