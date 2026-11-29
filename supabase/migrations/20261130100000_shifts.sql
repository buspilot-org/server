-- Shifts: a person signs in on any phone and starts a shift on a vehicle
-- (buspilot-org/server#27, decided with the user on 2026-11-29).
--
-- Design: internal/concept/drivers-vehicles-shifts.md.
--
--   person ─signs in on→ phone ─during a shift→ vehicle ─runs→ trips
--
-- - planned_shift (+ planned_shift_trip): the plan for a day (person, vehicle,
--   time window, trips). Filled by staff now, by dispatch planning later. One
--   planned shift maps to one VROOM `vehicle`.
-- - shift: what actually happened. The vehicle, the tracking phone (its
--   Traccar device ID), started/ended at, how it ended, and the plan it
--   followed. At most one open shift per vehicle, and a phone tracks in at
--   most one open shift.
-- - shift_crew: the people on a shift. The driver who started it (tracking
--   if their phone sends positions) and assistants (never tracking).
-- - checklist, checklist_item, checklist_vehicle, checklist_record: checks
--   defined per operator, run at shift start, shift end or before a trip.
--   Records keep a copy of the questions and answers, so they stay readable
--   when the checklist changes or is deleted. Built-in template: the alcohol
--   check (public.create_alcohol_check_template).
-- - tracking_device: which operator a shift phone belongs to. A phone is
--   bound to the operator of its first shift; another operator can never use
--   it (positions of one operator's phone must never reach another's
--   vehicle). Owners and editors release a phone by deleting the row.
-- - vehicle.sign_in_required: true (default) = positions are taken only from
--   the phone of an open shift. False = a dedicated phone or an installed
--   tracker sends as vehicle.traccar_device_id, trips run from the schedule,
--   and a driver checks in without tracking.
--
-- Writes to shifts, crew and records go through the RPCs below (security
-- definer); the tables are read-only for API roles. The engine (service role)
-- resolves position → device → open shift → vehicle and ends shifts
-- automatically (engine/src/core/shifts.ts).
--
-- Retention: the shift log (shifts, crew, planned shifts, checklist records
-- other than the alcohol check) per operator setting, default 365 days;
-- alcohol check records exactly one year (道路交通法施行規則 第9条の10).

-- -----------------------------------------------------------------------------
-- Types
-- -----------------------------------------------------------------------------

create type public.shift_ended_how as enum (
  'by_hand',    -- end_shift
  'automatic',  -- the engine: after the last trip plus a margin, or no positions for a long time
  'takeover'    -- start_shift with takeover: someone else started a shift on the vehicle or with the phone
);
create type public.crew_role as enum ('driver', 'assistant');
create type public.checklist_moment as enum ('shift_start', 'shift_end', 'before_trip');
create type public.checklist_item_kind as enum ('yes_no', 'number', 'text', 'choice', 'photo');

-- -----------------------------------------------------------------------------
-- Operator settings and vehicle sign-in
-- -----------------------------------------------------------------------------

alter table public.operator
  add column shift_log_retention_days integer not null default 365
    check (shift_log_retention_days between 30 and 1830),
  add column shift_end_margin_minutes integer not null default 30
    check (shift_end_margin_minutes between 0 and 720),
  add column shift_idle_end_minutes integer not null default 120
    check (shift_idle_end_minutes between 15 and 1440);

comment on column public.operator.shift_log_retention_days is
  'Days the shift log (shifts, crew, planned shifts, checklist records except the alcohol check) is kept after a shift ends.';
comment on column public.operator.shift_end_margin_minutes is
  'A shift ends automatically this long after the last trip of its vehicle that day (or after the planned end).';
comment on column public.operator.shift_idle_end_minutes is
  'A shift ends automatically when its vehicle sent no position for this long.';

grant update (shift_log_retention_days, shift_end_margin_minutes, shift_idle_end_minutes)
  on public.operator to authenticated;

alter table public.vehicle add column sign_in_required boolean not null default true;

comment on column public.vehicle.sign_in_required is
  'True: positions only from the phone of an open shift (staff sign-in). False: a dedicated phone or installed tracker sends as traccar_device_id; drivers check in without tracking.';

-- Vehicles that already send positions as their own traccar_device_id keep
-- working until the vehicle app has sign-in: they are "no sign-in" vehicles.
update public.vehicle set sign_in_required = false where traccar_device_id is not null;

grant insert (sign_in_required), update (sign_in_required) on public.vehicle to authenticated;

-- Only owners switch sign-in off (concept: "An owner can set a vehicle to no
-- sign-in"). The service role (auth.uid() is null) may.
create function private.vehicle_sign_in_owner_only()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is not null
     and (
       (tg_op = 'INSERT' and not new.sign_in_required)
       or (tg_op = 'UPDATE' and new.sign_in_required is distinct from old.sign_in_required)
     )
     and not private.is_owner(new.operator_id) then
    raise exception 'only owners change whether a vehicle requires sign-in' using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

create trigger vehicle_sign_in_owner_only
  before insert or update of sign_in_required on public.vehicle
  for each row execute function private.vehicle_sign_in_owner_only();

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------

-- A Traccar device identifier as the vehicle app registers it.
create function private.is_device_id(value text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select value ~ '^[A-Za-z0-9._:-]{4,64}$'
$$;

-- A shift phone's ID: generated by the vehicle app (at least 16 characters,
-- e.g. a UUID), so it cannot be guessed or typed in from another phone.
-- Short IDs (installed trackers' IMEIs, hand-typed numbers) stay
-- vehicle.traccar_device_id on a vehicle without sign-in.
create function private.is_tracking_device_id(value text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select value ~ '^[A-Za-z0-9._:-]{16,64}$'
$$;

-- The staff member's display name (Auth user metadata), never the email.
-- Null if they set none.
create function private.staff_display_name(p_user_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select nullif(btrim(coalesce(u.raw_user_meta_data ->> 'display_name', u.raw_user_meta_data ->> 'name')), '')
    from auth.users u
   where u.id = p_user_id
$$;

-- -----------------------------------------------------------------------------
-- Planned shifts
-- -----------------------------------------------------------------------------

create table public.planned_shift (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  -- In the operator's time zone.
  service_date date not null,
  -- null = nobody assigned yet (dispatch planning fills it in).
  user_id uuid,
  -- null = no vehicle assigned yet.
  vehicle_id uuid,
  -- Working hours (a VROOM vehicle's time_window).
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  note text,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (operator_id, id),
  check (ends_at > starts_at),
  foreign key (operator_id, user_id) references public.staff_role (operator_id, user_id) on delete set null (user_id),
  foreign key (operator_id, vehicle_id) references public.vehicle (operator_id, id) on delete set null (vehicle_id)
);

create index planned_shift_date_idx on public.planned_shift (operator_id, service_date);
create index planned_shift_user_id_idx on public.planned_shift (user_id, service_date) where user_id is not null;
create index planned_shift_vehicle_id_idx on public.planned_shift (operator_id, vehicle_id) where vehicle_id is not null;

comment on table public.planned_shift is
  'Plan: person + vehicle + working hours (+ trips) for a day. One planned shift = one VROOM vehicle. What happened is in shift.';

-- The trips planned for a shift. A trip instance is in at most one plan.
create table public.planned_shift_trip (
  operator_id uuid not null,
  planned_shift_id uuid not null,
  trip_instance_id uuid not null,
  primary key (planned_shift_id, trip_instance_id),
  unique (trip_instance_id),
  foreign key (operator_id, planned_shift_id) references public.planned_shift (operator_id, id) on delete cascade,
  foreign key (operator_id, trip_instance_id) references public.trip_instance (operator_id, id) on delete cascade
);

-- -----------------------------------------------------------------------------
-- Shift phones, shifts and crew
-- -----------------------------------------------------------------------------

-- The operator a shift phone belongs to: set by its first start_shift. Later
-- shifts with the phone must be of the same operator. (Registering phones in
-- Office, by QR code, can fill this table later.)
create table public.tracking_device (
  device_id text primary key check (private.is_tracking_device_id(device_id)),
  operator_id uuid not null references public.operator (id) on delete cascade,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now()
);

create index tracking_device_operator_id_idx on public.tracking_device (operator_id);

comment on table public.tracking_device is
  'Shift phones (Traccar device IDs) and the operator each belongs to: bound at the first shift; editors release one by deleting it.';

create table public.shift (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  -- null after the vehicle was deleted (the log stays, with vehicle_name).
  vehicle_id uuid,
  vehicle_name text not null,
  planned_shift_id uuid,
  -- Traccar uniqueId of the phone that tracks during the shift; null = no
  -- phone tracks (assistants only, or a vehicle without sign-in). Kept after
  -- the shift ends, for the log.
  tracking_device_id text check (private.is_tracking_device_id(tracking_device_id)),
  started_at timestamptz not null default now(),
  -- null only after the user was deleted (or, later, for shifts the system
  -- creates without a person).
  started_by uuid references auth.users (id) on delete set null,
  ended_at timestamptz,
  ended_how public.shift_ended_how,
  ended_by uuid references auth.users (id) on delete set null,
  -- The open shift this one ended by takeover (the handover log).
  takeover_of uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (operator_id, id),
  check ((ended_at is null) = (ended_how is null)),
  check (ended_at is null or ended_at >= started_at),
  check (vehicle_id is not null or ended_at is not null),
  -- A deleted vehicle's shifts end (trigger below) and stay in the log.
  foreign key (operator_id, vehicle_id) references public.vehicle (operator_id, id) on delete set null (vehicle_id),
  foreign key (operator_id, planned_shift_id) references public.planned_shift (operator_id, id) on delete set null (planned_shift_id),
  foreign key (operator_id, takeover_of) references public.shift (operator_id, id) on delete set null (takeover_of)
);

-- Deleting a vehicle ends its open shift first (the foreign key then sets
-- vehicle_id to null, which an open shift may not have).
create function private.vehicle_end_shifts()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- The whole operator is being deleted: its shifts go with it.
  if not exists (select 1 from public.operator o where o.id = old.operator_id) then
    return old;
  end if;
  update public.shift_crew c
     set left_at = greatest(now(), c.joined_at)
    from public.shift s
   where s.id = c.shift_id and s.vehicle_id = old.id and s.ended_at is null and c.left_at is null;
  update public.shift
     set ended_at = greatest(now(), started_at), ended_how = 'by_hand', ended_by = (select auth.uid())
   where vehicle_id = old.id and ended_at is null;
  return old;
end;
$$;

create trigger vehicle_end_shifts
  before delete on public.vehicle
  for each row execute function private.vehicle_end_shifts();

-- One open shift per vehicle; a phone tracks in one open shift at a time.
create unique index shift_open_vehicle_uniq on public.shift (vehicle_id) where ended_at is null;
create unique index shift_open_device_uniq on public.shift (tracking_device_id)
  where ended_at is null and tracking_device_id is not null;
create index shift_operator_started_idx on public.shift (operator_id, started_at desc);
create index shift_ended_at_idx on public.shift (ended_at) where ended_at is not null;
create index shift_planned_shift_id_idx on public.shift (planned_shift_id) where planned_shift_id is not null;

comment on table public.shift is
  'What actually happened: check-in to check-out of one vehicle, with the tracking phone (Traccar device ID). Positions never carry the person.';

create table public.shift_crew (
  operator_id uuid not null,
  shift_id uuid not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  role public.crew_role not null,
  -- Whether this person's phone sends the vehicle's positions (driver only).
  tracking boolean not null default false,
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  primary key (shift_id, user_id),
  check (not tracking or role = 'driver'),
  check (left_at is null or left_at >= joined_at),
  foreign key (operator_id, shift_id) references public.shift (operator_id, id) on delete cascade
);

create unique index shift_crew_one_tracking_uniq on public.shift_crew (shift_id) where tracking;
create index shift_crew_user_id_idx on public.shift_crew (user_id);

comment on table public.shift_crew is
  'People on a shift: the driver and assistants (添乗員). Only the driver''s phone may track.';

-- The caller is (or was) on the shift's crew.
create function private.is_shift_crew(p_shift_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.shift_crew c
     where c.shift_id = p_shift_id
       and c.user_id = (select auth.uid())
  )
$$;

-- -----------------------------------------------------------------------------
-- Checklists
-- -----------------------------------------------------------------------------

create table public.checklist (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  name jsonb not null check (private.is_i18n_text(name)),
  moment public.checklist_moment not null,
  -- Built-in template this checklist was made from ('alcohol_check'); its
  -- records follow that template's retention.
  template text check (template in ('alcohol_check')),
  active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (operator_id, id)
);

create index checklist_operator_id_idx on public.checklist (operator_id, moment);
-- One alcohol check checklist per moment and operator.
create unique index checklist_template_uniq on public.checklist (operator_id, template, moment) where template is not null;

comment on table public.checklist is
  'Checks an operator runs at shift start, shift end or before each trip. Applies to all vehicles unless checklist_vehicle lists some.';

-- The vehicles a checklist applies to; none = all vehicles of the operator.
create table public.checklist_vehicle (
  operator_id uuid not null,
  checklist_id uuid not null,
  vehicle_id uuid not null,
  primary key (checklist_id, vehicle_id),
  foreign key (operator_id, checklist_id) references public.checklist (operator_id, id) on delete cascade,
  foreign key (operator_id, vehicle_id) references public.vehicle (operator_id, id) on delete cascade
);

create index checklist_vehicle_vehicle_id_idx on public.checklist_vehicle (operator_id, vehicle_id);

-- What an item expects:
--   yes_no  expected: null or true/false (the answer that passes)
--   number  expected: null or {"min": n, "max": n} (either optional)
--   text    expected: null
--   photo   expected: null (the answer is a Storage path)
--   choice  options: [{"value": "…", "label": {i18n}}, …];
--           expected: null or an array of the values that pass
-- Only an item with an expectation can fail, and so block the start.
create function private.checklist_item_valid(
  p_kind public.checklist_item_kind, p_expected jsonb, p_options jsonb, p_blocks_start boolean
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select
    (case p_kind
       when 'yes_no' then p_expected is null or jsonb_typeof(p_expected) = 'boolean'
       when 'number' then p_expected is null or (
         jsonb_typeof(p_expected) = 'object'
         and not exists (select 1 from jsonb_object_keys(p_expected) k where k not in ('min', 'max'))
         and (p_expected -> 'min' is null or jsonb_typeof(p_expected -> 'min') = 'number')
         and (p_expected -> 'max' is null or jsonb_typeof(p_expected -> 'max') = 'number')
       )
       when 'choice' then p_expected is null or (
         jsonb_typeof(p_expected) = 'array'
         and jsonb_array_length(p_expected) > 0
         and not exists (
           select 1 from jsonb_array_elements(p_expected) e
            where jsonb_typeof(e) <> 'string'
               or not exists (select 1 from jsonb_array_elements(p_options) o where o -> 'value' = e)
         )
       )
       else p_expected is null
     end)
    and (case p_kind
       when 'choice' then jsonb_typeof(p_options) = 'array'
         and jsonb_array_length(p_options) > 0
         and not exists (
           select 1 from jsonb_array_elements(p_options) o
            where jsonb_typeof(o) <> 'object'
               or jsonb_typeof(o -> 'value') <> 'string'
               or not coalesce(private.is_i18n_text(o -> 'label'), false)
         )
       else p_options is null
     end)
    and (not p_blocks_start or p_expected is not null)
$$;

create table public.checklist_item (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null,
  checklist_id uuid not null,
  position integer not null default 0,
  -- Stable machine key (the alcohol template's fields: checked_by, method, …).
  key text check (key ~ '^[a-z][a-z0-9_]{0,62}$'),
  label jsonb not null check (private.is_i18n_text(label)),
  help jsonb check (private.is_i18n_text(help)),
  kind public.checklist_item_kind not null,
  required boolean not null default true,
  expected jsonb,
  options jsonb,
  -- A failed answer blocks the shift start (shift_start checklists).
  blocks_start boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (operator_id, id),
  unique (checklist_id, key),
  check (private.checklist_item_valid(kind, expected, options, blocks_start)),
  foreign key (operator_id, checklist_id) references public.checklist (operator_id, id) on delete cascade
);

create index checklist_item_checklist_id_idx on public.checklist_item (operator_id, checklist_id, position);

-- One run of a checklist. A copy of the checklist name, the questions and the
-- answers, the vehicle name and the person's name are kept, so the record
-- stays complete when the checklist, vehicle or user goes (an alcohol check
-- must be kept one year).
create table public.checklist_record (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  checklist_id uuid,
  checklist_name jsonb not null check (private.is_i18n_text(checklist_name)),
  template text,
  moment public.checklist_moment not null,
  -- null for a shift-start check made before the shift starts; start_shift
  -- links it.
  shift_id uuid,
  vehicle_id uuid,
  vehicle_name text not null,
  trip_instance_id uuid,
  -- Who did the check (for the alcohol check: the driver).
  user_id uuid references auth.users (id) on delete set null,
  user_name text,
  -- The phone used (Traccar device ID), if the app sent it.
  device_id text check (private.is_device_id(device_id)),
  -- [{"item_id", "key", "label", "kind", "value", "ok"}, …] in item order.
  answers jsonb not null check (jsonb_typeof(answers) = 'array'),
  passed boolean not null,
  -- An item with blocks_start failed.
  blocking_failed boolean not null,
  checked_at timestamptz not null default now(),
  -- Owner or editor who confirmed it (the safe driving manager).
  confirmed_by uuid references auth.users (id) on delete set null,
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (operator_id, checklist_id) references public.checklist (operator_id, id) on delete set null (checklist_id),
  foreign key (operator_id, shift_id) references public.shift (operator_id, id) on delete set null (shift_id),
  foreign key (operator_id, vehicle_id) references public.vehicle (operator_id, id) on delete set null (vehicle_id),
  foreign key (operator_id, trip_instance_id) references public.trip_instance (operator_id, id) on delete set null (trip_instance_id)
);

create index checklist_record_operator_checked_idx on public.checklist_record (operator_id, checked_at desc);
create index checklist_record_shift_id_idx on public.checklist_record (shift_id) where shift_id is not null;
create index checklist_record_user_id_idx on public.checklist_record (user_id, vehicle_id, checked_at desc) where user_id is not null;
create index checklist_record_checked_at_idx on public.checklist_record (checked_at);

comment on table public.checklist_record is
  'Answers to one checklist run, with copies of questions and names. Personal data: owners and editors, and the person who did it.';

-- -----------------------------------------------------------------------------
-- updated_at, RLS, privileges
-- -----------------------------------------------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array['planned_shift', 'shift', 'checklist', 'checklist_item'] loop
    execute format(
      'create trigger set_updated_at before update on public.%I for each row execute function private.set_updated_at()',
      t
    );
  end loop;
  foreach t in array array[
    'planned_shift', 'planned_shift_trip', 'tracking_device', 'shift', 'shift_crew',
    'checklist', 'checklist_vehicle', 'checklist_item', 'checklist_record'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    -- Riders and visitors never see the shift log or checklists.
    execute format('revoke all on public.%I from anon', t);
  end loop;
end;
$$;

-- Shifts, crew and records are written by the RPCs below and the engine.
revoke insert, update, delete on public.shift, public.shift_crew, public.checklist_record from authenticated;
-- Phones are bound by start_shift; editors may only release them.
revoke insert, update on public.tracking_device from authenticated;
-- The template decides the records' retention (alcohol check: one year):
-- set only by create_alcohol_check_template.
revoke insert, update on public.checklist from authenticated;
grant insert (id, operator_id, name, moment, active, sort_order) on public.checklist to authenticated;
grant update (name, moment, active, sort_order) on public.checklist to authenticated;

create policy "editors read tracking devices" on public.tracking_device
  for select to authenticated
  using (private.can_edit(operator_id));

create policy "editors release tracking devices" on public.tracking_device
  for delete to authenticated
  using (private.can_edit(operator_id));

create policy "editors manage planned shifts" on public.planned_shift
  for all to authenticated
  using (private.can_edit(operator_id))
  with check (private.can_edit(operator_id));

create policy "staff read own planned shifts" on public.planned_shift
  for select to authenticated
  using (user_id = (select auth.uid()) and private.is_staff(operator_id));

create policy "editors manage planned shift trips" on public.planned_shift_trip
  for all to authenticated
  using (private.can_edit(operator_id))
  with check (private.can_edit(operator_id));

-- planned_shift's own policies apply in the subquery.
create policy "staff read own planned shift trips" on public.planned_shift_trip
  for select to authenticated
  using (exists (select 1 from public.planned_shift ps where ps.id = planned_shift_trip.planned_shift_id));

create policy "editors read shifts" on public.shift
  for select to authenticated
  using (private.can_edit(operator_id));

create policy "crew read own shifts" on public.shift
  for select to authenticated
  using (private.is_shift_crew(id) and private.is_staff(operator_id));

create policy "editors read shift crew" on public.shift_crew
  for select to authenticated
  using (private.can_edit(operator_id));

create policy "staff read own crew rows" on public.shift_crew
  for select to authenticated
  using (user_id = (select auth.uid()) and private.is_staff(operator_id));

-- Drivers need the checklists to run them.
create policy "staff read checklists" on public.checklist
  for select to authenticated
  using (private.is_staff(operator_id));

create policy "editors write checklists" on public.checklist
  for all to authenticated
  using (private.can_edit(operator_id))
  with check (private.can_edit(operator_id));

create policy "staff read checklist vehicles" on public.checklist_vehicle
  for select to authenticated
  using (private.is_staff(operator_id));

create policy "editors write checklist vehicles" on public.checklist_vehicle
  for all to authenticated
  using (private.can_edit(operator_id))
  with check (private.can_edit(operator_id));

create policy "staff read checklist items" on public.checklist_item
  for select to authenticated
  using (private.is_staff(operator_id));

create policy "editors write checklist items" on public.checklist_item
  for all to authenticated
  using (private.can_edit(operator_id))
  with check (private.can_edit(operator_id));

create policy "editors read checklist records" on public.checklist_record
  for select to authenticated
  using (private.can_edit(operator_id));

create policy "staff read own checklist records" on public.checklist_record
  for select to authenticated
  using (user_id = (select auth.uid()) and private.is_staff(operator_id));

-- -----------------------------------------------------------------------------
-- RPCs
-- -----------------------------------------------------------------------------

-- A shift as the RPCs return it.
create function private.shift_json(p_shift_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', s.id,
    'operator_id', s.operator_id,
    'vehicle_id', s.vehicle_id,
    'vehicle_name', s.vehicle_name,
    'planned_shift_id', s.planned_shift_id,
    'tracking_device_id', s.tracking_device_id,
    'tracking', s.tracking_device_id is not null and s.ended_at is null,
    'started_at', s.started_at,
    'started_by', s.started_by,
    'ended_at', s.ended_at,
    'ended_how', s.ended_how,
    'takeover_of', s.takeover_of
  )
  from public.shift s
  where s.id = p_shift_id
$$;

-- An open shift as a conflict shows it: "Bus 2 is in a shift with Tanaka
-- since 7:40". The name is the staff display name (null if none is set).
create function private.open_shift_json(p_shift_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', s.id,
    'vehicle_id', s.vehicle_id,
    'vehicle_name', s.vehicle_name,
    'started_at', s.started_at,
    'driver_user_id', s.started_by,
    'driver_name', private.staff_display_name(s.started_by),
    'tracking', s.tracking_device_id is not null
  )
  from public.shift s
  where s.id = p_shift_id
$$;

-- Whether the caller may start (or take over) a shift on a vehicle: owners
-- and editors; drivers for the vehicles they drive.
create function private.can_drive(p_operator_id uuid, p_vehicle_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.can_edit(p_operator_id)
      or (private.has_role(p_operator_id, '{driver}') and private.drives_vehicle(p_operator_id, p_vehicle_id))
$$;

-- Shift-start checks are valid this long before start_shift.
create function private.shift_start_check_max_age()
returns interval
language sql
immutable
set search_path = ''
as $$ select interval '1 hour' $$;

-- A failed blocking shift-start check holds this long (on every vehicle of
-- the operator) unless an owner or editor confirms it first.
create function private.shift_start_block_max_age()
returns interval
language sql
immutable
set search_path = ''
as $$ select interval '24 hours' $$;

-- Starts a shift of the caller on a vehicle (vehicle app, morning check-in).
--
-- p_vehicle_id        the vehicle
-- p_device_id         the phone's Traccar device ID, generated by the app
--                     (16–64 characters of A–Z a–z 0–9 . _ : -); it tracks
--                     during the shift. null = no tracking (an assistant
--                     phone, a tablet). Ignored on a vehicle with
--                     sign_in_required = false (the installed tracker or
--                     dedicated phone tracks; the driver checks in without
--                     tracking). The first shift binds the phone to the
--                     operator (tracking_device); another operator can never
--                     use it.
-- p_planned_shift_id  the plan this shift follows (optional; may name
--                     another vehicle: the driver picked a different one)
-- p_takeover          end a conflicting open shift (see below) and start
--
-- Who: owners and editors; drivers for the vehicles they drive
-- (driver_vehicle). Taking over the phone's shift on another vehicle needs
-- the same right on that vehicle.
--
-- Returns jsonb with `status`:
--   started            {"status", "shift": {…}}; with takeover, the ended
--                      shift is shift.takeover_of
--   already_started    the caller's open shift on this vehicle with the same
--                      phone (a retry): {"status", "shift"}
--   conflict           nothing changed: {"status", "reason", "open_shift"};
--                      reason vehicle_in_shift (the vehicle has an open
--                      shift) or device_in_shift (the phone tracks in an open
--                      shift on another vehicle). open_shift: id, vehicle_id,
--                      vehicle_name, started_at, driver_user_id, driver_name,
--                      tracking. Ask, then call again with p_takeover.
--                      reason concurrent_start (open_shift null): another
--                      start won a race just now; call again.
--   checklists_required  nothing changed: {"status", "checklists": [ids]}:
--                      active shift-start checklists of this vehicle the
--                      caller has not run on it in the last hour
--   blocked            nothing changed: {"status", "records": [ids]}: a
--                      shift-start check of the caller (on any vehicle of the
--                      operator) in the last 24 hours failed an item that
--                      blocks the start (e.g. alcohol detected), and no other
--                      owner or editor has confirmed that record yet
--                      (confirm_checklist_record: the manager has seen it and
--                      clears it). Until then a new passing run does not
--                      unblock, on this vehicle or another.
-- Shift-start records the caller made on this vehicle in the last hour are
-- linked to the new shift.
-- Errors: 42501 not allowed (also for an unknown vehicle, or a takeover of
-- a shift on a vehicle the caller may not drive), 22023 invalid device ID or
-- planned shift, P0001 vehicle inactive, or "this device ID cannot be used
-- for tracking" (a vehicle's own tracker ID, or a phone of another operator).
create function public.start_shift(
  p_vehicle_id uuid,
  p_device_id text default null,
  p_planned_shift_id uuid default null,
  p_takeover boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_vehicle record;
  v_device text;
  v_device_operator uuid;
  v_open public.shift;
  v_dev_open public.shift;
  v_missing uuid[] := '{}';
  v_blocked uuid[] := '{}';
  v_records uuid[] := '{}';
  v_check record;
  v_last uuid;
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'sign in to start a shift' using errcode = 'insufficient_privilege';
  end if;

  -- Serialises starts per vehicle.
  select v.id, v.operator_id, v.name, v.active, v.sign_in_required
    into v_vehicle
    from public.vehicle v
   where v.id = p_vehicle_id
     for update;
  if not found or not private.can_drive(v_vehicle.operator_id, p_vehicle_id) then
    raise exception 'not allowed to start a shift on this vehicle' using errcode = 'insufficient_privilege';
  end if;
  if not v_vehicle.active then
    raise exception 'vehicle is not active';
  end if;

  if p_planned_shift_id is not null and not exists (
    select 1 from public.planned_shift ps
     where ps.id = p_planned_shift_id and ps.operator_id = v_vehicle.operator_id
  ) then
    raise exception 'unknown planned shift' using errcode = 'invalid_parameter_value';
  end if;

  v_device := case when v_vehicle.sign_in_required then nullif(btrim(p_device_id), '') end;
  if v_device is not null then
    if not private.is_tracking_device_id(v_device) then
      raise exception 'invalid device ID' using errcode = 'invalid_parameter_value';
    end if;
    -- Serialises starts per phone. One error for every foreign device, so
    -- it reveals nothing about other operators.
    select td.operator_id into v_device_operator
      from public.tracking_device td where td.device_id = v_device for update;
    if (v_device_operator is not null and v_device_operator <> v_vehicle.operator_id)
       or exists (select 1 from public.vehicle v where v.traccar_device_id = v_device) then
      raise exception 'this device ID cannot be used for tracking';
    end if;
  end if;

  -- The vehicle's and the phone's open shifts, locked in ID order (two
  -- crossed takeovers must not deadlock), then read again.
  perform 1 from public.shift s
   where s.ended_at is null
     and (s.vehicle_id = p_vehicle_id or (v_device is not null and s.tracking_device_id = v_device))
   order by s.id
     for update;
  select * into v_open from public.shift s
   where s.vehicle_id = p_vehicle_id and s.ended_at is null;
  if v_device is not null then
    select * into v_dev_open from public.shift s
     where s.tracking_device_id = v_device and s.ended_at is null
       and s.id is distinct from v_open.id;
    -- A phone released by an editor may still be in another operator's
    -- open shift: the same generic error.
    if v_dev_open.id is not null and v_dev_open.operator_id <> v_vehicle.operator_id then
      raise exception 'this device ID cannot be used for tracking';
    end if;
    if v_dev_open.id is not null and not private.can_drive(v_dev_open.operator_id, v_dev_open.vehicle_id) then
      raise exception 'not allowed to take over the shift this phone tracks in' using errcode = 'insufficient_privilege';
    end if;
  end if;

  if v_open.id is not null and v_dev_open.id is null and not p_takeover
     and v_open.started_by = v_uid and v_open.tracking_device_id is not distinct from v_device then
    return jsonb_build_object('status', 'already_started', 'shift', private.shift_json(v_open.id));
  end if;

  if not p_takeover and (v_open.id is not null or v_dev_open.id is not null) then
    return jsonb_build_object(
      'status', 'conflict',
      'reason', case when v_open.id is not null then 'vehicle_in_shift' else 'device_in_shift' end,
      'open_shift', private.open_shift_json(coalesce(v_open.id, v_dev_open.id))
    );
  end if;

  -- Shift-start checklists of this vehicle: the caller's runs on it in the
  -- last hour, not yet linked to a shift.
  for v_check in
    select c.id
      from public.checklist c
     where c.operator_id = v_vehicle.operator_id
       and c.moment = 'shift_start'
       and c.active
       and (
         not exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = c.id)
         or exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = c.id and cv.vehicle_id = p_vehicle_id)
       )
     order by c.sort_order, c.id
  loop
    select r.id into v_last
      from public.checklist_record r
     where r.checklist_id = v_check.id
       and r.user_id = v_uid
       and r.vehicle_id = p_vehicle_id
       and r.shift_id is null
       and r.checked_at > now() - private.shift_start_check_max_age()
       and not r.blocking_failed
     order by r.checked_at desc, r.created_at desc
     limit 1;
    if v_last is null then
      v_missing := v_missing || v_check.id;
    else
      v_records := v_records || v_last;
    end if;
    v_last := null;
  end loop;
  -- A blocking failure holds until an owner or editor confirms it, on every
  -- vehicle of the operator.
  v_blocked := array(
    select r.id
      from public.checklist_record r
     where r.operator_id = v_vehicle.operator_id
       and r.user_id = v_uid
       and r.moment = 'shift_start'
       and r.blocking_failed
       and r.confirmed_at is null
       and r.checked_at > now() - private.shift_start_block_max_age()
     order by r.checked_at
  );
  if cardinality(v_blocked) > 0 then
    return jsonb_build_object('status', 'blocked', 'records', to_jsonb(v_blocked));
  end if;
  if cardinality(v_missing) > 0 then
    return jsonb_build_object('status', 'checklists_required', 'checklists', to_jsonb(v_missing));
  end if;

  begin
    if p_takeover then
      update public.shift
         set ended_at = now(), ended_how = 'takeover', ended_by = v_uid
       where id in (v_open.id, v_dev_open.id) and ended_at is null;
      update public.shift_crew
         set left_at = now()
       where shift_id in (v_open.id, v_dev_open.id) and left_at is null;
    end if;

    if v_device is not null then
      insert into public.tracking_device (device_id, operator_id)
      values (v_device, v_vehicle.operator_id)
      on conflict (device_id) do update set last_used_at = now()
        where public.tracking_device.operator_id = excluded.operator_id
      returning operator_id into v_device_operator;
      if v_device_operator is distinct from v_vehicle.operator_id then
        -- Another operator bound it a moment ago.
        raise exception 'this device ID cannot be used for tracking';
      end if;
    end if;

    insert into public.shift (operator_id, vehicle_id, vehicle_name, planned_shift_id, tracking_device_id, started_by, takeover_of)
    values (v_vehicle.operator_id, p_vehicle_id, v_vehicle.name, p_planned_shift_id, v_device, v_uid, coalesce(v_open.id, v_dev_open.id))
    returning id into v_id;
  exception when unique_violation then
    -- Another start with this phone or on this vehicle committed meanwhile.
    return jsonb_build_object('status', 'conflict', 'reason', 'concurrent_start', 'open_shift', null);
  end;

  insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking)
  values (v_vehicle.operator_id, v_id, v_uid, 'driver', v_device is not null);

  update public.checklist_record set shift_id = v_id where id = any (v_records);

  return jsonb_build_object('status', 'started', 'shift', private.shift_json(v_id));
end;
$$;

comment on function public.start_shift(uuid, text, uuid, boolean) is
  'Starts the caller''s shift on a vehicle; the phone (Traccar device ID) tracks during it. Returns status started | already_started | conflict | checklists_required | blocked.';

-- Ends a shift by hand ("End shift"). The driver on the crew, owners and
-- editors end the whole shift (ended_how = by_hand); the phone stops
-- tracking. An assistant leaves the shift instead (their crew row gets
-- left_at); the shift stays open. Idempotent: an ended shift is returned as
-- it is.
-- Returns {"status": "ended" | "left" | "already_ended", "shift": {…}}.
create function public.end_shift(p_shift_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_shift public.shift;
  v_role public.crew_role;
begin
  select * into v_shift from public.shift s where s.id = p_shift_id for update;
  if v_shift.id is not null then
    select c.role into v_role from public.shift_crew c where c.shift_id = p_shift_id and c.user_id = v_uid;
  end if;
  if v_uid is null or v_shift.id is null
     or not (private.can_edit(v_shift.operator_id) or (v_role is not null and private.is_staff(v_shift.operator_id))) then
    raise exception 'not allowed to end this shift' using errcode = 'insufficient_privilege';
  end if;

  if v_shift.ended_at is not null then
    return jsonb_build_object('status', 'already_ended', 'shift', private.shift_json(p_shift_id));
  end if;

  if v_role = 'assistant' and not private.can_edit(v_shift.operator_id) then
    update public.shift_crew set left_at = now()
     where shift_id = p_shift_id and user_id = v_uid and left_at is null;
    return jsonb_build_object('status', 'left', 'shift', private.shift_json(p_shift_id));
  end if;

  update public.shift
     set ended_at = now(), ended_how = 'by_hand', ended_by = v_uid
   where id = p_shift_id;
  update public.shift_crew set left_at = now() where shift_id = p_shift_id and left_at is null;
  return jsonb_build_object('status', 'ended', 'shift', private.shift_json(p_shift_id));
end;
$$;

comment on function public.end_shift(uuid) is
  'Ends a shift by hand (driver, owners, editors) or leaves it (assistant). Returns status ended | left | already_ended.';

-- Joins an open shift as an assistant (添乗員): checklists and the boarding
-- check on their own phone, never tracking. Any staff member of the
-- operator. Joining again after leaving clears left_at; the driver of the
-- shift stays driver.
-- Returns {"status": "joined", "shift": {…}}. Errors: 42501 not allowed or
-- unknown shift, P0001 the shift has ended.
create function public.join_shift(p_shift_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_shift public.shift;
begin
  select * into v_shift from public.shift s where s.id = p_shift_id for update;
  if v_uid is null or v_shift.id is null or not private.is_staff(v_shift.operator_id) then
    raise exception 'not allowed to join this shift' using errcode = 'insufficient_privilege';
  end if;
  if v_shift.ended_at is not null then
    raise exception 'the shift has ended';
  end if;

  insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking)
  values (v_shift.operator_id, p_shift_id, v_uid, 'assistant', false)
  on conflict (shift_id, user_id) do update set left_at = null;

  return jsonb_build_object('status', 'joined', 'shift', private.shift_json(p_shift_id));
end;
$$;

comment on function public.join_shift(uuid) is
  'Joins an open shift as an assistant (crew without tracking).';

-- Records one run of a checklist by the caller.
--
-- p_checklist_id      an active checklist that applies to the vehicle
-- p_vehicle_id        the vehicle checked
-- p_answers           {"<item id>": value, …}; value by item kind: yes_no
--                     boolean, number number, text string, choice one of the
--                     option values, photo a Storage path (string). Required
--                     items must be answered; unknown item IDs are refused.
-- p_shift_id          the shift (required except for shift-start checks,
--                     which may run before the shift starts: start_shift
--                     links them). The caller must be on its crew (or an
--                     owner or editor), and it must be on this vehicle.
-- p_trip_instance_id  the trip, for before-trip checks (optional)
-- p_device_id         the phone used (optional)
--
-- Who: staff of the operator.
-- Returns {"id", "passed", "blocking_failed", "failed_items": [item ids]}.
-- A failed blocking item on a shift-start check makes start_shift answer
-- `blocked` (on every vehicle, for 24 hours) until another owner or editor
-- confirms the record.
-- Errors: 42501 not allowed, 22023 invalid answers or arguments.
create function public.submit_checklist(
  p_checklist_id uuid,
  p_vehicle_id uuid,
  p_answers jsonb,
  p_shift_id uuid default null,
  p_trip_instance_id uuid default null,
  p_device_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_list public.checklist;
  v_vehicle_name text;
  v_shift public.shift;
  v_item public.checklist_item;
  v_value jsonb;
  v_ok boolean;
  v_answers jsonb := '[]';
  v_failed uuid[] := '{}';
  v_blocking boolean := false;
  v_device text := nullif(btrim(p_device_id), '');
  v_unknown text;
  v_type text;
  v_id uuid;
begin
  select * into v_list from public.checklist c where c.id = p_checklist_id;
  if v_uid is null or v_list.id is null or not private.is_staff(v_list.operator_id) then
    raise exception 'not allowed to run this checklist' using errcode = 'insufficient_privilege';
  end if;
  if not v_list.active then
    raise exception 'checklist is not active' using errcode = 'invalid_parameter_value';
  end if;

  select v.name into v_vehicle_name from public.vehicle v
   where v.id = p_vehicle_id and v.operator_id = v_list.operator_id;
  if v_vehicle_name is null then
    raise exception 'unknown vehicle' using errcode = 'invalid_parameter_value';
  end if;
  if exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = p_checklist_id)
     and not exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = p_checklist_id and cv.vehicle_id = p_vehicle_id) then
    raise exception 'checklist does not apply to this vehicle' using errcode = 'invalid_parameter_value';
  end if;

  if p_shift_id is not null then
    select * into v_shift from public.shift s where s.id = p_shift_id and s.operator_id = v_list.operator_id;
    if v_shift.id is null or v_shift.vehicle_id <> p_vehicle_id then
      raise exception 'unknown shift for this vehicle' using errcode = 'invalid_parameter_value';
    end if;
    if not (private.can_edit(v_list.operator_id) or private.is_shift_crew(p_shift_id)) then
      raise exception 'not on this shift''s crew' using errcode = 'insufficient_privilege';
    end if;
  elsif v_list.moment <> 'shift_start' then
    raise exception 'a shift is required for this checklist' using errcode = 'invalid_parameter_value';
  end if;

  if p_trip_instance_id is not null and not exists (
    select 1 from public.trip_instance ti where ti.id = p_trip_instance_id and ti.operator_id = v_list.operator_id
  ) then
    raise exception 'unknown trip' using errcode = 'invalid_parameter_value';
  end if;
  if v_device is not null and not private.is_device_id(v_device) then
    raise exception 'invalid device ID' using errcode = 'invalid_parameter_value';
  end if;

  if p_answers is null or jsonb_typeof(p_answers) <> 'object' then
    raise exception 'answers must be an object keyed by item ID' using errcode = 'invalid_parameter_value';
  end if;
  select k into v_unknown
    from jsonb_object_keys(p_answers) k
   where not exists (select 1 from public.checklist_item i where i.checklist_id = p_checklist_id and i.id::text = k)
   limit 1;
  if v_unknown is not null then
    raise exception 'answer for an unknown item' using errcode = 'invalid_parameter_value';
  end if;

  for v_item in
    select * from public.checklist_item i where i.checklist_id = p_checklist_id order by i.position, i.id
  loop
    v_value := p_answers -> v_item.id::text;
    -- null and blank text count as not answered.
    if v_value = 'null'::jsonb or (jsonb_typeof(v_value) = 'string' and btrim(v_value #>> '{}') = '') then
      v_value := null;
    end if;
    if v_value is null then
      if v_item.required then
        raise exception 'missing answer for item %', v_item.id using errcode = 'invalid_parameter_value';
      end if;
      -- An unanswered optional item passes, unless it blocks the start.
      v_ok := not v_item.blocks_start;
    else
      v_type := 'string';
      if v_item.kind = 'yes_no' then
        v_type := 'boolean';
      elsif v_item.kind = 'number' then
        v_type := 'number';
      end if;
      if jsonb_typeof(v_value) <> v_type
         or (v_item.kind = 'choice' and not exists (
           select 1 from jsonb_array_elements(v_item.options) o where o -> 'value' = v_value
         )) then
        raise exception 'invalid answer for item %', v_item.id using errcode = 'invalid_parameter_value';
      end if;
      v_ok := case v_item.kind
        when 'yes_no' then v_item.expected is null or v_value = v_item.expected
        when 'number' then (v_item.expected -> 'min' is null or (v_value::text)::numeric >= (v_item.expected ->> 'min')::numeric)
                       and (v_item.expected -> 'max' is null or (v_value::text)::numeric <= (v_item.expected ->> 'max')::numeric)
        when 'choice' then v_item.expected is null or v_item.expected @> jsonb_build_array(v_value)
        else true
      end;
    end if;

    if not v_ok then
      v_failed := v_failed || v_item.id;
      v_blocking := v_blocking or v_item.blocks_start;
    end if;
    v_answers := v_answers || jsonb_build_array(jsonb_build_object(
      'item_id', v_item.id,
      'key', v_item.key,
      'label', v_item.label,
      'kind', v_item.kind,
      'value', coalesce(v_value, 'null'::jsonb),
      'ok', v_ok
    ));
  end loop;

  insert into public.checklist_record (
    operator_id, checklist_id, checklist_name, template, moment, shift_id, vehicle_id, vehicle_name,
    trip_instance_id, user_id, user_name, device_id, answers, passed, blocking_failed, checked_at
  ) values (
    v_list.operator_id, v_list.id, v_list.name, v_list.template, v_list.moment, p_shift_id, p_vehicle_id, v_vehicle_name,
    p_trip_instance_id, v_uid, private.staff_display_name(v_uid), v_device, v_answers,
    cardinality(v_failed) = 0, v_blocking, clock_timestamp()
  )
  returning id into v_id;

  return jsonb_build_object(
    'id', v_id,
    'passed', cardinality(v_failed) = 0,
    'blocking_failed', v_blocking,
    'failed_items', to_jsonb(v_failed)
  );
end;
$$;

comment on function public.submit_checklist(uuid, uuid, jsonb, uuid, uuid, text) is
  'Records one run of a checklist by the caller (answers keyed by item ID). Returns id, passed, blocking_failed, failed_items.';

-- An owner or editor (the safe driving manager) confirms a record. Confirming
-- again keeps the first confirmation. Confirming a failed blocking check
-- clears it for start_shift; nobody confirms their own failed check. (Office
-- should show failed checks apart, so a routine "confirm all" does not clear
-- one unseen.) Returns {"id", "confirmed_by",
-- "confirmed_at"}.
create function public.confirm_checklist_record(p_record_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_operator_id uuid;
  v_user_id uuid;
  v_blocking boolean;
  v_result jsonb;
begin
  select r.operator_id, r.user_id, r.blocking_failed into v_operator_id, v_user_id, v_blocking
    from public.checklist_record r where r.id = p_record_id for update;
  if v_uid is null or v_operator_id is null or not private.can_edit(v_operator_id)
     -- A failed blocking check is cleared by someone else.
     or (v_blocking and v_user_id = v_uid) then
    raise exception 'not allowed to confirm this record' using errcode = 'insufficient_privilege';
  end if;
  update public.checklist_record
     set confirmed_by = v_uid, confirmed_at = now()
   where id = p_record_id and confirmed_at is null;
  select jsonb_build_object('id', r.id, 'confirmed_by', r.confirmed_by, 'confirmed_at', r.confirmed_at)
    into v_result
    from public.checklist_record r where r.id = p_record_id;
  return v_result;
end;
$$;

comment on function public.confirm_checklist_record(uuid) is
  'Owner or editor confirms a checklist record (first confirmation is kept).';

-- Creates the built-in alcohol check (アルコールチェック) for an operator: one
-- shift-start and one shift-end checklist with the fields the police
-- guidance lists. Who checked, date and time, driver and vehicle come from
-- the record (user, checked_at, vehicle); the items add the checker's name,
-- the method, the detector, the reading, the result and instructions given.
-- "Alcohol detected" blocks the start. Records are kept exactly one year.
-- Idempotent: a moment that already has an alcohol check checklist (active
-- or not) is skipped. Owners and editors, or the service role (onboarding).
-- Returns the IDs of the checklists created.
create function public.create_alcohol_check_template(p_operator_id uuid)
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_moment public.checklist_moment;
  v_id uuid;
  v_created uuid[] := '{}';
begin
  if (select auth.uid()) is not null and not private.can_edit(p_operator_id) then
    raise exception 'not allowed' using errcode = 'insufficient_privilege';
  end if;
  if not exists (select 1 from public.operator o where o.id = p_operator_id) then
    raise exception 'unknown operator' using errcode = 'invalid_parameter_value';
  end if;

  foreach v_moment in array array['shift_start', 'shift_end']::public.checklist_moment[] loop
    perform 1 from public.checklist c
     where c.operator_id = p_operator_id and c.template = 'alcohol_check' and c.moment = v_moment;
    continue when found;

    v_id := null;
    insert into public.checklist (operator_id, name, moment, template, sort_order)
    select
      p_operator_id,
      case v_moment
        when 'shift_start' then '{"ja": "乗務前アルコールチェック", "en": "Alcohol check before driving"}'::jsonb
        else '{"ja": "乗務後アルコールチェック", "en": "Alcohol check after driving"}'::jsonb
      end,
      v_moment, 'alcohol_check', -100
    on conflict (operator_id, template, moment) where template is not null do nothing
    returning id into v_id;
    continue when v_id is null;  -- created concurrently

    insert into public.checklist_item (operator_id, checklist_id, position, key, label, kind, required, expected, options, blocks_start) values
      (p_operator_id, v_id, 10, 'checked_by',
       '{"ja": "確認者", "en": "Checked by"}', 'text', true, null, null, false),
      (p_operator_id, v_id, 20, 'method',
       '{"ja": "確認方法", "en": "Method"}', 'choice', true, null,
       '[{"value": "face_to_face", "label": {"ja": "対面", "en": "Face to face"}},
         {"value": "video", "label": {"ja": "ビデオ通話", "en": "Video call"}},
         {"value": "phone", "label": {"ja": "電話", "en": "Phone"}}]', false),
      (p_operator_id, v_id, 30, 'detector',
       '{"ja": "使用したアルコール検知器", "en": "Alcohol detector used"}', 'text', true, null, null, false),
      (p_operator_id, v_id, 40, 'reading',
       '{"ja": "測定値（mg/L）", "en": "Reading (mg/L)"}', 'number', false, null, null, false),
      (p_operator_id, v_id, 50, 'alcohol_detected',
       '{"ja": "酒気帯びの有無", "en": "Alcohol detected"}', 'yes_no', true, 'false', null, true),
      (p_operator_id, v_id, 60, 'instructions',
       '{"ja": "指示事項", "en": "Instructions given"}', 'text', false, null, null, false);

    v_created := v_created || v_id;
  end loop;
  return v_created;
end;
$$;

comment on function public.create_alcohol_check_template(uuid) is
  'Creates the built-in alcohol check checklists (shift start and end) for an operator; skips moments that have one.';

revoke execute on function
  public.start_shift(uuid, text, uuid, boolean),
  public.end_shift(uuid),
  public.join_shift(uuid),
  public.submit_checklist(uuid, uuid, jsonb, uuid, uuid, text),
  public.confirm_checklist_record(uuid),
  public.create_alcohol_check_template(uuid)
  from public, anon;
grant execute on function
  public.start_shift(uuid, text, uuid, boolean),
  public.end_shift(uuid),
  public.join_shift(uuid),
  public.submit_checklist(uuid, uuid, jsonb, uuid, uuid, text),
  public.confirm_checklist_record(uuid),
  public.create_alcohol_check_template(uuid)
  to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Engine: shift changes
-- -----------------------------------------------------------------------------

-- The engine resolves positions through open shifts and reloads them on this
-- notification (and periodically): a phone tracks as soon as its shift
-- starts and stops when it ends.
create function private.notify_shift_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_shift', '');
  return null;
end;
$$;

create trigger notify_shift_change
  after insert or update or delete or truncate on public.shift
  for each statement execute function private.notify_shift_change();

-- -----------------------------------------------------------------------------
-- Retention
-- -----------------------------------------------------------------------------

-- The shift log per operator setting; alcohol check records exactly one year.
-- Returns nothing; part of the daily retention job.
create function private.purge_shift_log()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- 道路交通法施行規則 第9条の10: kept one year, then deleted.
  delete from public.checklist_record r
   where r.template = 'alcohol_check'
     and r.checked_at < now() - interval '1 year';

  delete from public.checklist_record r
   using public.operator o
   where o.id = r.operator_id
     and r.template is distinct from 'alcohol_check'
     and r.checked_at < now() - make_interval(days => o.shift_log_retention_days);

  -- Crew go by cascade; alcohol check records stay (shift_id set null).
  delete from public.shift s
   using public.operator o
   where o.id = s.operator_id
     and s.ended_at < now() - make_interval(days => o.shift_log_retention_days);

  delete from public.planned_shift ps
   using public.operator o
   where o.id = ps.operator_id
     and ps.service_date < (now() at time zone o.timezone)::date - o.shift_log_retention_days;

  -- Phone bindings not used for as long as the shift log is kept.
  delete from public.tracking_device td
   using public.operator o
   where o.id = td.operator_id
     and td.last_used_at < now() - make_interval(days => o.shift_log_retention_days)
     and not exists (select 1 from public.shift s where s.tracking_device_id = td.device_id and s.ended_at is null);
end;
$$;

-- Retention job (latest: 20261127110000_save_live_trip.sql) plus the shift
-- log. Same daily cron job.
create or replace function private.purge_expired_data()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Before the followed-stop log purge: stops released now are freed in 30
  -- days, not today.
  perform private.purge_finished_live_trip_subscriptions();
  perform private.purge_shift_log();

  delete from public.alert_delivery where created_at < now() - interval '30 days';
  delete from public.vehicle_event where received_at < now() - interval '30 days';
  delete from public.boarding_event where occurred_at < now() - interval '30 days';
  delete from private.invite_redemption_failure where attempted_at < now() - interval '1 day';
  -- Followed-stop log: freed 30 days after the device stopped following.
  delete from private.followed_stop_log where released_at < now() - interval '30 days';

  -- Inactive rider devices: delete the anonymous auth user; device,
  -- memberships, subscriptions and alert log follow by cascade.
  delete from auth.users u
   using public.device d
   where d.id = u.id
     and u.is_anonymous
     and d.last_seen_at < now() - interval '90 days';
  delete from public.device d where d.last_seen_at < now() - interval '90 days';

  -- Anonymous users that never registered a device (public routes only):
  -- delete 90 days after their last session activity (token refresh) or
  -- sign-in. Their sessions go with them.
  delete from auth.users u
   where u.is_anonymous
     and not exists (select 1 from public.device d where d.id = u.id)
     and greatest(
           u.created_at,
           u.last_sign_in_at,
           (select max(greatest(s.updated_at, s.refreshed_at at time zone 'UTC'))
              from auth.sessions s where s.user_id = u.id)
         ) < now() - interval '90 days';
end;
$$;

-- -----------------------------------------------------------------------------
-- Function privileges
-- -----------------------------------------------------------------------------

revoke execute on all functions in schema private from public;
grant execute on function
  private.is_device_id(text),
  private.is_tracking_device_id(text),
  private.is_shift_crew(uuid),
  private.checklist_item_valid(public.checklist_item_kind, jsonb, jsonb, boolean)
  to anon, authenticated, service_role;
revoke execute on function private.purge_shift_log() from anon, authenticated;
grant execute on function private.purge_shift_log() to service_role;
