-- Calendars that also run on national holidays: 土日祝 (server#484).
--
-- A calendar could skip national holidays or ignore them, but not run on
-- them whatever the weekday. "土日祝", the usual second timetable in Japan,
-- needed an `added` exception for every holiday, each year again.
--
-- service_calendar has three choices for a national holiday now:
--
--   skip_national_holidays  run_on_national_holidays
--   true                    false   does not run (the default, 平日)
--   false                   false   runs if its weekday is set
--   false                   true    runs, whatever the weekday (土日祝)
--
-- Both true is refused. Exceptions win, as before: `added`, then `removed`,
-- then the holiday, then the weekday. Holidays count between the calendar's
-- first and last day only. weekdays may be 0: only on holidays.
--
-- private.calendar_runs_on decides for everyone: the scheduler,
-- service_days() for the apps, the weekly plan and the GTFS export. The four
-- functions that call it are the same as before, with the new column.

alter table public.service_calendar
  add column run_on_national_holidays boolean not null default false,
  add constraint service_calendar_holidays_check check (not (skip_national_holidays and run_on_national_holidays));

comment on column public.service_calendar.run_on_national_holidays is
  'Also runs on national holidays between start_date and end_date, whatever the weekday (土日祝). Not together with skip_national_holidays.';

-- -----------------------------------------------------------------------------
-- The rule
-- -----------------------------------------------------------------------------

-- A calendar runs on a date when
-- - an `added` exception covers it, or
-- - the date is within start_date..end_date, no `removed` exception covers
--   it, and
--   - it is a national holiday and p_run_on_national_holidays, or
--   - its weekday bit is set (bit 0 = Monday … bit 6 = Sunday) and it is not
--     a national holiday the calendar skips.
-- Reads the exceptions with the caller's rights (security invoker), so it
-- can back RPCs that respect RLS.
create function private.calendar_runs_on(
  p_calendar_id uuid,
  p_weekdays smallint,
  p_start_date date,
  p_end_date date,
  p_skip_national_holidays boolean,
  p_run_on_national_holidays boolean,
  p_date date
)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
      select 1 from public.calendar_exception e
       where e.calendar_id = p_calendar_id and e.type = 'added'
         and p_date between e.start_date and e.end_date
    )
    or (
      p_date between p_start_date and p_end_date
      and not exists (
        select 1 from public.calendar_exception e
         where e.calendar_id = p_calendar_id and e.type = 'removed'
           and p_date between e.start_date and e.end_date
      )
      and (
        (
          (p_weekdays & (1 << (extract(isodow from p_date)::integer - 1))) <> 0
          and not (
            p_skip_national_holidays
            and exists (select 1 from public.national_holiday h where h.date = p_date)
          )
        )
        or (
          p_run_on_national_holidays
          and exists (select 1 from public.national_holiday h where h.date = p_date)
        )
      )
    )
$$;

comment on function private.calendar_runs_on(uuid, smallint, date, date, boolean, boolean, date) is
  'True if a service calendar runs on a date (weekdays, validity, exceptions, national holidays skipped or served).';

revoke execute on function private.calendar_runs_on(uuid, smallint, date, date, boolean, boolean, date) from public;
grant execute on function private.calendar_runs_on(uuid, smallint, date, date, boolean, boolean, date) to anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Its callers
-- -----------------------------------------------------------------------------

-- As in 20270204100000_retention_finished_trips.sql.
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
       and private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, c.run_on_national_holidays, d.service_date)
  ),
  inserted as (
    insert into public.trip_instance (operator_id, service_date, kind, trip_id)
    select operator_id, service_date, 'scheduled', trip_id from runs
    on conflict (service_date, trip_id) do nothing
    returning id
  )
  select count(*) into created from inserted;
  return created;
end;
$$;

comment on function private.create_trip_instances(date, date, uuid) is
  'Planned trip instances for every service date in [p_from, p_to] on which a trip''s calendar runs (national holidays skipped or served where the calendar says so), without stop events (server#246: they come when the trip starts). Not for imported operators (server#93), nor for operators whose plan has no scheduled routes (server#182). Idempotent.';

-- As in 20261126100000_national_holidays.sql.
create or replace function public.service_days(p_from date, p_to date, p_operator_id uuid default null)
returns table (calendar_id uuid, operator_id uuid, service_date date, national_holiday jsonb)
language plpgsql
stable
security invoker
set search_path = ''
as $$
begin
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 400 then
    raise exception 'p_from..p_to must be a range of at most 400 days' using errcode = 'invalid_parameter_value';
  end if;

  return query
  select c.id, c.operator_id, d::date, h.name
    from public.service_calendar c
   cross join generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') as d
    left join public.national_holiday h on h.date = d::date
   where (p_operator_id is null or c.operator_id = p_operator_id)
     and private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, c.run_on_national_holidays, d::date)
   order by c.id, d;
end;
$$;

-- As in 20270216100000_gtfs_publication.sql.
create or replace function private.gtfs_export_days(p_operator_id uuid, p_from date, p_to date)
returns table (calendar_id uuid, day date, regular boolean, runs boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select x.id, x.day, x.regular, x.runs
    from (
      select c.id, d::date as day,
             d::date between c.start_date and c.end_date
               and (c.weekdays & (1 << (extract(isodow from d)::integer - 1))) <> 0 as regular,
             private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, c.run_on_national_holidays, d::date) as runs
        from public.service_calendar c
        cross join generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') d
       where c.operator_id = p_operator_id
         and c.id in (select s.calendar_id from private.gtfs_export_scope(p_operator_id) s)
    ) x
   where x.regular or x.runs
$$;

-- As in 20270305100000_weekly_shifts.sql.
create or replace function private.weekly_shift_days(p_operator_id uuid, p_from date, p_to date)
returns setof private.weekly_shift_day
language sql
stable
security definer
set search_path = ''
as $$
  with days as (
    select w.id, d.day::date as day
      from public.weekly_shift w
     cross join generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') as d(day)
     where w.operator_id = p_operator_id
       and (w.weekdays & (1 << (extract(isodow from d.day)::integer - 1))) <> 0
       and (w.start_date is null or d.day::date >= w.start_date)
       and (w.end_date is null or d.day::date <= w.end_date)
  ),
  -- The same trips as private.create_trip_instances makes instances of.
  running as (
    select days.id, days.day, array_agg(t.id order by t.id) as trip_ids
      from days
      join public.weekly_shift_trip wt on wt.weekly_shift_id = days.id
      join public.trip t on t.id = wt.trip_id
      join public.service_calendar c on c.id = t.service_calendar_id
      join public.trip_pattern p on p.id = t.pattern_id
      join public.route r on r.id = p.route_id
     where r.active
       and p.archived_at is null
       and private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, c.run_on_national_holidays, days.day)
     group by days.id, days.day
  )
  select w.id, days.day,
         (days.day::timestamp + make_interval(secs => w.start_time)) at time zone o.timezone,
         (days.day::timestamp + make_interval(secs => w.end_time)) at time zone o.timezone,
         w.user_id, w.vehicle_id, w.note, coalesce(running.trip_ids, '{}')
    from days
    join public.weekly_shift w on w.id = days.id
    join public.operator o on o.id = w.operator_id
    left join running on running.id = days.id and running.day = days.day
   where case when w.with_trips then running.id is not null
              else not (w.skip_national_holidays
                        and exists (select 1 from public.national_holiday h where h.date = days.day)) end
$$;

comment on function public.service_days(date, date, uuid) is
  'Dates on which each visible service calendar runs in [p_from, p_to] (max. 400 days), national holidays applied; national_holiday is the holiday''s name when the date is one (calendar that runs on it or ignores holidays, or an added exception).';

-- Nobody calls the version without p_run_on_national_holidays any more.
drop function private.calendar_runs_on(uuid, smallint, date, date, boolean, date);

-- -----------------------------------------------------------------------------
-- A changed holiday reaches these operators too
-- -----------------------------------------------------------------------------

-- As in 20270122100000_catalog_changes.sql, plus calendars that run on holidays.
create or replace function private.national_holidays_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ops uuid[];
begin
  if tg_op = 'DELETE' then
    if not exists (select 1 from old_rows) then
      return null;
    end if;
  elsif not exists (select 1 from new_rows) then
    return null;
  end if;
  select array_agg(distinct c.operator_id) into v_ops
    from public.service_calendar c
   where c.skip_national_holidays or c.run_on_national_holidays;
  if v_ops is not null then
    perform private.log_catalog_changes(
      'timetable', 'national_holiday', v_ops, array_fill(null::uuid, array[cardinality(v_ops)]), false);
  end if;
  return null;
end;
$$;

comment on function private.national_holidays_changed() is
  'Statement trigger on national_holiday: raises catalog_version.timetable of every Office operator with a calendar that skips or serves national holidays and logs one catalog_change row (national_holiday, no row id) for each (server#253, server#484).';
