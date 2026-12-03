-- Follow every live trip of an audience at a stop (server#122).
--
-- A club's parents follow the bus of their child's team, game day after
-- game day. Each game day is a new live trip (or two: outbound and return),
-- so a follow of one live trip (scope live_trip) ends with it, and parents
-- would have to follow again every week. A follow with scope audience is
-- anchored on an audience the device is a member of and a stop: it applies
-- to every live trip that audience sees (trip_instance_audience) with a
-- planned stop at that stop, today and on later days. Schedules work as for
-- other follows (every day, weekdays, once); alerts are per trip instance and
-- pass as before (alert_delivery), so an outbound and a return that both
-- stop there alert once each.
--
-- Only the trip's own audiences count, not the audiences of its route: a
-- live trip with a route is followed through the route already (scope stop
-- or routes).
--
-- Who may follow: an active member of the audience, at a stop of the same
-- operator that one of the audience's live trips has planned (at any time),
-- also between trips (a parent who joins after the last game can follow
-- before the next one is saved). Members see the planned stops of their
-- audience's trips anyway.
--
-- Seeing the stop between trips: stop_access counts live trips only while
-- they are current, so a stop used only by the club's trips would disappear
-- from the rider's follows between game days. A stop the device follows with
-- scope audience, while it is a member and while a trip of the audience that
-- riders may still see (not past visible_until) plans it, is seen with
-- arrival times (level 1). When staff remove the stop from all such trips
-- (e.g. a family's home pick-up after the family left), members lose it
-- again; the follow stays without a name and matches if a trip plans the stop
-- again. follows_stop (the stop's location for
-- arrival-time riders) follows from that, for the device's first two logged
-- followed stops as for any follow. The engine's live API mirrors both
-- (engine/src/live/access.ts).
--
-- Ending: the follow ends with a notice (no_access) when the membership is
-- revoked or deleted by staff (none when the rider leaves themself), and
-- when the audience is deleted; stop_removed when the stop is deleted, as
-- for any follow. The notice carries the audience and its name.
--
-- Office must reuse the stop of a recurring place (the club ground) for
-- each trip; a new stop each week would not match (office#66).

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------

alter table public.subscription
  add column audience_id uuid,
  add constraint subscription_audience_scope check ((scope = 'audience') = (audience_id is not null)),
  -- Safety net only: deleting an audience ends its follows with a notice
  -- first (end_follows_of_deleted below).
  add constraint subscription_audience_fkey foreign key (operator_id, audience_id)
    references public.audience (operator_id, id) on delete cascade;

create index subscription_audience_idx on public.subscription (audience_id) where audience_id is not null;

comment on table public.subscription is
  'A rider device follows a stop (server#73): scope stop, routes (subscription_route), trip, live_trip, or audience (server#122); schedule; trigger. Staff cannot read it.';
comment on column public.subscription.audience_id is
  'Scope audience (server#122): every live trip of this audience (trip_instance_audience) with a planned stop at stop_id.';

alter table public.follow_notice
  add column audience_id uuid,
  -- The audience's name when the notice was written (null if unknown).
  add column audience_name jsonb check (audience_name is null or private.is_i18n_text(audience_name));

-- -----------------------------------------------------------------------------
-- Writing a follow
-- -----------------------------------------------------------------------------

-- As in 20261211100000_stop_follows.sql, plus: the audience of a follow does
-- not change either.
create or replace function private.subscription_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and (
       new.device_id <> old.device_id or new.operator_id <> old.operator_id or new.scope <> old.scope
       or new.trip_id is distinct from old.trip_id or new.trip_instance_id is distinct from old.trip_instance_id
       or new.audience_id is distinct from old.audience_id
       or (new.trip_instance_id is null and new.stop_id <> old.stop_id)) then
    raise exception 'what a follow targets cannot change; make a new follow' using errcode = 'check_violation';
  end if;
  -- The rider app's live-trip insert (trip_instance_id, stop_sequence) works
  -- unchanged: scope and stop are filled in.
  if tg_op = 'INSERT' and new.trip_instance_id is not null and new.scope = 'stop' then
    new.scope := 'live_trip';
  end if;
  if new.trip_instance_id is not null and (tg_op = 'INSERT' or new.stop_sequence <> old.stop_sequence) then
    select tis.stop_id into new.stop_id
      from public.trip_instance_stop tis
     where tis.trip_instance_id = new.trip_instance_id and tis.stop_sequence = new.stop_sequence;
  end if;
  return new;
end;
$$;

-- One of the audience's live trips has planned the stop (at any time), and
-- riders may still see that trip (not past visible_until).
create function private.audience_uses_stop(p_audience_id uuid, p_operator_id uuid, p_stop_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.trip_instance_stop tis
      join public.trip_instance_audience tia on tia.trip_instance_id = tis.trip_instance_id and tia.audience_id = p_audience_id
      join public.trip_instance ti on ti.id = tis.trip_instance_id
     where tis.operator_id = p_operator_id and tis.stop_id = p_stop_id
       and (ti.visible_until is null or ti.visible_until > now()))
$$;

-- The device is an active member of the audience.
create function private.device_in_audience(p_device_id uuid, p_audience_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.membership m
     where m.audience_id = p_audience_id and m.device_id = p_device_id and m.revoked_at is null)
$$;

-- Scope audience: the stop's operator, if the current user may follow the
-- audience's trips there (a member, and the audience's live trips have
-- planned the stop); null otherwise. follow_stop runs as the rider, who may
-- not see the stop between trips.
create function private.audience_follow_operator(p_audience_id uuid, p_stop_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select st.operator_id
    from public.stop st
    join public.audience a on a.id = p_audience_id and a.operator_id = st.operator_id
   where st.id = p_stop_id
     and private.device_in_audience((select auth.uid()), p_audience_id)
     and private.audience_uses_stop(p_audience_id, st.operator_id, p_stop_id)
$$;

-- As in 20261211100000_stop_follows.sql, plus scope audience: an active
-- member, at a stop of the operator that the audience's live trips have
-- planned (also between trips).
drop policy "own subscriptions" on public.subscription;
drop function private.can_follow(uuid, public.follow_scope, uuid, uuid, uuid);

create function private.can_follow(
  p_operator_id uuid, p_scope public.follow_scope, p_stop_id uuid, p_trip_id uuid, p_trip_instance_id uuid,
  p_audience_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case p_scope
    when 'stop' then exists (select 1 from public.stop st where st.id = p_stop_id and st.operator_id = p_operator_id)
      and private.stop_access(p_stop_id) >= 1
    when 'routes' then exists (select 1 from public.stop st where st.id = p_stop_id and st.operator_id = p_operator_id)
      and private.stop_access(p_stop_id) >= 1
    when 'trip' then exists (
      select 1
        from public.trip t
        join public.pattern_stop ps on ps.pattern_id = t.pattern_id and ps.stop_id = p_stop_id
       where t.id = p_trip_id and t.operator_id = p_operator_id
         and private.pattern_access(t.pattern_id) >= 1)
    when 'live_trip' then private.trip_instance_access(p_trip_instance_id) >= 1
    when 'audience' then private.audience_follow_operator(p_audience_id, p_stop_id) = p_operator_id
    else false
  end
$$;

create policy "own subscriptions" on public.subscription
  for all to authenticated
  using (device_id = (select auth.uid()))
  with check (
    device_id = (select auth.uid())
    and private.can_follow(operator_id, scope, stop_id, trip_id, trip_instance_id, audience_id)
  );

-- Follow a stop in one call (20261211100000_stop_follows.sql), now also with
-- scope audience (p_audience_id). The old signature is dropped (PostgREST
-- calls by name, so existing calls keep working).
drop function public.follow_stop(uuid, public.follow_scope, uuid[], uuid, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean);

create function public.follow_stop(
  p_stop_id uuid,
  p_scope public.follow_scope default 'stop',
  p_route_ids uuid[] default null,
  p_trip_id uuid default null,
  p_schedule public.follow_schedule default 'service_days',
  p_weekdays smallint default null,
  p_on_date date default null,
  p_trigger public.alert_trigger default 'minutes',
  p_trigger_value integer default 5,
  p_notify_passed boolean default false,
  p_audience_id uuid default null
)
returns public.subscription
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_operator_id uuid;
  v_sub public.subscription;
begin
  if p_scope = 'live_trip' then
    raise exception 'follow a live trip by inserting into subscription (trip_instance_id, stop_sequence)'
      using errcode = 'invalid_parameter_value';
  end if;
  if (p_scope = 'routes') <> (coalesce(cardinality(p_route_ids), 0) > 0) then
    raise exception 'route ids go with scope routes, and only with it' using errcode = 'invalid_parameter_value';
  end if;
  if (p_scope = 'audience') <> (p_audience_id is not null) then
    raise exception 'an audience id goes with scope audience, and only with it' using errcode = 'invalid_parameter_value';
  end if;
  if p_scope = 'audience' then
    v_operator_id := private.audience_follow_operator(p_audience_id, p_stop_id);
    if v_operator_id is null then
      raise exception 'not a member of the audience, or its trips do not stop there' using errcode = 'insufficient_privilege';
    end if;
  else
    select st.operator_id into v_operator_id from public.stop st where st.id = p_stop_id;
    if v_operator_id is null then
      raise exception 'stop not found' using errcode = 'no_data_found';
    end if;
  end if;

  insert into public.subscription (
    operator_id, device_id, scope, stop_id, trip_id, audience_id, schedule, weekdays, on_date, trigger, trigger_value,
    notify_passed
  ) values (
    v_operator_id, (select auth.uid()), p_scope, p_stop_id, p_trip_id, p_audience_id, p_schedule, p_weekdays, p_on_date,
    p_trigger, p_trigger_value, p_notify_passed
  )
  returning * into v_sub;

  if p_scope = 'routes' then
    insert into public.subscription_route (operator_id, subscription_id, route_id)
    select v_operator_id, v_sub.id, r from unnest(p_route_ids) as r group by r;
  end if;
  return v_sub;
end;
$$;

comment on function public.follow_stop(uuid, public.follow_scope, uuid[], uuid, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean, uuid) is
  'Follow a stop (server#73): scope stop, routes (p_route_ids), trip (p_trip_id) or audience (p_audience_id, server#122), schedule and trigger. Returns the subscription.';

revoke execute on function public.follow_stop(uuid, public.follow_scope, uuid[], uuid, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean, uuid)
  from public, anon;
grant execute on function public.follow_stop(uuid, public.follow_scope, uuid[], uuid, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean, uuid)
  to authenticated;

-- -----------------------------------------------------------------------------
-- Seeing the followed stop between trips
-- -----------------------------------------------------------------------------

-- As in 20261219100000_calendar_access_speed.sql, plus: a stop the current
-- user follows with scope audience, while a member and while a trip of the
-- audience plans it (audience_uses_stop), at arrival-time level (1). Looked
-- up only through the user's own follows (nothing for visitors).
create or replace function private.stop_access(p_stop_id uuid)
returns smallint
language sql
stable
security definer
set search_path = ''
as $$
  with st as (
    select s.id, s.operator_id
      from public.stop s
     where s.id = p_stop_id
  ),
  routes as materialized (
    select distinct p.route_id
      from st
      join public.pattern_stop ps on ps.operator_id = st.operator_id and ps.stop_id = st.id
      join public.trip_pattern p on p.operator_id = ps.operator_id and p.id = ps.pattern_id
     where p.archived_at is null
  )
  select case
    when private.is_staff(st.operator_id) then 3
    else greatest(
      coalesce((select max(private.route_access(r.route_id)) from routes r), 0),
      -- Only live trips that are running, planned (from yesterday on) or
      -- ended within a day, so old tours do not slow down every stop read.
      -- Afterwards a rider may still see an old trip's planned stops but no
      -- longer the stop names and locations.
      coalesce((
        select max(private.trip_instance_access(tis.trip_instance_id))
        from public.trip_instance_stop tis
        join public.trip_instance ti on ti.id = tis.trip_instance_id
        where tis.operator_id = st.operator_id and tis.stop_id = st.id
          and (ti.visible_until is null or ti.visible_until > now())
          and (
            ti.status = 'active'
            or (ti.status = 'planned' and ti.service_date >= current_date - 1)
            or ti.ended_at > now() - interval '1 day'
          )
      ), 0),
      -- Followed for an audience (server#122).
      case when exists (
        select 1
          from public.subscription f
         where f.device_id = (select auth.uid())
           and f.operator_id = st.operator_id and f.stop_id = st.id
           and f.scope = 'audience'
           and private.device_in_audience(f.device_id, f.audience_id)
           and private.audience_uses_stop(f.audience_id, st.operator_id, st.id)
      ) then 1 else 0 end
    )
  end::smallint
  from st
$$;

-- As in 20261211100000_stop_follows.sql, plus scope audience (the device
-- sees the stop; with the term above, a member following it).
create or replace function private.follows_stop(p_stop_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select auth.uid()) is not null
    and (
      exists (
        select 1
          from public.subscription s
         where s.device_id = (select auth.uid())
           and s.stop_id = p_stop_id
           and case s.scope
             when 'stop' then private.stop_access(p_stop_id) >= 1
             when 'routes' then exists (
               select 1 from public.subscription_route sr
                where sr.subscription_id = s.id and private.route_access(sr.route_id) >= 1)
             when 'trip' then exists (
               select 1 from public.trip t
                where t.id = s.trip_id and private.pattern_access(t.pattern_id) >= 1)
             when 'audience' then private.stop_access(p_stop_id) >= 1
             else false
           end
      )
      or exists (
        select 1
          from public.subscription s
          join public.trip_instance_stop tis
            on tis.operator_id = s.operator_id
           and tis.trip_instance_id = s.trip_instance_id
           and tis.stop_sequence = s.stop_sequence
         where s.device_id = (select auth.uid())
           and tis.stop_id = p_stop_id
           and private.trip_instance_access(s.trip_instance_id) >= 1
      )
    )
    and p_stop_id in (
      select l.stop_id
        from private.followed_stop_log l
       where l.device_id = (select auth.uid())
         and l.operator_id = (select st.operator_id from public.stop st where st.id = p_stop_id)
       group by l.stop_id
       order by min(l.id)
       limit 2
    )
$$;

-- -----------------------------------------------------------------------------
-- Ending a follow
-- -----------------------------------------------------------------------------

-- As in 20261211100000_stop_follows.sql, plus the audience and its name.
create or replace function private.write_follow_notice(
  p_id uuid, p_kind public.follow_notice_kind, p_reason public.follow_notice_reason, p_route_ids uuid[]
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.follow_notice (
    device_id, operator_id, subscription_id, kind, reason, scope, stop_id, stop_name, trip_id, trip_start_time,
    trip_stop_time, trip_instance_id, route_ids, route_names, nearby_stop_id, nearby_stop_name, audience_id, audience_name
  )
  select s.device_id, s.operator_id, s.id, p_kind, p_reason, s.scope, s.stop_id, st.name, s.trip_id, t.start_time,
         t.start_time + (select min(ps.arrival_offset) from public.pattern_stop ps
                           where ps.pattern_id = t.pattern_id and ps.stop_id = s.stop_id),
         s.trip_instance_id, coalesce(p_route_ids, '{}'),
         coalesce((select jsonb_agg(rt.name order by u.ord)
                     from unnest(p_route_ids) with ordinality as u (route_id, ord)
                     left join public.route rt on rt.id = u.route_id), '[]'),
         nb.id, nb.name, s.audience_id, au.name
    from public.subscription s
    left join public.stop st on st.id = s.stop_id
    left join public.trip t on t.id = s.trip_id
    left join public.audience au on au.id = s.audience_id
    left join lateral (
      select * from private.nearby_followable_stop(s.device_id, s.stop_id)
       where p_kind = 'ended' and p_reason in ('stop_removed', 'routes_gone', 'trip_skips_stop')
    ) nb on true
   where s.id = p_id
     and s.device_id is distinct from (select auth.uid())
     and exists (select 1 from public.operator o where o.id = s.operator_id)
     -- Not while the device itself is being deleted (cascade).
     and exists (select 1 from public.device d where d.id = s.device_id);
end;
$$;

-- As in 20261211100000_stop_follows.sql, plus: a deleted audience ends its
-- follows (no_access) while its name is still known.
create or replace function private.end_follows_of_deleted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'stop' then
    perform private.end_follows(
      array(select s.id from public.subscription s where s.operator_id = old.operator_id and s.stop_id = old.id),
      'stop_removed');
  elsif tg_table_name = 'route' then
    perform private.remove_follow_routes(sr.subscription_id, array[old.id], 'route_removed')
       from public.subscription_route sr
      where sr.operator_id = old.operator_id and sr.route_id = old.id;
  elsif tg_table_name = 'audience' then
    perform private.end_follows(
      array(select s.id from public.subscription s where s.operator_id = old.operator_id and s.audience_id = old.id),
      'no_access');
  else
    perform private.end_follows(
      array(select s.id from public.subscription s where s.operator_id = old.operator_id and s.trip_id = old.id),
      'trip_removed');
  end if;
  return old;
end;
$$;

create trigger end_follows_of_deleted
  before delete on public.audience
  for each row execute function private.end_follows_of_deleted();

-- As in 20261213100000_archive_pattern.sql, plus scope audience: ends when
-- the device is no longer an active member of the audience (no_access).
create or replace function private.drop_inaccessible_subscriptions()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
begin
  perform private.end_follows(array(
    select s.id
      from public.subscription s
      join public.trip t on t.id = s.trip_id
      join public.trip_pattern p on p.id = t.pattern_id
     where s.scope = 'trip'
       and not private.device_can_see_route(s.device_id, p.route_id)
       and exists (select 1 from public.route rt where rt.id = p.route_id)
    union all
    select s.id
      from public.subscription s
     where s.scope = 'live_trip'
       and not private.device_can_see_trip_instance(s.device_id, s.trip_instance_id)
    union all
    select s.id
      from public.subscription s
     where s.scope = 'stop'
       and exists (
         select 1 from public.pattern_stop ps
           join public.trip_pattern p on p.id = ps.pattern_id
           join public.route rt on rt.id = p.route_id
          where ps.stop_id = s.stop_id
            and p.archived_at is null)
       and not exists (
         select 1 from public.pattern_stop ps
           join public.trip_pattern p on p.id = ps.pattern_id
          where ps.stop_id = s.stop_id
            and p.archived_at is null
            and private.device_can_see_route(s.device_id, p.route_id))
    union all
    select s.id
      from public.subscription s
     where s.scope = 'audience'
       and not private.device_in_audience(s.device_id, s.audience_id)
  ), 'no_access');

  for r in
    select sr.subscription_id, array_agg(sr.route_id) as route_ids
      from public.subscription_route sr
      join public.subscription s on s.id = sr.subscription_id
     where not private.device_can_see_route(s.device_id, sr.route_id)
       -- A deleted route: reconcile_follows tells the rider (routes_gone).
       and exists (select 1 from public.route rt where rt.id = sr.route_id)
     group by sr.subscription_id
  loop
    perform private.remove_follow_routes(r.subscription_id, r.route_ids, 'no_access');
  end loop;
  return null;
end;
$$;

-- -----------------------------------------------------------------------------
-- Function privileges
-- -----------------------------------------------------------------------------

-- The helpers run only inside security definer functions (as their owner).
revoke execute on function
  private.can_follow(uuid, public.follow_scope, uuid, uuid, uuid, uuid),
  private.audience_uses_stop(uuid, uuid, uuid),
  private.device_in_audience(uuid, uuid),
  private.audience_follow_operator(uuid, uuid)
  from public, anon, authenticated;
-- Used in the RLS policy and by follow_stop (run as the rider; the operator
-- lookup answers only for the caller's own memberships).
grant execute on function
  private.can_follow(uuid, public.follow_scope, uuid, uuid, uuid, uuid),
  private.audience_follow_operator(uuid, uuid)
  to authenticated;
