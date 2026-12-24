-- The crew tells the riders of their trip that it is late, and why
-- (server#426; decided in vehicle-app#214).
--
-- A message is a post (category delay) tied to the trip instance, so the rider
-- app lists it and gets its push as for any post. Templates only: minutes and
-- a reason, in Japanese and English.
--
--   * It goes out 20 seconds after sending (published_at); taken back before,
--     it is deleted and nobody has seen it. Later withdraw_late_message()
--     ends it: it leaves the rider app, without a second push.
--   * Listed for riders who can see the trip. Pushed only to devices that
--     follow the trip at one of its stops or belong to its audiences
--     (private.device_follows_trip).
--   * A newer message ends the one before when it goes out.
--   * All end with the trip.
--   * operator.crew_rider_messages false: only the office writes to riders.

alter table public.operator add column crew_rider_messages boolean not null default true;
comment on column public.operator.crew_rider_messages is
  'The crew of a shift may tell the riders of their trip that it is late (server#426).';
grant update (crew_rider_messages) on public.operator to authenticated;

create type public.late_reason as enum ('traffic', 'weather', 'road_closed', 'many_riders', 'other');

alter table public.post
  add column trip_instance_id uuid,
  -- Written by send_late_message.
  add column late_minutes smallint,
  add column late_reason public.late_reason,
  add column withdrawn_at timestamptz,
  add constraint post_trip_instance_fkey foreign key (operator_id, trip_instance_id)
    references public.trip_instance (operator_id, id) on delete cascade,
  -- The trip decides who sees it.
  add constraint post_trip_no_audience check (trip_instance_id is null or audience_id is null),
  add constraint post_late_message check (
    (late_minutes is null) = (late_reason is null)
    and (late_minutes is null or (trip_instance_id is not null and late_minutes between 1 and 180)));

create index post_trip_instance_id_idx on public.post (trip_instance_id, published_at) where trip_instance_id is not null;

comment on column public.post.trip_instance_id is
  'For the riders of this trip only (server#426): seen by who can see the trip, pushed to who follows it; ends with the trip.';
comment on column public.post.withdrawn_at is 'When a late message was withdrawn after it went out (server#426).';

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
-- follow at one of its stops that covers the trip on its day and is not
-- muted. Scopes and schedules as the engine reads them
-- (engine/src/alerts/follows.ts).
create function private.device_follows_trip(p_device_id uuid, p_trip_instance_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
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
             else
               (s.scope = 'stop' or exists (
                 select 1 from public.subscription_route sr
                  where sr.subscription_id = s.id and sr.route_id = ti.route_id))
               and (exists (select 1 from public.pattern_stop ps
                             where ps.pattern_id = ti.pattern_id and ps.stop_id = s.stop_id)
                    or exists (select 1 from public.trip_instance_stop tis
                                where tis.trip_instance_id = ti.id and tis.stop_id = s.stop_id))
           end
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

-- p_id is made on the phone: sent again, the same message comes back.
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
  c_hold constant interval := interval '20 seconds';
  c_max_per_trip constant integer := 20;
  v_uid uuid := (select auth.uid());
  v_ti public.trip_instance;
  v_post public.post;
  v_name jsonb;
  v_title jsonb;
  v_body jsonb;
  v_goes_out timestamptz := now() + c_hold;
begin
  -- One at a time per trip.
  select * into v_ti from public.trip_instance ti where ti.id = p_trip_instance_id for no key update;
  if v_uid is null or v_ti.id is null or not private.on_crew_of_trip(v_ti.id) then
    raise exception 'not on the crew of this trip' using errcode = 'insufficient_privilege';
  end if;
  select * into v_post from public.post p where p.id = p_id;
  if found then
    if v_post.created_by is distinct from v_uid or v_post.trip_instance_id is distinct from v_ti.id then
      raise exception 'this id is taken' using errcode = 'unique_violation';
    end if;
    return jsonb_build_object('status', 'already_sent', 'id', v_post.id, 'goes_out_at', v_post.published_at,
                              'title', v_post.title, 'body', v_post.body);
  end if;
  if not (select o.crew_rider_messages from public.operator o where o.id = v_ti.operator_id) then
    return jsonb_build_object('status', 'switched_off');
  end if;
  if v_ti.status in ('completed', 'cancelled') then
    return jsonb_build_object('status', 'trip_over');
  end if;
  if p_id is null or p_reason is null or p_minutes is null or p_minutes not between 1 and 180 then
    raise exception 'minutes must be 1-180, with a reason' using errcode = 'invalid_parameter_value';
  end if;
  if (select count(*) from public.post p where p.trip_instance_id = v_ti.id) >= c_max_per_trip then
    raise exception 'limit exceeded: messages per trip (at most %)', c_max_per_trip
      using errcode = 'program_limit_exceeded', hint = 'limit:messages_per_trip:' || c_max_per_trip;
  end if;

  select coalesce(v_ti.title, (select r.name from public.route r where r.id = v_ti.route_id)) into v_name;
  select t.title, t.body into v_title, v_body from private.late_message_text(p_minutes, p_reason, v_name) t;

  -- The one before ends when this one goes out. One not out yet never goes out.
  delete from public.post p where p.trip_instance_id = v_ti.id and p.late_minutes is not null and p.published_at > now();
  update public.post p set expires_at = v_goes_out
   where p.trip_instance_id = v_ti.id and p.late_minutes is not null and p.expires_at > v_goes_out;
  insert into public.post (id, operator_id, route_id, trip_instance_id, category, title, body,
                           published_at, expires_at, send_push, created_by, late_minutes, late_reason)
  values (p_id, v_ti.operator_id, v_ti.route_id, v_ti.id, 'delay', v_title, v_body,
          v_goes_out, private.late_message_end(v_ti), true, v_uid, p_minutes, p_reason);
  return jsonb_build_object('status', 'sent', 'id', p_id, 'goes_out_at', v_goes_out, 'title', v_title, 'body', v_body);
end;
$$;

-- Normally the trip's end takes a message away; this is for a trip nobody ends.
create function private.late_message_end(p_ti public.trip_instance)
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select greatest(now(), p_ti.not_before) + interval '12 hours'
$$;

comment on function public.send_late_message(uuid, uuid, integer, public.late_reason) is
  'Crew: tells the riders of the trip their bus runs that it is about p_minutes late (server#426). Goes out 20 s later. Returns status sent | already_sent | switched_off | trip_over, with id, goes_out_at, title and body.';

create function public.withdraw_late_message(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_post public.post;
  v_ti public.trip_instance;
begin
  select * into v_post from public.post p where p.id = p_id and p.late_minutes is not null;
  if v_post.id is not null then
    -- Same order as sending: the trip, then its posts.
    select * into v_ti from public.trip_instance ti where ti.id = v_post.trip_instance_id for no key update;
    select * into v_post from public.post p where p.id = p_id for update;
  end if;
  if v_post.id is null or not (
    private.can_edit(v_post.operator_id)
    or private.on_crew_of_trip(v_post.trip_instance_id)
    or (v_post.created_by = (select auth.uid()) and private.staff_has_role(v_post.operator_id, '{owner,editor,driver}'))
  ) then
    raise exception 'message not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if v_post.published_at > now() then
    delete from public.post p where p.id = v_post.id;
    -- The one it would have replaced stays.
    update public.post p set expires_at = private.late_message_end(v_ti)
     where p.trip_instance_id = v_ti.id and p.late_minutes is not null and p.withdrawn_at is null
       and p.expires_at = v_post.published_at;
    return jsonb_build_object('status', 'not_sent');
  end if;
  update public.post p
     set withdrawn_at = now(), expires_at = greatest(now(), p.published_at + interval '1 microsecond')
   where p.id = v_post.id and p.withdrawn_at is null and p.expires_at > now();
  return jsonb_build_object('status', case when found then 'withdrawn' else 'already_over' end);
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
  delete from public.post p where p.trip_instance_id = new.id and p.published_at > now();
  update public.post p set expires_at = greatest(now(), p.published_at + interval '1 microsecond')
   where p.trip_instance_id = new.id and p.published_at <= now() and (p.expires_at is null or p.expires_at > now());
  return null;
end;
$$;

create trigger end_trip_posts
  after update of status on public.trip_instance
  for each row
  when (old.status is distinct from new.status and new.status in ('completed', 'cancelled'))
  execute function private.end_trip_posts();

-- Only late messages: other posts have nothing to do with the crew.
create function private.notify_late_message()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_crew', 'post:' || coalesce(new.operator_id, old.operator_id)::text);
  return null;
end;
$$;

create trigger notify_late_message_insert after insert on public.post
  for each row when (new.trip_instance_id is not null) execute function private.notify_late_message();
create trigger notify_late_message_update after update on public.post
  for each row when (new.trip_instance_id is not null) execute function private.notify_late_message();
create trigger notify_late_message_delete after delete on public.post
  for each row when (old.trip_instance_id is not null) execute function private.notify_late_message();

revoke execute on function
  private.on_crew_of_trip(uuid),
  private.late_message_text(integer, public.late_reason, jsonb),
  private.late_message_end(public.trip_instance),
  private.end_trip_posts(),
  private.notify_late_message()
from public, anon, authenticated;
revoke execute on function
  public.send_late_message(uuid, uuid, integer, public.late_reason),
  public.withdraw_late_message(uuid)
from public, anon;
grant execute on function
  public.send_late_message(uuid, uuid, integer, public.late_reason),
  public.withdraw_late_message(uuid)
to authenticated;
