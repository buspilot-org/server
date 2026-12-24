-- Plan limit: how far back trips can be looked up (server#365).
--
-- Decided 2026-12-23: every plan can look up the trips of the last 7 days;
-- the full trip history (everything that is kept) comes with the larger
-- plans. Like the other limits (20270105120000_plan_limit_checks.sql) it does
-- nothing while private.billing_setting.enforce_limits is off, and nothing
-- for an operator without the limit (plan demo, plan import, an override).
--
-- * New limit key history_days: 7 for plans free and small, null (everything
--   that is kept) for every other plan. The days are service dates in the
--   operator's time zone and include today: 7 means today and the 6 days
--   before. Today is always readable, so 0 works like 1.
-- * public.trip_track (the driven line and the stop times of a finished
--   trip; also what "save the driven route" reads): staff read only the rows
--   inside those days, owners, editors and drivers alike.
-- * public.stop_event (the same stop times, kept 30 days after the trip):
--   the same days, but always today and yesterday, so a trip past midnight
--   and the rider app's home are never cut. For every caller, riders too:
--   the stop times of a public route are readable without signing in, so a
--   limit for staff only would not be one.
-- * Nothing is deleted. Retention stays as it is, and after an upgrade the
--   older trips are there again.
-- * The trips themselves (public.trip_instance: which trip ran on which day,
--   with which vehicle, from when to when) and the shift log stay readable,
--   and so do the alert log and boarding checks (alert_delivery,
--   boarding_event, 30 days), which carry times of their own.
--
-- As with the other limits, this keeps honest use within the plan; it is no
-- defence against staff who move an old trip to a new date to read it.
--
-- fleet_features no longer means the track history: it is mileage, reports
-- and planning tools. The day plan and single trips along a route are in
-- every plan. Nothing in the database checks fleet_features.
--
-- Cost: with limits off the policies add one lookup per statement. With
-- limits on, stop events of today and yesterday (all the rider app reads)
-- need one lookup by primary key; only older rows look up the plan.
--
-- Plain Postgres only: functions and policies, no hosted-only features.

-- -----------------------------------------------------------------------------
-- The key
-- -----------------------------------------------------------------------------

create or replace function private.entitlement_keys()
returns table (key text, kind text)
language sql
immutable
set search_path = ''
as $$
  values
    ('max_vehicles', 'limit'),
    ('scheduled_routes', 'boolean'),
    ('active_days_per_month', 'limit'),
    -- Days of trip history that can be read, today included.
    ('history_days', 'limit'),
    -- Mileage, reports and planning tools.
    ('fleet_features', 'boolean'),
    ('gtfs_publishing', 'boolean'),
    ('compliance', 'boolean'),
    ('public_api', 'boolean')
$$;

-- Every plan row gets the key: the check constraint wants all of them.
update public.plan
   set entitlements = entitlements
     || jsonb_build_object('history_days', case when key in ('free', 'small') then 7 end);

-- -----------------------------------------------------------------------------
-- The check
-- -----------------------------------------------------------------------------

-- Whether limits are enforced at all. The policies ask it once per
-- statement, so they cost nothing per row while limits are off.
create function private.limits_enforced()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(bool_or(s.enforce_limits), false) from private.billing_setting s
$$;

-- The first service date whose trips the operator's plan can look up;
-- -infinity without a limit. plpgsql, and entitlements_of() instead of
-- entitlement_limit(): a SQL function called here is set up again for every
-- row (20270118100000_trip_access_speed.sql).
create function private.history_start(p_operator_id uuid)
returns date
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_entitlements jsonb := private.entitlements_of(p_operator_id);
  v_days integer;
  v_today date;
begin
  if (v_entitlements ->> 'limited')::boolean then
    v_days := (v_entitlements -> 'entitlements' ->> 'history_days')::integer;
  end if;
  if v_days is null then
    return '-infinity'::date;
  end if;
  select (now() at time zone o.timezone)::date into v_today
    from public.operator o where o.id = p_operator_id;
  -- At most 100 years, so a very large limit is no date out of range.
  return v_today - (least(greatest(v_days, 1), 36500) - 1);
end;
$$;

-- Whether the plan of the trip's operator lets the trip's stop times be
-- read. Today's and yesterday's always, without looking up the plan.
create function private.stop_times_open(p_trip_instance_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v record;
begin
  select ti.operator_id, ti.service_date, (now() at time zone o.timezone)::date as today
    into v
    from public.trip_instance ti
    join public.operator o on o.id = ti.operator_id
   where ti.id = p_trip_instance_id;
  if not found then
    return false;
  end if;
  return v.service_date >= v.today - 1
      or v.service_date >= private.history_start(v.operator_id);
end;
$$;

comment on function private.history_start(uuid) is
  'The first service date whose trips the operator''s plan can look up (entitlement history_days, today included); -infinity without a limit (server#365).';
comment on function private.stop_times_open(uuid) is
  'Whether the plan lets the stop times of this trip be read: from private.history_start() on, and always today''s and yesterday''s (server#365).';

-- Used by the policies below, so the API roles run them. The private schema
-- is not reachable through the API.
revoke execute on function private.limits_enforced() from public;
revoke execute on function private.history_start(uuid) from public;
revoke execute on function private.stop_times_open(uuid) from public;
grant execute on function private.limits_enforced() to anon, authenticated, service_role;
grant execute on function private.history_start(uuid) to anon, authenticated, service_role;
grant execute on function private.stop_times_open(uuid) to anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Policies: who may read is unchanged, the plan's days are added
-- -----------------------------------------------------------------------------

-- stop_event first: finishing a trip writes stop_event and then trip_track, so
-- the other order could deadlock with a trip that ends right now.
alter policy "stop events of visible trips" on public.stop_event
  using (
    private.trip_instance_access(trip_instance_id) >= 1
    and (not (select private.limits_enforced()) or private.stop_times_open(trip_instance_id))
  );

alter policy "editors read trip tracks" on public.trip_track
  using (
    private.can_edit(operator_id)
    and (not (select private.limits_enforced()) or service_date >= private.history_start(operator_id))
  );

alter policy "crew read tracks of own shifts" on public.trip_track
  using (
    shift_id is not null and private.is_shift_crew(shift_id) and private.is_staff(operator_id)
    and (not (select private.limits_enforced()) or service_date >= private.history_start(operator_id))
  );

-- -----------------------------------------------------------------------------
-- Triggers that look at a trip's stop events
-- -----------------------------------------------------------------------------

-- Both ask whether a trip has reached a stop (to refuse taking back its
-- progress, and to count its runs). As the caller they would no longer see
-- the stop events of a trip outside the plan's days and answer "none", so
-- they now look with their owner's rights. They read only rows of the trip
-- being written; a pattern of another operator is still refused by the
-- composite foreign key.
alter function private.trip_instance_before_write() security definer;
alter function private.trip_instance_run() security definer;
