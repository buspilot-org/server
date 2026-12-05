-- Plan limits: own hints for refusals that are not about days left (server#185).
--
-- The trip-start check used the hint plan:active_days_per_month:<n> for every
-- refusal, so Office said the month's days were used up when they were not.
-- Now:
--   plan:start_window:1      a start whose service date is not within today ±1
--   plan:started_trip:false  clearing a past day's start, or moving a started
--                            trip to another day
--   plan:active_days_per_month:<n>  no day left (unchanged)
-- Only the function changes; the trigger z_trip_start_plan_limit stays.

create or replace function private.trip_start_plan_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_max integer;
  v_today date;
  v_refused boolean := false;
begin
  if not private.is_app_write() then
    return new;
  end if;
  -- Nothing to do unless something about a start changes.
  if tg_op = 'UPDATE' and new.started_at is not distinct from old.started_at
     and (old.started_at is null or new.service_date = old.service_date) then
    return new;
  end if;
  if tg_op = 'INSERT' and new.started_at is null then
    return new;
  end if;
  v_max := private.entitlement_limit(new.operator_id, 'active_days_per_month');
  if v_max is null then
    return new;
  end if;
  v_today := private.operator_today(new.operator_id);
  if tg_op = 'UPDATE' and old.started_at is not null and new.started_at is null then
    -- Clearing a start frees its day: only for today's or later trips.
    if old.service_date < v_today then
      perform private.raise_plan_limit('a started trip''s day cannot change', 'started_trip', 'false');
    end if;
  elsif tg_op = 'UPDATE' and old.started_at is not null then
    -- A started trip moved to another day.
    if new.service_date <> old.service_date then
      perform private.raise_plan_limit('a started trip''s day cannot change', 'started_trip', 'false');
    end if;
  else
    -- A start: near today, and a day left for it.
    if new.service_date not between v_today - 1 and v_today + 1 then
      perform private.raise_plan_limit('a trip can only start within a day of today', 'start_window', '1');
    end if;
    v_refused := not private.day_left(new.operator_id, new.service_date);
  end if;
  if v_refused then
    perform private.raise_plan_limit(format('days with trips this month (at most %s)', v_max), 'active_days_per_month', v_max::text);
  end if;
  return new;
end;
$$;
