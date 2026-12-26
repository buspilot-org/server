-- Emails to an operator's owners 30 days before a timetable runs out
-- (server#521). After its last day no bus runs any more; Office says so on
-- Today (office#217), this tells those who don't look.
--
-- The same kind of outbox as private.support_mail
-- (20270215100000_support_access_mails.sql) and private.api_key_mail, sent by
-- the engine (engine/src/mail/): claimed before a send, never twice, no
-- addresses in the table, plain Postgres.
--
-- * private.timetable_ends is the rule, the same as in Office
--   (app/utils/timetableEnds.ts): keep both in step.
-- * One email per owner names every route whose timetable ends within 30
--   days. What it says is read when it is claimed, not when it is queued: a
--   timetable that was extended meanwhile is not in it, and with nothing left
--   there is no email.
-- * Once per owner, calendar and last day (private.timetable_end_told),
--   recorded for all that an email names at the moment it is claimed.
-- * Between 8:00 and 20:00 of the operator, retries too, and none is queued
--   on a day somebody changed one of these calendars: they may still be at it.

create table private.timetable_end_told (
  calendar_id uuid not null references public.service_calendar (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  -- The last day this owner was told about. Another one is told again.
  end_date date not null,
  primary key (calendar_id, user_id)
);
create index timetable_end_told_user_id_idx on private.timetable_end_told (user_id);
comment on table private.timetable_end_told is
  'Which owner was told that a calendar ends soon, and the last day they were told (server#521). Deleted after that day.';

create table private.timetable_end_mail (
  id bigint generated always as identity primary key,
  operator_id uuid not null references public.operator (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  event_at timestamptz not null default now(),
  -- As in private.support_mail. failed: given up; unknown: the server may
  -- have taken it, not sent again.
  state text not null default 'queued' check (state in ('queued', 'sending', 'sent', 'failed', 'unknown')),
  attempts integer not null default 0,
  not_before timestamptz,
  claimed_at timestamptz,
  finished_at timestamptz
);
create index timetable_end_mail_queued_idx on private.timetable_end_mail (event_at, id) where state in ('queued', 'sending');
create index timetable_end_mail_operator_id_idx on private.timetable_end_mail (operator_id);
create index timetable_end_mail_user_id_idx on private.timetable_end_mail (user_id);
comment on table private.timetable_end_mail is
  'Outbox of emails to owners about timetables that end soon (server#521): one row per email and owner. No addresses. Rows are deleted after 7 days.';

alter table private.timetable_end_told enable row level security;
alter table private.timetable_end_mail enable row level security;
revoke all on table private.timetable_end_told, private.timetable_end_mail from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- The rule
-- -----------------------------------------------------------------------------

-- Calendars that end within 30 days (today included) with nothing after them,
-- per route that then misses trips; of one operator, or all. Left out:
-- calendars of less than 31 days (for an event, not a timetable), routes with
-- another timetable that starts later or goes on on the same weekdays, trips
-- of patterns that were archived or got a last day, and calendars that a new
-- timetable has ended (an applied draft that starts later). Imported
-- operators' timetables come from their feed.
create function private.timetable_ends(p_operator_id uuid default null)
returns table (
  operator_id uuid, route_id uuid, calendar_id uuid, end_date date,
  -- False: other trips of the route still run after that day.
  whole boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  -- Most days nothing ends soon: trips are only read of operators where
  -- something does.
  with near as materialized (
    select o.id, d.today
      from public.operator o
     cross join lateral (select (now() at time zone o.timezone)::date as today) d
     where o.source = 'office'
       and (p_operator_id is null or o.id = p_operator_id)
       and exists (select 1 from public.service_calendar c
                    where c.operator_id = o.id and c.end_date between d.today and d.today + 30)
       and private.entitlement_allows(o.id, 'scheduled_routes')
  ), used as materialized (
    select distinct n.id as operator_id, n.today, p.route_id, c.id as calendar_id, c.start_date, c.end_date, c.weekdays,
           c.end_date - c.start_date + 1 >= 31 as is_timetable
      from near n
      join public.trip t on t.operator_id = n.id
      join public.trip_pattern p on p.id = t.pattern_id and p.archived_at is null and p.valid_until is null
      join public.route r on r.id = p.route_id and r.active
      join public.service_calendar c on c.id = t.service_calendar_id and c.end_date >= n.today
  )
  select u.operator_id, u.route_id, u.calendar_id, u.end_date,
         not exists (select 1 from used l where l.route_id = u.route_id and l.end_date > u.end_date)
    from used u
   where u.is_timetable
     and u.end_date <= u.today + 30
     and not exists (
       select 1 from used l
        where l.route_id = u.route_id and l.is_timetable
          and (l.start_date > u.end_date
               or (l.end_date > u.today + 30 and (l.weekdays & u.weekdays) <> 0)))
     and not exists (
       select 1 from public.timetable_draft d
        where d.operator_id = u.operator_id and d.status = 'applied' and d.valid_from > u.today and u.end_date < d.valid_from
          and d.changes -> 'calendar_changes' @> jsonb_build_array(jsonb_build_object('calendar_id', u.calendar_id)))
$$;
comment on function private.timetable_ends(uuid) is
  'Timetables that end within 30 days with nothing after them, per route (server#521). The same rule as Office''s app/utils/timetableEnds.ts.';

-- -----------------------------------------------------------------------------
-- Queueing and sending (the engine)
-- -----------------------------------------------------------------------------

-- Whether emails about this operator's timetables may go out now.
create function private.timetable_end_mail_hours(p_timezone text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select extract(hour from now() at time zone p_timezone) between 8 and 19
$$;

-- One email per owner who was not told yet about one of the operator's
-- calendars that end soon.
create function private.queue_timetable_end_mails()
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  -- One engine at a time: the next one then sees these emails.
  perform pg_advisory_xact_lock(hashtextextended('timetable_end_mail', 0));
  insert into private.timetable_end_mail (operator_id, user_id)
  with ends as materialized (
    select distinct e.operator_id, e.calendar_id, e.end_date,
           (c.updated_at at time zone o.timezone)::date >= (now() at time zone o.timezone)::date as changed_today
      from private.timetable_ends() e
      join public.operator o on o.id = e.operator_id
      join public.service_calendar c on c.id = e.calendar_id
     where private.timetable_end_mail_hours(o.timezone)
  )
  select distinct e.operator_id, sr.user_id
    from ends e
    join public.staff_role sr on sr.operator_id = e.operator_id and sr.role = 'owner'
   where not exists (select 1 from ends x where x.operator_id = e.operator_id and x.changed_today)
     and not exists (
       select 1 from private.timetable_end_told t
        where t.calendar_id = e.calendar_id and t.user_id = sr.user_id and t.end_date = e.end_date)
     -- One that still waits will name these too, also one that is being sent
     -- and may have to wait again.
     and not exists (
       select 1 from private.timetable_end_mail m
        where m.operator_id = sr.operator_id and m.user_id = sr.user_id and m.event_at > now() - interval '3 days'
          and (m.state = 'queued' or (m.state = 'sending' and m.claimed_at > now() - interval '10 minutes')));
end;
$$;

-- Takes the next email to send and marks it as being sent; no row when there
-- is none. Only for people who are still owners, not more than 3 days after
-- it was queued, during the day, and only while a timetable still ends. What
-- it names counts as told from now on.
create function private.claim_timetable_end_mail()
returns table (
  id bigint, attempts integer, email text, operator_name jsonb,
  -- [{"route": {"ja": …}, "last_day": "2027-03-31", "whole": true}], by day
  -- and in the order of the routes.
  ends jsonb
)
language sql
volatile
security definer
set search_path = ''
as $$
  with next as (
    select m.id
      from private.timetable_end_mail m
      join public.operator o on o.id = m.operator_id
     where m.state = 'queued'
       and private.timetable_end_mail_hours(o.timezone)
       and m.event_at > now() - interval '3 days'
       and (m.not_before is null or m.not_before <= now())
       and exists (
         select 1 from public.staff_role sr join auth.users u on u.id = sr.user_id
          where sr.operator_id = m.operator_id and sr.user_id = m.user_id and sr.role = 'owner'
            and u.email <> '' and u.deleted_at is null)
       and exists (select 1 from private.timetable_ends(m.operator_id))
     order by m.event_at, m.id
     limit 1
       for update of m skip locked
  ), taken as (
    update private.timetable_end_mail m
       set state = 'sending', attempts = m.attempts + 1, claimed_at = now(), not_before = null
      from next
     where m.id = next.id
    returning m.*
  ), told as (
    insert into private.timetable_end_told as d (calendar_id, user_id, end_date)
    select distinct e.calendar_id, t.user_id, e.end_date
      from taken t cross join lateral private.timetable_ends(t.operator_id) e
     -- In the order in which apply_timetable_draft locks them.
     order by e.calendar_id
    on conflict (calendar_id, user_id) do update set end_date = excluded.end_date where d.end_date <> excluded.end_date
  )
  select t.id, t.attempts, u.email::text, o.name,
         (select jsonb_agg(jsonb_build_object('route', x.name, 'last_day', x.end_date, 'whole', x.whole) order by x.end_date, x.sort_order, x.id)
            from (select distinct r.id, r.name, r.sort_order, e.end_date, e.whole
                    from private.timetable_ends(t.operator_id) e
                    join public.route r on r.id = e.route_id) x)
    from taken t
    join public.operator o on o.id = t.operator_id
    join auth.users u on u.id = t.user_id
$$;
comment on function private.claim_timetable_end_mail() is
  'The engine takes the next email about timetables that end soon (server#521). Only a caller that got a row may send, once.';

create function private.finish_timetable_end_mail(p_id bigint, p_state text, p_retry_after interval default null)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update private.timetable_end_mail m
     set state = p_state,
         not_before = case when p_state = 'queued' then now() + p_retry_after end,
         finished_at = case when p_state <> 'queued' then now() end
   where m.id = p_id and m.state = 'sending'
$$;

create function private.purge_timetable_end_mails()
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  delete from private.timetable_end_mail where event_at < now() - interval '7 days';
  -- Two days: the last day is over everywhere.
  delete from private.timetable_end_told where end_date < current_date - 2;
$$;

revoke execute on function
  private.timetable_ends(uuid),
  private.timetable_end_mail_hours(text),
  private.queue_timetable_end_mails(),
  private.claim_timetable_end_mail(),
  private.finish_timetable_end_mail(bigint, text, interval),
  private.purge_timetable_end_mails()
from public, anon, authenticated;
grant execute on function
  private.queue_timetable_end_mails(),
  private.claim_timetable_end_mail(),
  private.finish_timetable_end_mail(bigint, text, interval),
  private.purge_timetable_end_mails()
to service_role;

-- 04:27 JST
select cron.schedule('buspilot-purge-timetable-end-mails', '27 19 * * *', 'select private.purge_timetable_end_mails()');
