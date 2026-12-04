-- Vehicle booking calendar (server#156): who uses which of the operator's own
-- vehicles when, and when a vehicle is away (inspection, repairs).
--
-- One table, public.vehicle_booking, with a kind:
--   booking – a vehicle for a purpose ("U-15 away game, Kobe"), an optional
--             driver (staff of the operator) and a contact person; after the
--             trip a log (km driven, fuel, notes).
--   block   – the vehicle is not available (車検, repairs, tyre change). A
--             block has no driver and no trip log.
-- Bookings stay within one operator: the vehicle and the driver belong to
-- the booking's operator (composite foreign keys).
--
-- No overlaps, in the database
-- - Two bookings or blocks of one vehicle may not overlap (an exclusion
--   constraint on vehicle and time range, btree_gist), so two people
--   booking at the same moment cannot both win. Cancelled ones do not
--   count. Times are [starts_at, ends_at): a booking may start when the
--   previous one ends.
-- - On a clash the write fails with SQLSTATE 23P01 (exclusion_violation)
--   and the constraint name vehicle_booking_no_overlap (PostgREST: HTTP
--   400, "code": "23P01", the message names the constraint; under RLS
--   Postgres does not show the clashing key). The apps turn that into
--   "this vehicle is already booked then" and read the calendar to show
--   which booking it is.
--
-- Who may do what
-- - Booking role: owners and editors, and staff whose staff_role.can_book
--   is set (a coach or teacher with the driver role who books the team
--   bus). Owners set can_book in Office, like the role itself. They create,
--   edit and cancel (cancelled_at) bookings and blocks, and may write the
--   trip log. Deleting (a mistake; it removes the history and the log) is
--   for owners and editors only. The app review account never books.
-- - Every staff member of the operator reads the operator's calendar
--   (drivers see when a vehicle is booked or blocked).
-- - A driver writes the trip log of their own booking through
--   log_vehicle_booking(); they cannot change anything else.
-- - Riders and anon see nothing.
-- - created_by, cancelled_at, cancelled_by, logged_at and logged_by are
--   set by the server on app writes, never taken from the app.
--
-- Not in this migration (server#156 "Later"): turning a booking into a live
-- trip, an iCal feed, requests by members.

-- btree_gist: `=` on uuid inside a GiST exclusion constraint. A standard
-- Postgres contrib extension, in the same Postgres image hosted and
-- self-hosted.
create extension if not exists btree_gist with schema extensions;

-- -----------------------------------------------------------------------------
-- Booking role
-- -----------------------------------------------------------------------------

alter table public.staff_role add column can_book boolean not null default false;

comment on column public.staff_role.can_book is
  'May book the operator''s vehicles (vehicle_booking) without being owner or editor, e.g. a coach with the driver role. Owners and editors may always book. Set by owners.';

-- Owners update roles (and now can_book) through RLS "owners manage staff".
grant update (can_book) on public.staff_role to authenticated;

create function private.can_book(p_operator_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.staff_role sr
     where sr.operator_id = p_operator_id
       and sr.user_id = (select auth.uid())
       and (sr.role in ('owner', 'editor') or sr.can_book)
       and not exists (select 1 from private.review_account ra where ra.user_id = sr.user_id)
  )
$$;

-- The app review account (app_review_sign_in.sql) is only ever a driver:
-- it never gets the booking role either.
create function private.staff_role_review_account_can_book()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.can_book and exists (select 1 from private.review_account ra where ra.user_id = new.user_id) then
    raise exception 'an app review account cannot book vehicles' using errcode = '42501';
  end if;
  return new;
end
$$;

revoke execute on function private.staff_role_review_account_can_book() from public;

create trigger staff_role_review_account_can_book
  before insert or update of user_id, can_book on public.staff_role
  for each row execute function private.staff_role_review_account_can_book();

revoke execute on function private.can_book(uuid) from public;
grant execute on function private.can_book(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- Bookings and blocks
-- -----------------------------------------------------------------------------

create type public.vehicle_booking_kind as enum ('booking', 'block');

create table public.vehicle_booking (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  vehicle_id uuid not null,
  kind public.vehicle_booking_kind not null default 'booking',
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  -- The same span as a range, for the overlap rule and range queries.
  -- greatest(): a backwards span gives an empty range here, so the check
  -- vehicle_booking_ends_after_start refuses it (23514) instead of the
  -- range constructor (22000).
  during tstzrange generated always as (tstzrange(starts_at, greatest(starts_at, ends_at), '[)')) stored,
  purpose text not null,
  -- Staff of the operator; null = no driver yet (or the person left).
  driver_id uuid,
  -- Free text: who to call about this booking (name, phone).
  contact text,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancelled_by uuid references auth.users (id) on delete set null,
  -- Trip log, after the trip (bookings only).
  log_km numeric(7, 1),
  log_fuel_litres numeric(6, 1),
  log_notes text,
  logged_at timestamptz,
  logged_by uuid references auth.users (id) on delete set null,
  unique (operator_id, id),
  foreign key (operator_id, vehicle_id) references public.vehicle (operator_id, id) on delete cascade,
  foreign key (operator_id, driver_id) references public.staff_role (operator_id, user_id) on delete set null (driver_id),
  constraint vehicle_booking_ends_after_start check (ends_at > starts_at),
  constraint vehicle_booking_span_limit check (ends_at - starts_at <= interval '400 days'),
  constraint vehicle_booking_purpose_not_blank check (btrim(purpose) <> ''),
  constraint vehicle_booking_purpose_size check (char_length(purpose) <= 200),
  constraint vehicle_booking_contact_size check (contact is null or char_length(contact) <= 200),
  constraint vehicle_booking_log_notes_size check (log_notes is null or char_length(log_notes) <= 2000),
  constraint vehicle_booking_log_km_range check (log_km is null or log_km between 0 and 100000),
  constraint vehicle_booking_log_fuel_range check (log_fuel_litres is null or log_fuel_litres between 0 and 10000),
  constraint vehicle_booking_block_fields check (
    kind = 'booking'
    or (driver_id is null and log_km is null and log_fuel_litres is null and log_notes is null)
  ),
  constraint vehicle_booking_no_overlap
    exclude using gist (vehicle_id with =, during with &&) where (cancelled_at is null)
);

comment on table public.vehicle_booking is
  'Vehicle booking calendar (server#156): bookings and blocks (inspection, repairs) of the operator''s own vehicles. No two active ones of a vehicle overlap (vehicle_booking_no_overlap, SQLSTATE 23P01).';
comment on column public.vehicle_booking.during is
  '[starts_at, ends_at) as a range (generated).';
comment on column public.vehicle_booking.cancelled_at is
  'Set to cancel; a cancelled booking stays in the calendar history and no longer blocks the vehicle.';

-- The calendar of an operator for a time window.
create index vehicle_booking_operator_during_idx on public.vehicle_booking using gist (operator_id, during);
create index vehicle_booking_driver_id_idx on public.vehicle_booking (driver_id) where driver_id is not null;

alter table public.vehicle_booking enable row level security;

revoke all on public.vehicle_booking from anon;

-- Server-kept fields: who created, cancelled and logged, and when; the
-- operator never changes. Security definer: it calls private.is_app_write(),
-- which the API roles may not run; it reads and writes only the row itself.
create function private.vehicle_booking_stamp()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_app boolean := private.is_app_write();
begin
  if tg_op = 'INSERT' then
    if v_app then
      new.created_by := v_uid;
    end if;
    new.created_at := now();
    new.updated_at := now();
    if new.cancelled_at is not null then
      if v_app then
        new.cancelled_at := now();
        new.cancelled_by := v_uid;
      end if;
    else
      new.cancelled_by := null;
    end if;
    if num_nonnulls(new.log_km, new.log_fuel_litres, new.log_notes) > 0 then
      new.logged_at := now();
      new.logged_by := case when v_app then v_uid else new.logged_by end;
    else
      new.logged_at := null;
      new.logged_by := null;
    end if;
    return new;
  end if;

  if new.operator_id is distinct from old.operator_id then
    raise exception 'a booking cannot move to another operator' using errcode = 'check_violation';
  end if;
  if new.id is distinct from old.id then
    raise exception 'a booking keeps its id' using errcode = 'check_violation';
  end if;
  new.created_by := old.created_by;
  new.created_at := old.created_at;
  new.updated_at := now();
  if new.cancelled_at is null then
    new.cancelled_by := null;
  elsif old.cancelled_at is null then
    -- Cancelled now.
    if v_app then
      new.cancelled_at := now();
      new.cancelled_by := v_uid;
    end if;
  elsif v_app then
    -- Stays cancelled: the time and person stay too.
    new.cancelled_at := old.cancelled_at;
    new.cancelled_by := old.cancelled_by;
  end if;
  if (new.log_km, new.log_fuel_litres, new.log_notes)
     is distinct from (old.log_km, old.log_fuel_litres, old.log_notes) then
    if num_nonnulls(new.log_km, new.log_fuel_litres, new.log_notes) > 0 then
      new.logged_at := now();
      new.logged_by := case when v_app then v_uid else new.logged_by end;
    else
      new.logged_at := null;
      new.logged_by := null;
    end if;
  elsif v_app then
    new.logged_at := old.logged_at;
    new.logged_by := old.logged_by;
  end if;
  return new;
end;
$$;

revoke execute on function private.vehicle_booking_stamp() from public;

create trigger vehicle_booking_stamp
  before insert or update on public.vehicle_booking
  for each row execute function private.vehicle_booking_stamp();

-- -----------------------------------------------------------------------------
-- Row-level security
-- -----------------------------------------------------------------------------

create policy "staff read vehicle bookings" on public.vehicle_booking
  for select to authenticated
  using (private.is_staff(operator_id));

create policy "bookers add vehicle bookings" on public.vehicle_booking
  for insert to authenticated
  with check (private.can_book(operator_id));

create policy "bookers change vehicle bookings" on public.vehicle_booking
  for update to authenticated
  using (private.can_book(operator_id))
  with check (private.can_book(operator_id));

-- Cancel is the normal way; deleting removes the history and the trip log.
create policy "editors delete vehicle bookings" on public.vehicle_booking
  for delete to authenticated
  using (private.can_edit(operator_id));

-- -----------------------------------------------------------------------------
-- Trip log by the driver
-- -----------------------------------------------------------------------------

-- Writes the trip log of a booking: its driver, or anyone with the booking
-- role. Null clears a value. Refused for blocks, cancelled bookings and
-- bookings that have not started yet (22023); unknown bookings and other
-- callers get 42501.
create function public.log_vehicle_booking(
  p_booking_id uuid,
  p_km numeric,
  p_fuel_litres numeric,
  p_notes text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_booking public.vehicle_booking;
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = 'insufficient_privilege';
  end if;

  select * into v_booking from public.vehicle_booking b where b.id = p_booking_id for update;
  -- coalesce: a booking without a driver gives null, which must refuse.
  if not found
     or not coalesce(private.can_book(v_booking.operator_id)
                     or (v_booking.driver_id = auth.uid() and private.is_staff(v_booking.operator_id)), false) then
    raise exception 'booking not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if v_booking.kind <> 'booking' then
    raise exception 'only bookings have a trip log' using errcode = 'invalid_parameter_value';
  end if;
  if v_booking.cancelled_at is not null then
    raise exception 'the booking is cancelled' using errcode = 'invalid_parameter_value';
  end if;
  if v_booking.starts_at > now() then
    raise exception 'the booking has not started yet' using errcode = 'invalid_parameter_value';
  end if;

  update public.vehicle_booking b
     set log_km = p_km,
         log_fuel_litres = p_fuel_litres,
         log_notes = nullif(btrim(p_notes), '')
   where b.id = p_booking_id;
end;
$$;

comment on function public.log_vehicle_booking(uuid, numeric, numeric, text) is
  'Trip log of a vehicle booking (km, fuel in litres, notes): by its driver or staff with the booking role (server#156).';

revoke execute on function public.log_vehicle_booking(uuid, numeric, numeric, text) from public, anon;
grant execute on function public.log_vehicle_booking(uuid, numeric, numeric, text) to authenticated;

-- -----------------------------------------------------------------------------
-- Rows per operator and day (operator_row_limits.sql)
-- -----------------------------------------------------------------------------

insert into private.operator_row_limit (table_name, max_rows, per_day, what, key) values
  ('vehicle_booking', 500, true, 'vehicle bookings per day', 'vehicle_bookings_per_day');

create trigger vehicle_booking_operator_day_limit_ins after insert on public.vehicle_booking
  referencing new table as new_rows for each statement
  execute function private.limit_rows_per_operator_day();
