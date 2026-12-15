-- A bus screen that is disconnected stops tracking (server#274).
--
-- Until now, revoking a bus screen (revoke_bus_screen) deleted its account
-- and sessions, but the bus's open shift kept the screen's device ID
-- (shift.tracking_device_id), and the engine takes positions by that ID
-- alone (D-POSITION-ID-IS-CREDENTIAL). So a revoked screen, for example a
-- stolen tablet, could still send positions for the bus until the shift
-- ended.
--
-- Now, whenever a bus screen goes (revoked in Office, replaced by a new
-- code redeemed for its bus, or its staff role deleted), the bus's open
-- shift that tracks with the screen's device ID stops tracking
-- (tracking_device_id set to null). The shift, its crew and its trips
-- continue; the shift shows as not tracking ("tracking": false), and the
-- engine ends it as any shift (when idle, after the last trip,
-- MAX_SHIFT_S). The driver's phone or a newly connected screen tracks
-- again by taking the shift over (start_shift or bus_start_shift with
-- p_takeover). Nothing offers to end the shift (the maintainer's decision
-- on server#274). A deleted bus ends its open shift first, as before
-- (vehicle_end_shifts); the ended shift keeps the ID.
--
-- And a bus screen's device ID ("bps-") goes on an open shift only while
-- its screen exists (trigger shift_bus_screen_device_check): a phone that
-- learnt the ID cannot start, take over or move a shift with it once the
-- screen is gone. The check locks the screen row (for key share), so a
-- shift started while the screen is being revoked either commits first,
-- and the revoke then clears it, or waits and is refused. The device
-- binding (public.tracking_device) stays, so the ID stays bound to its
-- operator until the retention job purges it.
--
-- Shifts of screens revoked before this migration lose the ID here too.
--
-- The shift update notifies buspilot_shift (notify_shift_change_update,
-- 20270128120000_notify_changed_rows.sql), so the engine reloads its open
-- shifts at once and drops positions with the ID from then on ("unknown
-- device", as for any device it does not know). Ended shifts keep the ID
-- for the log.
--
-- Cost: one indexed update (shift_open_device_uniq) when a screen goes,
-- which is rare (Office actions), and one shift reload in the engine when
-- the screen tracked an open shift; one lookup on bus_screen's device_id
-- index when a shift starts or moves with a screen's ID.

create or replace function private.bus_screen_delete_account()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- The whole operator is being deleted: its shifts go with it.
  if exists (select 1 from public.operator o where o.id = old.operator_id) then
    update public.shift s
       set tracking_device_id = null
     where s.tracking_device_id = old.device_id
       and s.ended_at is null;
  end if;
  delete from auth.users u
   where u.id = old.user_id
     and exists (select 1 from private.bus_account b where b.user_id = u.id);
  return null;
end
$$;

comment on function private.bus_screen_delete_account() is
  'A bus screen that goes (revoked, replaced, its bus or staff role deleted): its open shift stops tracking with its device ID, and the bus account goes (server#269, server#274).';

-- Only the comment changes: the open shift stays, without the screen's
-- device (the trigger above).
create or replace function public.revoke_bus_screen(p_vehicle_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_operator uuid;
  v_user uuid;
begin
  select v.operator_id into v_operator from public.vehicle v where v.id = p_vehicle_id;
  if v_operator is null or not private.can_edit(v_operator) then
    raise exception 'vehicle not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  delete from private.bus_screen_code c where c.vehicle_id = p_vehicle_id;
  select s.user_id into v_user from public.bus_screen s where s.vehicle_id = p_vehicle_id;
  if v_user is null then
    return jsonb_build_object('status', 'none');
  end if;
  -- The account goes, and with it (bus_screen_delete_account) the screen's
  -- device: the bus's open shift (if any) stays, with its crew and trips,
  -- but no longer takes positions from the screen. The driver's phone or a
  -- new screen takes it over to track; the driver or an editor ends it, or
  -- the engine does.
  delete from auth.users u where u.id = v_user and exists (select 1 from private.bus_account b where b.user_id = u.id);
  return jsonb_build_object('status', 'revoked');
end;
$$;

-- A bus screen's device ID tracks only while the screen exists. The same
-- error as start_shift's for a device that cannot track. The lock makes a
-- revoke of the screen wait for this shift (its update then sees it), or
-- this check wait for the revoke (and then find no screen).
create function private.shift_bus_screen_device_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform 1 from public.bus_screen b where b.device_id = new.tracking_device_id for key share;
  if not found then
    raise exception 'this device ID cannot be used for tracking';
  end if;
  return new;
end
$$;

revoke execute on function private.shift_bus_screen_device_check() from public;

create trigger shift_bus_screen_device_check
  before insert or update of tracking_device_id on public.shift
  for each row
  when (new.tracking_device_id like 'bps-%' and new.ended_at is null)
  execute function private.shift_bus_screen_device_check();

-- Screens revoked or replaced before this migration: their open shifts
-- stop tracking with them now.
update public.shift s
   set tracking_device_id = null
 where s.ended_at is null
   and s.tracking_device_id like 'bps-%'
   and not exists (select 1 from public.bus_screen b where b.device_id = s.tracking_device_id);
