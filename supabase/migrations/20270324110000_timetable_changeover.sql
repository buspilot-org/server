-- A new timetable takes follows and shifts along (server#487).
--
-- A rider who follows "the 7:32 bus" must not go silent when that trip ends
-- with the old timetable, and a weekly shift must not lose its trips.
--
--   Pairs   The plan of a draft pairs each ending trip with the one that takes
--           over: same route, direction and weekdays, at least two stops
--           in common, nearest time at the first of them, at most 15 minutes
--           apart. Two ending trips may have the same one. An editor changes a pair in timetable_draft.answers:
--           "pair:<ending trip's id>": <number of the trip in the document>,
--           or null for none.
--   Shifts  With "apply": weekly shifts get the new trip too (the calendars
--           decide which one runs), days changed by hand get it in place.
--   Follows On the first day, by a job: private.move_timetable_follows.
--
-- private.timetable_changeover_ready() stays false here: the apps have to know
-- the dates of patterns and the notice "moved" first.

alter table public.follow_notice
  add column new_subscription_id uuid,
  add column new_trip_id uuid,
  add column new_trip_stop_time integer;
comment on column public.follow_notice.new_subscription_id is 'Kind moved: the follow that takes over (server#487).';
comment on column public.follow_notice.new_trip_id is 'Kind moved: the trip it follows now.';
comment on column public.follow_notice.new_trip_stop_time is
  'Kind moved: that trip''s time at the stop, seconds after midnight of the service day, as trip_stop_time is for the old one.';

alter table public.timetable_draft add column follows_moved_at timestamptz;
comment on column public.timetable_draft.follows_moved_at is
  'When the changeover was finished, some days after the first day; null: still to come (server#487).';
comment on column public.timetable_draft.answers is
  'Answers to questions, by the id of the check; and changed pairs: "pair:<ending trip''s id>" with the number of the trip in the document, or null for none.';
create index follow_notice_subscription_id_idx on public.follow_notice (subscription_id);
create index timetable_draft_follows_idx on public.timetable_draft (valid_from) where status = 'applied' and follows_moved_at is null;

-- Notices that wait for the morning. No client reads them.
create table private.follow_notice_later (
  id uuid primary key,
  device_id uuid not null references public.device (id) on delete cascade,
  send_at timestamptz not null,
  notice jsonb not null
);
create index follow_notice_later_send_at_idx on private.follow_notice_later (send_at);
create index follow_notice_later_device_id_idx on private.follow_notice_later (device_id);
alter table private.follow_notice_later enable row level security;

-- -----------------------------------------------------------------------------
-- Pairs
-- -----------------------------------------------------------------------------

-- As in 20270323100000, with the pairs.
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
  -- The trip of the document that takes over from an ending one. Compared by
  -- the time at the first stop both serve, not by the start: the new trip may
  -- begin at another stop. A stop that is served twice counts the first time.
  ending_times as materialized (
    select e.id, o.route, o.direction, c.weekdays, c.skip_national_holidays as skip, c.run_on_national_holidays as also,
           u.n, u.stop, o.arr[u.n] as at
      from ending e
      join own o on o.id = e.id
      join public.service_calendar c on c.id = o.calendar_id
     cross join lateral unnest(o.stops) with ordinality u (stop, n)
     where array_position(o.stops, u.stop) = u.n
  ),
  doc_times as materialized (
    -- In quarters of an hour, each also in the ones beside it, for a quick join.
    select d.trip, d.route, d.direction, k.weekdays, k.skip, k.also, u.n, u.stop, d.arr[u.n] as at, d.arr[u.n] / 900 + q.q as quarter
      from doc d
      join days k on k.key = d.kind
     cross join lateral unnest(d.stops) with ordinality u (stop, n)
     cross join (values (-1), (0), (1)) q (q)
     where exists (select 1 from ending) and array_position(d.stops, u.stop) = u.n
  ),
  close as materialized (
    select e.id, n.trip, e.n, n.n as doc_n, n.at - e.at as diff, (n.skip, n.also) = (e.skip, e.also) as holidays,
           coalesce(n.direction = e.direction, false) as same_way
      from ending_times e
      join doc_times n on n.route = e.route and n.weekdays = e.weekdays and n.stop = e.stop and n.quarter = e.at / 900
                      and abs(n.at - e.at) <= 900
                      and (n.direction = e.direction or n.direction is null or e.direction is null)
  ),
  nearest as materialized (
    select distinct on (x.id) x.id, x.trip
      from close x
      join own o on o.id = x.id
      join doc d on d.trip = x.trip
     -- The first stop both serve, not just any that is close in time.
     where not (o.stops[1:x.n - 1] && d.stops)
       -- And they go on together to another one: not trips that only meet.
       and o.stops[x.n + 1:] && d.stops[x.doc_n + 1:]
     -- Without a direction on both sides the same stops come first: a loop the
     -- other way round passes them too.
     order by x.id, x.same_way or o.stops = d.stops desc, abs(x.diff), x.holidays desc, x.diff, x.trip
  ),
  -- Changed by an editor: null for none.
  chosen as materialized (
    select o.id, o.route, p_draft.answers -> ('pair:' || o.id) as answer
      from ending e join own o on o.id = e.id where p_draft.answers ? ('pair:' || e.id)
  ),
  pairs as materialized (
    select x.id, x.trip, t.diff
      from (select e.id, case when c.answer = 'null' then null else coalesce(d.trip, a.trip) end as trip
              from ending e
              left join nearest a on a.id = e.id
              left join chosen c on c.id = e.id
              left join doc d on d.route = c.route and to_jsonb(d.trip) = c.answer) x
      join doc d on d.trip = x.trip
      join own o on o.id = x.id
      left join lateral (
        select d.arr[n.n] - o.arr[u.n] as diff
          from unnest(o.stops) with ordinality u (stop, n) join unnest(d.stops) with ordinality n (stop, n) on n.stop = u.stop
         order by u.n, n.n limit 1) t on true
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
    'pairs', (select coalesce(jsonb_agg(jsonb_build_object('trip_id', p.id, 'trip', p.trip, 'minutes', round(p.diff / 60.0)) order by p.id), '[]') from pairs p),
    'calendars', (select coalesce(jsonb_agg(jsonb_build_object(
                           'calendar_id', c.calendar_id, 'days', c.kind, 'trip_ids', c.trip_ids, 'copy', c.copy)
                           order by c.calendar_id, c.kind nulls first), '[]') from calendar_changes c))
    into v_out;
  return v_out;
end;
$$;

-- As in 20270322100000, with the trips of a weekly shift.
create or replace function private.timetable_plan_limits(p_operator_id uuid, p_plan jsonb)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with made (table_name, n) as (
    select 'stop', jsonb_array_length(p_plan -> 'stops')
    union all select 'route', jsonb_array_length(p_plan -> 'routes')
    union all select 'trip', jsonb_array_length(p_plan -> 'trips')
    union all select 'trip_pattern', (select count(*)::integer from jsonb_array_elements(p_plan -> 'patterns') p where p ->> 'pattern_id' is null)
    union all select 'service_calendar', jsonb_array_length(p_plan -> 'days')
                       + (select count(*)::integer from jsonb_array_elements(p_plan -> 'calendars') c where (c ->> 'copy')::boolean)
  ),
  had (table_name, n) as (
    select 'stop', count(*) from public.stop x where x.operator_id = p_operator_id
    union all select 'route', count(*) from public.route x where x.operator_id = p_operator_id
    union all select 'trip', count(*) from public.trip x where x.operator_id = p_operator_id
    union all select 'trip_pattern', count(*) from public.trip_pattern x where x.operator_id = p_operator_id
    union all select 'service_calendar', count(*) from public.service_calendar x where x.operator_id = p_operator_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('level', 'must_fix', 'code', 'too_many', 'id', 'too_many:' || x.key,
                                               'limit', x.key, 'max', x.max, 'count', x.n) order by x.key), '[]')
    from (select l.key, l.max_rows as max, h.n + m.n as n
            from made m join had h using (table_name) join private.operator_row_limit l using (table_name)
           where m.n > 0 and not l.per_day and h.n + m.n > l.max_rows
          union all
          -- Weekly shifts keep the ending trip until the changeover is over.
          select 'trips_per_weekly_shift', 200, max(w.n)
            from (select wt.weekly_shift_id, count(distinct wt.trip_id) + count(distinct p.trip) as n
                    from (select wt.weekly_shift_id, x -> 'trip' as trip
                            from jsonb_array_elements(p_plan -> 'pairs') x
                            join public.weekly_shift_trip wt on wt.operator_id = p_operator_id and wt.trip_id = (x ->> 'trip_id')::uuid) p
                    join public.weekly_shift_trip wt on wt.weekly_shift_id = p.weekly_shift_id
                   group by 1) w
          having max(w.n) > 200
          union all
          select 'new_patterns_per_draft', 1000, m.n from made m where m.table_name = 'trip_pattern' and m.n > 1000) x
$$;

-- -----------------------------------------------------------------------------
-- Shifts
-- -----------------------------------------------------------------------------

-- Planned shifts from a day on that the weekly plan leaves alone (changed or
-- made by hand) and that have one of these trips.
create function private.timetable_shift_days(p_operator_id uuid, p_trip_ids uuid[], p_from date)
returns table (planned_shift_id uuid, service_date date, trip_id uuid)
language sql
stable
set search_path = ''
as $$
  select ps.id, ps.service_date, x.trip_id
    from (select tt.planned_shift_id, tt.trip_id from public.planned_shift_timetable_trip tt
           where tt.operator_id = p_operator_id and tt.trip_id = any (p_trip_ids)
          union
          select pst.planned_shift_id, ti.trip_id
            from public.trip_instance ti join public.planned_shift_trip pst on pst.trip_instance_id = ti.id
           where ti.operator_id = p_operator_id and ti.trip_id = any (p_trip_ids) and ti.service_date >= p_from and ti.status = 'planned') x
    join public.planned_shift ps on ps.id = x.planned_shift_id
   where ps.service_date >= p_from and ps.starts_at > now() and (ps.weekly_shift_id is null or ps.changed_by_hand)
$$;

-- Whether a trip of the document runs on a day.
create function private.timetable_doc_trip_runs(p_content jsonb, p_trip integer, p_day date)
returns boolean
language sql
stable
set search_path = ''
as $$
  select private.timetable_day_runs(d, p_day)
    from jsonb_array_elements(p_content -> 'days') d where d ->> 'key' = p_content -> 'trips' -> p_trip ->> 'days'
$$;

-- As fill_planned_shifts and save_weekly_shift: one after the other.
create function private.lock_weekly_shifts(p_operator_id uuid)
returns void
language sql
volatile
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('weekly_shift:' || p_operator_id::text, 0));
$$;

-- What a trip is known by once it is gone.
create function private.timetable_trip_mark(p_trip_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('trip_id', t.id, 'route_id', p.route_id, 'direction', p.direction, 'start', t.start_time, 'weekdays', c.weekdays,
           'holidays', case when c.skip_national_holidays then 'skip' when c.run_on_national_holidays then 'also' else 'weekday' end,
           'dates', (select string_agg(concat_ws(',', e.start_date, e.end_date, e.type), ';' order by e.start_date, e.end_date, e.type::text)
                       from public.calendar_exception e where e.calendar_id = c.id),
           'stops', (select jsonb_agg(ps.stop_id order by ps.stop_sequence) from public.pattern_stop ps where ps.pattern_id = p.id))
    from public.trip t
    join public.trip_pattern p on p.id = t.pattern_id
    join public.service_calendar c on c.id = t.service_calendar_id
   where t.id = p_trip_id
$$;

-- Usual buses ("vehicle_id") and shifts ("weekly_shift", or "planned_shift"
-- and "date") of the drafts this one takes back, each with "trip": the same
-- trip in this document, else the nearest of the same weekdays from the same
-- first stop at most 15 minutes away, else null. Other stops count as five
-- minutes more. A kind of day with single dates only has to be the same.
create function private.timetable_remembered(p_draft public.timetable_draft, p_taken_back uuid[])
returns jsonb
language sql
stable
set search_path = ''
as $$
  with had as materialized (
    select row_number() over () as id, x.v, x.v ->> 'route_id' as route, (x.v ->> 'direction')::smallint as direction, (x.v ->> 'weekdays')::integer as weekdays,
           (x.v ->> 'start')::integer as start, x.v -> 'stops' as stops, x.v ->> 'holidays' as holidays, coalesce(x.v ->> 'dates', '') as dates,
           -- Trips that are exactly alike: the first one goes to the first one.
           dense_rank() over (partition by x.v - '{trip_id,vehicle_id,weekly_shift,planned_shift,date}'::text[] order by x.v ->> 'trip_id') as same
      from public.timetable_draft d
     cross join lateral jsonb_array_elements(coalesce(d.changes -> 'vehicles', '[]') || coalesce(d.changes -> 'shifts', '[]')) x (v)
     where d.id = any (p_taken_back)
  ),
  stops as materialized (
    select s.key, s.stop_id from private.timetable_stops(p_draft.operator_id, p_draft.content) s
  ),
  days as materialized (
    select d ->> 'key' as key, coalesce((d ->> 'weekdays')::integer, 0) as weekdays, d ->> 'holidays' as holidays,
           coalesce((select string_agg(concat_ws(',', e ->> 'start_date', e ->> 'end_date', e ->> 'type'), ';' order by (e ->> 'start_date')::date, (e ->> 'end_date')::date, e ->> 'type')
                       from jsonb_array_elements(private.timetable_day_exceptions(d, p_draft.valid_from, p_draft.valid_until)) e), '') as dates
      from jsonb_array_elements(p_draft.content -> 'days') d
     where exists (select 1 from had)
  ),
  doc as materialized (
    select t.n - 1 as trip, lower(r.v ->> 'route_id') as route, (t.v ->> 'direction')::smallint as direction, d.weekdays, d.holidays, d.dates, x.start, x.stops,
           row_number() over (partition by r.v ->> 'route_id', t.v -> 'direction', d.weekdays, d.holidays, d.dates, x.start, x.stops order by t.n) as same
      from jsonb_array_elements(p_draft.content -> 'trips') with ordinality t (v, n)
      join jsonb_array_elements(p_draft.content -> 'routes') r (v) on r.v ->> 'key' = t.v ->> 'route'
      join days d on d.key = t.v ->> 'days'
      join (select m.trip, (array_agg(m.arrival order by m.seq))[1] as start, jsonb_agg(s.stop_id order by m.seq) as stops
              from private.timetable_stop_times(p_draft.content) m join stops s on s.key = m.stop_key group by 1) x on x.trip = t.n - 1
     where exists (select 1 from had)
  ),
  found as (
    select distinct on (h.id) h.id, d.trip, abs(d.start - h.start) as seconds
      from had h
      join (select d.*, d.start / 900 + q.q as quarter from doc d cross join (values (-1), (0), (1)) q (q)) d
        on d.route = h.route and d.weekdays = h.weekdays and d.quarter = h.start / 900 and d.stops -> 0 = h.stops -> 0
       and abs(d.start - h.start) <= 900 and (d.direction = h.direction or d.direction is null or h.direction is null)
       and (d.weekdays <> 0 or d.dates = h.dates)
     order by h.id, (d.holidays, d.dates) = (h.holidays, h.dates) desc, d.holidays = h.holidays desc,
              abs(d.start - h.start) + case when d.stops = h.stops then 0 else 300 end, d.stops = h.stops desc, abs(d.same - h.same), d.trip
  )
  select coalesce(jsonb_agg(h.v || jsonb_build_object('trip', f.trip, 'seconds', f.seconds) order by h.id), '[]')
    from had h left join found f on f.id = h.id
$$;

-- As in 20270323100000; shifts get their trips back, the usual buses are remembered.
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
  v_new constant uuid[] := array(select v::uuid from jsonb_array_elements_text(p_draft.changes -> 'trips') v);
  v_vehicles jsonb;
  v_weekly jsonb;
  v_days jsonb;
  v_back jsonb;
  v_not_again jsonb;
begin
  perform private.lock_weekly_shifts(p_draft.operator_id);
  -- The usual buses of its trips, for the draft that takes over.
  select coalesce(jsonb_agg(private.timetable_trip_mark(t.id) || jsonb_build_object('vehicle_id', t.vehicle_id)), '[]') into v_vehicles
    from public.trip t where t.operator_id = p_draft.operator_id and t.vehicle_id is not null and t.id = any (v_new);
  -- Weekly shifts that somebody gave one of its trips, without the old one.
  select coalesce(jsonb_agg(private.timetable_trip_mark(wt.trip_id) || jsonb_build_object('weekly_shift', wt.weekly_shift_id)), '[]') into v_weekly
    from public.weekly_shift_trip wt
   where wt.operator_id = p_draft.operator_id and wt.trip_id = any (v_new)
     and not exists (select 1 from jsonb_array_elements(p_draft.changes -> 'pairs') y
                       join public.weekly_shift_trip o on o.weekly_shift_id = wt.weekly_shift_id and o.trip_id = (y ->> 'from')::uuid
                      where (y ->> 'to')::uuid = wt.trip_id);
  -- And those that somebody took the new trip from again: it doesn't come back
  -- there with a draft that takes over, unless somebody gave it back.
  select coalesce((select jsonb_agg(k) from jsonb_array_elements(p_draft.changes -> 'not_again') k
                    where not exists (select 1 from jsonb_array_elements(p_draft.changes -> 'pairs') y
                                        join public.weekly_shift_trip wt on wt.trip_id = (y ->> 'to')::uuid and wt.weekly_shift_id = (k ->> 'shift')::uuid
                                       where y -> 'from' = k -> 'from')), '[]') || coalesce(jsonb_agg(jsonb_build_object('shift', x -> 'shift', 'from', y -> 'from')), '[]') into v_not_again
    from jsonb_array_elements(p_draft.changes -> 'weekly_shifts') x
    join jsonb_array_elements(p_draft.changes -> 'pairs') y on y -> 'to' = x -> 'trip'
   where not exists (select 1 from public.weekly_shift_trip wt where wt.weekly_shift_id = (x ->> 'shift')::uuid and wt.trip_id = (x ->> 'trip')::uuid);
  -- Days that had an old trip, unless somebody took the new one from them since.
  with still as materialized (
    select d.planned_shift_id, d.trip_id
      from private.timetable_shift_days(p_draft.operator_id, array(select (x ->> 'to')::uuid from jsonb_array_elements(p_draft.changes -> 'shift_days') x), p_draft.valid_from) d
  )
  select coalesce(jsonb_agg(x), '[]') into v_back
    from jsonb_array_elements(p_draft.changes -> 'shift_days') x
   where x ->> 'from' is not null
     and (x ->> 'to' is null
          or exists (select 1 from still d where d.planned_shift_id = (x ->> 'shift')::uuid and d.trip_id = (x ->> 'to')::uuid));
  -- Days changed by hand since: not known from applying it.
  select coalesce(jsonb_agg(jsonb_build_object('shift', d.planned_shift_id, 'date', d.service_date, 'trip', d.trip_id)), '[]') into v_days
    from private.timetable_shift_days(p_draft.operator_id, v_new, p_draft.valid_from) d
   where not exists (select 1 from jsonb_array_elements(p_draft.changes -> 'shift_days') x
                      where (x ->> 'shift')::uuid = d.planned_shift_id and (x ->> 'to')::uuid = d.trip_id and x ->> 'from' is not null);
  -- Shifts get their old trips back. Those of its own trips go with them.
  delete from public.weekly_shift_trip wt using jsonb_array_elements(p_draft.changes -> 'weekly_shifts') x
   where wt.weekly_shift_id = (x ->> 'shift')::uuid and wt.trip_id = (x ->> 'trip')::uuid;
  delete from public.planned_shift_timetable_trip tt using jsonb_array_elements(p_draft.changes -> 'shift_days') x
   where (x ->> 'added')::boolean and tt.planned_shift_id = (x ->> 'shift')::uuid and tt.trip_id = (x ->> 'to')::uuid;
  insert into public.planned_shift_timetable_trip (operator_id, planned_shift_id, trip_id)
  select ps.operator_id, ps.id, t.id
    from jsonb_array_elements(v_back) x
    join public.planned_shift ps on ps.id = (x ->> 'shift')::uuid and ps.service_date = (x ->> 'date')::date
    join public.trip t on t.id = (x ->> 'from')::uuid
  on conflict do nothing;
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
  -- Those days get the old trips back that their weekly shift has. A shift made
  -- for the new timetable has none: its trip is remembered for a draft that
  -- takes over.
  with days as (
    select (x ->> 'shift')::uuid as shift, (x ->> 'date')::date as date, (x ->> 'trip')::uuid as trip_id from jsonb_array_elements(v_days) x
  ), old as materialized (
    select d.shift, d.trip_id, t.id as old_id
      from days d
      join jsonb_array_elements(p_draft.changes -> 'pairs') y on (y ->> 'to')::uuid = d.trip_id
      join public.trip t on t.id = (y ->> 'from')::uuid
      join public.service_calendar c on c.id = t.service_calendar_id
      join public.planned_shift ps on ps.id = d.shift
      join public.weekly_shift_trip wt on wt.weekly_shift_id = ps.weekly_shift_id and wt.trip_id = t.id
     where private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, c.run_on_national_holidays, d.date)
  ), back as (
    insert into public.planned_shift_timetable_trip (operator_id, planned_shift_id, trip_id)
    select distinct p_draft.operator_id, o.shift, o.old_id from old o
    on conflict do nothing
  )
  select coalesce(jsonb_agg(private.timetable_trip_mark(d.trip_id) || jsonb_build_object('planned_shift', d.shift, 'date', d.date)), '[]') into v_days
    from days d where not exists (select 1 from old o where o.shift = d.shift and o.trip_id = d.trip_id);
  delete from public.trip t where t.operator_id = p_draft.operator_id and t.id = any (v_new);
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
  update public.timetable_draft d set status = 'taken_back', changes = d.changes || jsonb_build_object('vehicles', v_vehicles, 'shifts', v_weekly || v_days, 'not_again', v_not_again),
         closed_at = clock_timestamp(), closed_by = (select auth.uid())
   where d.id = p_draft.id;
end;
$$;

-- As in 20270323100000; shifts and usual buses move along.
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
  v_trip_ids jsonb;
  v_pairs jsonb;
  v_weekly jsonb;
  v_shift_days jsonb;
  v_remembered jsonb := '[]';
  v_not_again jsonb := '[]';
  v_change jsonb;
  v_days jsonb;
  v_before jsonb;
  v_id uuid;
  v_calendar_changes jsonb := '[]';
  v_changes jsonb;
begin
  perform private.lock_weekly_shifts(v_op);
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
  -- Shifts changed by hand that have an ending trip, before its runs go.
  select coalesce(jsonb_agg(jsonb_build_object('shift', s.planned_shift_id, 'date', s.service_date, 'from', s.trip_id)), '[]') into v_shift_days
    from private.timetable_shift_days(v_op, array(select v::uuid from jsonb_array_elements_text(v_plan -> 'ending') v), v_draft.valid_from) s;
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

  -- {"<number in the document>": "<trip's id>"}, new and unchanged ones.
  select coalesce(jsonb_object_agg(x.trip, x.id), '{}') into v_trip_ids
    from (select t ->> 'trip' as trip, gen_random_uuid() as id from jsonb_array_elements(v_plan -> 'trips') t
          union all
          select t ->> 'trip', (t ->> 'trip_id')::uuid from jsonb_array_elements(v_plan -> 'unchanged') t) x;
  with made as (
    insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, headsign)
    select (v_trip_ids ->> (t ->> 'trip'))::uuid, v_op, (v_patterns ->> (t ->> 'pattern'))::uuid, (v_calendars ->> (t ->> 'days'))::uuid,
           (t ->> 'start')::integer, t -> 'headsign'
      from jsonb_array_elements(v_plan -> 'trips') t
    returning id
  )
  select coalesce(array_agg(id order by id), '{}') into v_trips from made;
  select coalesce(jsonb_agg(jsonb_build_object('from', p ->> 'trip_id', 'to', v_trip_ids ->> (p ->> 'trip'), 'trip', p -> 'trip', 'minutes', p -> 'minutes')), '[]')
    into v_pairs from jsonb_array_elements(v_plan -> 'pairs') p;

  -- The usual bus: of the same trip in a timetable this one takes back, else
  -- of the nearest trip it takes over from.
  if cardinality(v_p.takes_back) > 0 then
    v_remembered := private.timetable_remembered(v_draft, v_p.takes_back);
    select coalesce(jsonb_agg(x), '[]') into v_not_again
      from public.timetable_draft d cross join lateral jsonb_array_elements(d.changes -> 'not_again') x where d.id = any (v_p.takes_back);
  end if;
  update public.trip t set vehicle_id = x.vehicle_id
    from (select distinct on (u.id) u.id, u.vehicle_id
            from (select (v_trip_ids ->> (y ->> 'trip'))::uuid as id, v.id as vehicle_id, 0 as rank, (y ->> 'seconds')::integer as far
                    from jsonb_array_elements(v_remembered) y
                    join public.vehicle v on v.operator_id = v_op and v.id = (y ->> 'vehicle_id')::uuid
                   where y ->> 'trip' is not null
                  union all
                  select (y ->> 'to')::uuid, o.vehicle_id, 1, abs((y ->> 'minutes')::integer)
                    from jsonb_array_elements(v_pairs) y
                    join public.trip o on o.id = (y ->> 'from')::uuid
                   where o.vehicle_id is not null) u
           order by u.id, u.rank, u.far, u.vehicle_id) x
   where t.id = x.id and t.id = any (v_trips);

  -- Weekly shifts have both trips; the calendars decide which one runs.
  with added as (
    insert into public.weekly_shift_trip (operator_id, weekly_shift_id, trip_id)
    select distinct v_op, wt.weekly_shift_id, (y ->> 'to')::uuid
      from jsonb_array_elements(v_pairs) y
      join public.weekly_shift_trip wt on wt.operator_id = v_op and wt.trip_id = (y ->> 'from')::uuid
     where not v_not_again @> jsonb_build_array(jsonb_build_object('shift', wt.weekly_shift_id, 'from', y -> 'from'))
    union
    select v_op, w.id, (v_trip_ids ->> (y ->> 'trip'))::uuid
      from jsonb_array_elements(v_remembered) y join public.weekly_shift w on w.id = (y ->> 'weekly_shift')::uuid
     where y ->> 'trip' is not null
    on conflict do nothing
    returning weekly_shift_id, trip_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('shift', weekly_shift_id, 'trip', trip_id)), '[]') into v_weekly from added;
  -- Days changed by hand: the new trip in place of the old one, if it runs then.
  with days as (
    select (x ->> 'shift')::uuid as shift, (x ->> 'date')::date as date, (x ->> 'from')::uuid as from_id, (y ->> 'to')::uuid as to_id
      from jsonb_array_elements(v_shift_days) x
      left join jsonb_array_elements(v_pairs) y
        on y ->> 'from' = x ->> 'from' and private.timetable_doc_trip_runs(v_draft.content, (y ->> 'trip')::integer, (x ->> 'date')::date)
    union all
    select ps.id, ps.service_date, null, (v_trip_ids ->> (y ->> 'trip'))::uuid
      from jsonb_array_elements(v_remembered) y join public.planned_shift ps on ps.id = (y ->> 'planned_shift')::uuid and ps.service_date = (y ->> 'date')::date
     where y ->> 'trip' is not null and private.timetable_doc_trip_runs(v_draft.content, (y ->> 'trip')::integer, ps.service_date)
  ), gone as (
    delete from public.planned_shift_timetable_trip tt using days d where tt.planned_shift_id = d.shift and tt.trip_id = d.from_id
  ), added as (
    insert into public.planned_shift_timetable_trip (operator_id, planned_shift_id, trip_id)
    select distinct v_op, d.shift, d.to_id from days d where d.to_id is not null
    on conflict do nothing
    returning planned_shift_id, trip_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('shift', d.shift, 'date', d.date, 'from', d.from_id, 'to', d.to_id,
                                               'added', exists (select 1 from added a where a.planned_shift_id = d.shift and a.trip_id = d.to_id))), '[]')
    into v_shift_days from days d;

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
    'pairs', v_pairs,
    'weekly_shifts', v_weekly,
    'shift_days', v_shift_days,
    'not_again', v_not_again,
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
  -- The days ahead that follow the weekly plan.
  if exists (select 1 from public.weekly_shift w where w.operator_id = v_op) or v_shift_days <> '[]' then
    perform private.fill_planned_shifts(v_op);
  end if;
  return jsonb_build_object('id', v_draft.id, 'new', cardinality(v_trips), 'unchanged', jsonb_array_length(v_plan -> 'unchanged'),
                            'ending', jsonb_array_length(v_plan -> 'ending'), 'taken_back', to_jsonb(v_p.takes_back));
end;
$$;

-- As in 20270322100000; the days ahead follow the weekly plan again.
create or replace function public.take_back_timetable_draft(p_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_draft public.timetable_draft := private.timetable_draft_for(p_id, true, 'applied');
  v_problem text := private.timetable_take_back_problem(v_draft);
begin
  if v_problem is not null then
    raise exception 'timetable draft can''t be taken back: %', v_problem
      using errcode = 'object_not_in_prerequisite_state', hint = 'timetable:' || v_problem;
  end if;
  perform private.undo_timetable_draft(v_draft);
  if exists (select 1 from public.weekly_shift w where w.operator_id = v_draft.operator_id) then
    perform private.fill_planned_shifts(v_draft.operator_id);
  end if;
end;
$$;

-- As in 20270322100000, with the pairs and the shifts. How many people follow a trip is
-- not said: staff never learn that.
create or replace function public.preview_timetable_draft(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_draft public.timetable_draft := private.timetable_draft_for(p_id, false, 'open');
  v_p record;
  v_out jsonb;
begin
  begin
    v_p := private.prepare_timetable_draft(v_draft);
    v_out := jsonb_build_object(
      'checks', v_p.checks,
      'can_apply', v_p.plan is not null and not exists (
        select 1 from jsonb_array_elements(v_p.checks) c where c ->> 'level' = 'question' and c -> 'answered' = 'false'));
    if v_p.plan is not null then
      v_out := v_out || jsonb_build_object(
        'fingerprint', v_p.fingerprint,
        'takes_back', to_jsonb(v_p.takes_back),
        'routes', (
          select jsonb_agg(jsonb_build_object(
                   'key', r.v ->> 'key', 'route_id', r.v ->> 'route_id',
                   'new', (select count(*) from jsonb_array_elements(v_p.plan -> 'trips') t
                            where v_draft.content -> 'trips' -> (t ->> 'trip')::integer ->> 'route' = r.v ->> 'key'),
                   'unchanged', (select count(*) from jsonb_array_elements(v_p.plan -> 'unchanged') t
                                  where v_draft.content -> 'trips' -> (t ->> 'trip')::integer ->> 'route' = r.v ->> 'key'),
                   'ending', (select count(*) from jsonb_array_elements_text(v_p.plan -> 'ending') e
                                join public.trip t on t.id = e::uuid
                                join public.trip_pattern p on p.id = t.pattern_id
                               where p.route_id = (r.v ->> 'route_id')::uuid)) order by r.n)
            from jsonb_array_elements(v_draft.content -> 'routes') with ordinality r (v, n)),
        'trips', (select coalesce(jsonb_agg(x.v order by (x.v ->> 'trip')::integer), '[]')
                    from (select jsonb_build_object('trip', t -> 'trip', 'trip_id', null) as v from jsonb_array_elements(v_p.plan -> 'trips') t
                          union all
                          select t from jsonb_array_elements(v_p.plan -> 'unchanged') t) x),
        'ending', (select coalesce(jsonb_agg(jsonb_build_object('trip_id', t.id, 'route_id', p.route_id, 'pattern_id', t.pattern_id,
                                                                'start_time', t.start_time, 'headsign', t.headsign)
                                             order by p.route_id, t.start_time, t.id), '[]')
                     from jsonb_array_elements_text(v_p.plan -> 'ending') e
                     join public.trip t on t.id = e::uuid
                     join public.trip_pattern p on p.id = t.pattern_id),
        'pairs', v_p.plan -> 'pairs',
        'shifts', jsonb_build_object(
          'by_hand', (select coalesce(jsonb_agg(jsonb_build_object('planned_shift_id', s.planned_shift_id, 'service_date', s.service_date,
                                                                   'trip_id', s.trip_id, 'trip', y -> 'trip') order by s.service_date, s.planned_shift_id, s.trip_id), '[]')
                        from private.timetable_shift_days(v_draft.operator_id, array(select e::uuid from jsonb_array_elements_text(v_p.plan -> 'ending') e),
                                                          v_draft.valid_from) s
                        left join jsonb_array_elements(v_p.plan -> 'pairs') y
                          on (y ->> 'trip_id')::uuid = s.trip_id
                         and private.timetable_doc_trip_runs(v_draft.content, (y ->> 'trip')::integer, s.service_date)),
          'without_replacement', (
            select coalesce(jsonb_agg(jsonb_build_object('weekly_shift_id', wt.weekly_shift_id, 'trip_id', wt.trip_id) order by wt.weekly_shift_id, wt.trip_id), '[]')
              from public.weekly_shift_trip wt join public.weekly_shift w on w.id = wt.weekly_shift_id
             where wt.operator_id = v_draft.operator_id and (w.end_date is null or w.end_date >= v_draft.valid_from)
               and wt.trip_id in (select e::uuid from jsonb_array_elements_text(v_p.plan -> 'ending') e)
               and wt.trip_id not in (select (y ->> 'trip_id')::uuid from jsonb_array_elements(v_p.plan -> 'pairs') y)),
          -- Of a draft this one takes back: trips it doesn't have any more.
          'lost', (
            select coalesce(jsonb_agg(jsonb_build_object('weekly_shift_id', y -> 'weekly_shift', 'planned_shift_id', y -> 'planned_shift', 'service_date', y -> 'date',
                                                         'route_id', y -> 'route_id', 'start_time', y -> 'start')), '[]')
              from jsonb_array_elements(private.timetable_remembered(v_draft, v_p.takes_back)) y
             where not y ? 'vehicle_id'
               and (y ->> 'trip' is null
                    or (y ? 'planned_shift' and not private.timetable_doc_trip_runs(v_draft.content, (y ->> 'trip')::integer, (y ->> 'date')::date))))),
        'stops', (select coalesce(jsonb_object_agg(s.key, s.stop_id) filter (where s.stop_id is not null), '{}')
                    from private.timetable_stops(v_draft.operator_id, v_draft.content) s),
        'new_stops', (select coalesce(jsonb_agg(s -> 'key'), '[]') from jsonb_array_elements(v_p.plan -> 'stops') s),
        'new_routes', (select coalesce(jsonb_agg(r -> 'key'), '[]') from jsonb_array_elements(v_p.plan -> 'routes') r));
    end if;
    -- Nothing of this stays: taking back an earlier draft was only for the
    -- calculation.
    raise exception using errcode = 'BP486', message = 'preview';
  exception when sqlstate 'BP486' then
    null;
  end;
  return v_out;
end;
$$;

-- -----------------------------------------------------------------------------
-- Follows
-- -----------------------------------------------------------------------------

-- A follow of an ended trip becomes one of the trip that takes over, with the
-- same settings: what a follow targets can't change, so it is a new one. If
-- the rider follows that trip there already in the same way, that one stays.
create function private.move_follow(p_id uuid, p_trip_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_new uuid;
begin
  -- For apps that don't know "moved" the reason is true too: that trip ended.
  perform private.write_follow_notice(p_id, 'moved', 'trip_removed', '{}');
  select o.id into v_new
    from public.subscription s
    join public.subscription o on o.device_id = s.device_id and o.scope = 'trip' and o.stop_id = s.stop_id and o.trip_id = p_trip_id
                              and (o.schedule, o.trigger, o.trigger_value) = (s.schedule, s.trigger, s.trigger_value)
                              and o.weekdays is not distinct from s.weekdays and o.on_date is not distinct from s.on_date
   where s.id = p_id limit 1;
  if v_new is null then
    v_new := gen_random_uuid();
    -- One statement: a device at its limit of follows stays within it, and the
    -- stop stays a followed stop.
    with old as (delete from public.subscription s where s.id = p_id returning s.*)
    insert into public.subscription (id, operator_id, device_id, scope, stop_id, trip_id, schedule, weekdays, on_date, trigger, trigger_value,
                                     notify_passed, muted_until)
    select v_new, o.operator_id, o.device_id, o.scope, o.stop_id, p_trip_id, o.schedule, o.weekdays, o.on_date, o.trigger, o.trigger_value,
           o.notify_passed, o.muted_until from old o;
  else
    -- What either of them would have told the rider still comes.
    update public.subscription o
       set notify_passed = o.notify_passed or s.notify_passed,
           muted_until = case when o.muted_until > now() and s.muted_until > now() then least(o.muted_until, s.muted_until) end
      from public.subscription s where o.id = v_new and s.id = p_id;
    delete from public.subscription s where s.id = p_id;
  end if;
  update public.follow_notice n
     set new_subscription_id = v_new, new_trip_id = p_trip_id,
         new_trip_stop_time = (select t.start_time + min(ps.arrival_offset)
                                 from public.trip t join public.pattern_stop ps on ps.pattern_id = t.pattern_id
                                where t.id = p_trip_id and ps.stop_id = n.stop_id group by t.start_time)
   where n.subscription_id = p_id and n.kind = 'moved';
end;
$$;

-- The changeover of applied drafts, trip by trip. Follows of an ended trip
-- move once its last run is over, on the first day, but at the latest 2 hours
-- and 20 minutes before the trip that takes over starts: an alert can be due
-- up to 2 hours ahead. A run that never began counts as over an hour after its
-- end. Follows of a trip without a pair, or whose new trip doesn't serve the
-- stop, end. It looks again for three days: a phone without a connection may
-- still have sent a follow of the old trip.
--
-- The notice waits for 7:00, or for 15 minutes before the alert the rider
-- expects that morning if that is earlier: of the old trip or of the new one,
-- whichever comes first. An error with one operator's data doesn't hold up the
-- others.
create function private.move_timetable_follows(p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_d record;
  v_x record;
  v_s record;
  v_n integer := 0;
  v_moved integer;
  v_send_at timestamptz;
begin
  for v_d in
    select d.id, d.operator_id, o.timezone, (p_now at time zone o.timezone)::date as today
      from public.timetable_draft d join public.operator o on o.id = d.operator_id
     where d.status = 'applied' and d.follows_moved_at is null and d.valid_from <= (p_now at time zone o.timezone)::date + 1
     order by d.operator_id, d.valid_from, d.applied_at
  loop begin
    v_moved := 0;
    perform private.lock_timetable(v_d.operator_id);
    for v_x in
      with draft as (
        select d.* from public.timetable_draft d where d.id = v_d.id and d.status = 'applied' and d.follows_moved_at is null
      ), ending as (
        select d.valid_from, t.id, t.start_time, t.pattern_id, y.to_id
          from draft d
         cross join lateral jsonb_array_elements_text(d.changes -> 'ending') e
          join public.trip t on t.id = e::uuid
          left join lateral (
            select (p ->> 'to')::uuid as to_id from jsonb_array_elements(d.changes -> 'pairs') p where (p ->> 'from')::uuid = t.id limit 1) y on true
         where exists (select 1 from public.subscription s where s.operator_id = v_d.operator_id and s.trip_id = t.id)
           -- Not one that somebody lets run on.
           and not exists (
             select 1 from public.service_calendar c
              where c.id = t.service_calendar_id
                and ((c.end_date >= d.valid_from and c.weekdays <> 0)
                     or exists (select 1 from public.calendar_exception ce where ce.calendar_id = c.id and ce.type = 'added' and ce.end_date >= d.valid_from)))
      )
      select e.id, e.valid_from, e.pattern_id, e.start_time, n.id as to_id, n.pattern_id as to_pattern, n.start_time as to_start, x.day,
             -- The old trip as if it had gone on.
             (select private.calendar_runs_on(c.id, c.weekdays, c.start_date, greatest(c.end_date, x.day), c.skip_national_holidays, c.run_on_national_holidays, x.day)
                from public.trip t join public.service_calendar c on c.id = t.service_calendar_id where t.id = e.id) as runs,
             (select private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, c.run_on_national_holidays, x.day)
                from public.service_calendar c where c.id = n.service_calendar_id) as to_runs
        from ending e
       cross join lateral (select greatest(v_d.today, e.valid_from) as day) x
        left join public.trip n on n.id = e.to_id
                               and exists (select 1 from public.service_calendar c where c.id = n.service_calendar_id and c.end_date >= e.valid_from)
       where (v_d.today >= e.valid_from
              and not exists (
                select 1 from public.trip_instance ti
                 where ti.trip_id = e.id and ti.service_date < e.valid_from and ti.service_date >= e.valid_from - 3
                   and case ti.status
                         when 'active' then coalesce(ti.started_at, ti.updated_at) > p_now - interval '12 hours'
                         when 'planned' then (ti.service_date::timestamp + make_interval(secs => e.start_time + 3600 + coalesce(
                                                (select max(ps.arrival_offset) from public.pattern_stop ps where ps.pattern_id = e.pattern_id), 0)))
                                               at time zone v_d.timezone > p_now
                         else false end))
          or p_now >= (e.valid_from::timestamp + make_interval(secs => n.start_time)) at time zone v_d.timezone - interval '140 minutes'
    loop
      for v_s in
        select s.id, st.at, case when s.trigger = 'minutes' then s.trigger_value else 30 end as lead,
               -- What the rider expects this day, in seconds after midnight.
               case when s.schedule = 'weekdays' and (s.weekdays::integer >> (extract(isodow from v_x.day)::integer - 1)) & 1 = 0 then null
                    when s.schedule = 'once' and s.on_date <> v_x.day then null
                    else least(case when v_x.to_runs then st.at end,
                               case when v_x.runs then (select min(ps.arrival_offset) + v_x.start_time from public.pattern_stop ps
                                                         where ps.pattern_id = v_x.pattern_id and ps.stop_id = s.stop_id) end) end as expects
          from public.subscription s
          left join lateral (select min(ps.arrival_offset) + v_x.to_start as at from public.pattern_stop ps
                              where ps.pattern_id = v_x.to_pattern and ps.stop_id = s.stop_id) st on true
         where s.operator_id = v_d.operator_id and s.trip_id = v_x.id and s.scope = 'trip' and (s.on_date is null or s.on_date >= v_x.valid_from)
         order by s.id
           for update of s
      loop
        if v_s.at is not null then
          perform private.move_follow(v_s.id, v_x.to_id);
        else
          perform private.end_follows(array[v_s.id], 'trip_removed');
        end if;
        v_send_at := least((v_x.day + time '07:00') at time zone v_d.timezone,
                           (v_x.day::timestamp + make_interval(secs => v_s.expects - 60 * (v_s.lead + 15))) at time zone v_d.timezone);
        with waits as (
          delete from public.follow_notice n
           where n.subscription_id = v_s.id and n.pushed_at is null and p_now < v_send_at
          returning n.*
        )
        insert into private.follow_notice_later (id, device_id, send_at, notice)
        select w.id, w.device_id, v_send_at, to_jsonb(w) from waits w;
        v_moved := v_moved + 1;
      end loop;
    end loop;

    -- Over: the weekly shifts let go of the trips that ended.
    if exists (select 1 from public.timetable_draft d where d.id = v_d.id and v_d.today > d.valid_from + 3) then
      perform private.lock_weekly_shifts(v_d.operator_id);
    end if;
    delete from public.weekly_shift_trip wt
     using public.timetable_draft d
     where d.id = v_d.id and d.status = 'applied' and d.follows_moved_at is null and v_d.today > d.valid_from + 3
       and wt.operator_id = v_d.operator_id
       and wt.trip_id in (select e::uuid from jsonb_array_elements_text(d.changes -> 'ending') e)
       and wt.trip_id not in (select t.id from private.timetable_running_trips(v_d.operator_id, d.route_ids, d.valid_from) t);
    update public.timetable_draft d set follows_moved_at = p_now
     where d.id = v_d.id and d.status = 'applied' and d.follows_moved_at is null and v_d.today > d.valid_from + 3;
    v_n := v_n + v_moved;
  exception when others then
    raise warning 'follows of timetable draft % not moved: % (%)', v_d.id, sqlerrm, sqlstate;
  end; end loop;

  -- Notices whose time has come; not about a follow the rider removed since.
  delete from private.follow_notice_later l where l.send_at < p_now - interval '1 day';
  for v_x in select l.id, l.notice from private.follow_notice_later l where l.send_at <= p_now order by l.send_at, l.id for update skip locked loop
    begin
      delete from private.follow_notice_later l where l.id = v_x.id;
      insert into public.follow_notice
      select (jsonb_populate_record(null::public.follow_notice, v_x.notice || jsonb_build_object('created_at', p_now))).*
       where exists (select 1 from public.operator o where o.id = (v_x.notice ->> 'operator_id')::uuid)
         and (v_x.notice ->> 'kind' <> 'moved'
              or exists (select 1 from public.subscription s where s.id = (v_x.notice ->> 'new_subscription_id')::uuid));
    exception when others then
      raise warning 'follow notice % not sent: % (%)', v_x.id, sqlerrm, sqlstate;
    end;
  end loop;
  return v_n;
end;
$$;
comment on function private.move_timetable_follows(timestamptz) is
  'Moves follows of trips that ended with an applied timetable to the trips that take over, with a notice (server#487).';
select cron.schedule('buspilot-move-timetable-follows', '*/5 * * * *', 'select private.move_timetable_follows()');

revoke execute on function
  private.timetable_shift_days(uuid, uuid[], date), private.timetable_doc_trip_runs(jsonb, integer, date),
  private.lock_weekly_shifts(uuid), private.timetable_trip_mark(uuid), private.timetable_remembered(public.timetable_draft, uuid[]),
  private.move_follow(uuid, uuid), private.move_timetable_follows(timestamptz)
from public, anon, authenticated;
