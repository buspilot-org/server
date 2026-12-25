-- Route patterns with dates (server#485).
--
-- When a new timetable starts on a date, the old patterns stay: they hold the
-- history. Without dates a stop that was dropped would look served for ever,
-- and follows of the route there would go silent without a word.
--
--   valid_from, valid_until   first and last day; null: always
--
-- An upcoming pattern is readable like any other, with its dates, and can be
-- followed already. One that has ended stays readable too (the day somebody
-- looks at decides which one an app shows), but no longer counts as "stops
-- here": follows that only it served end with a notice.
--
-- The dates always cover the pattern's trips. The last day is one later than
-- the last trip's: a trip past midnight belongs to the day before.
--
-- A timetable draft sets the dates (20270322100000): a new pattern
-- starts on the draft's first day, one that no trip uses from then on ends.
-- A timetable that simply runs out ends no pattern, so nobody loses a follow
-- because the next one was late.

alter table public.trip_pattern
  add column valid_from date,
  add column valid_until date,
  add constraint trip_pattern_dates check (valid_until >= valid_from);
comment on column public.trip_pattern.valid_from is 'First day this pattern is used; null: always (server#485).';
comment on column public.trip_pattern.valid_until is
  'Last day this pattern is used; at least one day after its last trip''s last day, for trips past midnight; null: no end (server#485).';
create index trip_pattern_valid_until_idx on public.trip_pattern (valid_until) where valid_until is not null;

-- In use, or will be: not archived and not over, by the operator's day.
create function private.pattern_in_use(p_operator_id uuid, p_archived_at timestamptz, p_valid_until date)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_archived_at is null
     and (p_valid_until is null
          or p_valid_until >= (select (now() at time zone o.timezone)::date from public.operator o where o.id = p_operator_id))
$$;
revoke execute on function private.pattern_in_use(uuid, timestamptz, date) from public, anon;
grant execute on function private.pattern_in_use(uuid, timestamptz, date) to authenticated;

-- -----------------------------------------------------------------------------
-- The dates cover the trips
-- -----------------------------------------------------------------------------

create function private.widen_pattern_dates(p_pattern_ids uuid[])
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update public.trip_pattern p
     set valid_from = case when p.valid_from is not null then least(p.valid_from, x.first_day) end,
         valid_until = case when p.valid_until is not null then greatest(p.valid_until, x.last_day + 1) end
    from (select t.pattern_id, min(least(c.start_date, e.first_day)) as first_day, max(greatest(c.end_date, e.last_day)) as last_day
            from public.trip t
            join public.service_calendar c on c.id = t.service_calendar_id
            left join lateral (
              select min(ce.start_date) as first_day, max(ce.end_date) as last_day
                from public.calendar_exception ce where ce.calendar_id = c.id and ce.type = 'added') e on true
           where t.pattern_id in (select d.id from public.trip_pattern d
                                   where d.id = any (p_pattern_ids) and (d.valid_from is not null or d.valid_until is not null))
           group by t.pattern_id) x
   where p.id = x.pattern_id and (p.valid_from > x.first_day or p.valid_until < x.last_day + 1)
$$;

create function private.widen_pattern_dates_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ids uuid[];
begin
  if tg_table_name = 'trip_pattern' then
    v_ids := array(
      select n.id from new_rows n join old_rows o on o.id = n.id
       where (n.valid_from, n.valid_until) is distinct from (o.valid_from, o.valid_until)
         and (n.valid_from is not null or n.valid_until is not null));
  elsif tg_table_name = 'trip' then
    v_ids := array(select distinct n.pattern_id from new_rows n);
  elsif tg_table_name = 'service_calendar' then
    v_ids := array(
      select distinct t.pattern_id from new_rows n join public.trip t on t.operator_id = n.operator_id and t.service_calendar_id = n.id);
  else
    v_ids := array(
      select distinct t.pattern_id from new_rows n join public.trip t on t.operator_id = n.operator_id and t.service_calendar_id = n.calendar_id
       where n.type = 'added');
  end if;
  -- A statement trigger also fires for no rows: without this check the update
  -- in widen_pattern_dates would call it for ever.
  if cardinality(v_ids) > 0 then
    perform private.widen_pattern_dates(v_ids);
  end if;
  return null;
end;
$$;
-- A new pattern has no trips yet.
create trigger widen_pattern_dates_upd after update on public.trip_pattern
  referencing old table as old_rows new table as new_rows for each statement execute function private.widen_pattern_dates_trigger();
create trigger widen_pattern_dates_ins after insert on public.trip
  referencing new table as new_rows for each statement execute function private.widen_pattern_dates_trigger();
create trigger widen_pattern_dates_upd after update on public.trip
  referencing new table as new_rows for each statement execute function private.widen_pattern_dates_trigger();
create trigger widen_pattern_dates_upd after update on public.service_calendar
  referencing new table as new_rows for each statement execute function private.widen_pattern_dates_trigger();
create trigger widen_pattern_dates_ins after insert on public.calendar_exception
  referencing new table as new_rows for each statement execute function private.widen_pattern_dates_trigger();
create trigger widen_pattern_dates_upd after update on public.calendar_exception
  referencing new table as new_rows for each statement execute function private.widen_pattern_dates_trigger();

-- -----------------------------------------------------------------------------
-- Which routes stop here: patterns that are not over
-- -----------------------------------------------------------------------------

-- As in 20261213100000, with the last day.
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
          and private.pattern_in_use(p.operator_id, p.archived_at, p.valid_until))
$$;

-- As in 20261224100000, with the last day.
create or replace function private.device_has_route(p_device_id uuid, p_route_id uuid)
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
              and private.pattern_in_use(p.operator_id, p.archived_at, p.valid_until))
      or exists (
           select 1
             from public.subscription s
             join public.trip_instance ti on ti.id = s.trip_instance_id
            where s.device_id = p_device_id and ti.route_id = p_route_id)
$$;

-- As in 20261213100000, with the last day.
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
          and private.pattern_in_use(p.operator_id, p.archived_at, p.valid_until)
          and private.device_can_see_route(p_device_id, p.route_id))
   order by extensions.st_distance(n.location, o.location), n.id
   limit 1
$$;

-- As in 20261213100000, with the last day.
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
         and private.pattern_in_use(p.operator_id, p.archived_at, p.valid_until)
         and private.route_is_public(r.id)
    ) x
$$;

-- As in 20261213100000, with the last day.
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
              and private.pattern_in_use(p.operator_id, p.archived_at, p.valid_until)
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

-- As in 20261221100100, with the last day.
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
            and private.pattern_in_use(p.operator_id, p.archived_at, p.valid_until))
       and not exists (
         select 1 from public.pattern_stop ps
           join public.trip_pattern p on p.id = ps.pattern_id
          where ps.stop_id = s.stop_id
            and private.pattern_in_use(p.operator_id, p.archived_at, p.valid_until)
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

-- As in 20261213100000, with the last day.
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
            and private.pattern_in_use(p.operator_id, p.archived_at, p.valid_until))
       and not exists (
         select 1 from public.pattern_stop ps
           join public.trip_pattern p on p.id = ps.pattern_id
          where ps.stop_id = s.stop_id
            and private.pattern_in_use(p.operator_id, p.archived_at, p.valid_until)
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
            and private.pattern_in_use(p.operator_id, p.archived_at, p.valid_until))
     group by sr.subscription_id
  loop
    perform private.remove_follow_routes(r.subscription_id, r.route_ids, 'route_removed');
  end loop;
end;
$$;

-- The timetable dropped the stop: only patterns that are over stop there, and
-- no extra trip is still to come. False for a stop that never had a last day,
-- and while a pattern archived after the last day may come back.
create function private.stop_dropped(p_stop_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
           select 1 from public.pattern_stop ps join public.trip_pattern p on p.id = ps.pattern_id
            where ps.stop_id = p_stop_id and p.archived_at is null and p.valid_until is not null)
     and not exists (
           select 1 from public.pattern_stop ps join public.trip_pattern p on p.id = ps.pattern_id
            where ps.stop_id = p_stop_id and private.pattern_in_use(p.operator_id, p.archived_at, p.valid_until))
     and not exists (
           select 1 from public.pattern_stop ps join public.trip_pattern p on p.id = ps.pattern_id
            where ps.stop_id = p_stop_id
              and p.archived_at::date >= (
                select max(e.valid_until) from public.pattern_stop es join public.trip_pattern e on e.id = es.pattern_id
                 where es.stop_id = p_stop_id and e.archived_at is null))
     and not exists (
           select 1 from public.trip_instance ti
            where ti.id in (select tis.trip_instance_id from public.trip_instance_stop tis where tis.stop_id = p_stop_id)
              and (ti.status = 'active' or (ti.status = 'planned' and ti.service_date >= current_date - 1)))
     and not exists (
           select 1 from public.pattern_stop ps join public.trip_instance ti on ti.pattern_id = ps.pattern_id
            where ps.stop_id = p_stop_id
              and (ti.status = 'active' or (ti.status = 'planned' and ti.service_date >= current_date - 1)))
$$;

-- As in 20261221100100; a stop that the timetable dropped can not be followed.
create or replace function private.can_follow(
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
      -- Only new follows: one that is there can be paused or changed until it ends.
      and (not private.stop_dropped(p_stop_id)
           or exists (select 1 from public.subscription s
                       where s.device_id = (select auth.uid()) and s.scope = 'stop' and s.stop_id = p_stop_id))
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

-- On the day after a pattern's last day no row changes, so an hourly job ends
-- or narrows the follows that only it served, with the usual notice. By day
-- only: nobody needs to be woken for it. It goes by the follows that are
-- there, so a missed run, a last day set in the past or an extra trip after
-- the last day is made up for.
create function private.end_follows_of_ended_patterns(p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_stop_id uuid;
  v_stops integer := 0;
begin
  for v_stop_id in
    select distinct ps.stop_id
      from public.trip_pattern p
      join public.operator o on o.id = p.operator_id
      join public.pattern_stop ps on ps.pattern_id = p.id
     where p.valid_until < (p_now at time zone o.timezone)::date
       and extract(hour from p_now at time zone o.timezone) between 8 and 19
       and exists (select 1 from public.subscription s where s.stop_id = ps.stop_id and s.scope in ('stop', 'routes'))
     order by ps.stop_id
  loop
    perform private.reconcile_follows(p_stop_id => v_stop_id);
    -- reconcile_follows keeps a stop follow while nothing stops there.
    if private.stop_dropped(v_stop_id) then
      perform private.end_follows(
        array(select s.id from public.subscription s where s.scope = 'stop' and s.stop_id = v_stop_id), 'routes_gone');
    end if;
    v_stops := v_stops + 1;
  end loop;
  return v_stops;
end;
$$;
select cron.schedule('buspilot-end-follows-of-ended-patterns', '12 * * * *', 'select private.end_follows_of_ended_patterns()');

-- -----------------------------------------------------------------------------
-- Timetable drafts set the dates
-- -----------------------------------------------------------------------------

-- As in 20270322100000; a pattern with a last day is not used again.
create or replace function private.timetable_plan(p_draft public.timetable_draft)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_op constant uuid := p_draft.operator_id;
  v_doc constant jsonb := p_draft.content;
  v_from constant date := p_draft.valid_from;
  v_until constant date := p_draft.valid_until;
  v_out jsonb;
begin
  with stops as materialized (
    -- An existing stop by its ID, a new one as "new:<key>".
    select s.*, coalesce(s.stop_id::text, 'new:' || s.key) as ref from private.timetable_stops(v_op, v_doc) s
  ),
  routes as materialized (
    select r ->> 'key' as key, r -> 'name' as name, r ->> 'route_id' as route_id,
           coalesce(lower(r ->> 'route_id'), 'new:' || (r ->> 'key')) as ref
      from jsonb_array_elements(v_doc -> 'routes') r
  ),
  days as materialized (
    select d ->> 'key' as key, d, coalesce((d ->> 'weekdays')::integer, 0) as weekdays,
           d ->> 'holidays' = 'skip' as skip, d ->> 'holidays' = 'also' as also
      from jsonb_array_elements(v_doc -> 'days') d
     where d ->> 'key' in (select t ->> 'days' from jsonb_array_elements(v_doc -> 'trips') t)
  ),
  dates as materialized (
    select g::date as day from generate_series(v_from::timestamp, v_until::timestamp, interval '1 day') g
  ),
  day_dates as materialized (
    select d.key, array_agg(x.day order by x.day) as runs
      from days d cross join dates x where private.timetable_day_runs(d.d, x.day) group by 1
  ),
  -- Two kinds of day that are the same count as one.
  day_kinds as materialized (
    select d.*, r.runs, min(d.key) over (partition by d.weekdays, d.skip, d.also, r.runs) as kind
      from days d join day_dates r on r.key = d.key
  ),
  doc as materialized (
    select t.n - 1 as trip, r.ref as route, (t.v ->> 'direction')::smallint as direction, k.kind,
           nullif(t.v -> 'headsign', 'null') as headsign, x.start, x.stops, x.arr, x.dep
      from jsonb_array_elements(v_doc -> 'trips') with ordinality as t (v, n)
      join routes r on r.key = t.v ->> 'route'
      join day_kinds k on k.key = t.v ->> 'days'
      join (select m.trip, (array_agg(m.arrival order by m.seq))[1] as start, array_agg(s.ref order by m.seq) as stops,
                   array_agg(m.arrival order by m.seq) as arr, array_agg(m.departure order by m.seq) as dep
              from private.timetable_stop_times(v_doc) m join stops s on s.key = m.stop_key group by 1) x on x.trip = t.n - 1
  ),
  own as materialized (
    select t.id, p.route_id::text as route, p.direction, t.headsign, t.service_calendar_id as calendar_id, x.stops,
           array(select t.start_time + a from unnest(x.arr) with ordinality u (a, n) order by n) as arr,
           array(select t.start_time + a from unnest(x.dep) with ordinality u (a, n) order by n) as dep
      from private.timetable_running_trips(v_op, p_draft.route_ids, v_from) t
      join public.trip_pattern p on p.id = t.pattern_id
      left join lateral (
        select array_agg(ps.stop_id::text order by ps.stop_sequence) as stops, array_agg(ps.arrival_offset order by ps.stop_sequence) as arr,
               array_agg(ps.departure_offset order by ps.stop_sequence) as dep
          from public.pattern_stop ps where ps.pattern_id = t.pattern_id) x on true
  ),
  -- A calendar that runs as one of the kinds of day, as long as it lasts.
  own_calendars as materialized (
    select c.id, c.end_date,
           (select min(k.kind) from day_kinds k
             where k.weekdays = c.weekdays and k.skip = c.skip_national_holidays and k.also = c.run_on_national_holidays
               and c.end_date >= v_from
               and array(select u from unnest(k.runs) u where u <= c.end_date order by u)
                 = array(select x.day from dates x where x.day <= c.end_date
                            and private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays,
                                                         c.run_on_national_holidays, x.day)
                          order by x.day)) as kind
      from public.service_calendar c where c.id in (select o.calendar_id from own o)
  ),
  own_k as materialized (
    select o.*, c.kind, row_number() over (partition by o.route, o.stops, o.arr, o.dep, c.kind, o.direction, o.headsign order by o.id) as n
      from own o join own_calendars c on c.id = o.calendar_id
  ),
  doc_k as materialized (
    select d.*, row_number() over (partition by d.route, d.stops, d.arr, d.dep, d.kind, d.direction, d.headsign order by d.trip) as n from doc d
  ),
  -- Exactly the same trip first; then one where only one side names the
  -- direction, or the document has no headsign.
  exact as materialized (
    select d.trip, o.id, o.calendar_id, o.kind
      from doc_k d
      join own_k o on o.route = d.route and o.stops = d.stops and o.arr = d.arr and o.dep = d.dep and o.kind = d.kind and o.n = d.n
                  and o.direction is not distinct from d.direction and o.headsign is not distinct from d.headsign
  ),
  doc_n as (
    select d.trip, d.route, d.stops, d.arr, d.dep, d.kind, d.direction, d.headsign,
           row_number() over (partition by d.route, d.stops, d.arr, d.dep, d.kind order by d.direction, d.headsign, d.trip) as n
      from doc_k d where d.trip not in (select e.trip from exact e)
  ),
  own_n as (
    select o.id, o.calendar_id, o.route, o.stops, o.arr, o.dep, o.kind, o.direction, o.headsign,
           row_number() over (partition by o.route, o.stops, o.arr, o.dep, o.kind order by o.direction, o.headsign, o.id) as n
      from own_k o where o.id not in (select e.id from exact e)
  ),
  same as materialized (
    select e.* from exact e
    union all
    select d.trip, o.id, o.calendar_id, o.kind
      from doc_n d
      join own_n o on o.route = d.route and o.stops = d.stops and o.arr = d.arr and o.dep = d.dep and o.kind = d.kind and o.n = d.n
     where (d.direction = o.direction or d.direction is null or o.direction is null)
       and (d.headsign is null or d.headsign = o.headsign)
  ),
  fresh as materialized (
    select d.*, array(select a - d.start from unnest(d.arr) with ordinality u (a, n) order by n) as arr0,
           array(select a - d.start from unnest(d.dep) with ordinality u (a, n) order by n) as dep0
      from doc d where not exists (select 1 from same s where s.trip = d.trip)
  ),
  ending as materialized (
    select o.id, o.calendar_id from own o where not exists (select 1 from same s where s.id = o.id)
  ),
  own_patterns as materialized (
    select p.id, p.route_id::text as route, p.direction, p.name, p.shape_id, p.archived_at, p.valid_until, p.updated_at, x.*
      from public.trip_pattern p
     cross join lateral (
       select array_agg(ps.stop_id::text order by ps.stop_sequence) as stops, array_agg(ps.arrival_offset order by ps.stop_sequence) as arr0,
              array_agg(ps.departure_offset order by ps.stop_sequence) as dep0
         from public.pattern_stop ps where ps.pattern_id = p.id) x
     where p.operator_id = v_op and p.route_id = any (p_draft.route_ids)
  ),
  patterns as materialized (
    select f.route, f.direction, f.stops, f.arr0, f.dep0, row_number() over (order by min(f.trip)) as n
      from fresh f group by 1, 2, 3, 4, 5
  ),
  -- Calendars whose trips end or run on as a kind of day; not those that
  -- already do exactly that.
  calendar_groups as (
    select g.calendar_id, g.kind, array_agg(g.id order by g.id) as trip_ids
      from (select e.calendar_id, null::text as kind, e.id from ending e
            union all
            select s.calendar_id, s.kind, s.id from same s) g
      join public.service_calendar c on c.id = g.calendar_id
     where g.kind is null
        or c.end_date <> v_until
        or exists (select 1 from public.calendar_exception e where e.calendar_id = c.id and e.end_date > v_until)
     group by 1, 2
  ),
  calendar_changes as (
    select g.*,
           -- One group may change the calendar itself, if nothing else uses it.
           row_number() over (partition by g.calendar_id order by cardinality(g.trip_ids) desc, g.kind nulls last) > 1
             or (select count(*) from public.trip t where t.operator_id = v_op and t.service_calendar_id = g.calendar_id)
                > sum(cardinality(g.trip_ids)) over (partition by g.calendar_id) as copy
      from calendar_groups g
  )
  select jsonb_build_object(
    'stops', (select coalesce(jsonb_agg(jsonb_build_object('key', s.key, 'name', s.name, 'lat', s.lat, 'lng', s.lng) order by s.key), '[]')
                from stops s where s.stop_id is null),
    'routes', (select coalesce(jsonb_agg(jsonb_build_object('key', r.key, 'name', r.name) order by r.key), '[]')
                 from routes r where r.route_id is null and exists (select 1 from doc d where d.route = r.ref)),
    'days', (select coalesce(jsonb_agg(distinct f.kind), '[]') from fresh f),
    'patterns', (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                          'n', p.n, 'route', p.route, 'direction', p.direction, 'pattern_id', u.id, 'line_from', l.id, 'name', l2.name))
                          || case when u.id is null then jsonb_build_object('stops', p.stops, 'arr', p.arr0, 'dep', p.dep0) else '{}' end
                          order by p.n), '[]')
                   from patterns p
                   left join lateral (
                     select o.id from own_patterns o
                      where o.route = p.route and o.archived_at is null and o.valid_until is null and o.stops = p.stops and o.arr0 = p.arr0 and o.dep0 = p.dep0
                        and (o.direction = p.direction or o.direction is null or p.direction is null)
                      order by o.direction is not distinct from p.direction desc, o.shape_id is not null desc, o.id limit 1) u on true
                   left join lateral (
                     select o.id from own_patterns o
                      where u.id is null and o.route = p.route and o.stops = p.stops and o.shape_id is not null
                      order by o.archived_at is null desc, o.updated_at desc, o.id limit 1) l on true
                   left join lateral (
                     select o.name from own_patterns o
                      where u.id is null and o.route = p.route and o.stops = p.stops
                      order by o.archived_at is null desc, o.updated_at desc, o.id limit 1) l2 on true),
    'trips', (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                       'trip', f.trip, 'pattern', p.n, 'days', f.kind, 'start', f.start, 'headsign', f.headsign)) order by f.trip), '[]')
                from fresh f
                join patterns p on p.route = f.route and p.direction is not distinct from f.direction
                               and p.stops = f.stops and p.arr0 = f.arr0 and p.dep0 = f.dep0),
    'unchanged', (select coalesce(jsonb_agg(jsonb_build_object('trip', s.trip, 'trip_id', s.id) order by s.trip), '[]') from same s),
    'ending', (select coalesce(jsonb_agg(e.id order by e.id), '[]') from ending e),
    'calendars', (select coalesce(jsonb_agg(jsonb_build_object(
                           'calendar_id', c.calendar_id, 'days', c.kind, 'trip_ids', c.trip_ids, 'copy', c.copy)
                           order by c.calendar_id, c.kind nulls first), '[]') from calendar_changes c))
    into v_out;
  return v_out;
end;
$$;

-- As in 20270322100000; patterns it ended get their last day from before, or none.
create or replace function private.undo_timetable_draft(p_draft public.timetable_draft)
returns void
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_change jsonb;
  v_id uuid;
  v_from uuid;
begin
  -- The last days first: a calendar that gets its old days back widens them.
  update public.trip_pattern p set valid_until = (e ->> 'before')::date
    from jsonb_array_elements(p_draft.changes -> 'patterns_ended') e
   where p.operator_id = p_draft.operator_id and p.id = (e ->> 'id')::uuid
     -- Not a last day that somebody set by hand since.
     and p.valid_until = p_draft.valid_from;
  -- Then calendars that were changed themselves: a copy goes back to its
  -- original only if that is as it was.
  for v_change in select value from jsonb_array_elements(p_draft.changes -> 'calendar_changes')
                   order by value ->> 'copy_of' is not null, value ->> 'calendar_id' loop
    v_id := (v_change ->> 'calendar_id')::uuid;
    v_from := (v_change ->> 'copy_of')::uuid;
    if v_from is not null and private.timetable_calendar(v_from) = v_change -> 'before' then
      update public.trip t set service_calendar_id = v_from
       where t.operator_id = p_draft.operator_id and t.service_calendar_id = v_id;
      delete from public.service_calendar c where c.id = v_id;
    else
      -- Its own calendar, or a copy whose original was changed meanwhile.
      perform private.set_timetable_calendar(v_id, v_change -> 'before');
    end if;
  end loop;
  delete from public.trip t
   where t.operator_id = p_draft.operator_id and t.id in (select v::uuid from jsonb_array_elements_text(p_draft.changes -> 'trips') v);
  -- A pattern with a line or a drive that recorded one is archived instead: a
  -- corrected timetable takes the line over from there (line_from).
  update public.trip_pattern p set archived_at = clock_timestamp()
   where p.operator_id = p_draft.operator_id and p.archived_at is null
     and p.id in (select v::uuid from jsonb_array_elements_text(p_draft.changes -> 'patterns') v)
     and (exists (select 1 from public.route_recording rr where rr.operator_id = p.operator_id and rr.pattern_id = p.id and rr.status <> 'discarded')
          or (p.shape_id is not null and not exists (
                select 1 from public.trip_pattern o
                 where o.operator_id = p.operator_id and o.route_id = p.route_id and o.shape_id = p.shape_id
                   and o.id not in (select v::uuid from jsonb_array_elements_text(p_draft.changes -> 'patterns') v))));
  delete from public.trip_pattern p
   where p.operator_id = p_draft.operator_id and p.archived_at is null
     and p.id in (select v::uuid from jsonb_array_elements_text(p_draft.changes -> 'patterns') v);
  delete from public.service_calendar c
   where c.operator_id = p_draft.operator_id and c.id in (select v::uuid from jsonb_array_elements_text(p_draft.changes -> 'calendars') v);
  update public.timetable_draft d set status = 'taken_back', closed_at = clock_timestamp(), closed_by = (select auth.uid())
   where d.id = p_draft.id;
end;
$$;

-- As in 20270322100000; new patterns get their first day, unused ones their last.
create or replace function public.apply_timetable_draft(p_id uuid, p_fingerprint text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_draft public.timetable_draft := private.timetable_draft_for(p_id, true, 'open');
  v_op uuid := v_draft.operator_id;
  v_p record;
  v_plan jsonb;
  v_today date;
  v_stops jsonb;
  v_routes jsonb;
  v_calendars jsonb;
  v_patterns jsonb;
  v_trips uuid[];
  v_ended jsonb;
  v_change jsonb;
  v_days jsonb;
  v_before jsonb;
  v_id uuid;
  v_calendar_changes jsonb := '[]';
  v_changes jsonb;
begin
  -- Edits by hand wait until this is done, or are seen by the calculation.
  perform 1 from public.trip_pattern p where p.operator_id = v_op and p.route_id = any (v_draft.route_ids) order by p.id for update;
  perform 1 from public.service_calendar c
    where c.id in (select t.service_calendar_id from private.timetable_running_trips(v_op, v_draft.route_ids, v_draft.valid_from) t)
    order by c.id for update;

  v_p := private.prepare_timetable_draft(v_draft);
  v_plan := v_p.plan;
  if v_plan is not null and v_p.fingerprint is distinct from p_fingerprint then
    raise exception 'the timetable changed since the preview'
      using errcode = 'serialization_failure', hint = 'timetable:preview_again';
  end if;
  if v_plan is null or exists (
       select 1 from jsonb_array_elements(v_p.checks) c where c ->> 'level' = 'question' and c -> 'answered' = 'false') then
    raise exception 'timetable draft has open points' using errcode = 'check_violation', hint = 'timetable:open_points';
  end if;
  v_today := private.timetable_today(v_op);

  -- New rows get their IDs here: {"<reference in the plan>": "<id>"}.
  select coalesce(jsonb_object_agg('new:' || (s ->> 'key'), gen_random_uuid()), '{}') into v_stops from jsonb_array_elements(v_plan -> 'stops') s;
  select coalesce(jsonb_object_agg('new:' || (r ->> 'key'), gen_random_uuid()), '{}') into v_routes from jsonb_array_elements(v_plan -> 'routes') r;
  select coalesce(jsonb_object_agg(d, gen_random_uuid()), '{}') into v_calendars from jsonb_array_elements_text(v_plan -> 'days') d;
  select coalesce(jsonb_object_agg(p ->> 'n', coalesce((p ->> 'pattern_id')::uuid, gen_random_uuid())), '{}') into v_patterns
    from jsonb_array_elements(v_plan -> 'patterns') p;

  insert into public.stop (id, operator_id, name, location)
  select (v_stops ->> ('new:' || (s ->> 'key')))::uuid, v_op, s -> 'name',
         extensions.st_setsrid(extensions.st_makepoint((s ->> 'lng')::double precision, (s ->> 'lat')::double precision), 4326)::extensions.geography
    from jsonb_array_elements(v_plan -> 'stops') s;
  insert into public.route (id, operator_id, name, sort_order)
  select (v_routes ->> ('new:' || (r.v ->> 'key')))::uuid, v_op, r.v -> 'name',
         (select coalesce(max(o.sort_order), 0) from public.route o where o.operator_id = v_op) + r.n
    from jsonb_array_elements(v_plan -> 'routes') with ordinality r (v, n);

  -- Calendars of trips that end, or that run on in the new timetable. Copies
  -- first: the original is still as it was.
  for v_change in select c from jsonb_array_elements(v_plan -> 'calendars') c order by (c ->> 'copy')::boolean desc, c ->> 'calendar_id' loop
    v_id := (v_change ->> 'calendar_id')::uuid;
    v_before := private.timetable_calendar(v_id);
    if (v_change ->> 'copy')::boolean then
      insert into public.service_calendar (operator_id, name, weekdays, start_date, end_date, skip_national_holidays, run_on_national_holidays)
      select c.operator_id, c.name, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, c.run_on_national_holidays
        from public.service_calendar c where c.id = v_id
      returning id into v_id;
      insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type, reason)
      select e.operator_id, v_id, e.start_date, e.end_date, e.type, e.reason
        from public.calendar_exception e where e.calendar_id = (v_change ->> 'calendar_id')::uuid;
      update public.trip t set service_calendar_id = v_id
       where t.operator_id = v_op and t.id in (select v::uuid from jsonb_array_elements_text(v_change -> 'trip_ids') v);
    end if;
    -- Until the day before as it was; from the first day on as the kind of
    -- day, or not at all.
    v_days := v_before || jsonb_build_object('exceptions', (
      select coalesce(jsonb_agg(e || jsonb_build_object('end_date', least((e ->> 'end_date')::date, v_draft.valid_from - 1))), '[]')
        from jsonb_array_elements(v_before -> 'exceptions') e where (e ->> 'start_date')::date < v_draft.valid_from));
    if v_change ->> 'days' is not null then
      select v_days || jsonb_build_object('end_date', v_draft.valid_until,
                         'exceptions', v_days -> 'exceptions' || private.timetable_day_exceptions(d, v_draft.valid_from, v_draft.valid_until))
        into v_days from jsonb_array_elements(v_draft.content -> 'days') d where d ->> 'key' = v_change ->> 'days';
    elsif (v_before ->> 'start_date')::date < v_draft.valid_from then
      v_days := v_days || jsonb_build_object('end_date', least((v_before ->> 'end_date')::date, v_draft.valid_from - 1));
    else
      -- It had not started: no weekday is left, only extra days before.
      v_days := v_days || jsonb_build_object('start_date', v_draft.valid_from - 1, 'end_date', v_draft.valid_from - 1,
                                             'weekdays', 0, 'skip', true, 'also', false);
    end if;
    perform private.set_timetable_calendar(v_id, v_days);
    v_calendar_changes := v_calendar_changes || jsonb_build_object(
      'calendar_id', v_id, 'copy_of', case when (v_change ->> 'copy')::boolean then v_change ->> 'calendar_id' end, 'before', v_before);
  end loop;
  -- A run of an ending trip that was made ahead and has not started.
  delete from public.trip_instance ti
   where ti.operator_id = v_op and ti.status = 'planned' and ti.service_date >= v_draft.valid_from
     and ti.trip_id in (select v::uuid from jsonb_array_elements_text(v_plan -> 'ending') v);

  insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays, run_on_national_holidays)
  select (v_calendars ->> (d ->> 'key'))::uuid, v_op, d ->> 'name', coalesce((d ->> 'weekdays')::smallint, 0::smallint),
         v_draft.valid_from, v_draft.valid_until, d ->> 'holidays' = 'skip', d ->> 'holidays' = 'also'
    from jsonb_array_elements(v_draft.content -> 'days') d where v_calendars ? (d ->> 'key');
  insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type, reason)
  select v_op, (v_calendars ->> (d ->> 'key'))::uuid, (e ->> 'start_date')::date, (e ->> 'end_date')::date,
         (e ->> 'type')::public.calendar_exception_type, e ->> 'reason'
    from jsonb_array_elements(v_draft.content -> 'days') d
   cross join lateral jsonb_array_elements(private.timetable_day_exceptions(d, v_draft.valid_from, v_draft.valid_until)) e
   where v_calendars ? (d ->> 'key');

  insert into public.trip_pattern (id, operator_id, route_id, name, direction, shape_id, valid_from)
  select (v_patterns ->> (p ->> 'n'))::uuid, v_op, coalesce(v_routes ->> (p ->> 'route'), p ->> 'route')::uuid,
         left(coalesce(p ->> 'name', a.name || ' → ' || b.name), 200), (p ->> 'direction')::smallint,
         (select l.shape_id from public.trip_pattern l where l.id = (p ->> 'line_from')::uuid), v_draft.valid_from
    from jsonb_array_elements(v_plan -> 'patterns') p
    left join lateral (select coalesce(s.name ->> 'ja', s.name ->> 'en', (select min(e.value) from jsonb_each_text(s.name) e)) as name
                         from public.stop s where s.id = coalesce(v_stops ->> (p -> 'stops' ->> 0), p -> 'stops' ->> 0)::uuid) a on true
    left join lateral (select coalesce(s.name ->> 'ja', s.name ->> 'en', (select min(e.value) from jsonb_each_text(s.name) e)) as name
                         from public.stop s where s.id = coalesce(v_stops ->> (p -> 'stops' ->> -1), p -> 'stops' ->> -1)::uuid) b on true
   where p ->> 'pattern_id' is null;
  insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset, dist_along_shape)
  select v_op, (v_patterns ->> (p.v ->> 'n'))::uuid, s.n, coalesce(v_stops ->> s.ref, s.ref)::uuid,
         (p.v -> 'arr' ->> (s.n - 1)::integer)::integer, (p.v -> 'dep' ->> (s.n - 1)::integer)::integer, l.dist
    from jsonb_array_elements(v_plan -> 'patterns') p (v)
   cross join lateral jsonb_array_elements_text(p.v -> 'stops') with ordinality s (ref, n)
    left join (select ps.pattern_id, row_number() over (partition by ps.pattern_id order by ps.stop_sequence) as n, ps.dist_along_shape as dist
                 from public.pattern_stop ps
                where ps.pattern_id in (select (x ->> 'line_from')::uuid from jsonb_array_elements(v_plan -> 'patterns') x)) l
      on l.pattern_id = (p.v ->> 'line_from')::uuid and l.n = s.n
   where p.v ->> 'pattern_id' is null;
  -- This trigger looks for runs of the pattern, once per stop. New patterns
  -- have none, so it is quick now and slow once today's runs are there.
  set constraints public.sync_pattern_stop_events immediate;
  set constraints public.sync_pattern_stop_events deferred;
  -- A drive for a timetable that was taken back, not decided yet: its line is
  -- for the pattern with the same stops now.
  if cardinality(v_p.takes_back) > 0 then
    update public.route_recording rr set pattern_id = n.id
      from public.trip_pattern o
     cross join lateral (
       select p.id from public.trip_pattern p
        where p.operator_id = v_op and p.route_id = o.route_id and p.archived_at is null
          and array(select ps.stop_id from public.pattern_stop ps where ps.pattern_id = p.id order by ps.stop_sequence)
            = array(select ps.stop_id from public.pattern_stop ps where ps.pattern_id = o.id order by ps.stop_sequence)
        order by p.shape_id is not null, p.id limit 1) n
     where rr.operator_id = v_op and rr.status in ('recording', 'review') and o.id = rr.pattern_id and o.archived_at is not null
       and o.id in (select v::uuid from public.timetable_draft d cross join lateral jsonb_array_elements_text(d.changes -> 'patterns') v
                     where d.id = any (v_p.takes_back));
  end if;

  with made as (
    insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time, headsign)
    select v_op, (v_patterns ->> (t ->> 'pattern'))::uuid, (v_calendars ->> (t ->> 'days'))::uuid, (t ->> 'start')::integer, t -> 'headsign'
      from jsonb_array_elements(v_plan -> 'trips') t
    returning id
  )
  select coalesce(array_agg(id order by id), '{}') into v_trips from made;

  -- Patterns of these routes that no trip uses from the first day on.
  with going as (
    select p.id, p.valid_until as before
      from public.trip_pattern p
     where p.operator_id = v_op and p.route_id = any (v_draft.route_ids) and p.archived_at is null
       and (p.valid_until is null or p.valid_until > v_draft.valid_from)
       and (p.valid_from is null or p.valid_from <= v_draft.valid_from)
       and p.id not in (select t.pattern_id from private.timetable_running_trips(v_op, v_draft.route_ids, v_draft.valid_from) t)
  ), ended as (
    update public.trip_pattern p set valid_until = v_draft.valid_from from going g where p.id = g.id
    returning p.id, g.before
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'before', before) order by id), '[]') into v_ended from ended;

  v_changes := jsonb_build_object(
    'trips', to_jsonb(v_trips),
    'patterns_ended', v_ended,
    'patterns', (select coalesce(jsonb_agg(v_patterns -> (p ->> 'n')), '[]') from jsonb_array_elements(v_plan -> 'patterns') p where p ->> 'pattern_id' is null),
    'calendars', (select coalesce(jsonb_agg(c.value), '[]') from jsonb_each(v_calendars) c),
    'calendar_changes', v_calendar_changes,
    'ending', v_plan -> 'ending',
    'stops', (select coalesce(jsonb_agg(s.value), '[]') from jsonb_each(v_stops) s),
    'routes', (select coalesce(jsonb_agg(r.value), '[]') from jsonb_each(v_routes) r));
  v_changes := v_changes || jsonb_build_object('state', private.timetable_applied_state(v_op, v_changes));
  update public.timetable_draft d
     set status = 'applied', applied_at = clock_timestamp(), applied_by = (select auth.uid()), changes = v_changes,
         route_ids = d.route_ids || array(select v::uuid from jsonb_array_elements_text(v_changes -> 'routes') v)
   where d.id = v_draft.id;

  -- Today's and tomorrow's runs of a first timetable, without waiting for the
  -- hourly job.
  if v_draft.valid_from <= v_today + 1 then
    perform private.create_trip_instances(v_today, v_today + 1, v_op);
  end if;
  return jsonb_build_object('id', v_draft.id, 'new', cardinality(v_trips), 'unchanged', jsonb_array_length(v_plan -> 'unchanged'),
                            'ending', jsonb_array_length(v_plan -> 'ending'), 'taken_back', to_jsonb(v_p.takes_back));
end;
$$;

revoke execute on function
  private.widen_pattern_dates(uuid[]), private.widen_pattern_dates_trigger(), private.end_follows_of_ended_patterns(timestamptz), private.stop_dropped(uuid)
from public, anon, authenticated;
