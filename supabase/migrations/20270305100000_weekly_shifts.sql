-- Weekly plan: regular shifts that fill the day plan (server#429, office#24).
--
-- A weekly shift says who drives which bus on which weekdays, from when to
-- when, with which trips of the timetable. The server turns it into ordinary
-- planned shifts for today and the 13 days after, so the day plan, Crew and
-- the engine need nothing new. Decided 2026-12-24: two weeks ahead, every
-- week only, and nobody is planned on an extra running day outside the
-- chosen weekdays.
--
-- - Days: the chosen weekdays between start_date and end_date. With trips,
--   the trips' calendars decide the rest (exceptions, national holidays): a
--   trip that does not run is left out, and if none runs there is no shift.
--   Without trips, national holidays are skipped unless switched off.
-- - Trips: trip instances exist only for today and tomorrow. Until then a
--   filled shift keeps its timetable trips in planned_shift_timetable_trip;
--   the job turns each into a planned_shift_trip once its instance exists.
-- - Changes to the timetable or the weekly plan reach every filled day that
--   has not begun and that nobody changed.
-- - A person's change to a filled day wins: planned_shift.changed_by_hand is
--   set, and the job never changes that shift again, except to link the
--   trips it was waiting for. A deleted one is noted in
--   private.weekly_shift_skip and does not come back.
-- - Past midnight: times are seconds from midnight of the service day, up to
--   48 h, as for trips.

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------

create table public.weekly_shift (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  -- Bit 0 = Monday … bit 6 = Sunday, as service_calendar.weekdays.
  weekdays smallint not null check (weekdays between 1 and 127),
  -- null = nobody chosen yet.
  user_id uuid,
  -- null = no vehicle chosen yet.
  vehicle_id uuid,
  -- Seconds from local midnight of the service day.
  start_time integer not null check (start_time >= 0 and start_time < 172800),
  end_time integer not null check (end_time <= 172800),
  -- First and last day; null = no limit.
  start_date date,
  end_date date,
  -- Saved with trips: only on days when one of them runs, and never when all
  -- of them were deleted from the timetable.
  with_trips boolean not null default false,
  -- Only without trips; with trips their calendars decide.
  skip_national_holidays boolean not null default true,
  note text constraint weekly_shift_note_size check (char_length(note) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (operator_id, id),
  constraint weekly_shift_end_after_start check (end_time > start_time),
  constraint weekly_shift_dates check (end_date >= start_date),
  foreign key (operator_id, user_id) references public.staff_role (operator_id, user_id) on delete set null (user_id),
  foreign key (operator_id, vehicle_id) references public.vehicle (operator_id, id) on delete set null (vehicle_id)
);

create index weekly_shift_user_id_idx on public.weekly_shift (operator_id, user_id) where user_id is not null;
create index weekly_shift_vehicle_id_idx on public.weekly_shift (operator_id, vehicle_id) where vehicle_id is not null;

comment on table public.weekly_shift is
  'Weekly plan: a regular shift on some weekdays (person, vehicle, hours, trips of the timetable). private.fill_planned_shifts turns it into planned_shift rows two weeks ahead (server#429). Written by save_weekly_shift and delete_weekly_shift.';

create table public.weekly_shift_trip (
  operator_id uuid not null,
  weekly_shift_id uuid not null,
  trip_id uuid not null,
  primary key (weekly_shift_id, trip_id),
  foreign key (operator_id, weekly_shift_id) references public.weekly_shift (operator_id, id) on delete cascade,
  foreign key (operator_id, trip_id) references public.trip (operator_id, id) on delete cascade
);

create index weekly_shift_trip_trip_id_idx on public.weekly_shift_trip (operator_id, trip_id);

comment on table public.weekly_shift_trip is 'The timetable trips of a weekly shift.';

alter table public.planned_shift
  add column weekly_shift_id uuid,
  add column changed_by_hand boolean not null default false,
  add foreign key (operator_id, weekly_shift_id) references public.weekly_shift (operator_id, id) on delete set null (weekly_shift_id);

create unique index planned_shift_weekly_day_uniq on public.planned_shift (weekly_shift_id, service_date) where weekly_shift_id is not null;

comment on column public.planned_shift.weekly_shift_id is
  'The weekly shift this day was filled from; null when a person added it. Set by the server only.';
comment on column public.planned_shift.changed_by_hand is
  'A person changed this day after it was filled from the weekly plan: the weekly plan no longer changes it. Set by the server only.';

-- Timetable trips of a filled shift whose trip instance does not exist yet.
create table public.planned_shift_timetable_trip (
  operator_id uuid not null,
  planned_shift_id uuid not null,
  trip_id uuid not null,
  primary key (planned_shift_id, trip_id),
  foreign key (operator_id, planned_shift_id) references public.planned_shift (operator_id, id) on delete cascade,
  foreign key (operator_id, trip_id) references public.trip (operator_id, id) on delete cascade
);

create index planned_shift_timetable_trip_trip_id_idx on public.planned_shift_timetable_trip (operator_id, trip_id);

comment on table public.planned_shift_timetable_trip is
  'Timetable trips a planned shift gets once the day''s trip instances exist (today and tomorrow); then they move to planned_shift_trip.';

-- Days of the weekly plan somebody deleted: they do not come back.
create table private.weekly_shift_skip (
  weekly_shift_id uuid not null references public.weekly_shift (id) on delete cascade,
  service_date date not null,
  primary key (weekly_shift_id, service_date)
);

revoke all on private.weekly_shift_skip from public, anon, authenticated;

create trigger set_updated_at before update on public.weekly_shift
  for each row execute function private.set_updated_at();

alter table public.weekly_shift enable row level security;
alter table public.weekly_shift_trip enable row level security;
alter table public.planned_shift_timetable_trip enable row level security;

revoke all on public.weekly_shift, public.weekly_shift_trip, public.planned_shift_timetable_trip from anon, authenticated;
grant select on public.weekly_shift, public.weekly_shift_trip, public.planned_shift_timetable_trip to authenticated;

create policy "editors read weekly shifts" on public.weekly_shift
  for select to authenticated
  using (private.can_edit(operator_id));

create policy "editors read weekly shift trips" on public.weekly_shift_trip
  for select to authenticated
  using (private.can_edit(operator_id));

-- planned_shift's own policies apply in the subquery: owners, editors and
-- the person planned.
create policy "staff read timetable trips of planned shifts they see" on public.planned_shift_timetable_trip
  for select to authenticated
  using (exists (select 1 from public.planned_shift ps where ps.id = planned_shift_timetable_trip.planned_shift_id));

-- What Buspilot support changes is logged (server#189).
create trigger z_support_change after insert or update or delete on public.weekly_shift
  for each row execute function private.log_support_change('id');
create trigger z_support_change after insert or update or delete on public.weekly_shift_trip
  for each row execute function private.log_support_change('weekly_shift_id,trip_id');

-- -----------------------------------------------------------------------------
-- Limits (server#135)
-- -----------------------------------------------------------------------------

insert into private.operator_row_limit (table_name, max_rows, per_day, what, key) values
  ('weekly_shift', 1000, false, 'weekly shifts per operator', 'weekly_shifts_per_operator');

-- Saving a weekly shift fills up to two weeks at once, and those rows count
-- as created from the apps.
update private.operator_row_limit set max_rows = 20000 where table_name = 'planned_shift';

create trigger weekly_shift_operator_limit_ins after insert on public.weekly_shift
  referencing new table as new_rows for each statement
  execute function private.limit_rows_per_operator();
create trigger weekly_shift_operator_limit_upd after update on public.weekly_shift
  referencing old table as old_rows new table as new_rows for each statement
  execute function private.limit_rows_per_operator();
create trigger weekly_shift_trip_limit_ins after insert on public.weekly_shift_trip
  referencing new table as new_rows for each statement
  execute function private.limit_rows_per_parent('weekly_shift_id', '200', 'trips per weekly shift', 'trips_per_weekly_shift');

-- -----------------------------------------------------------------------------
-- A person's change wins
-- -----------------------------------------------------------------------------
-- Changes from the apps run as `authenticated`. The job, the RPCs below and
-- foreign key actions run as the owner of the functions and tables, so they
-- never count as a change by hand.

create function private.planned_shift_by_hand()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' or (old.weekly_shift_id is not null and new.service_date <> old.service_date) then
    -- Moved to another day: an ordinary shift there, and its own day stays
    -- free, as if deleted.
    if tg_op = 'UPDATE' then
      insert into private.weekly_shift_skip (weekly_shift_id, service_date)
      select ws.id, old.service_date from public.weekly_shift ws where ws.id = old.weekly_shift_id
      on conflict do nothing;
      delete from public.planned_shift_timetable_trip tt where tt.planned_shift_id = old.id;
    end if;
    new.weekly_shift_id := null;
    new.changed_by_hand := false;
  else
    new.weekly_shift_id := old.weekly_shift_id;
    new.changed_by_hand := old.weekly_shift_id is not null;
  end if;
  return new;
end;
$$;

create trigger planned_shift_by_hand
  before insert or update on public.planned_shift
  for each row
  when (current_user = 'authenticated')
  execute function private.planned_shift_by_hand();

create function private.planned_shift_deleted_by_hand()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into private.weekly_shift_skip (weekly_shift_id, service_date)
  select ws.id, old.service_date from public.weekly_shift ws where ws.id = old.weekly_shift_id
  on conflict do nothing;
  return null;
end;
$$;

create trigger planned_shift_deleted_by_hand
  after delete on public.planned_shift
  for each row
  when (old.weekly_shift_id is not null and current_user = 'authenticated')
  execute function private.planned_shift_deleted_by_hand();

create function private.planned_shift_trip_by_hand()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.planned_shift ps
     set changed_by_hand = true
   where ps.id in (case when tg_op <> 'INSERT' then old.planned_shift_id end,
                   case when tg_op <> 'DELETE' then new.planned_shift_id end)
     and ps.weekly_shift_id is not null and not ps.changed_by_hand;
  return null;
end;
$$;

create trigger planned_shift_trip_by_hand
  after insert or update or delete on public.planned_shift_trip
  for each row
  when (current_user = 'authenticated')
  execute function private.planned_shift_trip_by_hand();

-- -----------------------------------------------------------------------------
-- Filling the days
-- -----------------------------------------------------------------------------

create type private.weekly_shift_day as (
  weekly_shift_id uuid,
  service_date date,
  starts_at timestamptz,
  ends_at timestamptz,
  user_id uuid,
  vehicle_id uuid,
  note text,
  trip_ids uuid[]
);

-- What the weekly plan says for each day of [p_from, p_to].
create function private.weekly_shift_days(p_operator_id uuid, p_from date, p_to date)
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
       and private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, days.day)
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

-- A filled shift the job may still change: nobody changed it, it has not
-- begun, and nobody started work on it early.
create function private.follows_weekly_plan(p_shift public.planned_shift, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_shift.weekly_shift_id is not null
     and not p_shift.changed_by_hand
     and p_shift.starts_at > p_now
     and not exists (select 1 from public.shift s where s.planned_shift_id = p_shift.id)
$$;

create function private.fill_planned_shifts(p_operator_id uuid, p_now timestamptz default now())
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_today date;
  v_days private.weekly_shift_day[];
  v_gone uuid[];
begin
  select (p_now at time zone o.timezone)::date into v_today from public.operator o where o.id = p_operator_id;
  if not found then
    return;
  end if;
  -- The job and a save in Office at the same moment: one after the other.
  perform pg_advisory_xact_lock(hashtextextended('weekly_shift:' || p_operator_id::text, 0));

  -- From yesterday: a shift from 24:30 on belongs to the day before.
  select coalesce(array_agg(d), '{}') into v_days
    from private.weekly_shift_days(p_operator_id, v_today - 1, v_today + 13) d;

  -- Days the plan no longer has. Locked first, then looked at again: someone
  -- may be starting work on one right now.
  select coalesce(array_agg(x.id), '{}') into v_gone
    from (select ps.id from public.planned_shift ps
           where ps.operator_id = p_operator_id
             and ps.service_date >= v_today - 1
             and private.follows_weekly_plan(ps, p_now)
             and not exists (select 1 from unnest(v_days) d
                              where d.weekly_shift_id = ps.weekly_shift_id and d.service_date = ps.service_date)
           order by ps.id
             for update) x;
  delete from public.planned_shift ps where ps.id = any (v_gone) and private.follows_weekly_plan(ps, p_now);

  -- A day whose hours in the plan have begun is left alone: today's
  -- afternoon shift does not move to this morning.
  select coalesce(array_agg(d), '{}') into v_days from unnest(v_days) d where d.starts_at > p_now;

  update public.planned_shift ps
     set starts_at = d.starts_at, ends_at = d.ends_at, user_id = d.user_id, vehicle_id = d.vehicle_id, note = d.note
    from unnest(v_days) d
   where ps.operator_id = p_operator_id
     and ps.weekly_shift_id = d.weekly_shift_id
     and ps.service_date = d.service_date
     and private.follows_weekly_plan(ps, p_now)
     and (ps.starts_at, ps.ends_at, ps.user_id, ps.vehicle_id, ps.note)
         is distinct from (d.starts_at, d.ends_at, d.user_id, d.vehicle_id, d.note);

  -- New days, never one that somebody deleted.
  insert into public.planned_shift (operator_id, service_date, user_id, vehicle_id, starts_at, ends_at, note, weekly_shift_id)
  select p_operator_id, d.service_date, d.user_id, d.vehicle_id, d.starts_at, d.ends_at, d.note, d.weekly_shift_id
    from unnest(v_days) d
   where not exists (select 1 from private.weekly_shift_skip k
                      where k.weekly_shift_id = d.weekly_shift_id and k.service_date = d.service_date)
  on conflict (weekly_shift_id, service_date) where weekly_shift_id is not null do nothing;
  -- The insert waits for someone deleting that very day and then puts it
  -- back; what they deleted is only visible to the next statement.
  delete from public.planned_shift ps
   using private.weekly_shift_skip k
   where ps.operator_id = p_operator_id
     and k.weekly_shift_id = ps.weekly_shift_id
     and k.service_date = ps.service_date
     and private.follows_weekly_plan(ps, p_now);

  -- Trips no longer meant for the shift.
  delete from public.planned_shift_trip pst
   using public.planned_shift ps, public.trip_instance ti, unnest(v_days) d
   where ps.id = pst.planned_shift_id
     and ti.id = pst.trip_instance_id
     and ps.operator_id = p_operator_id
     and d.weekly_shift_id = ps.weekly_shift_id
     and d.service_date = ps.service_date
     and private.follows_weekly_plan(ps, p_now)
     and ti.trip_id is not null
     and ti.trip_id <> all (d.trip_ids);
  delete from public.planned_shift_timetable_trip tt
   using public.planned_shift ps, unnest(v_days) d
   where ps.id = tt.planned_shift_id
     and ps.operator_id = p_operator_id
     and d.weekly_shift_id = ps.weekly_shift_id
     and d.service_date = ps.service_date
     and private.follows_weekly_plan(ps, p_now)
     and tt.trip_id <> all (d.trip_ids);

  -- Trips the shift does not have yet; one that is in some planned shift of
  -- the day already stays there.
  insert into public.planned_shift_timetable_trip (operator_id, planned_shift_id, trip_id)
  select ps.operator_id, ps.id, x.trip_id
    from unnest(v_days) d
    join public.planned_shift ps on ps.weekly_shift_id = d.weekly_shift_id and ps.service_date = d.service_date
   cross join unnest(d.trip_ids) as x(trip_id)
   where private.follows_weekly_plan(ps, p_now)
     and not exists (
       select 1
         from public.trip_instance ti
         join public.planned_shift_trip pst on pst.trip_instance_id = ti.id
        where ti.service_date = ps.service_date and ti.trip_id = x.trip_id)
  on conflict do nothing;

  -- Before trips get the bus of their shift: a person changing that bus
  -- right now goes first, or waits and then takes these trips along.
  perform 1
     from public.planned_shift ps
    where ps.operator_id = p_operator_id
      and ps.service_date >= v_today - 1
      and (exists (select 1 from public.planned_shift_trip pst where pst.planned_shift_id = ps.id and ps.weekly_shift_id is not null)
           or exists (select 1 from public.planned_shift_timetable_trip tt
                        join public.trip_instance ti on ti.service_date = ps.service_date and ti.trip_id = tt.trip_id
                       where tt.planned_shift_id = ps.id))
    order by ps.id
      for no key update;

  -- The day's trip instances exist: link them, also for shifts a person
  -- changed. Two weekly shifts with the same trip: the older one gets it.
  -- A trip whose usual bus is another one runs on the bus of the shift.
  with due as (
    select distinct on (ti.id)
           ps.operator_id, ps.id as planned_shift_id, ti.id as trip_instance_id,
           case when ti.vehicle_id is null and ti.status = 'planned' and t.vehicle_id <> ps.vehicle_id then ps.vehicle_id end as plan_vehicle_id
      from public.planned_shift_timetable_trip tt
      join public.planned_shift ps on ps.id = tt.planned_shift_id
      join public.trip_instance ti on ti.service_date = ps.service_date and ti.trip_id = tt.trip_id
      join public.trip t on t.id = tt.trip_id
      left join public.weekly_shift w on w.id = ps.weekly_shift_id
     where tt.operator_id = p_operator_id
     order by ti.id, w.created_at nulls last, ps.id
  ),
  linked as (
    insert into public.planned_shift_trip (operator_id, planned_shift_id, trip_instance_id, plan_vehicle_id)
    select due.operator_id, due.planned_shift_id, due.trip_instance_id, due.plan_vehicle_id from due
    on conflict do nothing
    returning trip_instance_id, plan_vehicle_id
  )
  update public.trip_instance ti
     set vehicle_id = linked.plan_vehicle_id
    from linked
   where ti.id = linked.trip_instance_id and linked.plan_vehicle_id is not null;

  -- The same for trips linked before whose usual bus changed since then. Not
  -- again where the plan has set a bus: a person may have taken it back.
  with other_bus as (
    update public.trip_instance ti
       set vehicle_id = ps.vehicle_id
      from public.planned_shift_trip pst
      join public.planned_shift ps on ps.id = pst.planned_shift_id
      join public.trip_instance x on x.id = pst.trip_instance_id
      join public.trip t on t.id = x.trip_id
     where ps.operator_id = p_operator_id
       and ps.service_date >= v_today - 1
       and private.follows_weekly_plan(ps, p_now)
       and pst.plan_vehicle_id is null
       and t.vehicle_id <> ps.vehicle_id
       and ti.id = x.id
       and ti.vehicle_id is null
       and ti.status = 'planned'
    returning ti.id, ti.vehicle_id
  )
  update public.planned_shift_trip pst
     set plan_vehicle_id = o.vehicle_id
    from other_bus o
   where pst.trip_instance_id = o.id;

  delete from public.planned_shift_timetable_trip tt
   using public.planned_shift ps
   where ps.id = tt.planned_shift_id
     and tt.operator_id = p_operator_id
     and (ps.service_date < v_today - 1
          or exists (select 1 from public.trip_instance ti
                      where ti.service_date = ps.service_date and ti.trip_id = tt.trip_id));

  delete from private.weekly_shift_skip k
   using public.weekly_shift w
   where w.id = k.weekly_shift_id and w.operator_id = p_operator_id and k.service_date < v_today - 1;
end;
$$;

comment on function private.fill_planned_shifts(uuid, timestamptz) is
  'Turns the weekly plan of an operator into planned shifts for today and the 13 days after (server#429). Days changed or deleted by hand and shifts that have begun stay as they are. Idempotent.';

-- The scheduler job: trip instances for today and tomorrow as before, then
-- the planned shifts.
create or replace function private.create_upcoming_trip_instances(p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  o record;
  local_today date;
  total integer := 0;
begin
  for o in select id, timezone from public.operator loop
    local_today := (p_now at time zone o.timezone)::date;
    total := total + private.create_trip_instances(local_today, local_today + 1, o.id);
  end loop;

  -- Also those whose last weekly shift is gone but still have trips to link.
  for o in
    select w.operator_id as id from public.weekly_shift w
    union
    select tt.operator_id from public.planned_shift_timetable_trip tt
  loop
    begin
      perform private.fill_planned_shifts(o.id, p_now);
    exception when others then
      -- One operator's plan never stops the trips or the others' plans.
      raise warning 'weekly plan of operator % not filled: % (%)', o.id, sqlerrm, sqlstate;
    end;
  end loop;
  return total;
end;
$$;

comment on function private.create_upcoming_trip_instances(timestamptz) is
  'Scheduler job of the engine: trip instances for today and tomorrow in each operator''s time zone, then planned shifts from the weekly plans (server#429). Returns the number of new trip instances.';

-- -----------------------------------------------------------------------------
-- Writing the weekly plan
-- -----------------------------------------------------------------------------

-- Filled days from today on that a person changed or deleted.
create function private.weekly_shift_kept_days(p_id uuid, p_today date)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(d.service_date order by d.service_date), '[]'::jsonb)
    from (
      select ps.service_date from public.planned_shift ps
       where ps.weekly_shift_id = p_id and ps.changed_by_hand and ps.service_date >= p_today
      union
      select k.service_date from private.weekly_shift_skip k
       where k.weekly_shift_id = p_id and k.service_date >= p_today
    ) d
$$;

-- Adds (p_id null) or changes a weekly shift with all its trips, and fills
-- the days at once. p_updated_at: the version the person saw; if someone
-- changed or deleted it meanwhile, BP409. Returns {"id", "updated_at",
-- "kept_days": ["YYYY-MM-DD", …]}: the days from today on that were changed
-- by hand and stay as they are.
create function public.save_weekly_shift(
  p_operator_id uuid,
  p_weekdays integer,
  p_start_time integer,
  p_end_time integer,
  p_id uuid default null,
  p_updated_at timestamptz default null,
  p_user_id uuid default null,
  p_vehicle_id uuid default null,
  p_trip_ids uuid[] default '{}',
  p_start_date date default null,
  p_end_date date default null,
  p_skip_national_holidays boolean default true,
  p_note text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_trips uuid[] := coalesce(p_trip_ids, '{}');
  v_id uuid;
  v_updated_at timestamptz;
begin
  if not coalesce(private.can_edit(p_operator_id), false) then
    raise exception 'only owners and editors change the weekly plan' using errcode = 'insufficient_privilege';
  end if;
  -- Before any row, as the job and the delete do.
  perform pg_advisory_xact_lock(hashtextextended('weekly_shift:' || p_operator_id::text, 0));

  if p_id is null then
    insert into public.weekly_shift (operator_id, weekdays, user_id, vehicle_id, start_time, end_time, start_date, end_date,
                                     with_trips, skip_national_holidays, note)
    values (p_operator_id, p_weekdays, p_user_id, p_vehicle_id, p_start_time, p_end_time, p_start_date, p_end_date,
            cardinality(v_trips) > 0, coalesce(p_skip_national_holidays, true), p_note)
    returning id, updated_at into v_id, v_updated_at;
  else
    update public.weekly_shift w
       set weekdays = p_weekdays, user_id = p_user_id, vehicle_id = p_vehicle_id, start_time = p_start_time,
           end_time = p_end_time, start_date = p_start_date, end_date = p_end_date,
           with_trips = cardinality(v_trips) > 0, skip_national_holidays = coalesce(p_skip_national_holidays, true),
           note = p_note
     where w.id = p_id and w.operator_id = p_operator_id and w.updated_at = p_updated_at
    returning id, updated_at into v_id, v_updated_at;
    if v_id is null then
      raise exception 'the weekly shift was changed meanwhile' using errcode = 'BP409';
    end if;
    delete from public.weekly_shift_trip wt where wt.weekly_shift_id = v_id and wt.trip_id <> all (v_trips);
  end if;
  insert into public.weekly_shift_trip (operator_id, weekly_shift_id, trip_id)
  select distinct p_operator_id, v_id, x from unnest(v_trips) x
  on conflict do nothing;

  perform private.fill_planned_shifts(p_operator_id);

  return jsonb_build_object(
    'id', v_id,
    'updated_at', v_updated_at,
    'kept_days', private.weekly_shift_kept_days(v_id, (
      select (now() at time zone o.timezone)::date from public.operator o where o.id = p_operator_id)));
end;
$$;

comment on function public.save_weekly_shift(uuid, integer, integer, integer, uuid, timestamptz, uuid, uuid, uuid[], date, date, boolean, text) is
  'Adds or changes a weekly shift with its trips and fills the next two weeks (server#429). Owners and editors. BP409: changed or deleted by someone else meanwhile.';

-- Deletes a weekly shift and the days filled from it that have not begun and
-- that nobody changed. Returns {"kept_days": […]}: days changed by hand; they
-- stay as ordinary planned shifts.
create function public.delete_weekly_shift(p_id uuid, p_updated_at timestamptz)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_operator uuid;
  v_kept jsonb;
begin
  select w.operator_id into v_operator from public.weekly_shift w where w.id = p_id;
  if v_operator is null or not coalesce(private.can_edit(v_operator), false) then
    -- The same answer for "not yours" and "gone".
    raise exception 'the weekly shift was changed meanwhile' using errcode = 'BP409';
  end if;
  -- Before any row, as the job and a save do.
  perform pg_advisory_xact_lock(hashtextextended('weekly_shift:' || v_operator::text, 0));
  perform 1 from public.weekly_shift w where w.id = p_id and w.updated_at = p_updated_at for update;
  if not found then
    raise exception 'the weekly shift was changed meanwhile' using errcode = 'BP409';
  end if;

  select coalesce(jsonb_agg(ps.service_date order by ps.service_date), '[]'::jsonb) into v_kept
    from public.planned_shift ps
    join public.operator o on o.id = ps.operator_id
   where ps.weekly_shift_id = p_id and ps.changed_by_hand and ps.service_date >= (now() at time zone o.timezone)::date;
  -- Locked first, then looked at: someone may be starting work on one now.
  perform 1 from public.planned_shift ps where ps.weekly_shift_id = p_id order by ps.id for update;
  delete from public.planned_shift ps where ps.weekly_shift_id = p_id and private.follows_weekly_plan(ps, now());
  delete from public.weekly_shift w where w.id = p_id;
  return jsonb_build_object('kept_days', v_kept);
end;
$$;

comment on function public.delete_weekly_shift(uuid, timestamptz) is
  'Deletes a weekly shift and its filled days that have not begun and that nobody changed (server#429). Owners and editors. BP409: changed or deleted by someone else meanwhile.';

-- -----------------------------------------------------------------------------
-- Privileges
-- -----------------------------------------------------------------------------

revoke execute on function
  private.planned_shift_by_hand(),
  private.planned_shift_deleted_by_hand(),
  private.planned_shift_trip_by_hand(),
  private.weekly_shift_days(uuid, date, date),
  private.follows_weekly_plan(public.planned_shift, timestamptz),
  private.fill_planned_shifts(uuid, timestamptz),
  private.weekly_shift_kept_days(uuid, date)
from public, anon, authenticated;
grant execute on function private.fill_planned_shifts(uuid, timestamptz) to service_role;

revoke execute on function
  public.save_weekly_shift(uuid, integer, integer, integer, uuid, timestamptz, uuid, uuid, uuid[], date, date, boolean, text),
  public.delete_weekly_shift(uuid, timestamptz)
from public, anon;
grant execute on function
  public.save_weekly_shift(uuid, integer, integer, integer, uuid, timestamptz, uuid, uuid, uuid[], date, date, boolean, text),
  public.delete_weekly_shift(uuid, timestamptz)
to authenticated;
