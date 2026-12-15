-- Vehicle, crew and planned end changes notify buspilot_shift
-- (20270128130000_vehicle_shift_notify.sql, server#249). Notifications are
-- only delivered on commit, so they are checked by the engine's database
-- test (engine/test/db/vehicle-shift-notify.test.ts); here: the triggers,
-- their conditions, and that they run.
--
-- Fixture
--   Demo operator and its bus from seed.sql.
begin;
create extension if not exists pgtap with schema extensions;
select plan(12);

select has_trigger('public', 'vehicle', 'notify_shift_change_insert', 'new vehicles notify');
select has_trigger('public', 'vehicle', 'notify_shift_change_update', 'vehicle updates notify');
select has_trigger('public', 'vehicle', 'notify_shift_change_delete', 'deleted vehicles notify');
select has_trigger('public', 'shift_crew', 'notify_shift_change_insert', 'crew joining notifies');
select has_trigger('public', 'shift_crew', 'notify_shift_change_update', 'crew updates notify');
select has_trigger('public', 'shift_crew', 'notify_shift_change_delete', 'crew removed notifies');
select has_trigger('public', 'planned_shift', 'notify_shift_change_update', 'planned shift updates notify');

-- Only what the engine reads.
select ok(
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_shift_change_update' and tgrelid = 'public.vehicle'::regclass))
    ~ 'old\.traccar_device_id IS DISTINCT FROM new\.traccar_device_id' and
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_shift_change_update' and tgrelid = 'public.vehicle'::regclass))
    ~ 'old\.active IS DISTINCT FROM new\.active' and
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_shift_change_update' and tgrelid = 'public.vehicle'::regclass))
    ~ 'old\.sign_in_required IS DISTINCT FROM new\.sign_in_required' and
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_shift_change_update' and tgrelid = 'public.vehicle'::regclass))
    ~ 'old\.operator_id IS DISTINCT FROM new\.operator_id' and
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_shift_change_update' and tgrelid = 'public.vehicle'::regclass))
    !~ 'name|capacity|updated_at',
  'vehicle updates notify on the device, sign-in, active and operator only'
);
select ok(
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_shift_change_update' and tgrelid = 'public.planned_shift'::regclass))
    ~ 'old\.ends_at IS DISTINCT FROM new\.ends_at',
  'planned shifts notify on the planned end only'
);
select ok(
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_shift_change_update' and tgrelid = 'public.shift_crew'::regclass))
    !~ 'tracking',
  'crew updates of tracking do not notify'
);

select lives_ok($$
  update public.vehicle set name = name, sign_in_required = not sign_in_required
   where operator_id = 'd0000000-0000-4000-8000-000000000001'
$$, 'vehicle updates run');
select lives_ok($$
  update public.planned_shift set ends_at = ends_at + interval '1 minute';
  update public.shift_crew set left_at = left_at
$$, 'planned shift and crew updates run');

select * from finish();
rollback;
