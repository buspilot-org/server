-- System check before a drive (server#31) and the background shift check
-- (server#33).
--
-- 1. public.tracking_shift_open(p_device_id): the crew app's background
--    service asks, with the phone's tracking ID alone and no user session,
--    whether its shift is still open. When the answer is false it stops
--    sending positions (a driver swiped the app away, and the shift ended
--    automatically, by takeover or in Office).
-- 2. public.shift_check + public.record_shift_check(): the result of the
--    crew's system check is saved with the shift, so Office's status view
--    shows it. The engine answers the check itself
--    (GET /v1/staff/vehicles/:id/check, engine/README.md "System check").

-- -----------------------------------------------------------------------------
-- 1. Is this tracking phone's shift still open?
-- -----------------------------------------------------------------------------

-- True while an open shift tracks with this phone (shift.tracking_device_id,
-- ended_at null); false otherwise, also for IDs that are not shift phone IDs.
-- Reveals nothing else: no shift, vehicle or operator. The crew app makes
-- shift phone IDs random ("bpv-" and 32 hex digits, 128 bits), so they
-- cannot be guessed; the database only enforces 16-64 characters
-- (private.is_tracking_device_id), so the entropy is the app's. The ID is
-- already the phone's credential on the engine's /v1/positions route, so
-- this boolean adds little.
--
-- Executable by anon: the background service has only the publishable key
-- (a second isolate refreshing the user's session would race the UI's
-- refresh-token rotation). Cheap: the unique index shift_open_device_uniq
-- (tracking_device_id where ended_at is null) answers it.
--
-- A phone that stays in one bus (vehicle.traccar_device_id, sign-in not
-- required) has no shift; the app does not ask for it.
create function public.tracking_shift_open(p_device_id text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(private.is_tracking_device_id(p_device_id), false)
     and exists (
       select 1 from public.shift s
        where s.tracking_device_id = p_device_id
          and s.ended_at is null
     )
$$;

comment on function public.tracking_shift_open(text) is
  'Crew app background service (server#33): true while an open shift tracks with this phone ID, else false. Nothing else is revealed.';

revoke execute on function public.tracking_shift_open(text) from public;
grant execute on function public.tracking_shift_open(text) to anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2. The crew's last system check per shift
-- -----------------------------------------------------------------------------

-- The result as the crew app saw it: status codes only, no text, nothing
-- about the person beyond who ran it. One row per shift (the last check);
-- deleted with the shift (the shift log's retention).
--
-- result = {
--   "v": 1,
--   "status": "ok" | "warn",
--   "items": { "<check>": "ok" | "warn" | "skipped", ... },
--   "first": "<check>" | null        -- the most important thing to fix
-- }
-- with <check> one of location, connection, battery, received, trip, riders
-- (vehicle-app#18). The apps turn the codes into words.
create table public.shift_check (
  shift_id uuid primary key,
  operator_id uuid not null,
  checked_at timestamptz not null default now(),
  -- The crew member who ran it; null after the user was deleted.
  checked_by uuid references auth.users (id) on delete set null,
  status text not null check (status in ('ok', 'warn')),
  result jsonb not null,
  foreign key (operator_id, shift_id) references public.shift (operator_id, id) on delete cascade
);

create index shift_check_operator_checked_idx on public.shift_check (operator_id, checked_at desc);

comment on table public.shift_check is
  'The crew''s last system check per shift (vehicle-app#18, server#31): status codes only. Written by record_shift_check().';

alter table public.shift_check enable row level security;

create policy "editors read shift checks" on public.shift_check
  for select to authenticated
  using (private.can_edit(operator_id));

create policy "crew read own shift checks" on public.shift_check
  for select to authenticated
  using (private.is_shift_crew(shift_id) and private.is_staff(operator_id));

-- Writes only through record_shift_check().
revoke all on public.shift_check from anon, authenticated;
grant select on public.shift_check to authenticated;
grant all on public.shift_check to service_role;

-- A system check result as described on public.shift_check.
create function private.is_shift_check_result(p jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  -- coalesce: a missing key makes a comparison null, which must mean "no".
  select coalesce(
     jsonb_typeof(p) = 'object'
     and octet_length(p::text) <= 2048
     and p->'v' = '1'::jsonb
     and p->>'status' in ('ok', 'warn')
     and jsonb_typeof(p->'items') = 'object'
     and (select count(*) from jsonb_object_keys(p) k where k not in ('v', 'status', 'items', 'first')) = 0
     and not exists (
       select 1 from jsonb_each(p->'items') i
        where i.key not in ('location', 'connection', 'battery', 'received', 'trip', 'riders')
           or jsonb_typeof(i.value) <> 'string'
           or i.value #>> '{}' not in ('ok', 'warn', 'skipped')
     )
     and (
       p->'first' is null or p->'first' = 'null'::jsonb
       or (jsonb_typeof(p->'first') = 'string' and (p->'items') ? (p->>'first'))
     )
     -- "ok" only when no check warns.
     and (p->>'status' = 'warn' or not exists (select 1 from jsonb_each_text(p->'items') i where i.value = 'warn')),
     false)
$$;

revoke execute on function private.is_shift_check_result(jsonb) from public;

-- Saves the crew's system check for an open shift (replacing the previous
-- one). The caller must be on the shift's crew now (not left) and staff of
-- its operator; everyone else gets the same error as for an unknown shift
-- (42501). An ended shift: 22023. A malformed result: 22023.
-- Returns the saved row as JSON.
create function public.record_shift_check(p_shift_id uuid, p_result jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_shift public.shift;
  v_uid uuid := (select auth.uid());
  v_row public.shift_check;
begin
  select s.* into v_shift from public.shift s where s.id = p_shift_id;
  if not found or v_uid is null
     or not private.is_staff(v_shift.operator_id)
     or not exists (
       select 1 from public.shift_crew c
        where c.shift_id = p_shift_id and c.user_id = v_uid and c.left_at is null
     ) then
    raise exception 'shift not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if v_shift.ended_at is not null then
    raise exception 'the shift has ended' using errcode = 'invalid_parameter_value';
  end if;
  if p_result is null or private.is_shift_check_result(p_result) is not true then
    raise exception 'malformed system check result' using errcode = 'invalid_parameter_value';
  end if;

  insert into public.shift_check (shift_id, operator_id, checked_at, checked_by, status, result)
  values (p_shift_id, v_shift.operator_id, now(), v_uid, p_result->>'status', p_result)
  on conflict (shift_id) do update
    set checked_at = excluded.checked_at,
        checked_by = excluded.checked_by,
        status = excluded.status,
        result = excluded.result
  returning * into v_row;

  return jsonb_build_object(
    'shift_id', v_row.shift_id,
    'checked_at', v_row.checked_at,
    'status', v_row.status,
    'result', v_row.result
  );
end;
$$;

comment on function public.record_shift_check(uuid, jsonb) is
  'Crew app (vehicle-app#18): saves the system check result for an open shift the caller is on. Status codes only.';

revoke execute on function public.record_shift_check(uuid, jsonb) from public, anon;
grant execute on function public.record_shift_check(uuid, jsonb) to authenticated, service_role;
