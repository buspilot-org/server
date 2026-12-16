-- Vehicle, crew and planned end changes notify the engine's shift reload
-- (server#249).
--
-- The engine reloaded its open shifts every SHIFT_RELOAD_SECONDS (30 s),
-- 28.5k times in 11 days on the demo, although shift changes notify
-- buspilot_shift (20261130100000_shifts.sql). The timer covered what did not
-- notify:
--
-- - Vehicles: the shift reload compares the active vehicles' device
--   (traccar_device_id) and sign_in_required with its snapshot, and reloads
--   when a vehicle came, went or changed. Only issue_vehicle_phone_id
--   notified (20261204100000_vehicle_phone_id.sql); Office's edits of the
--   vehicle row did not.
-- - The planned end of an open shift (planned_shift.ends_at): the engine
--   ends a shift some time after it (engine/src/core/shifts.ts).
-- - The crew of a shift (shift_crew): the engine's staff endpoints now keep
--   an access answer for a short time and drop it when shifts are
--   reloaded (engine/src/http/staff.ts), so joining or leaving a shift
--   notifies as well.
--
-- Now these notify buspilot_shift, and the engine's timer is a safety net
-- of 300 s. Row triggers with a condition: these rows change one at a time
-- and rarely (Office edits, crew joining or leaving), and a row that does
-- not change what the engine reads sends nothing. pg_notify sends one
-- notification per transaction for the same payload.

-- What the engine's shift reload reads of a vehicle (engine/src/store/pg.ts
-- loadShifts, loadVehicleDevices).
create trigger notify_shift_change_insert
  after insert on public.vehicle
  for each row
  when (new.active)
  execute function private.notify_shift_change();

create trigger notify_shift_change_update
  after update on public.vehicle
  for each row
  when (
    old.active is distinct from new.active
    or old.traccar_device_id is distinct from new.traccar_device_id
    or old.sign_in_required is distinct from new.sign_in_required
    or old.operator_id is distinct from new.operator_id
  )
  execute function private.notify_shift_change();

create trigger notify_shift_change_delete
  after delete on public.vehicle
  for each row
  when (old.active)
  execute function private.notify_shift_change();

-- The planned end of a shift (loadShifts joins planned_shift for ends_at).
create trigger notify_shift_change_update
  after update on public.planned_shift
  for each row
  when (old.ends_at is distinct from new.ends_at)
  execute function private.notify_shift_change();

-- Who is on a shift (the staff check's access, engine/src/store/pg.ts
-- vehicleAccess).
create trigger notify_shift_change_insert
  after insert on public.shift_crew
  for each row
  execute function private.notify_shift_change();

create trigger notify_shift_change_update
  after update on public.shift_crew
  for each row
  when (
    old.left_at is distinct from new.left_at
    or old.user_id is distinct from new.user_id
    or old.shift_id is distinct from new.shift_id
  )
  execute function private.notify_shift_change();

create trigger notify_shift_change_delete
  after delete on public.shift_crew
  for each row
  execute function private.notify_shift_change();
