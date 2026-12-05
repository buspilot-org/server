-- Plan limit checks: vehicles, scheduled routes, days per month (server#182).
--
-- The checks for the entitlements of server#165. They do nothing while
-- private.billing_setting.enforce_limits is off (the default, and always on
-- a self-hosted installation), and never for an operator whose entitlements
-- are unlimited (plan demo, plan import, or an override).
--
-- * max_vehicles: the vehicles that count today are the active ones without
--   a pause covering today (operator's local date). Adding a vehicle, making
--   one active again, and ending or cancelling a pause that covers today are
--   refused for app writes when that number would go above the limit. Billing
--   still uses the usage per month (vehicle_month_usage, server#168): a pause
--   that ends by itself and a paused vehicle that drives are never stopped.
-- * scheduled_routes: app writes cannot add timetabled trips (public.trip),
--   and the scheduler creates no new trip instances for the operator.
--   Instances already created, trips already running, and routes, patterns
--   and timetables are left alone, so everything resumes when allowed again.
-- * active_days_per_month: a trip cannot start on a new day when the
--   operator has already used its days in that month. A day is used when a
--   trip started with that service date or a shift started on that local
--   day (the run-day rule of vehicle_month_usage, per operator). A started
--   trip is never stopped. The engine starts trips over a direct connection:
--   for it the start is skipped quietly (the row is not updated), which it
--   handles as a refused start. App writes get the error.
--
-- Errors: errcode program_limit_exceeded (54000), like the row limits, with
-- hint 'plan:<key>:<limit>' so the apps can say it in plain words.
--
-- public.operator_plan_usage(): the entitlements with today's vehicles and
-- this month's days, for Office.

-- -----------------------------------------------------------------------------
-- Effective entitlements without the caller check
-- -----------------------------------------------------------------------------

-- The body of public.operator_entitlements, for triggers and the scheduler.
create function private.entitlements_of(p_operator_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_plan text;
  v_defaults jsonb;
  v_enforced boolean;
  v_overrides jsonb;
begin
  select o.plan, p.entitlements into v_plan, v_defaults
    from public.operator o
    join public.plan p on p.key = o.plan
   where o.id = p_operator_id;

  if not found then
    return null;
  end if;

  select coalesce(bool_or(s.enforce_limits), false) into v_enforced
    from private.billing_setting s;

  if not v_enforced or v_plan = 'demo' then
    return jsonb_build_object(
      'plan', v_plan,
      'limited', false,
      'entitlements', private.unlimited_entitlements()
    );
  end if;

  -- Only known keys: a key removed from private.entitlement_keys() later
  -- must not come back through an old override.
  select coalesce(jsonb_object_agg(x.key, x.value), '{}') into v_overrides
    from public.operator_entitlement_override x
    join private.entitlement_keys() k on k.key = x.key
   where x.operator_id = p_operator_id
     and (x.valid_until is null or x.valid_until > now());

  return jsonb_build_object(
    'plan', v_plan,
    'limited', true,
    'entitlements', v_defaults || v_overrides
  );
end;
$$;

create or replace function public.operator_entitlements(p_operator_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  -- A request from the apps (anon or authenticated JWT) must come from
  -- staff of the operator. The service role and direct connections (the
  -- engine) may ask for any operator.
  if private.is_app_write() and not private.is_staff(p_operator_id) then
    raise exception 'not staff of this operator' using errcode = 'insufficient_privilege';
  end if;
  return private.entitlements_of(p_operator_id);
end;
$$;

-- A limit of the operator: null when unlimited (or limits not enforced).
create function private.entitlement_limit(p_operator_id uuid, p_key text)
returns integer
language sql
stable
set search_path = ''
as $$
  select (e -> 'entitlements' ->> p_key)::integer
    from private.entitlements_of(p_operator_id) e
   where (e ->> 'limited')::boolean
$$;

-- A feature switch of the operator: true unless limits are enforced and the
-- plan (or an override) says false. True for an unknown operator, so the
-- checks never decide what foreign keys decide.
create function private.entitlement_allows(p_operator_id uuid, p_key text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce((
    select not (e ->> 'limited')::boolean
        or coalesce((e -> 'entitlements' ->> p_key)::boolean, true)
      from private.entitlements_of(p_operator_id) e
  ), true)
$$;

create function private.raise_plan_limit(p_what text, p_key text, p_limit text)
returns void
language plpgsql
volatile
set search_path = ''
as $$
begin
  raise exception 'plan limit: %', p_what
    using errcode = 'program_limit_exceeded', hint = format('plan:%s:%s', p_key, p_limit);
end;
$$;

-- Serialises plan checks of one operator and kind until the end of the
-- transaction, so two writes at the same moment cannot both pass.
create function private.lock_plan_limit(p_operator_id uuid, p_key text)
returns void
language sql
volatile
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('plan_limit:' || p_key || ':' || p_operator_id::text, 0))
$$;

-- -----------------------------------------------------------------------------
-- Counting
-- -----------------------------------------------------------------------------

-- Active vehicles without a pause covering the operator's today.
create function private.vehicles_counted_today(p_operator_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer
    from public.vehicle v
   where v.operator_id = p_operator_id
     and v.active
     and not exists (
       select 1 from public.vehicle_pause vp
        where vp.vehicle_id = v.id
          and private.operator_today(p_operator_id) <@ daterange(vp.paused_from, vp.paused_until, '[]')
     )
$$;

-- Days of the month (any day in it) on which the operator ran: a trip
-- started with that service date, or a shift started on that local day.
create function private.days_used(p_operator_id uuid, p_month date)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  with bounds as (
    select date_trunc('month', p_month)::date as first_day,
           (date_trunc('month', p_month) + interval '1 month')::date as next_month,
           o.timezone
      from public.operator o
     where o.id = p_operator_id
  )
  select count(*)::integer from (
    select ti.service_date as day
      from public.trip_instance ti, bounds b
     where ti.operator_id = p_operator_id
       and ti.started_at is not null
       and ti.service_date >= b.first_day and ti.service_date < b.next_month
    union
    select (s.started_at at time zone b.timezone)::date
      from public.shift s, bounds b
     where s.operator_id = p_operator_id
       -- Cast to timestamp: the session's time zone must not move the bounds.
       and s.started_at >= b.first_day::timestamp at time zone b.timezone
       and s.started_at < b.next_month::timestamp at time zone b.timezone
  ) d
$$;

-- True when the operator already ran on that day (see days_used).
create function private.day_used(p_operator_id uuid, p_day date)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.trip_instance ti
     where ti.operator_id = p_operator_id
       and ti.service_date = p_day
       and ti.started_at is not null
  ) or exists (
    select 1 from public.shift s
      join public.operator o on o.id = s.operator_id
     where s.operator_id = p_operator_id
       and s.started_at >= p_day::timestamp at time zone o.timezone
       and s.started_at < (p_day + 1)::timestamp at time zone o.timezone
  )
$$;

-- For the trip part of days_used and day_used (the vehicle-month index of
-- server#168 needs a vehicle; a started trip may have lost its vehicle).
create index trip_instance_started_day_idx on public.trip_instance (operator_id, service_date)
  where started_at is not null;

-- -----------------------------------------------------------------------------
-- max_vehicles
-- -----------------------------------------------------------------------------

create function private.check_vehicle_limit(p_operator_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_max integer := private.entitlement_limit(p_operator_id, 'max_vehicles');
begin
  if v_max is null then
    return;
  end if;
  perform private.lock_plan_limit(p_operator_id, 'max_vehicles');
  if private.vehicles_counted_today(p_operator_id) > v_max then
    perform private.raise_plan_limit(format('vehicles that count (at most %s)', v_max), 'max_vehicles', v_max::text);
  end if;
end;
$$;

-- After the write, so the count sees it. App writes only: the Buspilot team
-- (service role) and migrations can always fix things.
create function private.vehicle_plan_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.is_app_write() and new.active and (tg_op = 'INSERT' or not old.active) then
    perform private.check_vehicle_limit(new.operator_id);
  end if;
  return null;
end;
$$;

create trigger vehicle_plan_limit
  after insert or update of active on public.vehicle
  for each row execute function private.vehicle_plan_limit();

-- A pause that covered today and no longer does (ended or cancelled): the
-- vehicle counts again from today.
create function private.vehicle_pause_plan_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_today date;
begin
  if not private.is_app_write() then
    return null;
  end if;
  v_today := private.operator_today(old.operator_id);
  if v_today <@ daterange(old.paused_from, old.paused_until, '[]')
     and (tg_op = 'DELETE' or not v_today <@ daterange(new.paused_from, new.paused_until, '[]')) then
    perform private.check_vehicle_limit(old.operator_id);
  end if;
  return null;
end;
$$;

create trigger vehicle_pause_plan_limit
  after update or delete on public.vehicle_pause
  for each row execute function private.vehicle_pause_plan_limit();

-- -----------------------------------------------------------------------------
-- scheduled_routes
-- -----------------------------------------------------------------------------

create function private.trip_plan_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.is_app_write() and not private.entitlement_allows(new.operator_id, 'scheduled_routes') then
    perform private.raise_plan_limit('timetabled trips are not in this plan', 'scheduled_routes', 'false');
  end if;
  return new;
end;
$$;

create trigger trip_plan_limit
  before insert on public.trip
  for each row execute function private.trip_plan_limit();

-- The scheduler: as before (20261216130000_scheduler_retention.sql), but only
-- for operators whose plan has scheduled routes.
create or replace function private.create_trip_instances(p_from date, p_to date, p_operator_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  created integer;
begin
  with days as (
    select d::date as service_date
      from generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') as d
  ),
  -- Once per operator, not per trip.
  allowed as materialized (
    select o.id
      from public.operator o
     where o.source <> 'import'
       and (p_operator_id is null or o.id = p_operator_id)
       and private.entitlement_allows(o.id, 'scheduled_routes')
  ),
  runs as (
    select t.operator_id, t.id as trip_id, d.service_date
      from public.trip t
      join allowed a on a.id = t.operator_id
      join public.service_calendar c on c.id = t.service_calendar_id
      join public.trip_pattern p on p.id = t.pattern_id
      join public.route r on r.id = p.route_id
     cross join days d
     where r.active
       and p.archived_at is null
       and private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, d.service_date)
  ),
  inserted as (
    insert into public.trip_instance (operator_id, service_date, kind, trip_id)
    select operator_id, service_date, 'scheduled', trip_id from runs
    on conflict (service_date, trip_id) do nothing
    returning id, operator_id, trip_id
  ),
  stop_events as (
    insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
    select i.operator_id, i.id, ps.stop_sequence
      from inserted i
      join public.trip t on t.id = i.trip_id
      join public.pattern_stop ps on ps.pattern_id = t.pattern_id
    on conflict do nothing
  )
  select count(*) into created from inserted;
  return created;
end;
$$;

comment on function private.create_trip_instances(date, date, uuid) is
  'Planned trip instances and upcoming stop events for every service date in [p_from, p_to] on which a trip''s calendar runs (national holidays skipped where the calendar says so). Not for imported operators (server#93), nor for operators whose plan has no scheduled routes (server#182). Idempotent.';

-- -----------------------------------------------------------------------------
-- active_days_per_month
-- -----------------------------------------------------------------------------

create function private.trip_start_plan_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_max integer;
begin
  if new.started_at is null or (tg_op = 'UPDATE' and old.started_at is not null) then
    return new;
  end if;
  v_max := private.entitlement_limit(new.operator_id, 'active_days_per_month');
  if v_max is null then
    return new;
  end if;
  perform private.lock_plan_limit(new.operator_id, 'active_days_per_month');
  if private.day_used(new.operator_id, new.service_date)
     or private.days_used(new.operator_id, new.service_date) < v_max then
    return new;
  end if;
  -- Any request with a JWT role (the apps, the service role) gets the error.
  if coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '') <> '' then
    perform private.raise_plan_limit(format('days with trips this month (at most %s)', v_max), 'active_days_per_month', v_max::text);
  end if;
  -- The engine (direct connection): skip this row; it sees no row updated
  -- and handles the trip as refused.
  return null;
end;
$$;

-- z_: after the other before-triggers, so it sees the final started_at.
create trigger z_trip_start_plan_limit
  before insert or update of started_at on public.trip_instance
  for each row execute function private.trip_start_plan_limit();

-- -----------------------------------------------------------------------------
-- For Office
-- -----------------------------------------------------------------------------

create function public.operator_plan_usage(p_operator_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_entitlements jsonb;
  v_today date;
begin
  if private.is_app_write() and not private.is_staff(p_operator_id) then
    raise exception 'not staff of this operator' using errcode = 'insufficient_privilege';
  end if;
  v_entitlements := private.entitlements_of(p_operator_id);
  if v_entitlements is null then
    return null;
  end if;
  v_today := private.operator_today(p_operator_id);
  return v_entitlements || jsonb_build_object(
    'today', v_today,
    'vehicles_counted_today', private.vehicles_counted_today(p_operator_id),
    'days_used_this_month', private.days_used(p_operator_id, v_today)
  );
end;
$$;

comment on function public.operator_plan_usage(uuid) is
  'The operator''s entitlements (as operator_entitlements) with today''s local date, the vehicles that count today and the days used this month (server#182). For staff of the operator, the service role and direct connections.';

revoke execute on function private.entitlements_of(uuid) from public;
revoke execute on function private.entitlement_limit(uuid, text) from public;
revoke execute on function private.entitlement_allows(uuid, text) from public;
revoke execute on function private.raise_plan_limit(text, text, text) from public;
revoke execute on function private.lock_plan_limit(uuid, text) from public;
revoke execute on function private.vehicles_counted_today(uuid) from public;
revoke execute on function private.days_used(uuid, date) from public;
revoke execute on function private.day_used(uuid, date) from public;
revoke execute on function private.check_vehicle_limit(uuid) from public;
revoke execute on function private.vehicle_plan_limit() from public;
revoke execute on function private.vehicle_pause_plan_limit() from public;
revoke execute on function private.trip_plan_limit() from public;
revoke execute on function private.trip_start_plan_limit() from public;

revoke execute on function public.operator_plan_usage(uuid) from public, anon;
grant execute on function public.operator_plan_usage(uuid) to authenticated, service_role;
