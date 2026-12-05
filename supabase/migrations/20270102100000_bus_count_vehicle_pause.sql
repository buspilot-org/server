-- Declared bus count, paused vehicles and vehicle usage per month
-- (server#168, internal#59; billing concept, phase 1).
--
-- Plans are billed on the number of buses the operator declares. Vehicles
-- can be paused (holidays, repairs, off season) and then don't count.
-- Nothing is billed or limited by these yet; Office shows them, and the
-- billing module reads them later.
--
-- * public.operator_bus_count: the declared count, in a table of its own
--   because riders without an account can read public.operator rows.
--   Owners set it with public.set_declared_buses(); owners and editors
--   read it.
-- * public.vehicle_pause: pauses per vehicle, local dates in the operator's
--   time zone, both days included; paused_until null = until ended. Kept
--   as rows, not as columns on vehicle, so a past month still shows the
--   pauses it had after a vehicle was unpaused. Only owners pause, with
--   public.pause_vehicle() and public.end_vehicle_pause(), because pausing
--   affects billing; staff read pauses. From the apps, days before the
--   operator's today cannot be changed: a pause starts today or later, and
--   ending one keeps its past days. The service role may correct anything.
--   vehicle.active stays for retired vehicles. A paused vehicle can still
--   start trips: nothing is blocked (safety first).
-- * public.vehicle_month_usage(operator_id, month): per vehicle the days it
--   was paused in that month, the days it ran, the days it ran while
--   paused, and whether it counts. A day counts as run when a trip of the
--   vehicle started (trip_instance.started_at set, by service_date) or a
--   shift on it started (by the operator's local day). Vehicle bookings
--   without either (a club's away game booked in Office, nobody using the
--   Crew app) do not count yet; decide that with billing.
--   Decided 2026-12-04: a paused vehicle may run on up to 3 days a month
--   without counting; from the fourth day it counts. A vehicle that was
--   paused on every day of the month and ran on at most 3 of them does not
--   count. Otherwise an active vehicle counts, and a retired one (active
--   false) counts only if it ran.
--
--   It is a live preview, computed from data staff can still change
--   (editors delete trips and vehicles, retire vehicles; vehicle.active is
--   today's value, not a history). Billing must store each closed month's
--   result (written by the service role) and bill from that, not call this
--   function for past months.

-- -----------------------------------------------------------------------------
-- Declared bus count
-- -----------------------------------------------------------------------------

create table public.operator_bus_count (
  operator_id uuid primary key references public.operator (id) on delete cascade,
  declared_buses integer not null check (declared_buses between 0 and 10000),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) on delete set null
);

comment on table public.operator_bus_count is
  'The number of buses the operator declares; it decides the price step (server#168). Owners set it with set_declared_buses(); owners and editors read it. Not on public.operator, which riders can read.';

alter table public.operator_bus_count enable row level security;

revoke all on public.operator_bus_count from anon, authenticated;
grant select on public.operator_bus_count to authenticated;

create policy "owners and editors read the bus count" on public.operator_bus_count
  for select to authenticated
  using (private.can_edit(operator_id));

create function public.set_declared_buses(p_operator_id uuid, p_declared_buses integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.is_app_write() and not private.is_owner(p_operator_id) then
    raise exception 'only owners set the bus count' using errcode = 'insufficient_privilege';
  end if;
  if p_declared_buses is null or p_declared_buses not between 0 and 10000 then
    raise exception 'declared buses must be between 0 and 10000' using errcode = 'check_violation';
  end if;
  if not exists (select 1 from public.operator o where o.id = p_operator_id) then
    raise exception 'unknown operator' using errcode = 'foreign_key_violation';
  end if;

  insert into public.operator_bus_count (operator_id, declared_buses, updated_at, updated_by)
  values (p_operator_id, p_declared_buses, now(), (select auth.uid()))
  on conflict (operator_id) do update
    set declared_buses = excluded.declared_buses,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by;
end;
$$;

comment on function public.set_declared_buses(uuid, integer) is
  'Set the number of buses the operator declares (0 to 10000), server#168. Owners only (and the service role).';

revoke execute on function public.set_declared_buses(uuid, integer) from public, anon;
grant execute on function public.set_declared_buses(uuid, integer) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Paused vehicles
-- -----------------------------------------------------------------------------

-- btree_gist: `=` on uuid inside a GiST exclusion constraint (also created
-- by 20261231100000_vehicle_booking.sql).
create extension if not exists btree_gist with schema extensions;

create table public.vehicle_pause (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  vehicle_id uuid not null,
  paused_from date not null,
  -- Null: until ended.
  paused_until date,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  -- Created from the apps (not by the service role or the team's SQL). Such
  -- a pause never counts before the day it was created in the operator's
  -- time zone, even if the owner changed the time zone to pause from a day
  -- that had already begun elsewhere.
  created_from_app boolean not null default false,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) on delete set null,
  unique (operator_id, id),
  foreign key (operator_id, vehicle_id) references public.vehicle (operator_id, id) on delete cascade,
  constraint vehicle_pause_dates check (paused_until is null or paused_until >= paused_from),
  constraint vehicle_pause_no_overlap
    exclude using gist (vehicle_id with =, daterange(paused_from, paused_until, '[]') with &&)
);

comment on table public.vehicle_pause is
  'Pauses of a vehicle (holidays, repairs, off season), local dates, both included; paused_until null = until ended (server#168). A paused vehicle does not count for billing but can still start trips. Written through pause_vehicle() and end_vehicle_pause(), owners only.';

create index vehicle_pause_operator_idx on public.vehicle_pause (operator_id, paused_from);

create trigger set_updated_at before update on public.vehicle_pause
  for each row execute function private.set_updated_at();

alter table public.vehicle_pause enable row level security;

revoke all on public.vehicle_pause from anon, authenticated;
grant select on public.vehicle_pause to authenticated;

create policy "staff read vehicle pauses" on public.vehicle_pause
  for select to authenticated
  using (private.is_staff(operator_id));

-- The operator's local today.
create function private.operator_today(p_operator_id uuid)
returns date
language sql
stable
set search_path = ''
as $$
  select (now() at time zone o.timezone)::date from public.operator o where o.id = p_operator_id
$$;

revoke execute on function private.operator_today(uuid) from public;

create function public.pause_vehicle(p_vehicle_id uuid, p_paused_from date, p_paused_until date default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_operator_id uuid;
  v_id uuid;
begin
  select v.operator_id into v_operator_id from public.vehicle v where v.id = p_vehicle_id;

  -- The same error for an unknown vehicle and someone else's, so the apps
  -- cannot probe for vehicle IDs.
  if v_operator_id is null or (private.is_app_write() and not private.is_owner(v_operator_id)) then
    raise exception 'only owners pause their vehicles' using errcode = 'insufficient_privilege';
  end if;
  if p_paused_from is null then
    raise exception 'a pause needs a first day' using errcode = 'null_value_not_allowed';
  end if;
  if p_paused_until < p_paused_from then
    raise exception 'a pause cannot end before it starts' using errcode = 'check_violation';
  end if;
  if private.is_app_write() and p_paused_from < private.operator_today(v_operator_id) then
    raise exception 'a pause starts today or later' using errcode = 'check_violation';
  end if;

  -- An overlap with another pause of the vehicle raises 23P01.
  insert into public.vehicle_pause (operator_id, vehicle_id, paused_from, paused_until, created_by, created_from_app)
  values (v_operator_id, p_vehicle_id, p_paused_from, p_paused_until, (select auth.uid()), private.is_app_write())
  returning id into v_id;

  return v_id;
end;
$$;

comment on function public.pause_vehicle(uuid, date, date) is
  'Pause a vehicle from a local day (today or later from the apps) until a local day (included; null = until ended), server#168. Owners only (and the service role). 23P01 when it overlaps another pause of the vehicle. Returns the pause ID.';

revoke execute on function public.pause_vehicle(uuid, date, date) from public, anon;
grant execute on function public.pause_vehicle(uuid, date, date) to authenticated, service_role;

create function public.end_vehicle_pause(p_pause_id uuid, p_last_day date)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_pause public.vehicle_pause;
  v_today date;
begin
  select * into v_pause from public.vehicle_pause p where p.id = p_pause_id;

  if v_pause.id is null or (private.is_app_write() and not private.is_owner(v_pause.operator_id)) then
    raise exception 'only owners change their vehicles'' pauses' using errcode = 'insufficient_privilege';
  end if;

  v_today := private.operator_today(v_pause.operator_id);

  if private.is_app_write() then
    -- Past days stay as they were: a finished pause cannot be changed, and
    -- the new last day is yesterday or later.
    if v_pause.paused_until is not null and v_pause.paused_until < v_today then
      raise exception 'this pause is over and cannot be changed' using errcode = 'check_violation';
    end if;
    if p_last_day is null or (p_last_day < v_today - 1 and v_pause.paused_from < v_today) then
      raise exception 'a pause can end yesterday at the earliest' using errcode = 'check_violation';
    end if;
  elsif p_last_day is null then
    raise exception 'last day is required' using errcode = 'null_value_not_allowed';
  end if;

  if p_last_day < v_pause.paused_from then
    -- Ended before it began: only a pause from today or later is
    -- cancelled (deleted); one that began before today keeps its history.
    if v_pause.paused_from < v_today then
      raise exception 'a pause cannot end before its first day' using errcode = 'check_violation';
    end if;
    delete from public.vehicle_pause where id = p_pause_id;
  else
    update public.vehicle_pause
       set paused_until = p_last_day, updated_by = (select auth.uid())
     where id = p_pause_id;
  end if;
end;
$$;

comment on function public.end_vehicle_pause(uuid, date) is
  'End a pause on a local day (included). From the apps: owners only, yesterday at the earliest, not for a pause that is over. A last day before the first day cancels (deletes) a pause that has not started; a started pause is never deleted (server#168). The service role may correct the end of any pause.';

revoke execute on function public.end_vehicle_pause(uuid, date) from public, anon;
grant execute on function public.end_vehicle_pause(uuid, date) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Usage per month
-- -----------------------------------------------------------------------------

create function public.vehicle_month_usage(p_operator_id uuid, p_month date)
returns table (
  vehicle_id uuid,
  vehicle_name text,
  active boolean,
  paused_days integer,
  days_run integer,
  days_run_while_paused integer,
  counts boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  -- Plain dates and timestamps without time zone, so the result does not
  -- depend on the session's time zone.
  v_first date := date_trunc('month', p_month::timestamp)::date;
  v_last date := (date_trunc('month', p_month::timestamp) + interval '1 month - 1 day')::date;
  v_timezone text;
begin
  if private.is_app_write() and not private.can_edit(p_operator_id) then
    raise exception 'only owners and editors see vehicle usage' using errcode = 'insufficient_privilege';
  end if;
  if p_month is null then
    raise exception 'month is required' using errcode = 'null_value_not_allowed';
  end if;

  select o.timezone into v_timezone from public.operator o where o.id = p_operator_id;

  return query
  with days as (
    select d::date as day from generate_series(v_first::timestamp, v_last::timestamp, interval '1 day') d
  ),
  paused as (
    select distinct p.vehicle_id, d.day
      from public.vehicle_pause p
      join days d
        on d.day >= case when p.created_from_app
                         then greatest(p.paused_from, (p.created_at at time zone v_timezone)::date)
                         else p.paused_from end
       and (p.paused_until is null or d.day <= p.paused_until)
     where p.operator_id = p_operator_id
  ),
  runs as (
    select ti.vehicle_id, ti.service_date as day
      from public.trip_instance ti
     where ti.operator_id = p_operator_id
       and ti.vehicle_id is not null
       and ti.started_at is not null
       and ti.service_date between v_first and v_last
    union
    select sh.vehicle_id, (sh.started_at at time zone v_timezone)::date
      from public.shift sh
     where sh.operator_id = p_operator_id
       and sh.vehicle_id is not null
       and sh.started_at >= (v_first::timestamp at time zone v_timezone)
       and sh.started_at < ((v_last + 1)::timestamp at time zone v_timezone)
  ),
  paused_count as (
    select pa.vehicle_id, count(*)::integer as n from paused pa group by pa.vehicle_id
  ),
  run_count as (
    select r.vehicle_id,
           count(*)::integer as n,
           count(pa.day)::integer as n_paused
      from runs r
      left join paused pa on pa.vehicle_id = r.vehicle_id and pa.day = r.day
     group by r.vehicle_id
  ),
  usage as (
    select v.id, v.name, v.active,
           coalesce(pc.n, 0) as paused_days,
           coalesce(rc.n, 0) as days_run,
           coalesce(rc.n_paused, 0) as days_run_while_paused
      from public.vehicle v
      left join paused_count pc on pc.vehicle_id = v.id
      left join run_count rc on rc.vehicle_id = v.id
     where v.operator_id = p_operator_id
  )
  select u.id, u.name, u.active, u.paused_days, u.days_run, u.days_run_while_paused,
         case
           when u.paused_days = (v_last - v_first + 1) then u.days_run_while_paused > 3
           when not u.active then u.days_run > 0
           else true
         end
    from usage u
   order by u.name, u.id;
end;
$$;

comment on function public.vehicle_month_usage(uuid, date) is
  'Per vehicle of the operator for the month of p_month: paused days, days it ran (a trip of it started, by service_date), days it ran while paused, and whether it counts (server#168: paused all month and run on at most 3 days does not count; retired vehicles count only if they ran). A day is run when a trip of the vehicle or a shift on it started. Live preview from data staff can change: billing stores closed months itself. Owners, editors, the service role and direct connections.';

revoke execute on function public.vehicle_month_usage(uuid, date) from public, anon;
grant execute on function public.vehicle_month_usage(uuid, date) to authenticated, service_role;

-- Started trips of a vehicle per operator and day, for the usage above
-- (the other trip_instance indexes are partial on status or per trip).
create index trip_instance_started_vehicle_day_idx on public.trip_instance (operator_id, service_date)
  where started_at is not null and vehicle_id is not null;

-- -----------------------------------------------------------------------------
-- Row limit (server#135): pauses are created from the apps
-- -----------------------------------------------------------------------------

insert into private.operator_row_limit (table_name, max_rows, per_day, what, key) values
  ('vehicle_pause', 20000, false, 'vehicle pauses per operator', 'vehicle_pauses_per_operator');

create trigger vehicle_pause_operator_limit_ins after insert on public.vehicle_pause
  referencing new table as new_rows for each statement
  execute function private.limit_rows_per_operator();
create trigger vehicle_pause_operator_limit_upd after update on public.vehicle_pause
  referencing old table as old_rows new table as new_rows for each statement
  execute function private.limit_rows_per_operator();
