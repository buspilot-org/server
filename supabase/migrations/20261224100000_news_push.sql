-- News posts as push notifications (server#136).
--
-- Office stores "send notification" as post.send_push; until now nothing read
-- it. The engine now pushes such a post once, when it becomes visible, to
-- the rider devices that see it in the app's news list and have a push
-- target. The database picks the recipients and records the claims; the
-- engine sends (it polls, as for follow notices). The database makes no
-- outbound calls: plain Postgres, no hosted-only features.
--
-- - post_push: one row per post the engine took. A post is pushed once,
--   ever: editing it later (text, times, audience, the switch) sends nothing
--   again, and devices that can see it only later get no push for it.
-- - post_delivery: one row per post and device. 'queued' when the post is
--   taken, 'pending' right before the send, then the outcome. Each row is
--   sent once, also with several engines and across restarts; a retry
--   after a network error can repeat it (FCM may have taken the first
--   attempt). A send that may work later (network, FCM unavailable) is
--   queued again with a wait (not_before); queued rows a stopped engine
--   left are sent by the next one, while the post is still due. Queued rows
--   whose post is no longer due are marked 'expired'.
-- - Retention: post_delivery 30 days, in private.purge_expired_data (as
--   alert_delivery); post_push stays with its post.
-- - Posts already published when this migration runs are marked as taken:
--   no pushes for old news when the feature ships. Posts scheduled for later
--   are pushed when they go live.

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------

create table public.post_push (
  post_id uuid primary key references public.post (id) on delete cascade,
  claimed_at timestamptz not null default now(),
  -- Devices queued; null for posts marked when the feature shipped (not pushed).
  recipients integer
);

comment on table public.post_push is
  'Posts with send_push that the engine took for pushing (server#136): one row per post, so a post is pushed once. Written by the engine only.';

create table public.post_delivery (
  post_id uuid not null references public.post (id) on delete cascade,
  device_id uuid not null references public.device (id) on delete cascade,
  -- queued, pending (being sent), sent, expired, invalid_token, failed: <code>
  result text not null default 'queued',
  created_at timestamptz not null default now(),
  attempted_at timestamptz,
  -- Queued again after a send that may work later: not before this time.
  not_before timestamptz,
  sent_at timestamptz,
  primary key (post_id, device_id)
);

comment on table public.post_delivery is
  'One push of a post to one device (server#136): queued, pending, then the outcome. Written by the engine only; kept 30 days.';

create index post_delivery_queued_idx on public.post_delivery (post_id) where result = 'queued';
create index post_delivery_device_id_idx on public.post_delivery (device_id);
create index post_delivery_created_at_idx on public.post_delivery (created_at);
create index post_send_push_published_idx on public.post (published_at) where send_push;

alter table public.post_push enable row level security;
alter table public.post_delivery enable row level security;

-- Staff may see whether and to how many phones a post was pushed (Office).
create policy "staff read post pushes" on public.post_push
  for select to authenticated
  using (exists (select 1 from public.post p where p.id = post_push.post_id and private.is_staff(p.operator_id)));

-- No push for news published before the feature shipped.
insert into public.post_push (post_id)
select p.id from public.post p where p.published_at is not null and p.published_at <= now();

-- -----------------------------------------------------------------------------
-- Who gets a post
-- -----------------------------------------------------------------------------

-- The rider app's routes besides memberships (public.my_routes, latest in
-- 20261213100000_archive_pattern.sql), for a device: public routes added
-- from a link, and routes of its follows. Keep in step with my_routes.
create function private.device_has_route(p_device_id uuid, p_route_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
           select 1 from public.public_route_member pm
            where pm.device_id = p_device_id and pm.route_id = p_route_id)
      or exists (
           select 1
             from public.subscription_route sr
             join public.subscription s on s.id = sr.subscription_id
            where s.device_id = p_device_id and sr.route_id = p_route_id)
      or exists (
           select 1
             from public.subscription s
             join public.trip t on t.id = s.trip_id
             join public.trip_pattern p on p.id = t.pattern_id
            where s.device_id = p_device_id and p.route_id = p_route_id)
      or exists (
           select 1
             from public.subscription s
             join public.pattern_stop ps on ps.stop_id = s.stop_id
             join public.trip_pattern p on p.id = ps.pattern_id
            where s.device_id = p_device_id
              and s.scope = 'stop'
              and p.route_id = p_route_id
              and p.archived_at is null)
      or exists (
           select 1
             from public.subscription s
             join public.trip_instance ti on ti.id = s.trip_instance_id
            where s.device_id = p_device_id and ti.route_id = p_route_id)
$$;

-- The rider app lists this post for this device now: the policy "published
-- posts" (20261126100400_rider_app.sql) evaluated for the device, and the
-- app's news query (posts of operators it is a member of, and of its own
-- routes). Keep in step with both.
create function private.device_lists_post(p_device_id uuid, p_post_id uuid)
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

comment on function private.device_lists_post(uuid, uuid) is
  'Whether the rider app lists the post for the device now (RLS policy "published posts" for that device, and the app''s news query). For news pushes (server#136).';

-- Takes the posts due for a push and queues one delivery per device that
-- lists the post and has a push target. Due: send_push, published within
-- p_max_age, not expired, not taken before. Returns the posts taken now
-- with their number of recipients. Safe to run from several engines at
-- once: a post is taken by one of them only.
create function private.claim_post_pushes(p_max_age interval default interval '6 hours')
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
    select p.id, p.operator_id, p.route_id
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
       and private.device_lists_post(d.id, v.id);
    get diagnostics v_n = row_count;
    update public.post_push pp set recipients = v_n where pp.post_id = v.id;
    post_id := v.id;
    recipients := v_n;
    return next;
  end loop;
end;
$$;

comment on function private.claim_post_pushes(interval) is
  'Marks queued deliveries that are no longer due as expired. Takes the posts with send_push that are due for a push (published within p_max_age, not expired, not taken yet) and queues one delivery per device that lists the post and has a push target (server#136).';

-- Queued deliveries to send now: the post is still due (send_push, published
-- within p_max_age, not expired), the device still lists it and has a push
-- target. With the post's text and the device's language.
create function private.post_deliveries_due(p_limit integer default 500, p_max_age interval default interval '6 hours')
returns table (
  post_id uuid, device_id uuid, operator_id uuid, route_id uuid, category text,
  title jsonb, body jsonb, published_at timestamptz, expires_at timestamptz,
  push_token text, language text
)
language sql
stable
security definer
set search_path = ''
as $$
  select pd.post_id, pd.device_id, p.operator_id, p.route_id, p.category::text,
         p.title, p.body, p.published_at, p.expires_at, d.push_token, d.language
    from public.post_delivery pd
    join public.post p on p.id = pd.post_id
    join public.device d on d.id = pd.device_id
   where pd.result = 'queued'
     and (pd.not_before is null or pd.not_before <= now())
     and p.send_push
     and p.published_at > now() - p_max_age
     and d.push_token is not null and d.push_token <> ''
     and private.device_lists_post(pd.device_id, pd.post_id)
   order by p.published_at, pd.post_id, pd.device_id
   limit p_limit
$$;

comment on function private.post_deliveries_due(integer, interval) is
  'Queued news pushes to send now (server#136): post still due, device still lists it and has a push target.';

-- -----------------------------------------------------------------------------
-- Retention: deliveries 30 days, as alert_delivery, in the daily purge.
-- post_push stays with its post, so a post is never pushed twice.
-- -----------------------------------------------------------------------------

create function private.purge_post_deliveries()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  delete from public.post_delivery where created_at < now() - interval '30 days';
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke execute on function
  private.device_has_route(uuid, uuid),
  private.device_lists_post(uuid, uuid),
  private.claim_post_pushes(interval),
  private.post_deliveries_due(integer, interval),
  private.purge_post_deliveries()
from public, anon, authenticated;

grant execute on function
  private.device_has_route(uuid, uuid),
  private.device_lists_post(uuid, uuid),
  private.claim_post_pushes(interval),
  private.post_deliveries_due(integer, interval),
  private.purge_post_deliveries()
to service_role;

-- The daily purge (latest in 20261211100000_stop_follows.sql), with the
-- news deliveries added.
create or replace function private.purge_expired_data()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Before the followed-stop log purge: stops released now are freed in 30
  -- days, not today.
  perform private.purge_finished_live_trip_subscriptions();
  perform private.purge_past_once_follows();
  perform private.purge_shift_log();
  perform private.purge_post_deliveries();

  delete from public.alert_delivery where created_at < now() - interval '30 days';
  delete from public.follow_notice where created_at < now() - interval '30 days';
  delete from public.vehicle_event where received_at < now() - interval '30 days';
  delete from public.boarding_event where occurred_at < now() - interval '30 days';
  delete from private.invite_redemption_failure where attempted_at < now() - interval '1 day';
  -- Followed-stop log: freed 30 days after the device stopped following.
  delete from private.followed_stop_log where released_at < now() - interval '30 days';

  -- Inactive rider devices: delete the anonymous auth user; device,
  -- memberships, subscriptions and alert log follow by cascade.
  delete from auth.users u
   using public.device d
   where d.id = u.id
     and u.is_anonymous
     and d.last_seen_at < now() - interval '90 days';
  delete from public.device d where d.last_seen_at < now() - interval '90 days';

  -- Anonymous users that never registered a device (public routes only):
  -- delete 90 days after their last session activity (token refresh) or
  -- sign-in. Their sessions go with them.
  delete from auth.users u
   where u.is_anonymous
     and not exists (select 1 from public.device d where d.id = u.id)
     and greatest(
           u.created_at,
           u.last_sign_in_at,
           (select max(greatest(s.updated_at, s.refreshed_at at time zone 'UTC'))
              from auth.sessions s where s.user_id = u.id)
         ) < now() - interval '90 days';
end;
$$;
