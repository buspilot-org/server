-- A phone that stays in one bus, connected by QR code from Office (server#50,
-- vehicle-app#34).
--
-- Until now only the service role set vehicle.traccar_device_id (column
-- privileges, row_level_security migration): an editor could otherwise claim
-- another operator's tracker by typing its ID. Owners and editors may now get
-- a random ID for their own vehicle instead, which Office shows as a QR code
-- for the crew app. They still cannot choose the value.
--
-- The ID is the credential of the bus's location on the engine's
-- unauthenticated /v1/positions route, so it is long and random: "bpv-" and
-- 128 random bits in hex (36 characters), like the crew app's own IDs. The
-- engine ignores fixed IDs under 16 characters on that route.

create function private.is_vehicle_phone_id(value text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select value ~ '^bpv-[0-9a-f]{32}$'
$$;

-- Private helpers are not executable by PUBLIC (01_constraints_test).
revoke execute on function private.is_vehicle_phone_id(text) from public;

-- Returns the vehicle's phone ID, creating it if the vehicle has none.
--
-- - No ID yet: a new random one.
-- - A phone ID already (made here before): returned as it is, so Office can
--   show the same QR code again. With p_replace, a new one: the old phone's
--   positions are ignored from then on (the engine is notified).
-- - Another ID (an installed tracker, an ID typed by the Buspilot team):
--   refused (errcode 22023) unless p_replace, so a tracker is not cut off by
--   accident.
--
-- Owners and editors of the vehicle's operator only; everyone else gets the
-- same error as for an unknown vehicle (42501).
create function public.issue_vehicle_phone_id(p_vehicle_id uuid, p_replace boolean default false)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_current text;
  v_id text;
begin
  -- Check the editor role before locking, so callers cannot lock other
  -- operators' rows (this function bypasses RLS).
  if not coalesce(private.can_edit((select v.operator_id from public.vehicle v where v.id = p_vehicle_id)), false) then
    raise exception 'vehicle not found or not allowed' using errcode = 'insufficient_privilege';
  end if;

  -- Lock the row so two parallel calls cannot both create an ID.
  select v.traccar_device_id into v_current
    from public.vehicle v
   where v.id = p_vehicle_id
   for update;
  if not found then  -- deleted in the meantime
    raise exception 'vehicle not found or not allowed' using errcode = 'insufficient_privilege';
  end if;

  if v_current is not null and not coalesce(p_replace, false) then
    if private.is_vehicle_phone_id(v_current) then
      return v_current;
    end if;
    raise exception 'the vehicle has another tracker: replace it to connect a phone'
      using errcode = 'invalid_parameter_value';
  end if;

  v_id := 'bpv-' || encode(extensions.gen_random_bytes(16), 'hex');
  update public.vehicle set traccar_device_id = v_id where id = p_vehicle_id;

  -- The engine reloads its vehicles on a shift change notification when a
  -- fixed device ID changed (engine Engine.reloadShifts), so the new phone
  -- is taken and the old one dropped at once, not after CACHE_RELOAD_SECONDS.
  perform pg_notify('buspilot_shift', '');

  return v_id;
end;
$$;

comment on function public.issue_vehicle_phone_id(uuid, boolean) is
  'The vehicle''s fixed phone ID for the QR code in Office (owners, editors): creates a random "bpv-" + 32 hex ID if the vehicle has none, returns an existing phone ID, or with p_replace creates a new one (the old phone stops). Refuses to replace another tracker''s ID without p_replace.';

revoke execute on function public.issue_vehicle_phone_id(uuid, boolean) from public, anon;
grant execute on function public.issue_vehicle_phone_id(uuid, boolean) to authenticated;
