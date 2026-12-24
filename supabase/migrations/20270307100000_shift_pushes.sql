-- Pushes about a crew member's planned shifts (server#467, vehicle-app#21): a
-- reminder before a shift, and a push when their plan changed. Decided
-- 2026-12-25.
--
-- - Like a notice (20270304130000_crew_notices.sql), a push only says what
--   kind of news there is: no time, name, bus or route. The app shows the rest
--   after sign-in (my_planned_shifts). Same push targets and rules: they belong
--   to the sign-in, and nothing is sent to someone on an open shift.
-- - Reminder: operator.crew_reminder_minutes before the shift (null = none).
--   One that falls into the quiet hours comes an hour before they begin.
-- - Plan changes: private.planned_shift_change keeps, per person and shift, how
--   the plan was before the first change they have not seen, and as they were
--   last told. Compared with the plan now, that is what changed; a change that
--   was undone before they heard of it is none. New
--   shifts, other hours or another day, another bus, cancelled, given to
--   somebody else (the person is not told to whom); not trips and notes.
-- - A change within the next 7 days is pushed, one push for all of a person's
--   changes: 10 minutes after the last, at the latest 30 after the first, 2
--   after the last when a shift starts within 3 hours. In the quiet hours only
--   when a shift starts less than two hours after their end, or earlier.
-- - Each person can switch off either kind (crew_push_setting).

-- -----------------------------------------------------------------------------
-- Settings
-- -----------------------------------------------------------------------------

alter table public.operator
  add column crew_reminder_minutes smallint default 60
    constraint operator_crew_reminder_minutes check (crew_reminder_minutes in (30, 60, 90, 120)),
  -- In the operator's time zone; both null = none.
  add column crew_quiet_from time default '21:00',
  add column crew_quiet_to time default '06:00',
  add constraint operator_crew_quiet_hours
    check ((crew_quiet_from is null) = (crew_quiet_to is null) and (crew_quiet_from is null or crew_quiet_from <> crew_quiet_to));
comment on column public.operator.crew_reminder_minutes is
  'Minutes before a planned shift the crew member gets a push (server#467): 30, 60, 90 or 120; null = no reminders.';
comment on column public.operator.crew_quiet_from is
  'Quiet hours for the reminder and plan change pushes of the crew (server#467), local time, with crew_quiet_to; both null = none.';
grant update (crew_reminder_minutes, crew_quiet_from, crew_quiet_to) on public.operator to authenticated;

create table public.crew_push_setting (
  operator_id uuid not null,
  user_id uuid not null,
  shift_reminder boolean not null default true,
  plan_changes boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (operator_id, user_id),
  foreign key (operator_id, user_id) references public.staff_role (operator_id, user_id) on delete cascade
);

comment on table public.crew_push_setting is
  'Which pushes a crew member wants (server#467); no row = all. Only they read it, and write it with set_crew_push_kinds.';

alter table public.crew_push_setting enable row level security;
create policy "crew read their push settings" on public.crew_push_setting
  for select to authenticated
  using (user_id = (select auth.uid()));
revoke all on public.crew_push_setting from anon, authenticated;
grant select on public.crew_push_setting to authenticated;

-- -----------------------------------------------------------------------------
-- What changed in a person's plan
-- -----------------------------------------------------------------------------

create table private.planned_shift_change (
  -- No foreign key: a cancelled shift is a change too.
  planned_shift_id uuid not null,
  user_id uuid not null,
  operator_id uuid not null,
  -- New with every change: seeing one never hides the next (mark_plan_seen).
  change_id uuid not null default gen_random_uuid(),
  -- Whether the shift was theirs before, and how it was then.
  had boolean not null,
  was_starts_at timestamptz,
  was_ends_at timestamptz,
  was_vehicle_id uuid,
  changed_at timestamptz not null default now(),
  -- The change_id the app read last (my_planned_shifts); not yet "seen".
  read_change_id uuid,
  -- As the person was last told, by a push or in the app; null = not since the
  -- first change. Going back to how it was is news then.
  told_had boolean,
  told_starts_at timestamptz,
  told_ends_at timestamptz,
  told_vehicle_id uuid,
  -- First and last change still to be pushed; null = none.
  notify_first timestamptz,
  notify_last timestamptz,
  primary key (planned_shift_id, user_id),
  check ((notify_first is null) = (notify_last is null)),
  foreign key (operator_id, user_id) references public.staff_role (operator_id, user_id) on delete cascade
);

create index planned_shift_change_user_idx on private.planned_shift_change (operator_id, user_id);
create index planned_shift_change_notify_idx on private.planned_shift_change (operator_id, user_id) where notify_last is not null;

comment on table private.planned_shift_change is
  'A person''s planned shift as it was before the first change they have not seen (server#467). private.plan_changes compares it with the plan now.';

create type private.plan_change_note as (
  planned_shift_id uuid,
  user_id uuid,
  operator_id uuid,
  had boolean,
  was_starts_at timestamptz,
  was_ends_at timestamptz,
  was_vehicle_id uuid,
  -- The earlier day and the later end of before and now.
  service_date date,
  ends_at timestamptz,
  -- Filled from the weekly plan just now.
  filled boolean
);

create function private.note_plan_changes(p_notes private.plan_change_note[])
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_operator uuid;
begin
  if p_notes is null then
    return;
  end if;
  for v_operator in with n as (
    select n.*, case when n.service_date <= d.today + 7 then now() end as at
      from unnest(p_notes) n
      join public.operator o on o.id = n.operator_id
      join public.staff_role sr on sr.operator_id = n.operator_id and sr.user_id = n.user_id
     cross join lateral (select (now() at time zone o.timezone)::date as today) d
     where n.ends_at > now()
       -- Whoever changed it knows it.
       and n.user_id is distinct from (select auth.uid())
       -- The day the weekly plan adds every night is no news.
       and not (n.filled and n.service_date >= d.today + 13)
     order by n.planned_shift_id, n.user_id
     -- The lock the foreign key takes, but never waiting: someone being
     -- removed from the staff right now needs no news.
       for key share of sr skip locked
  ),
  noted as (
    insert into private.planned_shift_change as c
      (planned_shift_id, user_id, operator_id, had, was_starts_at, was_ends_at, was_vehicle_id, notify_first, notify_last)
    select n.planned_shift_id, n.user_id, n.operator_id, n.had, n.was_starts_at, n.was_ends_at, n.was_vehicle_id, n.at, n.at
      from n order by n.planned_shift_id, n.user_id
    on conflict (planned_shift_id, user_id) do update
       set change_id = gen_random_uuid(),
           changed_at = now(),
           -- They read it as it was until now, whether or not the app says "seen" later.
           told_had = case when c.read_change_id = c.change_id then excluded.had else c.told_had end,
           told_starts_at = case when c.read_change_id = c.change_id then excluded.was_starts_at else c.told_starts_at end,
           told_ends_at = case when c.read_change_id = c.change_id then excluded.was_ends_at else c.told_ends_at end,
           told_vehicle_id = case when c.read_change_id = c.change_id then excluded.was_vehicle_id else c.told_vehicle_id end,
           notify_first = coalesce(c.notify_first, excluded.notify_first),
           notify_last = coalesce(excluded.notify_last, c.notify_last)
    returning c.operator_id
  )
  select distinct noted.operator_id from noted loop
    -- Open apps read their plan again.
    perform pg_notify('buspilot_crew', 'planned_shift:' || v_operator::text);
  end loop;
end;
$$;

create function private.planned_shift_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_notes private.plan_change_note[];
begin
  if tg_op = 'INSERT' then
    select array_agg(row(n.id, n.user_id, n.operator_id, false, null, null, null, n.service_date, n.ends_at,
                         n.weekly_shift_id is not null)::private.plan_change_note)
      into v_notes from new_rows n where n.user_id is not null;
  elsif tg_op = 'DELETE' then
    select array_agg(row(o.id, o.user_id, o.operator_id, true, o.starts_at, o.ends_at, o.vehicle_id, o.service_date, o.ends_at,
                         false)::private.plan_change_note)
      into v_notes from old_rows o where o.user_id is not null;
  else
    select array_agg(x.note) into v_notes
      from old_rows o
      join new_rows n on n.id = o.id
     cross join lateral (
       select row(o.id, o.user_id, o.operator_id, true, o.starts_at, o.ends_at, o.vehicle_id,
                  least(o.service_date, n.service_date), greatest(o.ends_at, n.ends_at), false)::private.plan_change_note as note
        where o.user_id is not null
       union all
       select row(n.id, n.user_id, n.operator_id, false, null, null, null, n.service_date, n.ends_at, false)::private.plan_change_note
        where n.user_id is not null and n.user_id is distinct from o.user_id
     ) x
     where (o.user_id, o.starts_at, o.ends_at, o.vehicle_id) is distinct from (n.user_id, n.starts_at, n.ends_at, n.vehicle_id);
  end if;
  perform private.note_plan_changes(v_notes);
  return null;
end;
$$;

create trigger planned_shift_changed_ins after insert on public.planned_shift
  referencing new table as new_rows for each statement execute function private.planned_shift_changed();
create trigger planned_shift_changed_upd after update on public.planned_shift
  referencing old table as old_rows new table as new_rows for each statement execute function private.planned_shift_changed();
create trigger planned_shift_changed_del after delete on public.planned_shift
  referencing old table as old_rows for each statement execute function private.planned_shift_changed();

-- What is different now for a person: 'new', 'changed' or 'cancelled' (also
-- given to somebody else). Nothing about shifts that are over or that they
-- have started. A shift cancelled and planned again the same is no change.
--
-- kind and was_* are for the app: against the plan they last saw, else (it is
-- the same again) against what they were told since. push_start is set when
-- it is news compared with what they were told last: the earliest start still
-- ahead, before or now (p_now when there is none). as_seen: no difference to
-- what they last saw, only to what they were told.
create function private.plan_changes(p_operator_id uuid, p_user_id uuid, p_now timestamptz default now())
returns table (
  planned_shift_id uuid, change_id uuid, kind text,
  was_starts_at timestamptz, was_ends_at timestamptz, was_vehicle_id uuid,
  push_start timestamptz, as_seen boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  with c as (
    -- Against the plan as last seen (s), and as last told.
    select c.planned_shift_id, c.change_id, b.seen, coalesce(c.read_change_id = c.change_id, false) as is_read, b.starts_at as was_starts_at, b.ends_at as was_ends_at, b.vehicle_id as was_vehicle_id,
           ps.starts_at, ps.ends_at, ps.vehicle_id,
           case when b.had and ps.id is null then 'cancelled'
                when not b.had and ps.id is not null then 'new'
                when b.had and (b.starts_at, b.ends_at, b.vehicle_id) is distinct from (ps.starts_at, ps.ends_at, ps.vehicle_id)
                  then 'changed' end as kind
      from private.planned_shift_change c
      left join public.planned_shift ps on ps.id = c.planned_shift_id and ps.user_id = c.user_id
     cross join lateral (values
       (true, c.had, c.was_starts_at, c.was_ends_at, c.was_vehicle_id),
       (false, coalesce(c.told_had, c.had),
        case when c.told_had is null then c.was_starts_at else c.told_starts_at end,
        case when c.told_had is null then c.was_ends_at else c.told_ends_at end,
        case when c.told_had is null then c.was_vehicle_id else c.told_vehicle_id end)
     ) as b(seen, had, starts_at, ends_at, vehicle_id)
     where c.operator_id = p_operator_id and c.user_id = p_user_id
       -- Started: they know. One that somebody else has now may be started by them.
       and (ps.id is null or not exists (select 1 from public.shift s where s.planned_shift_id = ps.id))
  ),
  d as (
    select c.*,
           coalesce(least(case when c.was_starts_at > p_now then c.was_starts_at end, case when c.starts_at > p_now then c.starts_at end), p_now) as next_start
      from c
     where case c.kind
             when 'cancelled' then c.was_ends_at > p_now
               -- Not the one they drove, or are driving.
               and not (c.was_starts_at <= p_now
                        and exists (select 1 from public.shift_crew sc join public.shift s on s.id = sc.shift_id
                                     where sc.user_id = p_user_id and s.operator_id = p_operator_id
                                       and s.started_at between c.was_starts_at - interval '1 hour' and c.was_ends_at))
               and not exists (select 1 from public.planned_shift s
                                where s.operator_id = p_operator_id and s.user_id = p_user_id
                                  and (s.starts_at, s.ends_at) = (c.was_starts_at, c.was_ends_at)
                                  and s.vehicle_id is not distinct from c.was_vehicle_id)
             when 'new' then c.ends_at > p_now
               and not exists (select 1 from c o
                                where o.seen = c.seen and o.kind = 'cancelled'
                                  -- Read as cancelled: planned again is news.
                                  and (o.seen or not o.is_read)
                                  and (o.was_starts_at, o.was_ends_at) = (c.starts_at, c.ends_at)
                                  and o.was_vehicle_id is not distinct from c.vehicle_id)
             when 'changed' then c.ends_at > p_now
             else false end
  )
  select distinct on (d.planned_shift_id)
         d.planned_shift_id, d.change_id, d.kind, d.was_starts_at, d.was_ends_at, d.was_vehicle_id,
         (select t.next_start from d t where t.planned_shift_id = d.planned_shift_id and not t.seen),
         not d.seen
    from d
   order by d.planned_shift_id, d.seen desc
$$;

-- -----------------------------------------------------------------------------
-- Crew: my shifts, seen, and which pushes I want
-- -----------------------------------------------------------------------------

create function public.my_planned_shifts(p_operator_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_today date;
  v_result jsonb;
begin
  if v_uid is null or not coalesce(private.staff_has_role(p_operator_id, '{owner,editor,driver}'), false) then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  select (now() at time zone o.timezone)::date into v_today from public.operator o where o.id = p_operator_id;
  with changes as (
      select * from private.plan_changes(p_operator_id, v_uid)
    ),
    mine as (
      select ps.id, ps.starts_at, ps.ends_at, ps.vehicle_id, ps.note,
             c.change_id, c.kind, c.was_starts_at, c.was_ends_at, c.was_vehicle_id
        from public.planned_shift ps
        left join changes c on c.planned_shift_id = ps.id
       where ps.operator_id = p_operator_id and ps.user_id = v_uid
         and (ps.service_date between v_today and v_today + 13 or c.change_id is not null
              or (ps.service_date = v_today - 1 and ps.ends_at > now()))
      union all
      select c.planned_shift_id, c.was_starts_at, c.was_ends_at, c.was_vehicle_id, null,
             c.change_id, c.kind, c.was_starts_at, c.was_ends_at, c.was_vehicle_id
        from changes c where c.kind = 'cancelled'
    )
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', m.id, 'starts_at', m.starts_at, 'ends_at', m.ends_at, 'vehicle_name', v.name, 'note', m.note,
             'change', case when m.change_id is not null then jsonb_build_object(
               'id', m.change_id, 'kind', m.kind,
               'starts_at', m.was_starts_at, 'ends_at', m.was_ends_at, 'vehicle_name', w.name) end
           ) order by m.starts_at, m.id), '[]'::jsonb)
      into v_result
      from mine m
      left join public.vehicle v on v.id = m.vehicle_id
      left join public.vehicle w on w.id = m.was_vehicle_id;
  -- Read as it is now: should it change back before it counts as seen, that is
  -- news too. Never waits for someone changing the plan.
  update private.planned_shift_change c set read_change_id = c.change_id
   where (c.planned_shift_id, c.user_id) in (
     select x.planned_shift_id, x.user_id from private.planned_shift_change x
      where x.operator_id = p_operator_id and x.user_id = v_uid and x.read_change_id is distinct from x.change_id
        and x.change_id in (select (e #>> '{change,id}')::uuid from jsonb_array_elements(v_result) e)
        for update skip locked);
  return v_result;
end;
$$;

comment on function public.my_planned_shifts(uuid) is
  'Buspilot Crew: the caller''s planned shifts of today and the 13 days after, with what changed since they last looked (server#467). A cancelled one, or one given to somebody else, is listed as it was, without saying who has it.';

create function public.mark_plan_seen(p_operator_id uuid, p_change_ids uuid[])
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  delete from private.planned_shift_change c
   using (select x.planned_shift_id, x.user_id from private.planned_shift_change x
           where x.operator_id = p_operator_id and x.user_id = (select auth.uid()) and x.change_id = any (p_change_ids)
           -- One being changed right now stays marked, until the next look.
             for update skip locked) s
   where c.planned_shift_id = s.planned_shift_id and c.user_id = s.user_id
$$;

comment on function public.mark_plan_seen(uuid, uuid[]) is
  'Buspilot Crew: the caller has seen these changes (change.id of my_planned_shifts); no push for them any more (server#467).';

create function public.set_crew_push_kinds(p_operator_id uuid, p_shift_reminder boolean default null, p_plan_changes boolean default null)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null or not exists (
       select 1 from public.staff_role sr where sr.operator_id = p_operator_id and sr.user_id = v_uid) then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  insert into public.crew_push_setting as s (operator_id, user_id, shift_reminder, plan_changes)
  values (p_operator_id, v_uid, coalesce(p_shift_reminder, true), coalesce(p_plan_changes, true))
  on conflict (operator_id, user_id) do update
     set shift_reminder = coalesce(p_shift_reminder, s.shift_reminder),
         plan_changes = coalesce(p_plan_changes, s.plan_changes),
         updated_at = now();
end;
$$;

comment on function public.set_crew_push_kinds(uuid, boolean, boolean) is
  'Buspilot Crew: which pushes the caller wants at this operator (server#467); null leaves a kind as it is.';

-- -----------------------------------------------------------------------------
-- What is due
-- -----------------------------------------------------------------------------

-- The quiet hours p_at falls into, or null.
create function private.quiet_hours_at(p_at timestamptz, p_timezone text, p_from time, p_to time)
returns tstzrange
language sql
stable
set search_path = ''
as $$
  select r.hours
    from (values (0), (1)) as d(back)
   cross join lateral (select (p_at at time zone p_timezone)::date - d.back as day) x
   cross join lateral (
     select tstzrange((x.day + p_from) at time zone p_timezone,
                      (x.day + p_to + case when p_to < p_from then interval '1 day' else interval '0' end) at time zone p_timezone) as hours
   ) r
   where p_from is not null and p_to is not null and r.hours @> p_at
   limit 1
$$;

create function private.shift_reminder_at(p_starts_at timestamptz, p_minutes integer, p_timezone text, p_from time, p_to time)
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select coalesce(lower(private.quiet_hours_at(r.at, p_timezone, p_from, p_to)) - interval '1 hour', r.at)
    from (select p_starts_at - make_interval(mins => p_minutes) as at) r
$$;

-- When this person got the shift with this start: a reminder due before that
-- is not sent, the push about the change says it.
alter table public.planned_shift add column start_set_at timestamptz not null default now();
comment on column public.planned_shift.start_set_at is
  'Since when this person has the shift with this start (server#467). Set by the server only.';

create function private.planned_shift_start_set()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.start_set_at := case when tg_op = 'UPDATE' and (old.user_id, old.starts_at) is not distinct from (new.user_id, new.starts_at)
                           then old.start_set_at else now() end;
  return new;
end;
$$;

create trigger planned_shift_start_set before insert or update on public.planned_shift
  for each row execute function private.planned_shift_start_set();

create table private.crew_shift_push (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('reminder', 'plan')),
  operator_id uuid not null,
  user_id uuid not null,
  -- Reminders: the shift, and its start as it was then.
  planned_shift_id uuid references public.planned_shift (id) on delete cascade,
  starts_at timestamptz,
  -- May go out in the quiet hours.
  at_night boolean not null default false,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check ((kind = 'reminder') = (planned_shift_id is not null and starts_at is not null)),
  foreign key (operator_id, user_id) references public.staff_role (operator_id, user_id) on delete cascade
);

-- One reminder per shift and start; moved, it gets another one.
create unique index crew_shift_push_reminder_uniq on private.crew_shift_push (planned_shift_id, user_id, starts_at)
  where planned_shift_id is not null;
create index crew_shift_push_user_idx on private.crew_shift_push (operator_id, user_id, created_at);
create index planned_shift_starts_at_idx on public.planned_shift (starts_at) where user_id is not null;

comment on table private.crew_shift_push is
  'Pushes about planned shifts (server#467), one row per person and news; private.crew_shift_push_delivery has one per sign-in.';

create table private.crew_shift_push_delivery (
  push_id uuid not null references private.crew_shift_push (id) on delete cascade,
  session_id uuid not null,
  -- As private.crew_notice_push.
  result text not null default 'pending',
  not_before timestamptz,
  attempts integer not null default 1,
  at timestamptz not null default now(),
  primary key (push_id, session_id)
);

revoke all on private.planned_shift_change, private.crew_shift_push, private.crew_shift_push_delivery from public, anon, authenticated;

create function private.on_open_shift(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.shift_crew c join public.shift s on s.id = c.shift_id
                  where c.user_id = p_user_id and c.left_at is null and s.ended_at is null)
$$;

-- One person's plan changes, for private.queue_crew_shift_pushes: makes the
-- push when it is due. p_first_at, p_last_at: the changes to push; p_rows: how
-- many changes the person has in all.
create function private.queue_plan_push(
  p_operator_id uuid, p_user_id uuid, p_now timestamptz, p_timezone text, p_quiet_from time, p_quiet_to time,
  p_wanted boolean, p_first_at timestamptz, p_last_at timestamptz, p_rows bigint
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  -- The end of the 7 days after today.
  v_week timestamptz := (((p_now at time zone p_timezone)::date + 8)::timestamp) at time zone p_timezone;
  v_quiet tstzrange := private.quiet_hours_at(p_now, p_timezone, p_quiet_from, p_quiet_to);
  v_due timestamptz := least(p_last_at + interval '10 minutes', p_first_at + interval '30 minutes');
  v_next timestamptz;
  v_last timestamptz;
  v_ids uuid[];
begin
  -- Null when all of it was undone.
  select min(x.push_start) into v_next from private.plan_changes(p_operator_id, p_user_id, p_now) x where x.push_start < v_week;
  if v_next < p_now + interval '3 hours' then
    v_due := least(v_due, p_last_at + interval '2 minutes');
  end if;
  if p_now < v_due or private.on_open_shift(p_user_id)
     or (p_wanted and v_quiet is not null and v_next >= upper(v_quiet) + interval '2 hours') then
    return;
  end if;

  -- Never waits for someone changing the plan or removing the person right
  -- now, and leaves what changed since the look above: next time then.
  perform 1 from public.staff_role sr where sr.operator_id = p_operator_id and sr.user_id = p_user_id for key share skip locked;
  if not found then
    return;
  end if;
  select array_agg(l.planned_shift_id), max(l.notify_last) into v_ids, v_last from (
    select c.planned_shift_id, c.notify_last from private.planned_shift_change c
     where c.operator_id = p_operator_id and c.user_id = p_user_id
       for update skip locked) l;
  if coalesce(cardinality(v_ids), 0) <> p_rows or v_last is distinct from p_last_at then
    return;
  end if;

  if p_wanted and v_next is not null then
    insert into private.crew_shift_push (kind, operator_id, user_id, at_night, created_at, expires_at)
    values ('plan', p_operator_id, p_user_id, v_quiet is not null, p_now, p_now + interval '1 day');
    -- Back to what they saw, but not to what they were told: from now on the
    -- change is the one from what they were told. The same for the cancelled
    -- shift that such a one replaces.
    with x as materialized (
      select x.planned_shift_id, ps.starts_at, ps.ends_at, ps.vehicle_id
        from private.plan_changes(p_operator_id, p_user_id, p_now) x
        left join public.planned_shift ps on ps.id = x.planned_shift_id and ps.user_id = p_user_id
       where x.as_seen and x.push_start < v_week
    ),
    told as (
      select c.planned_shift_id,
             case when c.told_had is not null then c.told_had
                  -- Read as cancelled, or never told.
                  when c.read_change_id = c.change_id and ps.id is null then ps.id is not null else c.had end as had,
             case when c.told_had is not null then c.told_starts_at when c.read_change_id = c.change_id and ps.id is null then ps.starts_at else c.was_starts_at end as starts_at,
             case when c.told_had is not null then c.told_ends_at when c.read_change_id = c.change_id and ps.id is null then ps.ends_at else c.was_ends_at end as ends_at,
             case when c.told_had is not null then c.told_vehicle_id when c.read_change_id = c.change_id and ps.id is null then ps.vehicle_id else c.was_vehicle_id end as vehicle_id
        from private.planned_shift_change c
        left join public.planned_shift ps on ps.id = c.planned_shift_id and ps.user_id = c.user_id
       where c.user_id = p_user_id and c.planned_shift_id = any (v_ids)
         and (c.planned_shift_id in (select x.planned_shift_id from x)
              or (ps.id is null and exists (select 1 from x where (x.starts_at, x.ends_at) = (c.was_starts_at, c.was_ends_at)
                                                              and x.vehicle_id is not distinct from c.was_vehicle_id)))
    )
    update private.planned_shift_change c
       set had = t.had, was_starts_at = t.starts_at, was_ends_at = t.ends_at, was_vehicle_id = t.vehicle_id
      from told t
     where c.planned_shift_id = t.planned_shift_id and c.user_id = p_user_id;
    -- Told as it is now.
    update private.planned_shift_change c
       set told_had = ps.id is not null, told_starts_at = ps.starts_at, told_ends_at = ps.ends_at, told_vehicle_id = ps.vehicle_id
      from private.plan_changes(p_operator_id, p_user_id, p_now) x
      left join public.planned_shift ps on ps.id = x.planned_shift_id and ps.user_id = p_user_id
     where c.planned_shift_id = x.planned_shift_id and c.user_id = p_user_id and c.planned_shift_id = any (v_ids)
       and x.push_start < v_week;
  end if;
  update private.planned_shift_change c set notify_first = null, notify_last = null
   where c.user_id = p_user_id and c.planned_shift_id = any (v_ids) and c.notify_last is not null;
end;
$$;

-- Turns what is due now into rows of private.crew_shift_push. One engine at a
-- time; another one leaves it to the first.
create function private.queue_crew_shift_pushes(p_now timestamptz default now())
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r record;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('crew_shift_pushes', 0)) then
    return;
  end if;

  insert into private.crew_shift_push (kind, operator_id, user_id, planned_shift_id, starts_at, at_night, created_at, expires_at)
  select 'reminder', ps.operator_id, ps.user_id, ps.id, ps.starts_at, q.hours is not null, p_now, ps.starts_at
    from public.planned_shift ps
    join public.staff_role sr on sr.operator_id = ps.operator_id and sr.user_id = ps.user_id
    join public.operator o on o.id = ps.operator_id
    left join public.crew_push_setting cs on cs.operator_id = ps.operator_id and cs.user_id = ps.user_id
   cross join lateral (
     select private.shift_reminder_at(ps.starts_at, o.crew_reminder_minutes, o.timezone, o.crew_quiet_from, o.crew_quiet_to) as at) due
   cross join lateral (select private.quiet_hours_at(p_now, o.timezone, o.crew_quiet_from, o.crew_quiet_to) as hours) q
   where ps.user_id is not null
     and o.crew_reminder_minutes is not null
     and ps.starts_at > p_now
     -- Two hours, a night of up to 24 and the hour before it.
     and ps.starts_at <= p_now + interval '27 hours'
     and due.at <= p_now
     and coalesce(cs.shift_reminder, true)
     -- Planned or moved after that: the push about the change says it. Unless
     -- they had a shift with this start before and it was only moved and moved
     -- back, or planned again: then no push says anything.
     and (ps.start_set_at <= due.at or not coalesce(cs.plan_changes, true)
          or (exists (select 1 from private.planned_shift_change c
                       where c.operator_id = ps.operator_id and c.user_id = ps.user_id and c.had and c.was_starts_at = ps.starts_at)
              and not exists (select 1 from private.planned_shift_change c
                               where c.planned_shift_id = ps.id and c.user_id = ps.user_id and c.notify_last is not null)))
     -- In the quiet hours only right after a shift that held it up: the
     -- morning would be too late.
     and (q.hours is null
          or exists (select 1 from public.shift_crew c join public.shift s on s.id = c.shift_id
                      where c.user_id = ps.user_id and least(c.left_at, s.ended_at) between greatest(due.at, p_now - interval '30 minutes') and p_now))
     and not exists (select 1 from public.shift s where s.planned_shift_id = ps.id)
     and exists (select 1 from private.crew_push_token t where t.operator_id = ps.operator_id and t.user_id = ps.user_id)
     and not private.on_open_shift(ps.user_id)
     -- Not one that is being deleted right now, nor waiting for that.
     for key share of ps, sr skip locked
  on conflict (planned_shift_id, user_id, starts_at) where planned_shift_id is not null do nothing;

  for r in
    select c.operator_id, c.user_id, o.timezone, o.crew_quiet_from, o.crew_quiet_to,
           coalesce(cs.plan_changes, true)
             and exists (select 1 from private.crew_push_token t where t.operator_id = c.operator_id and t.user_id = c.user_id) as wanted,
           min(c.notify_first) as first_at, max(c.notify_last) as last_at, count(*) as n
      from private.planned_shift_change c
      join public.operator o on o.id = c.operator_id
      left join public.crew_push_setting cs on cs.operator_id = c.operator_id and cs.user_id = c.user_id
     where (c.operator_id, c.user_id) in (select p.operator_id, p.user_id from private.planned_shift_change p where p.notify_last is not null)
     group by c.operator_id, c.user_id, o.id, cs.plan_changes
  loop
    -- One person's trouble never stops the others.
    begin
      perform private.queue_plan_push(r.operator_id, r.user_id, p_now, r.timezone, r.crew_quiet_from, r.crew_quiet_to,
                                      r.wanted, r.first_at, r.last_at, r.n);
    exception when others then
      raise warning 'plan change push not queued: % (%)', sqlerrm, sqlstate;
    end;
  end loop;
end;
$$;

comment on function private.queue_crew_shift_pushes(timestamptz) is
  'Engine, every minute, before private.claim_crew_shift_pushes: the reminders and plan change pushes that are due (server#467).';

-- As private.claim_crew_notice_pushes. Looks again whether there still is
-- something to say: the shift may be moved, started or seen by now.
create function private.claim_crew_shift_pushes(p_limit integer default 200, p_now timestamptz default now())
returns table (push_id uuid, kind text, session_id uuid, operator_id uuid, token text, language text, attempts integer, ttl_s integer)
language sql
volatile
security definer
set search_path = ''
as $$
  with due as (
    select q.id, t.session_id
      from private.crew_shift_push q
      join public.operator o on o.id = q.operator_id
      join private.crew_push_token t on t.operator_id = q.operator_id and t.user_id = q.user_id
      left join private.crew_shift_push_delivery d on d.push_id = q.id and d.session_id = t.session_id
      left join public.crew_push_setting cs on cs.operator_id = q.operator_id and cs.user_id = q.user_id
     where q.expires_at > p_now
       and (d.push_id is null or (d.result = 'retry' and d.not_before <= p_now))
       and (q.at_night or private.quiet_hours_at(p_now, o.timezone, o.crew_quiet_from, o.crew_quiet_to) is null)
       and not private.on_open_shift(q.user_id)
       and case q.kind
             when 'reminder' then coalesce(cs.shift_reminder, true)
               and exists (select 1 from public.planned_shift ps
                            where ps.id = q.planned_shift_id and ps.user_id = q.user_id and ps.starts_at = q.starts_at)
               and not exists (select 1 from public.shift s where s.planned_shift_id = q.planned_shift_id)
             else coalesce(cs.plan_changes, true)
               and not exists (select 1 from private.crew_shift_push l
                                where l.kind = 'plan' and l.operator_id = q.operator_id and l.user_id = q.user_id and l.created_at > q.created_at)
               and exists (select 1 from private.plan_changes(q.operator_id, q.user_id, p_now))
           end
       and private.crew_push_valid(t.session_id, t.user_id, t.operator_id)
       -- Not once more to someone who signed in after they got it.
       and (not exists (select 1 from private.crew_shift_push_delivery x where x.push_id = q.id and x.result = 'sent')
            or exists (select 1 from auth.sessions a where a.id = t.session_id and a.created_at <= q.created_at))
     order by q.created_at, q.id, t.session_id
     limit p_limit
  ), claimed as (
    insert into private.crew_shift_push_delivery as d (push_id, session_id)
    select due.id, due.session_id from due
    on conflict on constraint crew_shift_push_delivery_pkey do update
       set result = 'pending', not_before = null, attempts = d.attempts + 1, at = now()
     where d.result = 'retry' and d.not_before <= p_now
    returning d.push_id, d.session_id, d.attempts
  )
  select c.push_id, q.kind, c.session_id, q.operator_id, t.token, t.language, c.attempts,
         greatest(1, floor(extract(epoch from q.expires_at - p_now)))::integer
    from claimed c
    join private.crew_shift_push q on q.id = c.push_id
    join private.crew_push_token t on t.session_id = c.session_id
$$;

create function private.finish_crew_shift_push(p_push_id uuid, p_session_id uuid, p_result text, p_retry_in interval default null)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update private.crew_shift_push_delivery d
     set result = p_result, not_before = case when p_result = 'retry' then now() + p_retry_in end, at = now()
   where d.push_id = p_push_id and d.session_id = p_session_id and d.result = 'pending'
$$;

-- As in 20270304130000_crew_notices.sql, plus the pushes about shifts.
create or replace function public.register_crew_push(p_operator_id uuid, p_token text, p_language text default null)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_session uuid := private.jwt_session_id();
begin
  if v_uid is null or v_session is null or private.is_bus_account(v_uid)
     or not private.crew_push_valid(v_session, v_uid, p_operator_id) then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if coalesce(p_token, '') = '' or char_length(p_token) > 1024 then
    raise exception 'token must be 1-1024 characters' using errcode = 'invalid_parameter_value';
  end if;
  -- A new target: what the old one could not take is due again.
  if not exists (select 1 from private.crew_push_token t where t.session_id = v_session and t.token = p_token) then
    delete from private.crew_notice_push p where p.session_id = v_session and p.result = 'invalid_token';
    delete from private.crew_shift_push_delivery d where d.session_id = v_session and d.result = 'invalid_token';
  end if;
  -- The phone's token was another sign-in's: whoever is signed in now has it.
  delete from private.crew_push_token t where t.token = p_token and t.session_id <> v_session;
  insert into private.crew_push_token as t (session_id, user_id, operator_id, token, language)
  values (v_session, v_uid, p_operator_id, p_token,
          case when p_language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{1,8})*$' then p_language end)
  on conflict (session_id) do update
     set operator_id = excluded.operator_id, token = excluded.token, language = excluded.language, updated_at = now();
end;
$$;

-- -----------------------------------------------------------------------------
-- Retention: with the daily purge
-- -----------------------------------------------------------------------------

-- As in 20270306120000_crew_push_token_retention.sql, plus the last two.
create or replace function private.purge_crew_messages()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.crew_notice n
   using public.operator o
   where o.id = n.operator_id and n.created_at < now() - make_interval(days => o.shift_log_retention_days);
  with old as (
    delete from public.late_message m
     using public.operator o
     where o.id = m.operator_id and m.created_at < now() - make_interval(days => o.shift_log_retention_days)
    returning m.post_id
  )
  delete from public.post p using old where p.id = old.post_id;
  delete from private.crew_notice_push p where p.at < now() - interval '30 days';
  delete from private.crew_push_token t
   where not private.crew_push_valid(t.session_id, t.user_id, t.operator_id)
      or greatest(
           t.updated_at,
           (select greatest(s.updated_at, s.refreshed_at at time zone 'UTC')
              from auth.sessions s where s.id = t.session_id)
         ) < now() - interval '90 days';
  -- Changes of shifts that are over, before and now (server#467).
  delete from private.planned_shift_change c
   where c.changed_at < now() - interval '1 day'
     and coalesce(greatest(c.was_ends_at, c.told_ends_at), '-infinity') < now()
     and not exists (select 1 from public.planned_shift ps
                      where ps.id = c.planned_shift_id and ps.user_id = c.user_id and ps.ends_at >= now());
  delete from private.crew_shift_push p where p.expires_at < now() - interval '7 days';
end;
$$;

-- -----------------------------------------------------------------------------
-- Privileges
-- -----------------------------------------------------------------------------

revoke execute on function
  private.note_plan_changes(private.plan_change_note[]),
  private.planned_shift_changed(),
  private.planned_shift_start_set(),
  private.plan_changes(uuid, uuid, timestamptz),
  private.quiet_hours_at(timestamptz, text, time, time),
  private.shift_reminder_at(timestamptz, integer, text, time, time),
  private.on_open_shift(uuid),
  private.queue_plan_push(uuid, uuid, timestamptz, text, time, time, boolean, timestamptz, timestamptz, bigint),
  private.queue_crew_shift_pushes(timestamptz),
  private.claim_crew_shift_pushes(integer, timestamptz),
  private.finish_crew_shift_push(uuid, uuid, text, interval)
from public, anon, authenticated;
grant execute on function
  private.queue_crew_shift_pushes(timestamptz),
  private.claim_crew_shift_pushes(integer, timestamptz),
  private.finish_crew_shift_push(uuid, uuid, text, interval)
to service_role;

revoke execute on function
  public.my_planned_shifts(uuid),
  public.mark_plan_seen(uuid, uuid[]),
  public.set_crew_push_kinds(uuid, boolean, boolean)
from public, anon;
grant execute on function
  public.my_planned_shifts(uuid),
  public.mark_plan_seen(uuid, uuid[]),
  public.set_crew_push_kinds(uuid, boolean, boolean)
to authenticated;
