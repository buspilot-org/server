-- Follows and public routes of imported timetables by ref alone (server#174,
-- step 3a).
--
-- Imported routes, stops and trips leave Postgres (server#175). Rider data
-- already carries their stable refs next to the row ids
-- (20270107100000_imported_refs.sql). This migration lets a follow, its
-- routes, a joined public route and a follow notice exist with the ref and
-- no row id:
--
-- * subscription.stop_id, subscription_route.route_id,
--   public_route_member.route_id and follow_notice.stop_id may be null, with
--   the ref instead. Office rows are unchanged.
-- * The ref triggers keep a writer's refs on a row without ids, after
--   checking them: of the feed key of the row's operator, canonical.
-- * follow_stop_ref and join_public_route_ref follow and join by row while
--   the feed's rows are in Postgres, as before. Once they are gone, they
--   write by ref. Imported timetables are public, so anyone may follow and
--   join them. Whether the stop, route or trip is in the timetable is
--   checked by the engine against the timetable file (step 3c), and follows
--   are ended by the gtfs service when it publishes a build (step 3b).
--
-- The imported operator's row stays (with its gtfs_source); operator_id is
-- still set on every row.

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------

-- The operator of an imported feed by its key, or null.
create function private.import_feed_operator(p_feed_key text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select s.operator_id
    from public.gtfs_source s join public.operator o on o.id = s.operator_id and o.source = 'import'
   where p_feed_key is not null and s.feed_key = p_feed_key
   limit 1
$$;

-- Whether [p_ref] is a canonical ref of feed [p_feed_key].
create function private.is_ref_of(p_ref text, p_feed_key text)
returns boolean
language sql
immutable
security definer
set search_path = ''
as $$
  select coalesce(p_feed_key is not null and split_part(p_ref, ':', 1) = p_feed_key
                  and private.ref_gtfs_id(p_ref) is not null, false)
$$;

-- Whether the imported operator's routes, stops and trips are still rows in
-- Postgres (until server#175). While they are, follows and joins go by row.
create function private.import_has_rows(p_operator_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.stop s where s.operator_id = p_operator_id)
$$;

revoke execute on function private.import_feed_operator(text) from public;
revoke execute on function private.is_ref_of(text, text) from public;
revoke execute on function private.import_has_rows(uuid) from public;
-- In the riders' policies and follow_stop_ref (security invoker).
grant execute on function private.import_feed_operator(text) to authenticated;
grant execute on function private.is_ref_of(text, text) to authenticated;
grant execute on function private.import_has_rows(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- Columns and keys
-- -----------------------------------------------------------------------------

alter table public.subscription alter column stop_id drop not null;
alter table public.subscription
  -- A follow by ref: an imported stop (and trip), scopes stop, routes, trip.
  add constraint subscription_stop_or_ref check (
    stop_id is not null
    or (feed_key is not null and stop_ref is not null and scope in ('stop', 'routes', 'trip')
        and trip_instance_id is null and audience_id is null)
  ),
  drop constraint subscription_check,
  add constraint subscription_trip_scope check ((scope = 'trip') = (trip_id is not null or trip_ref is not null));

comment on column public.subscription.stop_id is
  'The followed stop; null for a follow of an imported stop by ref (stop_ref, server#174). For scope live_trip: the stop of the planned stop when the follow was made (alerts follow stop_sequence).';

-- One row per route of a follow: by its id, or by its ref when it has none.
alter table public.subscription_route
  drop constraint subscription_route_pkey,
  alter column route_id drop not null,
  add constraint subscription_route_id_or_ref check (route_id is not null or route_ref is not null);
create unique index subscription_route_key on public.subscription_route (subscription_id, coalesce(route_ref, route_id::text));

alter table public.public_route_member
  drop constraint public_route_member_pkey,
  alter column route_id drop not null,
  add constraint public_route_member_id_or_ref check (route_id is not null or (feed_key is not null and route_ref is not null));
create unique index public_route_member_key on public.public_route_member (device_id, coalesce(route_ref, route_id::text));

alter table public.follow_notice
  alter column stop_id drop not null,
  add constraint follow_notice_stop_or_ref check (stop_id is not null or stop_ref is not null);

-- -----------------------------------------------------------------------------
-- Triggers: refs from the ids, or the writer's refs on rows without ids
-- -----------------------------------------------------------------------------

-- As in 20261221100100_audience_follows.sql, plus: a follow by ref keeps
-- its stop, trip and feed too.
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
       or (new.trip_instance_id is null and new.stop_id is distinct from old.stop_id)
       or (old.stop_id is null and (new.feed_key is distinct from old.feed_key or new.stop_ref is distinct from old.stop_ref
                                    or new.trip_ref is distinct from old.trip_ref))) then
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

create or replace function private.subscription_set_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- By ref (no stop row): the writer's refs, checked when written and then
  -- kept (subscription_before_write keeps them from changing).
  if new.stop_id is null and new.trip_instance_id is null then
    if tg_op = 'INSERT' and (
         new.feed_key is null or private.import_feed_operator(new.feed_key) is distinct from new.operator_id
         or not private.is_ref_of(new.stop_ref, new.feed_key)
         or (new.trip_ref is not null and not private.is_ref_of(new.trip_ref, new.feed_key))) then
      raise exception 'a follow by ref needs the feed key of its operator and refs of that feed'
        using errcode = 'check_violation';
    end if;
    return new;
  end if;
  new.feed_key := private.import_feed_key(new.operator_id);
  new.stop_ref := case when new.feed_key is null then null else private.import_ref('stop', new.stop_id) end;
  new.trip_ref := case when new.feed_key is null then null else private.import_ref('trip', new.trip_id) end;
  return new;
end;
$$;

create or replace function private.subscription_route_set_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.route_id is null then
    if tg_op = 'INSERT' and not exists (
         select 1 from public.subscription s
          where s.id = new.subscription_id and private.is_ref_of(new.route_ref, s.feed_key)) then
      raise exception 'a route by ref needs a ref of the follow''s feed' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  new.route_ref := private.import_ref('route', new.route_id);
  return new;
end;
$$;

create or replace function private.follow_notice_set_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- A notice about a follow by ref is written with its refs (server#174
  -- step 3b): kept as written.
  if new.stop_id is null then
    return new;
  end if;
  new.feed_key := private.import_feed_key(new.operator_id);
  if new.feed_key is null then
    new.stop_ref := null;
    new.trip_ref := null;
    new.nearby_stop_ref := null;
    new.route_refs := null;
  else
    new.stop_ref := private.import_ref('stop', new.stop_id);
    new.trip_ref := private.import_ref('trip', new.trip_id);
    new.nearby_stop_ref := private.import_ref('stop', new.nearby_stop_id);
    new.route_refs := case when new.route_ids is null then null else
      array(select private.import_ref('route', r) from unnest(new.route_ids) with ordinality as u(r, n) order by n) end;
  end if;
  return new;
end;
$$;

create or replace function private.public_route_member_set_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.route_id is null then
    if tg_op = 'INSERT' and (
         private.import_feed_operator(new.feed_key) is distinct from new.operator_id
         or not private.is_ref_of(new.route_ref, new.feed_key)) then
      raise exception 'a public route by ref needs the feed key of its operator and a ref of that feed'
        using errcode = 'check_violation';
    end if;
    return new;
  end if;
  new.feed_key := private.import_feed_key(new.operator_id);
  new.route_ref := case when new.feed_key is null then null else private.import_ref('route', new.route_id) end;
  return new;
end;
$$;

-- As in 20261209100000_public_links.sql; a route joined by ref has no row to
-- check (imported routes are public).
create or replace function private.drop_non_public_route_members()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'route' then
    delete from public.public_route_member m
     where m.route_id = new.id and not private.route_is_public(new.id);
  else
    delete from public.public_route_member m
     where m.operator_id = new.id and m.route_id is not null and not private.route_is_public(m.route_id);
  end if;
  return null;
end;
$$;

-- -----------------------------------------------------------------------------
-- Policies: a follow by ref
-- -----------------------------------------------------------------------------

-- Anyone may follow an imported feed's stop (its timetable is public):
-- scopes stop, routes and trip, refs of the operator's feed.
create function private.can_follow_ref(
  p_operator_id uuid, p_scope public.follow_scope, p_feed_key text, p_stop_ref text, p_trip_ref text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_scope in ('stop', 'routes', 'trip')
     and private.import_feed_operator(p_feed_key) = p_operator_id
     and private.is_ref_of(p_stop_ref, p_feed_key)
     and (p_scope = 'trip') = (p_trip_ref is not null)
     and (p_trip_ref is null or private.is_ref_of(p_trip_ref, p_feed_key))
$$;

-- A route by ref of the device's own follow by ref, scope routes.
create function private.can_follow_route_ref(p_subscription_id uuid, p_route_ref text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.subscription s
     where s.id = p_subscription_id and s.scope = 'routes' and s.stop_id is null
       and s.device_id = (select auth.uid()) and private.is_ref_of(p_route_ref, s.feed_key))
$$;

revoke execute on function private.can_follow_ref(uuid, public.follow_scope, text, text, text) from public;
revoke execute on function private.can_follow_route_ref(uuid, text) from public;
grant execute on function private.can_follow_ref(uuid, public.follow_scope, text, text, text) to authenticated;
grant execute on function private.can_follow_route_ref(uuid, text) to authenticated;

drop policy "own subscriptions" on public.subscription;
create policy "own subscriptions" on public.subscription
  for all to authenticated
  using (device_id = (select auth.uid()))
  with check (
    device_id = (select auth.uid())
    and case when stop_id is null and trip_instance_id is null
      then private.can_follow_ref(operator_id, scope, feed_key, stop_ref, trip_ref)
      else private.can_follow(operator_id, scope, stop_id, trip_id, trip_instance_id, audience_id) end
  );

drop policy "own subscription routes" on public.subscription_route;
create policy "own subscription routes" on public.subscription_route
  for all to authenticated
  using (exists (select 1 from public.subscription s where s.id = subscription_id and s.device_id = (select auth.uid())))
  with check (
    case when route_id is null
      then private.can_follow_route_ref(subscription_id, route_ref)
      else private.can_follow_route(subscription_id, route_id) end
  );

-- -----------------------------------------------------------------------------
-- Following and joining by ref
-- -----------------------------------------------------------------------------

-- As in 20270107100000_imported_refs.sql while the feed's rows are in
-- Postgres; afterwards a follow by ref.
create or replace function public.follow_stop_ref(
  p_stop_ref text,
  p_scope public.follow_scope default 'stop',
  p_route_refs text[] default null,
  p_trip_ref text default null,
  p_schedule public.follow_schedule default 'service_days',
  p_weekdays smallint default null,
  p_on_date date default null,
  p_trigger public.alert_trigger default 'minutes',
  p_trigger_value integer default 5,
  p_notify_passed boolean default false
)
returns public.subscription
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_feed_key text := split_part(p_stop_ref, ':', 1);
  v_operator_id uuid := private.import_feed_operator(v_feed_key);
  v_stop uuid;
  v_trip uuid;
  v_routes uuid[];
  v_sub public.subscription;
begin
  if p_scope not in ('stop', 'routes', 'trip') then
    raise exception 'imported stops are followed with scope stop, routes or trip' using errcode = 'invalid_parameter_value';
  end if;
  if v_operator_id is null or not private.is_ref_of(p_stop_ref, v_feed_key) then
    raise exception 'stop not found' using errcode = 'no_data_found';
  end if;

  if private.import_has_rows(v_operator_id) then
    v_stop := private.import_row('stop', p_stop_ref);
    if v_stop is null then
      raise exception 'stop not found' using errcode = 'no_data_found';
    end if;
    if p_trip_ref is not null then
      v_trip := private.import_row('trip', p_trip_ref);
      if v_trip is null then
        raise exception 'trip not found' using errcode = 'no_data_found';
      end if;
    end if;
    if p_route_refs is not null then
      v_routes := array(select private.import_row('route', r) from unnest(p_route_refs) as r);
      if array_position(v_routes, null) is not null then
        raise exception 'route not found' using errcode = 'no_data_found';
      end if;
    end if;
    return public.follow_stop(
      v_stop, p_scope, v_routes, v_trip, p_schedule, p_weekdays, p_on_date, p_trigger, p_trigger_value, p_notify_passed, null
    );
  end if;

  -- By ref: the same rules as follow_stop.
  if (p_scope = 'routes') <> (coalesce(cardinality(p_route_refs), 0) > 0) then
    raise exception 'route refs go with scope routes, and only with it' using errcode = 'invalid_parameter_value';
  end if;
  if (p_scope = 'trip') <> (p_trip_ref is not null) then
    raise exception 'a trip ref goes with scope trip, and only with it' using errcode = 'invalid_parameter_value';
  end if;
  if p_trip_ref is not null and not private.is_ref_of(p_trip_ref, v_feed_key) then
    raise exception 'trip not found' using errcode = 'no_data_found';
  end if;
  if exists (select 1 from unnest(p_route_refs) as r where not private.is_ref_of(r, v_feed_key)) then
    raise exception 'route not found' using errcode = 'no_data_found';
  end if;

  insert into public.subscription (
    operator_id, device_id, scope, feed_key, stop_ref, trip_ref, schedule, weekdays, on_date, trigger, trigger_value,
    notify_passed
  ) values (
    v_operator_id, (select auth.uid()), p_scope, v_feed_key, p_stop_ref, p_trip_ref, p_schedule, p_weekdays, p_on_date,
    p_trigger, p_trigger_value, p_notify_passed
  )
  returning * into v_sub;

  if p_scope = 'routes' then
    insert into public.subscription_route (operator_id, subscription_id, route_ref)
    select v_operator_id, v_sub.id, r from unnest(p_route_refs) as r group by r;
  end if;
  return v_sub;
end;
$$;

comment on function public.follow_stop_ref(text, public.follow_scope, text[], text, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean) is
  'follow_stop for an imported stop, its routes and trip by ref (server#174). By row while the feed''s rows are in Postgres; afterwards by ref, checked against the timetable file by the engine. The same limits as follow_stop.';

-- As in 20270107100000_imported_refs.sql while the feed's rows are in
-- Postgres; afterwards a join by ref, with join_public_route's limits.
create or replace function public.join_public_route_ref(p_route_ref text)
returns table (status text, route_ref text, feed_key text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_feed_key text := split_part(p_route_ref, ':', 1);
  v_operator_id uuid := private.import_feed_operator(v_feed_key);
begin
  if v_operator_id is null or private.import_has_rows(v_operator_id) then
    return query
      select j.status,
             case when j.route_id is null then null else p_route_ref end,
             private.import_feed_key(j.operator_id)
        from public.join_public_route(private.import_row('route', p_route_ref)) j;
    return;
  end if;

  if v_uid is null then
    raise exception 'sign in (anonymously) first' using errcode = 'insufficient_privilege';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('join_public_route:' || v_uid::text, 0));

  if not private.is_ref_of(p_route_ref, v_feed_key)
     or not exists (select 1 from public.operator o where o.id = v_operator_id and o.default_visibility = 'public') then
    return query select 'not_found'::text, null::text, null::text;
    return;
  end if;
  if exists (select 1 from public.public_route_member m where m.device_id = v_uid and m.route_ref = p_route_ref) then
    return query select 'already_joined'::text, p_route_ref, v_feed_key;
    return;
  end if;
  if (select count(*) from public.public_route_member m where m.device_id = v_uid) >= 50 then
    return query select 'limit_reached'::text, null::text, null::text;
    return;
  end if;
  if (select count(*) from public.public_route_member m
       where m.device_id = v_uid and m.joined_at > now() - interval '1 hour') >= 30 then
    return query select 'rate_limited'::text, null::text, null::text;
    return;
  end if;

  insert into public.device (id) values (v_uid)
  on conflict (id) do update set last_seen_at = now();
  insert into public.public_route_member (device_id, operator_id, feed_key, route_ref)
  values (v_uid, v_operator_id, v_feed_key, p_route_ref);
  return query select 'joined'::text, p_route_ref, v_feed_key;
end;
$$;

comment on function public.join_public_route_ref(text) is
  'join_public_route for an imported route by ref (server#174). By row while the feed''s rows are in Postgres; afterwards by ref, with the same limits. Leave it by deleting the public_route_member row (route_ref).';
