-- The driver hears that Office cancelled a planned timetable trip
-- (server#513, for office#225). Decided 2026-12-25.
--
-- The notice is an ordinary notice from the office to one person
-- (20270304130000_crew_notices.sql), written with the cancellation: Crew lists
-- it, the push only says that there is one, and Office sees who has read it.
-- The planned shift stays as it is; only a person changes or deletes it.
--
-- - When: a signed-in person cancels a scheduled trip that has not started,
--   however they do it (an update or end_trip_early), and its planned end is
--   still ahead. Not when the crew that has the trip cancels it on the bus; a
--   colleague's later trip on the same bus is not theirs.
-- - Who: the crew on the shift that has the trip now, else the person planned
--   for it, else the crew of the open shift on its bus (today only), else
--   nobody. See private.cancelled_trip_crew. Never who cancelled it.
-- - Language: the operator's first one. The text is kept as written.
-- - One notice per trip and person, also when a trip is planned again and
--   cancelled once more; a new one if the office took the first one back. They do not count for the daily limit of notices,
--   which would refuse the cancellation.

alter table public.crew_notice
  add column trip_instance_id uuid,
  add constraint crew_notice_trip_instance_fkey foreign key (operator_id, trip_instance_id)
    references public.trip_instance (operator_id, id) on delete set null (trip_instance_id);
create unique index crew_notice_trip_user_uniq on public.crew_notice (operator_id, trip_instance_id, user_id)
  where trip_instance_id is not null and withdrawn_at is null;
comment on column public.crew_notice.trip_instance_id is
  'The cancelled trip this notice is about (server#513), written by the server; null for a notice somebody wrote.';

-- As before, but not for the notices written here.
drop trigger crew_notice_operator_day_limit_ins on public.crew_notice;
create trigger crew_notice_operator_day_limit_ins after insert on public.crew_notice
  referencing new table as new_rows for each statement
  when (coalesce(current_setting('buspilot.cancelled_trip_notice', true), '') <> 'on')
  execute function private.limit_rows_per_operator_day();

-- Who is to know that this trip will not run. planned: it is in this person's
-- own planned shift.
create function private.cancelled_trip_crew(p_trip_instance_id uuid, p_vehicle_id uuid, p_today boolean)
returns table (user_id uuid, planned boolean)
language sql
stable
security definer
set search_path = ''
as $$
  with plan as (
    select ps.id, ps.user_id
      from public.planned_shift_trip pst
      join public.planned_shift ps on ps.id = pst.planned_shift_id
     where pst.trip_instance_id = p_trip_instance_id
  ),
  -- The open shift that has the trip: started from its plan; or on its bus
  -- today, unless the trip is planned for somebody who has yet to come.
  on_duty as (
    select s.id
      from public.shift s
      join public.trip_instance ti on ti.id = p_trip_instance_id and ti.operator_id = s.operator_id
      left join plan on true
     where s.ended_at is null
       and (s.planned_shift_id = plan.id
            or (p_today and s.vehicle_id = p_vehicle_id
                and (plan.user_id is null
                     or exists (select 1 from public.shift_crew c where c.shift_id = s.id and c.user_id = plan.user_id and c.left_at is null)
                     or exists (select 1 from public.shift b where b.planned_shift_id = plan.id))))
     order by (s.planned_shift_id is not distinct from plan.id) desc, s.started_at desc
     limit 1
  ),
  crew as (
    select c.user_id from public.shift_crew c join on_duty on on_duty.id = c.shift_id where c.left_at is null
  )
  select crew.user_id, exists (select 1 from plan where plan.user_id = crew.user_id) from crew
  union all
  select plan.user_id, true from plan where plan.user_id is not null and not exists (select 1 from crew)
$$;

-- The text in the operator's first language. p_starts_at: local time.
-- p_planned: with the sentence about the person's planned shift; p_last: it
-- has no other trip to come.
create function private.cancelled_trip_text(p_lang text, p_starts_at timestamp, p_route jsonb, p_planned boolean, p_last boolean)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when p_lang = 'ja' then
           to_char(p_starts_at, 'FMMM"月"FMDD"日（"')
             || (array['日', '月', '火', '水', '木', '金', '土'])[extract(dow from p_starts_at)::integer + 1]
             || to_char(p_starts_at, '"）"FMHH24:MI"発"')
             || coalesce('「' || r.name || '」', 'の便') || 'は運休になりました。この便の運行はありません。'
             || case when p_planned then '乗務の予定はそのままです。' else '' end
             || case when p_planned and p_last
                     then 'この乗務で予定している便は、今のところほかにありません。乗務の予定が変わるときは、あらためてお知らせします。' else '' end
         else
           'The ' || to_char(p_starts_at, 'FMHH24:MI') || ' trip' || coalesce(' "' || r.name || '"', '')
             || to_char(p_starts_at, '" on "FMDay", "FMDD FMMonth') || ' is cancelled. This trip won''t run.'
             || case when p_planned then ' Your planned shift stays as it is.' else '' end
             || case when p_planned and p_last
                     then ' There are no other trips planned for this shift right now. If your shift changes, we will let you know.' else '' end
         end
    from (select left(coalesce(nullif(p_route ->> p_lang, ''), nullif(p_route ->> 'ja', ''), nullif(p_route ->> 'en', ''),
                               (select e.value from jsonb_each_text(p_route) e where e.value <> '' order by e.key limit 1)), 200) as name) r
$$;

create function private.tell_crew_trip_cancelled()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_lang text;
  v_starts_at timestamp;
  v_ends_at timestamptz;
  v_today boolean;
  v_vehicle_id uuid;
  v_route jsonb;
  v_last boolean;
begin
  if v_uid is null then
    return null;
  end if;
  select case when o.languages[1] = 'ja' then 'ja' else 'en' end,
         new.service_date::timestamp + make_interval(secs => t.start_time),
         (new.service_date::timestamp + make_interval(secs => t.start_time + coalesce(
            (select max(ps.arrival_offset) from public.pattern_stop ps where ps.pattern_id = t.pattern_id), 0))) at time zone o.timezone,
         -- Also yesterday's service day running past midnight.
         new.service_date <= (now() at time zone o.timezone)::date,
         coalesce(new.vehicle_id, t.vehicle_id), r.name
    into v_lang, v_starts_at, v_ends_at, v_today, v_vehicle_id, v_route
    from public.trip t
    join public.operator o on o.id = t.operator_id
    left join public.route r on r.id = new.route_id
   where t.id = new.trip_id;
  if not found or v_ends_at <= now() then
    return null;
  end if;
  -- Cancelled on the bus: the crew knows.
  if exists (select 1 from private.cancelled_trip_crew(new.id, v_vehicle_id, v_today) c
               join public.shift_crew sc on sc.user_id = c.user_id and sc.left_at is null
               join public.shift s on s.id = sc.shift_id and s.ended_at is null and s.vehicle_id = v_vehicle_id
              where c.user_id = v_uid and v_today) then
    return null;
  end if;

  v_last := not exists (
      select 1 from public.planned_shift_trip a
        join public.planned_shift_trip b on b.planned_shift_id = a.planned_shift_id
        join public.trip_instance ti on ti.id = b.trip_instance_id
       where a.trip_instance_id = new.id and ti.id <> new.id and ti.status in ('planned', 'active'))
    -- Trips the shift gets once the day's trips are made.
    and not exists (
      select 1 from public.planned_shift_trip a
        join public.planned_shift_timetable_trip tt on tt.planned_shift_id = a.planned_shift_id
        join public.planned_shift ps on ps.id = a.planned_shift_id
       where a.trip_instance_id = new.id
         and not exists (select 1 from public.trip_instance ti where ti.trip_id = tt.trip_id and ti.service_date = ps.service_date));

  perform set_config('buspilot.cancelled_trip_notice', 'on', true);
  insert into public.crew_notice (operator_id, user_id, body, created_by, trip_instance_id)
  select new.operator_id, x.user_id, private.cancelled_trip_text(v_lang, v_starts_at, v_route, x.planned, v_last),
         -- Support and drivers do not write in the office's name.
         case when private.staff_has_role(new.operator_id, '{owner,editor}') then v_uid end,
         new.id
    from (select c.user_id, c.planned
            from private.cancelled_trip_crew(new.id, v_vehicle_id, v_today) c
            join public.staff_role sr on sr.operator_id = new.operator_id and sr.user_id = c.user_id
           where c.user_id <> v_uid and sr.role in ('owner', 'editor', 'driver')
           order by c.user_id
           -- The lock the foreign key takes, but never waiting: someone being
           -- removed from the staff right now needs no notice.
             for key share of sr skip locked) x
  on conflict (operator_id, trip_instance_id, user_id) where trip_instance_id is not null and withdrawn_at is null do nothing;
  perform set_config('buspilot.cancelled_trip_notice', '', true);
  return null;
end;
$$;

revoke execute on function
  private.cancelled_trip_crew(uuid, uuid, boolean),
  private.cancelled_trip_text(text, timestamp, jsonb, boolean, boolean),
  private.tell_crew_trip_cancelled()
from public, anon, authenticated;

create trigger tell_crew_trip_cancelled
  after update of status on public.trip_instance
  for each row
  when (new.kind = 'scheduled' and old.status = 'planned' and new.status = 'cancelled')
  execute function private.tell_crew_trip_cancelled();
