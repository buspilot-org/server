-- The crew tells the riders of their trip that it is late, and why
-- (server#426; decided in vehicle-app#214).
--
-- Templates only: minutes and a reason, in Japanese and English.
--
--   * public.late_message holds what the crew sent. For 20 seconds nobody
--     else sees it and it can be undone. Then the engine
--     (private.publish_late_message) makes it a post (category delay) tied to the trip instance: listed and pushed as any post. The post
--     has no author: riders read posts, and must not learn who drives.
--   * withdraw_late_message() later ends it: it leaves the rider app, without
--     a second push.
--   * Everyone who can see the trip can read it. Pushed only to devices that
--     wait for the trip (private.device_follows_trip).
--   * A newer message replaces the one before when it goes out.
--   * All end with the trip.
--   * operator.crew_rider_messages false: only the office writes to riders.

alter table public.operator add column crew_rider_messages boolean not null default true;
comment on column public.operator.crew_rider_messages is
  'The crew of a shift may tell the riders of their trip that it is late (server#426).';
grant update (crew_rider_messages) on public.operator to authenticated;

create type public.late_reason as enum ('traffic', 'weather', 'road_closed', 'many_riders', 'other');

create table public.late_message (
  -- Made on the phone. The row stays when it is taken back, so that sending it
  -- again does nothing.
  id uuid primary key,
  operator_id uuid not null,
  trip_instance_id uuid not null,
  user_id uuid references auth.users (id) on delete set null,
  minutes smallint not null check (minutes between 1 and 180),
  reason public.late_reason not null,
  created_at timestamptz not null default now(),
  goes_out_at timestamptz not null,
  sent_at timestamptz,
  -- The post riders read, once it is out.
  post_id uuid,
  ended_at timestamptz,
  -- Without sent_at it never went out. not_sent: no engine ran in time, or it failed.
  ended_how text check (ended_how in ('undone', 'withdrawn', 'replaced', 'trip_over', 'not_sent')),
  check ((ended_at is null) = (ended_how is null)),
  foreign key (operator_id, trip_instance_id) references public.trip_instance (operator_id, id) on delete cascade
);

create index late_message_trip_idx on public.late_message (operator_id, trip_instance_id);
create index late_message_created_idx on public.late_message (operator_id, created_at desc);
create index late_message_user_id_idx on public.late_message (user_id) where user_id is not null;
create index late_message_waiting_idx on public.late_message (goes_out_at) where sent_at is null and ended_at is null;

comment on table public.late_message is
  'What the crew told the riders of a trip (server#426), written by send_late_message and withdraw_late_message. Read by the office, the sender and the crew of the trip, never by riders. Kept as long as the shift log.';

alter table public.post
  add column trip_instance_id uuid,
  add constraint post_trip_instance_fkey foreign key (operator_id, trip_instance_id)
    references public.trip_instance (operator_id, id) on delete cascade,
  -- The trip decides who sees it.
  add constraint post_trip_no_audience check (trip_instance_id is null or audience_id is null);

alter table public.late_message add constraint late_message_post_fkey
  foreign key (post_id) references public.post (id) on delete set null;
create unique index late_message_post_id_idx on public.late_message (post_id) where post_id is not null;

create index post_trip_instance_id_idx on public.post (trip_instance_id, published_at) where trip_instance_id is not null;

comment on column public.post.trip_instance_id is
  'About this trip only (server#426): seen by who can see the trip, pushed to who waits for it; ends with the trip.';

-- -----------------------------------------------------------------------------
-- Who sees it, who gets the push
-- -----------------------------------------------------------------------------

alter policy "published posts" on public.post
  using (
    published_at is not null
    and published_at <= now()
    and (expires_at is null or expires_at > now())
    and case
      when trip_instance_id is not null then
        private.trip_instance_access(trip_instance_id) >= 1
      when audience_id is not null then
        private.is_member(audience_id) and (route_id is null or private.route_access(route_id) >= 1)
      when route_id is not null then
        private.route_access(route_id) >= 1
      else
        private.is_operator_member(operator_id)
    end
  );

-- As in 20261224100000_news_push.sql, plus the trip. Keep in step with the
-- policy above and the rider app's news query.
create or replace function private.device_lists_post(p_device_id uuid, p_post_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with p as (
    select p.*,
           exists (
             select 1 from public.membership m
              where m.operator_id = p.operator_id and m.device_id = p_device_id and m.revoked_at is null
           ) as member
      from public.post p
     where p.id = p_post_id
  )
  select coalesce((
    select p.published_at is not null
       and p.published_at <= now()
       and (p.expires_at is null or p.expires_at > now())
       and case
         when p.trip_instance_id is not null then
           private.device_can_see_trip_instance(p_device_id, p.trip_instance_id)
           and exists (select 1 from public.trip_instance ti
                        where ti.id = p.trip_instance_id and (ti.visible_until is null or ti.visible_until > now()))
         when p.audience_id is not null then
           private.device_in_audience(p_device_id, p.audience_id)
           and (p.route_id is null or private.device_can_see_route(p_device_id, p.route_id))
         when p.route_id is not null then
           private.device_can_see_route(p_device_id, p.route_id)
         else
           p.member
       end
       and (p.member or (p.route_id is not null and private.device_has_route(p_device_id, p.route_id)))
      from p), false)
$$;

-- The device waits for this trip: a member of one of its audiences, or a
-- follow that covers the trip on its day, is not muted, and whose stop the bus
-- has not left yet. Scopes and schedules as the engine reads them
-- (engine/src/alerts/follows.ts).
create function private.device_follows_trip(p_device_id uuid, p_trip_instance_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with trip_stop as (
    select x.stop_id, coalesce(se.state not in ('departed', 'passed'), true) as ahead
      from (select ps.stop_id, ps.stop_sequence
              from public.trip_instance ti join public.pattern_stop ps on ps.pattern_id = ti.pattern_id
             where ti.id = p_trip_instance_id
            union
            select tis.stop_id, tis.stop_sequence
              from public.trip_instance_stop tis where tis.trip_instance_id = p_trip_instance_id) x
      left join public.stop_event se on se.trip_instance_id = p_trip_instance_id and se.stop_sequence = x.stop_sequence
  )
  select exists (
    select 1
      from public.trip_instance_audience tia
      join public.membership m on m.audience_id = tia.audience_id and m.revoked_at is null
     where tia.trip_instance_id = p_trip_instance_id and m.device_id = p_device_id
  ) or exists (
    select 1
      from public.trip_instance ti
      join public.subscription s on s.operator_id = ti.operator_id and s.device_id = p_device_id
     where ti.id = p_trip_instance_id
       and (s.muted_until is null or s.muted_until <= now())
       and case s.schedule
             when 'weekdays' then (s.weekdays >> (extract(isodow from ti.service_date)::integer - 1)) & 1 = 1
             when 'once' then s.on_date = ti.service_date
             else true
           end
       and case s.scope
             when 'live_trip' then s.trip_instance_id = ti.id
             when 'audience' then false
             when 'trip' then s.trip_id = ti.trip_id
             when 'stop' then true
             else exists (select 1 from public.subscription_route sr
                           where sr.subscription_id = s.id and sr.route_id = ti.route_id)
           end
       and (s.stop_id is null or exists (select 1 from trip_stop ts where ts.stop_id = s.stop_id and ts.ahead))
  )
$$;

revoke execute on function private.device_follows_trip(uuid, uuid) from public, anon, authenticated;
grant execute on function private.device_follows_trip(uuid, uuid) to service_role;

-- As in 20261224100000_news_push.sql; a trip's post is pushed only to devices
-- that follow the trip.
create or replace function private.claim_post_pushes(p_max_age interval default interval '6 hours')
returns table (post_id uuid, recipients integer)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v record;
  v_n integer;
begin
  -- Queued rows that will not be sent any more: the post is no longer due
  -- (switch off, expired, too old, deleted posts go by cascade), or the
  -- device no longer lists it or lost its push target. Marked once, so they
  -- are not looked at again every run.
  update public.post_delivery pd
     set result = 'expired'
    from public.post p, public.device d
   where pd.result = 'queued'
     and p.id = pd.post_id
     and d.id = pd.device_id
     and (not p.send_push
          or p.published_at is null
          or p.published_at <= now() - p_max_age
          or (p.expires_at is not null and p.expires_at <= now())
          or d.push_token is null or d.push_token = ''
          or not private.device_lists_post(pd.device_id, pd.post_id));

  for v in
    select p.id, p.operator_id, p.route_id, p.trip_instance_id
      from public.post p
     where p.send_push
       and p.published_at <= now()
       and p.published_at > now() - p_max_age
       and (p.expires_at is null or p.expires_at > now())
       and not exists (select 1 from public.post_push pp where pp.post_id = p.id)
     order by p.published_at
  loop
    insert into public.post_push (post_id) values (v.id) on conflict do nothing;
    if not found then
      continue;  -- another engine took it
    end if;
    -- Candidates: members of the operator, devices that added the route from
    -- a link, devices with follows of the operator; then the exact check.
    insert into public.post_delivery (post_id, device_id)
    select v.id, d.id
      from public.device d
     where d.push_token is not null and d.push_token <> ''
       and d.id in (
         select m.device_id from public.membership m where m.operator_id = v.operator_id and m.revoked_at is null
         union
         select pm.device_id from public.public_route_member pm where pm.route_id = v.route_id
         union
         select s.device_id from public.subscription s where s.operator_id = v.operator_id)
       and (v.trip_instance_id is null or private.device_follows_trip(d.id, v.trip_instance_id))
       and private.device_lists_post(d.id, v.id);
    get diagnostics v_n = row_count;
    update public.post_push pp set recipients = v_n where pp.post_id = v.id;
    post_id := v.id;
    recipients := v_n;
    return next;
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- Sending and taking back
-- -----------------------------------------------------------------------------

-- The caller is on the open shift of the bus that runs this trip, which runs
-- now or is today's (yesterday's past midnight), as in end_trip_early.
create function private.on_crew_of_trip(p_trip_instance_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.trip_instance ti
      join public.operator o on o.id = ti.operator_id
      left join public.trip t on t.id = ti.trip_id
      join public.shift s on s.operator_id = ti.operator_id
       and s.vehicle_id = coalesce(ti.vehicle_id, t.vehicle_id) and s.ended_at is null
      join public.shift_crew c on c.shift_id = s.id
     where ti.id = p_trip_instance_id
       and c.user_id = (select auth.uid()) and c.left_at is null
       and private.staff_has_role(ti.operator_id, '{owner,editor,driver}')
       and (ti.status = 'active'
            or ti.service_date between (now() at time zone o.timezone)::date - 1 and (now() at time zone o.timezone)::date)
  )
$$;

create function private.late_message_text(p_minutes integer, p_reason public.late_reason, p_name jsonb, out title jsonb, out body jsonb)
language sql
immutable
set search_path = ''
as $$
  select
    jsonb_build_object(
      'ja', coalesce(n.ja || '：', '') || '約' || p_minutes || '分遅れ',
      'en', coalesce(n.en || ': ', '') || 'about ' || p_minutes || case when p_minutes = 1 then ' minute late' else ' minutes late' end),
    jsonb_build_object(
      'ja', case p_reason
              when 'traffic' then '道路の混雑のため、'
              when 'weather' then '天候のため、'
              when 'road_closed' then '通行止めのため、'
              when 'many_riders' then 'ご乗車のお客様が多いため、'
              else '' end
            || 'バスは約' || p_minutes || '分遅れています。ご迷惑をおかけします。',
      'en', case p_reason
              when 'traffic' then 'Because of heavy traffic, the bus'
              when 'weather' then 'Because of the weather, the bus'
              when 'road_closed' then 'Because of a closed road, the bus'
              when 'many_riders' then 'Because many people are getting on, the bus'
              else 'The bus' end
            || ' is about ' || p_minutes || case when p_minutes = 1 then ' minute' else ' minutes' end || ' late. We are sorry for the wait.')
    -- The route's or trip's name, in the language or any other it has.
    from (select left(coalesce(nullif(p_name ->> 'ja', ''), nullif(p_name ->> 'en', '')), 120) as ja,
                 left(coalesce(nullif(p_name ->> 'en', ''), nullif(p_name ->> 'ja', '')), 120) as en) n
$$;

create policy "office, sender and crew read late messages" on public.late_message
  for select to authenticated
  using (
    private.staff_has_role(operator_id, '{owner,editor}')
    or (private.staff_has_role(operator_id, '{driver}')
        and (user_id = (select auth.uid()) or private.on_crew_of_trip(trip_instance_id)))
  );
alter table public.late_message enable row level security;
revoke all on public.late_message from anon, authenticated;
grant select on public.late_message to authenticated;

create trigger notify_crew_change_insert after insert on public.late_message
  referencing new table as changed_rows for each statement execute function private.notify_crew_change();
create trigger notify_crew_change_update after update on public.late_message
  referencing new table as changed_rows for each statement execute function private.notify_crew_change();

-- The route's or trip's name, for the title.
create function private.late_message_name(p_ti public.trip_instance)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(p_ti.title, (select r.name from public.route r where r.id = p_ti.route_id))
$$;

-- Everything below locks the trip first, then its messages, so what it reads
-- after the lock is what holds.

-- p_id is made on the phone: sent again, nothing new is sent, also after it
-- was taken back.
create function public.send_late_message(
  p_id uuid,
  p_trip_instance_id uuid,
  p_minutes integer,
  p_reason public.late_reason
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_max_per_trip constant integer := 20;
  v_uid uuid := (select auth.uid());
  v_ti public.trip_instance;
  v_m public.late_message;
  v_status text := 'sent';
  v_text record;
begin
  select * into v_ti from public.trip_instance ti where ti.id = p_trip_instance_id for no key update;
  if v_uid is null or v_ti.id is null or not private.on_crew_of_trip(v_ti.id) then
    raise exception 'not on the crew of this trip' using errcode = 'insufficient_privilege';
  end if;
  select * into v_m from public.late_message m where m.id = p_id;
  if found then
    if v_m.user_id is distinct from v_uid or v_m.trip_instance_id is distinct from v_ti.id then
      raise exception 'this id is taken' using errcode = 'unique_violation';
    end if;
    v_status := case when v_m.ended_how in ('undone', 'withdrawn') then 'taken_back'
                     when v_m.ended_at is not null and v_m.sent_at is null then 'not_sent'
                     else 'already_sent' end;
  else
    if not (select o.crew_rider_messages from public.operator o where o.id = v_ti.operator_id) then
      return jsonb_build_object('status', 'switched_off');
    end if;
    if v_ti.status in ('completed', 'cancelled') then
      return jsonb_build_object('status', 'trip_over');
    end if;
    if p_id is null or p_reason is null or p_minutes is null or p_minutes not between 1 and 180 then
      raise exception 'minutes must be 1-180, with a reason' using errcode = 'invalid_parameter_value';
    end if;
    -- Also the ones taken back.
    if (select count(*) from public.late_message m where m.trip_instance_id = v_ti.id) >= c_max_per_trip then
      raise exception 'limit exceeded: messages per trip (at most %)', c_max_per_trip
        using errcode = 'program_limit_exceeded', hint = 'limit:messages_per_trip:' || c_max_per_trip;
    end if;
    -- One that waits never goes out; one that is out stays until this one is.
    update public.late_message m set ended_at = now(), ended_how = 'replaced'
     where m.trip_instance_id = v_ti.id and m.sent_at is null and m.ended_at is null;
    insert into public.late_message (id, operator_id, trip_instance_id, user_id, minutes, reason, goes_out_at)
    values (p_id, v_ti.operator_id, v_ti.id, v_uid, p_minutes, p_reason, clock_timestamp() + interval '20 seconds')
    returning * into v_m;
  end if;
  select t.title, t.body into v_text from private.late_message_text(v_m.minutes, v_m.reason, private.late_message_name(v_ti)) t;
  return jsonb_build_object('status', v_status, 'id', v_m.id, 'goes_out_at', v_m.goes_out_at, 'title', v_text.title, 'body', v_text.body);
end;
$$;

comment on function public.send_late_message(uuid, uuid, integer, public.late_reason) is
  'Crew: tells the riders of the trip their bus runs that it is about p_minutes late (server#426). Goes out 20 s later. Returns status sent | already_sent | taken_back | not_sent | switched_off | trip_over, with id, goes_out_at, title and body.';

-- Run by the engine when the 20 seconds of a message are over, and every 30 s,
-- until it returns null. One message per call: locks (trip, then the operator's
-- change counter) are held for one trip only, and a message that fails never
-- keeps others from going out.
create function private.publish_late_message()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_trip uuid;
  v_ti public.trip_instance;
  v_m public.late_message;
  v_text record;
  v_post uuid := gen_random_uuid();
begin
  select m.id, m.trip_instance_id into v_id, v_trip from public.late_message m
   where m.sent_at is null and m.ended_at is null and m.goes_out_at <= clock_timestamp()
   order by m.goes_out_at, m.id limit 1;
  if v_id is null then
    return null;
  end if;
  select * into v_ti from public.trip_instance ti where ti.id = v_trip for no key update;
  -- Undone, replaced, or sent by another engine meanwhile?
  select * into v_m from public.late_message m where m.id = v_id and m.sent_at is null and m.ended_at is null;
  if not found then
    return 'skipped';
  end if;
  -- No engine ran: how late the bus was then helps nobody now.
  if v_m.goes_out_at < clock_timestamp() - interval '10 minutes' then
    update public.late_message m set ended_at = now(), ended_how = 'not_sent' where m.id = v_id;
    return 'not_sent';
  end if;
  begin
    perform private.end_late_messages(v_ti.id, 'replaced');
    select t.title, t.body into v_text from private.late_message_text(v_m.minutes, v_m.reason, private.late_message_name(v_ti)) t;
    -- Without created_by: riders read posts.
    insert into public.post (id, operator_id, route_id, trip_instance_id, category, title, body, published_at, expires_at, send_push)
    values (v_post, v_m.operator_id, v_ti.route_id, v_ti.id, 'delay', v_text.title, v_text.body, now(),
            -- Normally the trip's end takes it away; this is for a trip nobody ends.
            greatest(now(), v_ti.not_before) + interval '12 hours', true);
    update public.late_message m set sent_at = now(), post_id = v_post where m.id = v_id;
  exception
    -- Tried again as a whole by the next call.
    when deadlock_detected or serialization_failure or lock_not_available or query_canceled then
      raise;
    when others then
      raise warning 'late message % not sent: %', v_id, sqlerrm;
      update public.late_message m set ended_at = now(), ended_how = 'not_sent' where m.id = v_id;
      return 'not_sent';
  end;
  return 'sent';
end;
$$;

comment on function private.publish_late_message() is
  'Makes one late message whose 20 seconds are over a post (server#426), and ends the one it replaces. Returns sent | not_sent | skipped, or null when none is due. Run by the engine.';

-- Ends the messages of a trip that riders see now.
create function private.end_late_messages(p_trip_instance_id uuid, p_how text)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  with ended as (
    update public.late_message m set ended_at = now(), ended_how = p_how
     where m.trip_instance_id = p_trip_instance_id and m.sent_at is not null and m.ended_at is null
    returning m.post_id
  )
  update public.post p set expires_at = greatest(now(), p.published_at + interval '1 microsecond')
    from ended e where p.id = e.post_id
$$;

create function public.withdraw_late_message(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_m public.late_message;
begin
  perform 1 from public.trip_instance ti
    join public.late_message m on m.trip_instance_id = ti.id where m.id = p_id for no key update of ti;
  select * into v_m from public.late_message m where m.id = p_id;
  if v_m.id is null or not (
    private.can_edit(v_m.operator_id)
    or private.on_crew_of_trip(v_m.trip_instance_id)
    or (v_m.user_id = (select auth.uid()) and private.staff_has_role(v_m.operator_id, '{owner,editor,driver}'))
  ) then
    raise exception 'message not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if v_m.ended_at is null and v_m.sent_at is null then
    update public.late_message m set ended_at = now(), ended_how = 'undone' where m.id = v_m.id;
    return jsonb_build_object('status', 'not_sent');
  end if;
  if v_m.ended_at is null then
    perform private.end_late_messages(v_m.trip_instance_id, 'withdrawn');
    return jsonb_build_object('status', 'withdrawn');
  end if;
  -- Asked again (the answer was lost): the same answer.
  return jsonb_build_object('status', case v_m.ended_how when 'undone' then 'not_sent' when 'withdrawn' then 'withdrawn' else 'already_over' end);
end;
$$;

comment on function public.withdraw_late_message(uuid) is
  'Takes a late message back (server#426): not_sent (nobody saw it), withdrawn (gone from the rider app, no second push) or already_over. Its sender, the trip''s crew, owners and editors.';

-- The trip is over: so are its messages.
create function private.end_trip_posts()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.late_message m set ended_at = now(), ended_how = 'trip_over'
   where m.trip_instance_id = new.id and m.ended_at is null;
  update public.post p set expires_at = greatest(now(), p.published_at + interval '1 microsecond')
   where p.trip_instance_id = new.id and (p.expires_at is null or p.expires_at > now());
  return null;
end;
$$;

create trigger end_trip_posts
  after update of status on public.trip_instance
  for each row
  when (old.status is distinct from new.status and new.status in ('completed', 'cancelled'))
  execute function private.end_trip_posts();

-- As in 20270304130000_crew_notices.sql, plus late messages and their posts.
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
  delete from private.crew_push_token t where not private.crew_push_valid(t.session_id, t.user_id, t.operator_id);
end;
$$;

revoke execute on function
  private.on_crew_of_trip(uuid),
  private.late_message_text(integer, public.late_reason, jsonb),
  private.late_message_name(public.trip_instance),
  private.publish_late_message(),
  private.end_late_messages(uuid, text),
  private.end_trip_posts()
from public, anon, authenticated;
grant execute on function private.publish_late_message() to service_role;
-- For the policy above; says only whether the caller is on the crew.
grant execute on function private.on_crew_of_trip(uuid) to authenticated;
revoke execute on function
  public.send_late_message(uuid, uuid, integer, public.late_reason),
  public.withdraw_late_message(uuid)
from public, anon;
grant execute on function
  public.send_late_message(uuid, uuid, integer, public.late_reason),
  public.withdraw_late_message(uuid)
to authenticated;
