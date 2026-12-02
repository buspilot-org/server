-- Stop using a route pattern (archive) instead of deleting it (server#78,
-- for office#55).
--
-- A pattern with recorded runs, or one made from a recording, cannot be
-- deleted without losing history. Archiving keeps all of it (stops, runs,
-- stop events, recordings) and takes the pattern out of use:
--
-- 1. trip_pattern.archived_at: null while in use. Staff set and clear it
--    with a plain update (RLS "editors write": owners and editors).
-- 2. Archiving is refused (55006 object_in_use) while a timetable trip uses
--    the pattern, or a run of it is running or planned (from two days ago
--    on; older plans that never started do not count). Staff move or delete
--    those trips first (Office's 時刻表 page). Deleting a trip deletes its
--    runs too (on delete cascade): only a move keeps them.
-- 3. An archived pattern gets no new trips or runs: a trip added to it or
--    moved onto it, and a new planned or running run on it, are refused
--    (55000 object_not_in_prerequisite_state). The scheduler skips it.
-- 4. Riders do not see it: the pattern, its stops and trips are for staff
--    only, and a stop or route line seen only through archived patterns is
--    hidden like one that no pattern uses. Its past runs stay visible as
--    before (trip_instance access goes by route). The engine's live API
--    mirrors this (engine/src/live/access.ts).
-- 5. Follows: an archived pattern no longer stops anywhere. At commit of the
--    archive, the follows at its stops are reconciled as if the stops had
--    left it (private.reconcile_follows, 20261211100000_stop_follows.sql):
--    a route follow narrows (route_removed) or ends when that route no
--    longer stops there; a stop follow ends (routes_gone) only when other
--    routes still stop there and the device can see none of them. A stop no
--    route serves for a while keeps its follows, as before. Trip follows are
--    not touched: no timetable trip uses an archived pattern (2). Showing the
--    pattern again does not bring back follows that ended.

alter table public.trip_pattern add column archived_at timestamptz;

comment on column public.trip_pattern.archived_at is
  'When staff stopped using the pattern (server#78); null while in use. Archived: no trips or new runs, hidden from riders, history kept.';

-- -----------------------------------------------------------------------------
-- 2. Archive only an unused pattern
-- -----------------------------------------------------------------------------

create function private.trip_pattern_archive_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- The row is locked by this update: a trip or run added at the same time
  -- waits in private.pattern_in_use_guard and then sees the archive.
  if exists (select 1 from public.trip t where t.pattern_id = new.id) then
    raise exception 'pattern in use by timetable trips'
      using errcode = 'object_in_use',
            hint = 'Move the trips to another pattern first, or delete them (their past runs are deleted with them).';
  end if;
  -- Runs planned for a past day that never started do not count: the
  -- engine leaves them planned. A trip of service date D can run until D+2.
  -- A scheduled run counts only while its trip is still on this pattern: a
  -- run keeps the pattern_id it was made with when its trip moves on
  -- (trip_instance_before_write sets it again only when the run is written).
  if exists (
    select 1 from public.trip_instance ti
     where ti.pattern_id = new.id
       and (ti.status = 'active' or (ti.status = 'planned' and ti.service_date >= current_date - 2))
       and (ti.trip_id is null
            or exists (select 1 from public.trip t where t.id = ti.trip_id and t.pattern_id = new.id))
  ) then
    raise exception 'pattern has planned or running trips'
      using errcode = 'object_in_use',
            hint = 'Wait until its trips have run, or cancel them.';
  end if;
  return new;
end;
$$;

create trigger archive_guard
  before update of archived_at on public.trip_pattern
  for each row
  when (old.archived_at is null and new.archived_at is not null)
  execute function private.trip_pattern_archive_guard();

-- -----------------------------------------------------------------------------
-- 3. No new trips or runs on an archived pattern
-- -----------------------------------------------------------------------------

create function private.pattern_in_use_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_archived timestamptz;
begin
  if new.pattern_id is null then
    return new;
  end if;
  if tg_table_name = 'trip_instance' then
    -- Only new runs; history and runs that end are written as before. A
    -- run already planned or running on the pattern goes on (the archive
    -- waited for those), unless it moves to another day: an old plan that
    -- never started does not come back on an archived pattern.
    if new.status not in ('planned', 'active') then
      return new;
    end if;
    if tg_op = 'UPDATE' and new.pattern_id is not distinct from old.pattern_id
       and new.service_date = old.service_date
       and old.status in ('planned', 'active') then
      return new;
    end if;
  end if;
  -- FOR SHARE waits for an archive in progress (it holds the row lock).
  select p.archived_at into v_archived
    from public.trip_pattern p where p.id = new.pattern_id
     for share;
  if v_archived is not null then
    raise exception 'pattern archived'
      using errcode = 'object_not_in_prerequisite_state',
            hint = 'Use the pattern again first.';
  end if;
  return new;
end;
$$;

create trigger pattern_in_use_guard
  before insert or update of pattern_id on public.trip
  for each row execute function private.pattern_in_use_guard();

-- After trip_instance_before_write ("trip_instance_before_write" < "z…"):
-- a scheduled run gets its pattern from its trip there.
create trigger z_pattern_in_use_guard
  before insert or update of pattern_id, trip_id, status, service_date on public.trip_instance
  for each row execute function private.pattern_in_use_guard();

-- The scheduler skips archived patterns (they have no trips anyway, by 2
-- and 3; this keeps one stray row from failing a whole day's batch).
create or replace function private.create_trip_instances(p_from date, p_to date, p_operator_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  created integer;
begin
  with days as (
    select d::date as service_date
      from generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') as d
  ),
  runs as (
    select t.operator_id, t.id as trip_id, d.service_date
      from public.trip t
      join public.service_calendar c on c.id = t.service_calendar_id
      join public.trip_pattern p on p.id = t.pattern_id
      join public.route r on r.id = p.route_id
     cross join days d
     where r.active
       and p.archived_at is null
       and (p_operator_id is null or t.operator_id = p_operator_id)
       and private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, d.service_date)
  ),
  inserted as (
    insert into public.trip_instance (operator_id, service_date, kind, trip_id)
    select operator_id, service_date, 'scheduled', trip_id from runs
    on conflict (service_date, trip_id) do nothing
    returning id, operator_id, trip_id
  ),
  stop_events as (
    insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
    select i.operator_id, i.id, ps.stop_sequence
      from inserted i
      join public.trip t on t.id = i.trip_id
      join public.pattern_stop ps on ps.pattern_id = t.pattern_id
    on conflict do nothing
  )
  select count(*) into created from inserted;
  return created;
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. Riders do not see archived patterns
-- -----------------------------------------------------------------------------

-- Staff (3) see every pattern; riders none that is archived. Used by the
-- policies of pattern_stop and trip, and by private.can_follow.
create or replace function private.pattern_access(p_pattern_id uuid)
returns smallint
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select case
              when p.archived_at is null then private.route_access(p.route_id)
              when private.route_access(p.route_id) >= 3 then 3
              else 0
            end
       from public.trip_pattern p where p.id = p_pattern_id),
    0
  )::smallint
$$;

drop policy "patterns of visible routes" on public.trip_pattern;
create policy "patterns of visible routes" on public.trip_pattern
  for select to anon, authenticated
  using (private.route_access(route_id) >= case when archived_at is null then 1 else 3 end);

-- As in 20261126100300_trip_access.sql (live trips that stop there count
-- too), with archived patterns left out.
create or replace function private.stop_access(p_stop_id uuid)
returns smallint
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when private.is_staff(s.operator_id) then 3
    else greatest(
      coalesce((
        select max(private.route_access(p.route_id))
        from public.pattern_stop ps
        join public.trip_pattern p on p.id = ps.pattern_id
        where ps.stop_id = s.id
          and p.archived_at is null
      ), 0),
      -- Only live trips that are running, planned (from yesterday on) or
      -- ended within a day, so old tours do not slow down every stop read.
      -- Afterwards a rider may still see an old trip's planned stops but no
      -- longer the stop names and locations.
      coalesce((
        select max(private.trip_instance_access(tis.trip_instance_id))
        from public.trip_instance_stop tis
        join public.trip_instance ti on ti.id = tis.trip_instance_id
        where tis.operator_id = s.operator_id and tis.stop_id = s.id
          and (ti.visible_until is null or ti.visible_until > now())
          and (
            ti.status = 'active'
            or (ti.status = 'planned' and ti.service_date >= current_date - 1)
            or ti.ended_at > now() - interval '1 day'
          )
      ), 0)
    )
  end::smallint
  from public.stop s
  where s.id = p_stop_id
$$;

create or replace function private.shape_access(p_shape_id uuid)
returns smallint
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when private.is_staff(sh.operator_id) then 3
    else coalesce((
      select max(private.route_access(p.route_id))
      from public.trip_pattern p
      where p.shape_id = sh.id
        and p.archived_at is null
    ), 0)
  end::smallint
  from public.shape sh
  where sh.id = p_shape_id
$$;

-- Public pages: the public routes that stop at a stop.
create or replace function private.public_routes_of_stop(p_stop_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(x.id order by x.sort_order, x.id), '{}')
    from (
      select distinct r.id, r.sort_order
        from public.pattern_stop ps
        join public.trip_pattern p on p.id = ps.pattern_id
        join public.route r on r.id = p.route_id
       where ps.stop_id = p_stop_id
         and p.archived_at is null
         and private.route_is_public(r.id)
    ) x
$$;

-- The rider app's routes: a stop follow adds the routes that stop there.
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
              and p.archived_at is null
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
-- 5. Follows: an archived pattern stops nowhere
-- -----------------------------------------------------------------------------

-- A route can be chosen for a follow only where one of its patterns in use
-- stops.
create or replace function private.can_follow_route(p_subscription_id uuid, p_route_id uuid)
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
          and s.device_id = (select auth.uid())
          and p.archived_at is null)
$$;

create or replace function private.nearby_followable_stop(p_device_id uuid, p_stop_id uuid)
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
          and p.archived_at is null
          and private.device_can_see_route(p_device_id, p.route_id))
   order by extensions.st_distance(n.location, o.location), n.id
   limit 1
$$;

-- As in 20261211100000_stop_follows.sql, with archived patterns left out
-- where a follow asks which routes stop at its stop.
create or replace function private.reconcile_follows(p_stop_id uuid default null, p_trip_id uuid default null)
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
          where ps.stop_id = s.stop_id
            and p.archived_at is null)
       and not exists (
         select 1 from public.pattern_stop ps
           join public.trip_pattern p on p.id = ps.pattern_id
          where ps.stop_id = s.stop_id
            and p.archived_at is null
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
          where p.route_id = sr.route_id and ps.stop_id = s.stop_id
            and p.archived_at is null)
     group by sr.subscription_id
  loop
    perform private.remove_follow_routes(r.subscription_id, r.route_ids, 'route_removed');
  end loop;
end;
$$;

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

-- At commit of an archive: the follows at the pattern's stops, as if each
-- stop had left it.
create function private.reconcile_follows_of_archived()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_stop_id uuid;
begin
  -- Shown again (or deleted) before commit: nothing left the pattern.
  if not exists (select 1 from public.trip_pattern p where p.id = new.id and p.archived_at is not null) then
    return null;
  end if;
  for v_stop_id in
    select distinct ps.stop_id from public.pattern_stop ps where ps.pattern_id = new.id order by ps.stop_id
  loop
    perform private.reconcile_follows(p_stop_id => v_stop_id);
  end loop;
  return null;
end;
$$;

create constraint trigger reconcile_follows_archived
  after update of archived_at on public.trip_pattern
  deferrable initially deferred
  for each row
  when (old.archived_at is null and new.archived_at is not null)
  execute function private.reconcile_follows_of_archived();

revoke execute on function
  private.trip_pattern_archive_guard(),
  private.pattern_in_use_guard(),
  private.reconcile_follows_of_archived()
  from public, anon, authenticated;
