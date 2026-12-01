-- Follow a stop (server#73).
--
-- A subscription ("follow") is anchored on the stop, which has a stable ID
-- shared by all patterns, instead of a position on a pattern
-- (pattern_id, stop_sequence) that disappeared with every timetable change.
--
-- What to follow (scope):
--   stop       any trip of any route the device can see, at this stop;
--   routes     any trip of the chosen routes (subscription_route, at least
--              one) at this stop;
--   trip       this one trip (trip_id, e.g. the 7:40 run) at this stop;
--   live_trip  one planned stop (trip_instance_id, stop_sequence) of one
--              live trip, as before.
-- There is no mix of routes and trips.
--
-- When (schedule, like an alarm clock): every day the trip runs
-- (service_days, the default), selected weekdays (weekdays bit mask, bit 0
-- = Monday as in service_calendar), or once on a service date (on_date; the
-- retention job deletes it afterwards). The trigger (minutes or stops
-- before, notify_passed) is unchanged.
--
-- A loop that serves the stop twice alerts at each pass: the engine claims
-- alert_delivery per (subscription, trip instance, stop_sequence, kind).
--
-- A follow that can no longer apply ends, or loses some of its routes, and
-- the rider is told: a row in follow_notice (read by the app, pushed by the
-- engine). See the comment on follow_notice for the reasons.
--
-- No data migration: there are no riders yet, so the table is replaced.

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------

drop trigger if exists log_followed_stop on public.subscription;
drop trigger if exists release_followed_stops on public.subscription;
drop table public.subscription cascade;
-- Alert log rows of the old subscriptions (their FK went with the table).
truncate public.alert_delivery;

create type public.follow_scope as enum ('stop', 'routes', 'trip', 'live_trip');
create type public.follow_schedule as enum ('service_days', 'weekdays', 'once');

create table public.subscription (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  device_id uuid not null references public.device (id) on delete cascade,
  scope public.follow_scope not null default 'stop',
  stop_id uuid not null,
  -- scope trip: the trip (a stable row: Office edits trips in place).
  trip_id uuid,
  -- scope live_trip: the planned stop of one live trip.
  trip_instance_id uuid,
  stop_sequence integer,
  schedule public.follow_schedule not null default 'service_days',
  -- schedule weekdays: bit 0 = Monday … bit 6 = Sunday (as service_calendar).
  weekdays smallint check (weekdays between 1 and 127),
  -- schedule once: the service date.
  on_date date,
  trigger public.alert_trigger not null default 'minutes',
  trigger_value integer not null default 5 check (trigger_value > 0),
  notify_passed boolean not null default false,
  muted_until timestamptz,
  created_at timestamptz not null default now(),
  unique (operator_id, id),
  check ((scope = 'trip') = (trip_id is not null)),
  check ((scope = 'live_trip') = (trip_instance_id is not null)),
  check ((trip_instance_id is null) = (stop_sequence is null)),
  check ((schedule = 'weekdays') = (weekdays is not null)),
  check ((schedule = 'once') = (on_date is not null)),
  -- A live trip runs once: no schedule.
  check (scope <> 'live_trip' or schedule = 'service_days'),
  -- Safety nets only: deleting a stop or a trip ends its follows with a
  -- notice first (triggers below).
  foreign key (operator_id, stop_id) references public.stop (operator_id, id) on delete cascade,
  foreign key (operator_id, trip_id) references public.trip (operator_id, id) on delete cascade,
  foreign key (operator_id, trip_instance_id, stop_sequence)
    references public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence)
    on delete cascade on update cascade
);

create index subscription_device_id_idx on public.subscription (device_id);
create index subscription_stop_idx on public.subscription (operator_id, stop_id);
create index subscription_trip_idx on public.subscription (operator_id, trip_id) where trip_id is not null;
create index subscription_trip_instance_stop_idx on public.subscription (operator_id, trip_instance_id, stop_sequence)
  where trip_instance_id is not null;
-- A plain constraint, not a partial index: the rider app upserts live follows
-- with on_conflict=device_id,trip_instance_id,stop_sequence (NULLs are distinct,
-- so follows of scheduled trips are not affected).
alter table public.subscription
  add constraint subscription_device_trip_instance_stop_key unique (device_id, trip_instance_id, stop_sequence);

comment on table public.subscription is
  'A rider device follows a stop (server#73): scope stop, routes (subscription_route), trip, or live_trip; schedule; trigger. Staff cannot read it.';
comment on column public.subscription.stop_id is
  'The followed stop. For scope live_trip: the stop of the planned stop when the follow was made (alerts follow stop_sequence).';

-- The chosen routes of a follow with scope routes (at least one). No
-- foreign key to route: when a route is deleted, the row stays until
-- private.reconcile_follows removes it and tells the rider.
create table public.subscription_route (
  operator_id uuid not null,
  subscription_id uuid not null,
  route_id uuid not null,
  primary key (subscription_id, route_id),
  foreign key (operator_id, subscription_id) references public.subscription (operator_id, id) on delete cascade
);

create index subscription_route_route_id_idx on public.subscription_route (route_id);

comment on table public.subscription_route is
  'Routes of a follow with scope routes (one or more). No FK to route: reconcile_follows tells the rider when one goes.';

create type public.follow_notice_kind as enum ('ended', 'narrowed');
create type public.follow_notice_reason as enum (
  'stop_removed',     -- the stop was deleted
  'trip_removed',     -- scope trip: the trip was deleted
  'trip_skips_stop',  -- scope trip: the trip no longer stops here
  'routes_gone',      -- scope routes: none of the chosen routes stops here any more
  'route_removed',    -- scope routes (narrowed): some chosen routes no longer stop here
  'no_access'         -- the device can no longer see the route(s) or the live trip
);

-- What the rider is told when a follow ends or loses routes. Written by the
-- database (security definer functions below), never by clients. The rider
-- app reads its own notices (and may mark them read or delete them); the
-- engine pushes each new one once (pushed_at). Changes the rider makes
-- themself (e.g. leaving an audience) leave no notice. Kept 30 days.
create table public.follow_notice (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references public.device (id) on delete cascade,
  -- No foreign keys: the operator, follow, stop and routes may be gone.
  operator_id uuid not null,
  subscription_id uuid not null,
  kind public.follow_notice_kind not null,
  reason public.follow_notice_reason not null,
  scope public.follow_scope not null,
  stop_id uuid not null,
  -- The stop's name when the notice was written (null if unknown).
  stop_name jsonb check (stop_name is null or private.is_i18n_text(stop_name)),
  trip_id uuid,
  -- Scope trip: the trip's start (seconds after midnight of the service day)
  -- and its time at the stop (first pass; null if it no longer stops there),
  -- so the app can say "the 07:40 bus" after the trip is gone.
  trip_start_time integer,
  trip_stop_time integer,
  trip_instance_id uuid,
  -- ended: the routes the follow had; narrowed: the routes removed.
  route_ids uuid[] not null default '{}',
  -- Their names when the notice was written, in the same order (an element
  -- is null if unknown).
  route_names jsonb not null default '[]' check (jsonb_typeof(route_names) = 'array'),
  -- Ended because of the stop or the timetable (stop_removed, routes_gone,
  -- trip_skips_stop): the nearest other stop of the operator within 400 m
  -- that a route the device can see serves, to offer following it instead.
  nearby_stop_id uuid,
  nearby_stop_name jsonb check (nearby_stop_name is null or private.is_i18n_text(nearby_stop_name)),
  created_at timestamptz not null default now(),
  -- Set by the engine when it claims the push (once).
  pushed_at timestamptz,
  -- Set by the rider app.
  read_at timestamptz
);

create index follow_notice_device_id_idx on public.follow_notice (device_id, created_at);
create index follow_notice_unpushed_idx on public.follow_notice (created_at) where pushed_at is null;

comment on table public.follow_notice is
  'A follow ended or lost routes (server#73); the rider app shows it, the engine pushes it once. Kept 30 days.';

-- Old alert log rows are gone (truncate above); the key is unchanged:
-- one alert per subscription, trip instance, stop_sequence (pass) and kind.
alter table public.alert_delivery
  add constraint alert_delivery_subscription_id_fkey
  foreign key (subscription_id) references public.subscription (id) on delete cascade;
create index alert_delivery_subscription_id_idx on public.alert_delivery (subscription_id);

-- -----------------------------------------------------------------------------
-- Writing a follow
-- -----------------------------------------------------------------------------

-- Live trips: stop_id is the planned stop's stop. What a follow targets
-- (device, operator, scope, stop, trip, live trip) does not change: make a
-- new follow instead. stop_sequence of a live follow moves with its planned
-- stop (foreign key on update cascade).
create function private.subscription_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and (
       new.device_id <> old.device_id or new.operator_id <> old.operator_id or new.scope <> old.scope
       or new.trip_id is distinct from old.trip_id or new.trip_instance_id is distinct from old.trip_instance_id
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

create trigger subscription_before_write
  before insert or update on public.subscription
  for each row execute function private.subscription_before_write();

-- A follow with scope routes has at least one route (checked at commit, so
-- the follow and its routes can be written in one transaction; the rider
-- app uses the RPC follow_stop for that).
create function private.follow_routes_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if tg_table_name = 'subscription' then
    v_id := new.id;
  else
    v_id := old.subscription_id;
  end if;
  if exists (
       select 1 from public.subscription s
        where s.id = v_id and s.scope = 'routes'
          and not exists (select 1 from public.subscription_route sr where sr.subscription_id = s.id)) then
    raise exception 'a follow with scope routes needs at least one route' using errcode = 'check_violation';
  end if;
  return null;
end;
$$;

create constraint trigger follow_routes_check
  after insert on public.subscription
  deferrable initially deferred
  for each row execute function private.follow_routes_check();

create constraint trigger follow_routes_check
  after delete on public.subscription_route
  deferrable initially deferred
  for each row execute function private.follow_routes_check();

-- Who may follow what (RLS, as the rider; arrival-time access is enough):
--   stop, routes: the stop belongs to the operator and the device sees it
--     (a route or live trip that stops there; routes are checked per row
--     of subscription_route);
--   trip: the trip stops at the stop and the device sees its route;
--   live_trip: the device sees the live trip.
create function private.can_follow(
  p_operator_id uuid, p_scope public.follow_scope, p_stop_id uuid, p_trip_id uuid, p_trip_instance_id uuid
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
    else false
  end
$$;

-- A chosen route: the device sees it, and it stops at the followed stop.
create function private.can_follow_route(p_subscription_id uuid, p_route_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.route_access(p_route_id) >= 1
     and exists (
       select 1
         from public.subscription s
         join public.trip_pattern p on p.route_id = p_route_id and p.operator_id = s.operator_id
         join public.pattern_stop ps on ps.pattern_id = p.id and ps.stop_id = s.stop_id
        where s.id = p_subscription_id
          and s.scope = 'routes'
          and s.device_id = (select auth.uid()))
$$;

alter table public.subscription enable row level security;
alter table public.subscription_route enable row level security;
alter table public.follow_notice enable row level security;

-- Staff do not read subscriptions: device + stop would hint at where a
-- family lives. Aggregate counts can come later through a view.
create policy "own subscriptions" on public.subscription
  for all to authenticated
  using (device_id = (select auth.uid()))
  with check (
    device_id = (select auth.uid())
    and private.can_follow(operator_id, scope, stop_id, trip_id, trip_instance_id)
  );

create policy "own subscription routes" on public.subscription_route
  for all to authenticated
  using (exists (select 1 from public.subscription s where s.id = subscription_id and s.device_id = (select auth.uid())))
  with check (private.can_follow_route(subscription_id, route_id));

create policy "own follow notices" on public.follow_notice
  for select to authenticated
  using (device_id = (select auth.uid()));

create policy "own follow notices read" on public.follow_notice
  for update to authenticated
  using (device_id = (select auth.uid()))
  with check (device_id = (select auth.uid()));

create policy "own follow notices delete" on public.follow_notice
  for delete to authenticated
  using (device_id = (select auth.uid()));

-- Riders mark notices read; everything else is written by the database.
revoke insert, update on public.follow_notice from authenticated;
grant update (read_at) on public.follow_notice to authenticated;
-- What a follow targets (stop, scope, trip, live trip) is fixed (trigger
-- above); clients set the rest, and may add or remove chosen routes of a
-- routes follow (each checked by RLS; at least one stays).
revoke update on public.subscription from authenticated;
grant update (schedule, weekdays, on_date, trigger, trigger_value, notify_passed, muted_until)
  on public.subscription to authenticated;
revoke update on public.subscription_route from authenticated;

create policy "own alert deliveries" on public.alert_delivery
  for select to authenticated
  using (exists (
    select 1 from public.subscription s
    where s.id = alert_delivery.subscription_id
      and s.device_id = (select auth.uid())
  ));

-- Follow a stop in one call: the follow and its routes (scope routes).
-- Runs as the rider, so RLS decides. Returns the new subscription row.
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
  p_notify_passed boolean default false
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
  select st.operator_id into v_operator_id from public.stop st where st.id = p_stop_id;
  if v_operator_id is null then
    raise exception 'stop not found' using errcode = 'no_data_found';
  end if;

  insert into public.subscription (
    operator_id, device_id, scope, stop_id, trip_id, schedule, weekdays, on_date, trigger, trigger_value, notify_passed
  ) values (
    v_operator_id, (select auth.uid()), p_scope, p_stop_id, p_trip_id, p_schedule, p_weekdays, p_on_date,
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

comment on function public.follow_stop(uuid, public.follow_scope, uuid[], uuid, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean) is
  'Follow a stop (server#73): scope stop, routes (p_route_ids) or trip (p_trip_id), schedule and trigger. Returns the subscription.';

revoke execute on function public.follow_stop(uuid, public.follow_scope, uuid[], uuid, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean)
  from public, anon;
grant execute on function public.follow_stop(uuid, public.follow_scope, uuid[], uuid, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean)
  to authenticated;

-- -----------------------------------------------------------------------------
-- Ending a follow, and telling the rider
-- -----------------------------------------------------------------------------

-- The nearest other stop of the operator within 400 m of the stop that a
-- route the device can see serves (null if none).
create function private.nearby_followable_stop(p_device_id uuid, p_stop_id uuid)
returns table (id uuid, name jsonb)
language sql
stable
security definer
set search_path = ''
as $$
  select n.id, n.name
    from public.stop o
    join public.stop n
      on n.operator_id = o.operator_id and n.id <> o.id
     and extensions.st_dwithin(n.location, o.location, 400)
   where o.id = p_stop_id
     and exists (
       select 1
         from public.pattern_stop ps
         join public.trip_pattern p on p.id = ps.pattern_id
        where ps.stop_id = n.id
          and private.device_can_see_route(p_device_id, p.route_id))
   order by extensions.st_distance(n.location, o.location), n.id
   limit 1
$$;

-- Writes the notice for one follow, with names and times as they are now
-- (the stop, routes or trip may be gone later). Not when the rider made the
-- change themself, or the whole operator or the device is being deleted.
create function private.write_follow_notice(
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
    trip_stop_time, trip_instance_id, route_ids, route_names, nearby_stop_id, nearby_stop_name
  )
  select s.device_id, s.operator_id, s.id, p_kind, p_reason, s.scope, s.stop_id, st.name, s.trip_id, t.start_time,
         t.start_time + (select min(ps.arrival_offset) from public.pattern_stop ps
                           where ps.pattern_id = t.pattern_id and ps.stop_id = s.stop_id),
         s.trip_instance_id, coalesce(p_route_ids, '{}'),
         coalesce((select jsonb_agg(rt.name order by u.ord)
                     from unnest(p_route_ids) with ordinality as u (route_id, ord)
                     left join public.route rt on rt.id = u.route_id), '[]'),
         nb.id, nb.name
    from public.subscription s
    left join public.stop st on st.id = s.stop_id
    left join public.trip t on t.id = s.trip_id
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

-- Ends follows and tells the riders (write_follow_notice).
create function private.end_follows(p_ids uuid[], p_reason public.follow_notice_reason)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  foreach v_id in array coalesce(p_ids, '{}') loop
    perform private.write_follow_notice(
      v_id, 'ended', p_reason,
      array(select sr.route_id from public.subscription_route sr where sr.subscription_id = v_id order by sr.route_id));
  end loop;
  delete from public.subscription s where s.id = any(p_ids);
end;
$$;

-- Removes routes from a follow with scope routes. If none would be left, the
-- follow ends instead (routes_gone, or no_access).
create function private.remove_follow_routes(p_id uuid, p_route_ids uuid[], p_reason public.follow_notice_reason)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
       select 1 from public.subscription_route sr
        where sr.subscription_id = p_id and sr.route_id <> all(p_route_ids)) then
    perform private.end_follows(
      array[p_id],
      case p_reason when 'route_removed' then 'routes_gone' else p_reason end::public.follow_notice_reason);
    return;
  end if;
  perform private.write_follow_notice(p_id, 'narrowed', p_reason, array(select r from unnest(p_route_ids) r order by r));
  delete from public.subscription_route sr where sr.subscription_id = p_id and sr.route_id = any(p_route_ids);
end;
$$;

-- Follows that no longer fit the timetable (all, or those of one stop or
-- one trip):
--   trip: the trip no longer stops at the stop → ended (trip_skips_stop);
--   trip: the trip moved to a route the device cannot see → ended (no_access);
--   routes: chosen routes that no longer stop there (or were deleted) are
--     removed (route_removed), or the follow ends if none is left
--     (routes_gone);
--   stop: routes stop there but none the device can see → ended
--     (routes_gone). A stop no route serves for a while keeps its follows. Runs at commit (deferred triggers below), so an edit that removes
-- and adds stops in several statements does not end follows on the way.
create function private.reconcile_follows(p_stop_id uuid default null, p_trip_id uuid default null)
returns void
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
     where s.scope = 'trip'
       and (p_stop_id is null or s.stop_id = p_stop_id)
       and (p_trip_id is null or s.trip_id = p_trip_id)
       and not exists (select 1 from public.pattern_stop ps where ps.pattern_id = t.pattern_id and ps.stop_id = s.stop_id)
  ), 'trip_skips_stop');
  -- The trip (or its pattern) moved to a route the device cannot see.
  perform private.end_follows(array(
    select s.id
      from public.subscription s
      join public.trip t on t.id = s.trip_id
      join public.trip_pattern p on p.id = t.pattern_id
     where s.scope = 'trip'
       and (p_stop_id is null or s.stop_id = p_stop_id)
       and (p_trip_id is null or s.trip_id = p_trip_id)
       and not private.device_can_see_route(s.device_id, p.route_id)
  ), 'no_access');

  if p_trip_id is not null and p_stop_id is null then
    return;
  end if;
  -- Stop follows: routes still stop there, but none the device can see (a
  -- stop that no route serves for a while keeps its follows).
  perform private.end_follows(array(
    select s.id
      from public.subscription s
     where s.scope = 'stop'
       and (p_stop_id is null or s.stop_id = p_stop_id)
       and exists (
         select 1 from public.pattern_stop ps
           join public.trip_pattern p on p.id = ps.pattern_id
          where ps.stop_id = s.stop_id)
       and not exists (
         select 1 from public.pattern_stop ps
           join public.trip_pattern p on p.id = ps.pattern_id
          where ps.stop_id = s.stop_id
            and private.device_can_see_route(s.device_id, p.route_id))
  ), 'routes_gone');
  for r in
    select sr.subscription_id, array_agg(sr.route_id) as route_ids
      from public.subscription_route sr
      join public.subscription s on s.id = sr.subscription_id
     where (p_stop_id is null or s.stop_id = p_stop_id)
       and not exists (
         select 1
           from public.trip_pattern p
           join public.pattern_stop ps on ps.pattern_id = p.id
          where p.route_id = sr.route_id and ps.stop_id = s.stop_id)
     group by sr.subscription_id
  loop
    perform private.remove_follow_routes(r.subscription_id, r.route_ids, 'route_removed');
  end loop;
end;
$$;

create function private.reconcile_follows_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  case tg_table_name
    when 'pattern_stop' then perform private.reconcile_follows(p_stop_id => old.stop_id);
    when 'trip' then perform private.reconcile_follows(p_trip_id => new.id);
    else perform private.reconcile_follows();
  end case;
  return null;
end;
$$;

-- A stop leaves a pattern (deleted, moved to another stop; also when its
-- pattern or route is deleted, by cascade).
create constraint trigger reconcile_follows
  after update of stop_id or delete on public.pattern_stop
  deferrable initially deferred
  for each row execute function private.reconcile_follows_trigger();

-- A trip moves to another pattern.
create constraint trigger reconcile_follows
  after update of pattern_id on public.trip
  deferrable initially deferred
  for each row execute function private.reconcile_follows_trigger();

-- A pattern moves to another route.
create constraint trigger reconcile_follows
  after update of route_id on public.trip_pattern
  deferrable initially deferred
  for each row execute function private.reconcile_follows_trigger();

-- A deleted stop, trip or route ends (or narrows) its follows right away,
-- while names and times are still known. Deleting a stop that a pattern
-- still uses fails at commit, which rolls the notices back too.
create function private.end_follows_of_deleted()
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
  else
    perform private.end_follows(
      array(select s.id from public.subscription s where s.operator_id = old.operator_id and s.trip_id = old.id),
      'trip_removed');
  end if;
  return old;
end;
$$;

create trigger end_follows_of_deleted
  before delete on public.stop
  for each row execute function private.end_follows_of_deleted();

create trigger end_follows_of_deleted
  before delete on public.trip
  for each row execute function private.end_follows_of_deleted();

create trigger end_follows_of_deleted
  before delete on public.route
  for each row execute function private.end_follows_of_deleted();

-- -----------------------------------------------------------------------------
-- Follows follow access
-- -----------------------------------------------------------------------------

-- Replaces 20261126100300_trip_access.sql. Whenever a device may lose access
-- (membership revoked or deleted, audience_route or route changed, operator
-- default changed, live trip audiences or route changed; same triggers as
-- before):
--   routes: chosen routes the device can no longer see are removed, or the
--     follow ends if none is left (no_access);
--   trip: ends if the device can no longer see the trip's route (a deleted
--     route: the trip is deleted with it, trip_removed);
--   live_trip: ends if the device can no longer see the live trip;
--   stop: ends if routes stop there but the device can see none of them
--     (a stop no route serves for a while stays); otherwise alerts come only
--     for trips of routes the device can see (the engine checks that).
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
          where ps.stop_id = s.stop_id)
       and not exists (
         select 1 from public.pattern_stop ps
           join public.trip_pattern p on p.id = ps.pattern_id
          where ps.stop_id = s.stop_id
            and private.device_can_see_route(s.device_id, p.route_id))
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
-- Followed stops (stop_location for arrival-time riders) and my_routes
-- -----------------------------------------------------------------------------

-- The stops a device follows now (20261126100400_rider_app.sql). Live
-- follows: the stop now at the planned stop.
create or replace function private.device_followed_stops(p_device_id uuid)
returns table (operator_id uuid, stop_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  select s.operator_id, s.stop_id
    from public.subscription s
   where s.device_id = p_device_id and s.trip_instance_id is null
  union
  select s.operator_id, tis.stop_id
    from public.subscription s
    join public.trip_instance_stop tis
      on tis.operator_id = s.operator_id and tis.trip_instance_id = s.trip_instance_id and tis.stop_sequence = s.stop_sequence
   where s.device_id = p_device_id
$$;

-- Runs as the rider (auth.uid() from the request), so stop_access is the
-- rider's level.
create or replace function private.log_followed_stop()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.stop_access(new.stop_id) < 2 then
    -- One row per stop: following a stop again keeps its original place.
    insert into private.followed_stop_log (device_id, operator_id, stop_id)
    values (new.device_id, new.operator_id, new.stop_id)
    on conflict (device_id, operator_id, stop_id) do update set released_at = null;
  end if;
  return null;
end;
$$;

create trigger log_followed_stop
  after insert or update of stop_id, stop_sequence on public.subscription
  for each row execute function private.log_followed_stop();

create trigger release_followed_stops
  after delete or update of stop_id, stop_sequence on public.subscription
  for each row execute function private.release_followed_stops();

-- True if the current user follows the stop and may still see what the
-- follow is about, and the stop is one of the first two logged stops of the
-- device at this operator (20261126100400_rider_app.sql):
--   stop: the device sees the stop (stop_access ≥ 1);
--   routes: it sees one of the chosen routes;
--   trip: it sees the trip's route;
--   live_trip: it sees the live trip (the stop now at the planned stop).
-- Mirrored by the engine's live API (src/live/access.ts, followsStop).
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

-- Latest: 20261209100000_public_links.sql. The routes a device follows:
-- the chosen routes, the trip's route, the routes that stop at a followed
-- stop (scope stop), and a followed live trip's route.
create or replace function public.my_routes()
returns setof public.route
language sql
stable
security invoker
set search_path = ''
as $$
  select r.*
    from public.route r
   where exists (
           select 1
             from public.membership m
            where m.operator_id = r.operator_id
              and m.device_id = (select auth.uid())
              and m.revoked_at is null
         )
      or exists (
           select 1
             from public.public_route_member pm
            where pm.device_id = (select auth.uid())
              and pm.route_id = r.id
         )
      or exists (
           select 1
             from public.subscription_route sr
             join public.subscription s on s.id = sr.subscription_id
            where s.device_id = (select auth.uid())
              and sr.route_id = r.id
         )
      or exists (
           select 1
             from public.subscription s
             join public.trip t on t.id = s.trip_id
             join public.trip_pattern p on p.id = t.pattern_id
            where s.device_id = (select auth.uid())
              and p.route_id = r.id
         )
      or exists (
           select 1
             from public.subscription s
             join public.pattern_stop ps on ps.stop_id = s.stop_id
             join public.trip_pattern p on p.id = ps.pattern_id
            where s.device_id = (select auth.uid())
              and s.scope = 'stop'
              and p.route_id = r.id
         )
      or exists (
           select 1
             from public.subscription s
             join public.trip_instance ti on ti.id = s.trip_instance_id
            where s.device_id = (select auth.uid())
              and ti.route_id = r.id
         )
   order by r.operator_id, r.sort_order, r.id
$$;

-- -----------------------------------------------------------------------------
-- Retention
-- -----------------------------------------------------------------------------

-- Follows with schedule once, after their day: a trip of service date D can
-- run until D + 2 (start_time < 48 h). Returns the number deleted.
create function private.purge_past_once_follows()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  delete from public.subscription s
   using public.operator o
   where o.id = s.operator_id
     and s.schedule = 'once'
     and s.on_date < (now() at time zone o.timezone)::date - 2;
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

-- Retention job (latest: 20261130100000_shifts.sql) plus once follows after
-- their day and follow notices after 30 days. Same daily cron job.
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

-- -----------------------------------------------------------------------------
-- Function privileges
-- -----------------------------------------------------------------------------

revoke execute on all functions in schema private from public;
-- Used in RLS policies (run as the rider).
grant execute on function
  private.can_follow(uuid, public.follow_scope, uuid, uuid, uuid),
  private.can_follow_route(uuid, uuid)
  to authenticated;
revoke execute on function
  private.nearby_followable_stop(uuid, uuid),
  private.write_follow_notice(uuid, public.follow_notice_kind, public.follow_notice_reason, uuid[]),
  private.end_follows(uuid[], public.follow_notice_reason),
  private.remove_follow_routes(uuid, uuid[], public.follow_notice_reason),
  private.reconcile_follows(uuid, uuid),
  private.purge_past_once_follows()
  from anon, authenticated;
grant execute on function private.purge_past_once_follows() to service_role;
