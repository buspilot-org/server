-- Timetable drafts (server#486).
--
-- An operator prepares a whole timetable, sees what it would change, and puts
-- it into service from a date. Every source (a template read in Office, later
-- a file read by AI, an assistant, the API) fills the same draft; one
-- calculation works out what happens to our tables.
--
-- The document (timetable_draft.content), as a person sees a timetable:
--
--   { "version": 1,
--     "stops":  [{ "key": "s1", "name": {"ja": "六甲道"}, "stop_id": null,
--                  "lat": 34.71, "lng": 135.23, "new": false }],
--     "routes": [{ "key": "r1", "name": {"ja": "本線"}, "route_id": null }],
--     "days":   [{ "key": "d1", "name": "平日", "weekdays": 31, "holidays": "skip",
--                  "extra":  [{"from": "2027-04-29", "to": "2027-04-29", "reason": "…"}],
--                  "closed": [{"from": "2027-08-13", "to": "2027-08-15"}] }],
--     "trips":  [{ "route": "r1", "direction": 0, "days": "d1", "headsign": null,
--                  "stops": [["s1", "8:30"], ["s2", "8:36", "8:38"]] }] }
--
--   stops   stop_id: an existing stop. Without it, a stop of the same name is
--           used, if there is exactly one; "new": true makes a new one anyway.
--   routes  route_id: an existing route; the draft replaces its timetable from
--           valid_from on. Without it, a new route. A route that isn't listed
--           is never touched.
--   days    weekdays: Monday = 1 … Sunday = 64, null for "not known".
--           holidays: "skip" (no bus on national holidays), "weekday" (as on
--           that weekday), "also" (runs on them, whatever the weekday). An
--           extra day wins over a closed one, as calendar_exception does.
--   trips   per stop its time, or arrival and departure. "24:10", and "0:10"
--           after "23:50", are after midnight on the same service day; a trip
--           may use both.
--
-- What apply does, from valid_from on: a trip with the same stops, times and
-- days keeps its row. A trip that isn't in the draft ends the day before and
-- is never deleted. A new trip runs on a new calendar, on a pattern in use
-- with the same stops and times or on a new one. An existing pattern is never
-- changed. A calendar that other trips use too is copied, not changed.
--
-- Until riders' follows and the crew's shifts move along (server#487) and
-- patterns have dates (server#485), a route that already runs is refused:
-- private.timetable_changeover_ready().

-- -----------------------------------------------------------------------------
-- Reading the document
-- -----------------------------------------------------------------------------

-- "8:30", "08:30:15", "24:10" as seconds since the start of the service day;
-- null when it isn't a time.
create function private.timetable_time(p_text text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case when t ~ '^([0-3]?[0-9]|4[0-7]):[0-5][0-9](:[0-5][0-9])?$'
              then split_part(t, ':', 1)::integer * 3600 + split_part(t, ':', 2)::integer * 60
                   + coalesce(nullif(split_part(t, ':', 3), '')::integer, 0)
         end
    from (select btrim(normalize(p_text, NFKC)) as t) x
$$;

-- A stop's name for comparing: width, case, spaces and small ヶ/ヵ don't count.
create function private.timetable_name_key(p_name jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select translate(regexp_replace(lower(normalize(
           coalesce(p_name ->> 'ja', p_name ->> 'en', (select min(e.value) from jsonb_each_text(p_name) e)), NFKC)),
         '\s', '', 'g'), 'ヶヵ', 'ケカ')
$$;

-- What is wrong with the form of the document, or null. Everything after this
-- may rely on the form: keys are unique and known, dates are dates.
create function private.timetable_content_problem(p jsonb)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_part text;
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  if jsonb_typeof(p) is distinct from 'object' or p -> 'version' is distinct from '1'::jsonb then
    return 'version must be 1';
  end if;
  foreach v_part in array array['stops', 'routes', 'days', 'trips'] loop
    if jsonb_typeof(p -> v_part) is distinct from 'array'
       or exists (select 1 from jsonb_array_elements(p -> v_part) e where jsonb_typeof(e) <> 'object') then
      return v_part || ' must be a list of objects';
    end if;
    if v_part <> 'trips' and (
         exists (select 1 from jsonb_array_elements(p -> v_part) e
                  where jsonb_typeof(e -> 'key') is distinct from 'string' or e ->> 'key' !~ '^[A-Za-z0-9_-]{1,40}$')
         or (select count(*) <> count(distinct e ->> 'key') from jsonb_array_elements(p -> v_part) e)) then
      return v_part || ': each needs its own key (letters, digits, - and _)';
    end if;
  end loop;
  if jsonb_array_length(p -> 'trips') > 2000 then return 'at most 2000 trips'; end if;
  if jsonb_array_length(p -> 'stops') > 2000 then return 'at most 2000 stops'; end if;
  if jsonb_array_length(p -> 'routes') > 100 then return 'at most 100 routes'; end if;
  if jsonb_array_length(p -> 'days') > 50 then return 'at most 50 kinds of day'; end if;

  if exists (select 1 from jsonb_array_elements(p -> 'stops') e
              where coalesce(private.is_i18n_text(e -> 'name'), false) is false
                 or not private.i18n_within(e -> 'name', 500)
                 or private.timetable_name_key(e -> 'name') = ''
                 or coalesce(jsonb_typeof(e -> 'new'), 'null') not in ('boolean', 'null')
                 or coalesce(jsonb_typeof(e -> 'stop_id'), 'null') not in ('string', 'null')
                 or e ->> 'stop_id' !~ c_uuid
                 or coalesce(jsonb_typeof(e -> 'lat'), 'null') not in ('number', 'null')
                 or coalesce(jsonb_typeof(e -> 'lng'), 'null') not in ('number', 'null')
                 or (e ->> 'lat' is null) <> (e ->> 'lng' is null)
                 or abs((e ->> 'lat')::numeric) > 90 or abs((e ->> 'lng')::numeric) > 180) then
    return 'stops: name (text per language), stop_id (uuid), lat and lng (numbers), new (true or false)';
  end if;
  if exists (select 1 from jsonb_array_elements(p -> 'routes') e
              where coalesce(private.is_i18n_text(e -> 'name'), false) is false
                 or not private.i18n_within(e -> 'name', 500)
                 or coalesce(jsonb_typeof(e -> 'route_id'), 'null') not in ('string', 'null')
                 or e ->> 'route_id' !~ c_uuid)
     or (select count(e ->> 'route_id') <> count(distinct e ->> 'route_id') from jsonb_array_elements(p -> 'routes') e) then
    return 'routes: name (text per language), route_id (uuid, each route once)';
  end if;
  if exists (select 1 from jsonb_array_elements(p -> 'days') e
              where jsonb_typeof(e -> 'name') is distinct from 'string'
                 or char_length(e ->> 'name') not between 1 and 200
                 or coalesce(jsonb_typeof(e -> 'weekdays'), 'null') not in ('number', 'null')
                 or e ->> 'weekdays' !~ '^([0-9]|[1-9][0-9]|1[01][0-9]|12[0-7])$'
                 or coalesce(e ->> 'holidays', '') not in ('skip', 'weekday', 'also')
                 or coalesce(jsonb_typeof(e -> 'extra'), 'null') not in ('array', 'null')
                 or coalesce(jsonb_typeof(e -> 'closed'), 'null') not in ('array', 'null')) then
    return 'days: name, weekdays (0 to 127 or null), holidays (skip, weekday or also), extra and closed (lists)';
  end if;
  if (select count(*) > 1000 or coalesce(bool_or(
             jsonb_typeof(x) <> 'object'
             or coalesce(x ->> 'from', '') !~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$'
             or coalesce(x ->> 'to', '') !~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$'
             or not pg_input_is_valid(coalesce(x ->> 'from', ''), 'date')
             or not pg_input_is_valid(coalesce(x ->> 'to', ''), 'date')
             or x ->> 'to' < x ->> 'from'
             or coalesce(jsonb_typeof(x -> 'reason'), 'null') not in ('string', 'null')
             or char_length(x ->> 'reason') > 200), false)
        from jsonb_array_elements(p -> 'days') e
       cross join lateral (
         select value as x from jsonb_array_elements(case when jsonb_typeof(e -> 'extra') = 'array' then e -> 'extra' else '[]' end)
         union all
         select value from jsonb_array_elements(case when jsonb_typeof(e -> 'closed') = 'array' then e -> 'closed' else '[]' end)) d) then
    return 'days: extra and closed are {from, to, reason} with dates, at most 1000';
  end if;
  if exists (select 1 from jsonb_array_elements(p -> 'trips') e
              where jsonb_typeof(e -> 'route') is distinct from 'string'
                 or jsonb_typeof(e -> 'days') is distinct from 'string'
                 or coalesce(e -> 'direction', 'null') not in ('null', '0', '1')
                 or (coalesce(jsonb_typeof(e -> 'headsign'), 'null') <> 'null'
                     and not (private.is_i18n_text(e -> 'headsign') and private.i18n_within(e -> 'headsign', 500)))
                 or jsonb_typeof(e -> 'stops') is distinct from 'array'
                 or jsonb_array_length(case when jsonb_typeof(e -> 'stops') = 'array' then e -> 'stops' else '[]' end) > 500)
     or exists (select 1 from jsonb_array_elements(p -> 'trips') e
                 where not exists (select 1 from jsonb_array_elements(p -> 'routes') r where r ->> 'key' = e ->> 'route')
                    or not exists (select 1 from jsonb_array_elements(p -> 'days') d where d ->> 'key' = e ->> 'days')) then
    return 'trips: route and days (keys), direction (0, 1 or null), headsign (text per language), stops (at most 500)';
  end if;
  if exists (select 1
               from jsonb_array_elements(p -> 'trips') e
              cross join lateral jsonb_array_elements(e -> 'stops') s
              where case when jsonb_typeof(s) <> 'array' then true
                         else jsonb_array_length(s) not between 2 and 3
                              or exists (select 1 from jsonb_array_elements(s) v where jsonb_typeof(v) <> 'string')
                              or char_length(s ->> 1) > 20 or char_length(s ->> 2) > 20 end)
     or exists (select s.key from (select distinct s ->> 0 as key
                                     from jsonb_array_elements(p -> 'trips') e
                                    cross join lateral jsonb_array_elements(e -> 'stops') s) s
                 where not exists (select 1 from jsonb_array_elements(p -> 'stops') st where st ->> 'key' = s.key)) then
    return 'trips: each stop is [key, time] or [key, arrival, departure]';
  end if;
  return null;
end;
$$;

-- -----------------------------------------------------------------------------
-- Table
-- -----------------------------------------------------------------------------

create table public.timetable_draft (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  status text not null default 'open' check (status in ('open', 'applied', 'taken_back', 'discarded')),
  name text check (char_length(name) <= 200),
  -- The routes whose timetable it replaces: from content; new ones are added
  -- by apply.
  route_ids uuid[] not null default '{}',
  valid_from date,
  valid_until date,
  content jsonb not null,
  answers jsonb not null default '{}'
    check (jsonb_typeof(answers) = 'object' and octet_length(answers::text) <= 200000),
  source text not null check (source in ('template', 'file', 'assistant', 'api')),
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  applied_at timestamptz,
  applied_by uuid references auth.users (id) on delete set null,
  -- When it was taken back or discarded.
  closed_at timestamptz,
  closed_by uuid references auth.users (id) on delete set null,
  changes jsonb,
  unique (operator_id, id),
  constraint timetable_draft_content_size check (octet_length(content::text) <= 1000000),
  constraint timetable_draft_dates check (
    isfinite(valid_from) and isfinite(valid_until) and valid_until >= valid_from and valid_until - valid_from <= 731),
  constraint timetable_draft_applied check ((status in ('applied', 'taken_back')) = (applied_at is not null))
);

create index timetable_draft_operator_idx on public.timetable_draft (operator_id, status);
create index timetable_draft_route_ids_idx on public.timetable_draft using gin (route_ids) where status = 'applied';
create index timetable_draft_created_by_idx on public.timetable_draft (created_by) where created_by is not null;
create index timetable_draft_applied_by_idx on public.timetable_draft (applied_by) where applied_by is not null;
create index timetable_draft_closed_by_idx on public.timetable_draft (closed_by) where closed_by is not null;

comment on table public.timetable_draft is
  'A timetable being prepared, or one that was put into service (server#486). The form of content is described in the migration 20270322100000. Nothing in it reaches riders before apply_timetable_draft().';
comment on column public.timetable_draft.answers is
  'Questions of the preview that a person has answered: {"<id of the question>": "<answer>"}. Any answer closes the question; an answer that changes the timetable is a change of content.';
comment on column public.timetable_draft.changes is
  'What apply did, for take_back_timetable_draft().';

create function private.timetable_draft_before_write()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_problem text;
begin
  if tg_op = 'INSERT' or new.content is distinct from old.content then
    v_problem := private.timetable_content_problem(new.content);
    if v_problem is not null then
      raise exception 'timetable draft: %', v_problem using errcode = 'invalid_parameter_value';
    end if;
    new.route_ids := array(select (r ->> 'route_id')::uuid from jsonb_array_elements(new.content -> 'routes') r
                            where r ->> 'route_id' is not null order by 1);
  end if;
  return new;
end;
$$;

-- After the insert, so after row-level security: nobody learns how many
-- drafts another operator has.
create function private.timetable_draft_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.lock_row_limit('timetable_draft', array[new.operator_id::text]);
  if (select count(*) from public.timetable_draft d where d.operator_id = new.operator_id and d.status = 'open') > 20 then
    perform private.raise_limit('open timetable drafts per operator', 'open_timetable_drafts', 20);
  end if;
  return null;
end;
$$;

create trigger timetable_draft_before_write before insert or update on public.timetable_draft
  for each row execute function private.timetable_draft_before_write();
create trigger timetable_draft_limit after insert on public.timetable_draft
  for each row execute function private.timetable_draft_limit();
insert into private.operator_row_limit (table_name, max_rows, per_day, what, key) values
  ('timetable_draft', 100, true, 'timetable drafts per day', 'timetable_drafts_per_day');
create trigger timetable_draft_operator_day_limit_ins after insert on public.timetable_draft
  referencing new table as new_rows for each statement execute function private.limit_rows_per_operator_day();
create trigger set_updated_at before update on public.timetable_draft
  for each row execute function private.set_updated_at();
create trigger z_support_change after insert or delete or update on public.timetable_draft
  for each row execute function private.log_support_change('id');

alter table public.timetable_draft enable row level security;
create policy "editors read timetable drafts" on public.timetable_draft
  for select to authenticated using (private.can_edit(operator_id));
create policy "editors make timetable drafts" on public.timetable_draft
  for insert to authenticated with check (private.can_edit(operator_id));
create policy "editors change open timetable drafts" on public.timetable_draft
  for update to authenticated using (status = 'open' and private.can_edit(operator_id))
  with check (status = 'open' and private.can_edit(operator_id));

revoke all on public.timetable_draft from anon, authenticated;
grant select on public.timetable_draft to authenticated;
-- The rest is written by the functions below.
grant insert (id, operator_id, name, valid_from, valid_until, content, answers, source) on public.timetable_draft to authenticated;
grant update (name, valid_from, valid_until, content, answers) on public.timetable_draft to authenticated;

-- -----------------------------------------------------------------------------
-- The document against our tables
-- -----------------------------------------------------------------------------

-- Each stop of the document that a trip uses, with the existing stop it means.
-- match: given, gone (its ID is no stop of this operator), name (the only one
-- of that name), several (more than one of that name), new.
create function private.timetable_stops(p_operator_id uuid, p_content jsonb)
returns table (key text, name jsonb, name_key text, lat double precision, lng double precision, stop_id uuid, match text)
language sql
stable
set search_path = ''
as $$
  with used as materialized (
    select distinct s ->> 0 as key
      from jsonb_array_elements(p_content -> 'trips') t cross join lateral jsonb_array_elements(t -> 'stops') s
  ),
  doc as materialized (
    select e ->> 'key' as key, e -> 'name' as name, private.timetable_name_key(e -> 'name') as name_key,
           (e ->> 'lat')::double precision as lat, (e ->> 'lng')::double precision as lng,
           (e ->> 'stop_id')::uuid as given, coalesce((e ->> 'new')::boolean, false) as is_new
      from jsonb_array_elements(p_content -> 'stops') e
      join used u on u.key = e ->> 'key'
  ),
  own as materialized (
    select private.timetable_name_key(s.name) as name_key, count(*) as n, (array_agg(s.id order by s.id))[1] as id
      from public.stop s where s.operator_id = p_operator_id group by 1
  )
  select d.key, d.name, d.name_key, d.lat, d.lng,
         case when d.given is not null then g.id when not d.is_new and o.n = 1 then o.id end,
         case when d.given is not null then case when g.id is null then 'gone' else 'given' end
              when d.is_new or o.n is null then 'new'
              when o.n = 1 then 'name' else 'several' end
    from doc d
    left join public.stop g on g.id = d.given and g.operator_id = p_operator_id
    left join own o on o.name_key = d.name_key
$$;

-- Each trip of the document at each of its stops. trip is its place in the
-- list, from 0. A time that can't be read is null.
create function private.timetable_stop_times(p_content jsonb)
returns table (trip integer, seq integer, stop_key text, arrival integer, departure integer)
language sql
immutable
set search_path = ''
as $$
  with raw as materialized (
    select (t.n - 1)::integer as trip, s.n::integer as seq, s.v ->> 0 as stop_key,
           private.timetable_time(s.v ->> 1) as a, private.timetable_time(coalesce(s.v ->> 2, s.v ->> 1)) as d
      from jsonb_array_elements(p_content -> 'trips') with ordinality as t (v, n)
     cross join lateral jsonb_array_elements(t.v -> 'stops') with ordinality as s (v, n)
  ),
  -- By the clock, an early time after a late one is the next day. "24:10"
  -- says its day itself. A trip may mix the two.
  clock as (
    select r.*, r.a % 86400 < 21600 and lag(r.d % 86400) over w >= 64800 as night_a,
           r.d % 86400 < 21600 and r.a % 86400 >= 64800 as night_d,
           first_value(r.a / 86400) over w as day_first,
           max(greatest(r.a, r.d) / 86400) over (w rows between unbounded preceding and 1 preceding) as day_before
      from raw r window w as (partition by r.trip order by r.seq)
  ),
  nights as (
    select c.*, coalesce(c.day_first, 0) + coalesce(sum(coalesce(c.night_a, false)::integer + coalesce(c.night_d, false)::integer)
             over (partition by c.trip order by c.seq rows between unbounded preceding and 1 preceding), 0)
             + coalesce(c.night_a, false)::integer as nights
      from clock c
  )
  select trip, seq, stop_key,
         (a % 86400 + 86400 * greatest(nights, day_before, a / 86400))::integer,
         (d % 86400 + 86400 * greatest(nights + coalesce(night_d, false)::integer, day_before, a / 86400, d / 86400))::integer
    from nights
$$;

-- Whether a kind of day of the document runs on a date. The same order as
-- private.calendar_runs_on: extra, closed, national holiday, weekday.
create function private.timetable_day_runs(p_day jsonb, p_date date)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from jsonb_array_elements(coalesce(nullif(p_day -> 'extra', 'null'), '[]')) x
                  where p_date between (x ->> 'from')::date and (x ->> 'to')::date)
      or (not exists (select 1 from jsonb_array_elements(coalesce(nullif(p_day -> 'closed', 'null'), '[]')) x
                       where p_date between (x ->> 'from')::date and (x ->> 'to')::date)
          and case when p_day ->> 'holidays' <> 'weekday'
                        and exists (select 1 from public.national_holiday h where h.date = p_date)
                   then p_day ->> 'holidays' = 'also'
                   else (coalesce((p_day ->> 'weekdays')::integer, 0) & (1 << (extract(isodow from p_date)::integer - 1))) <> 0
              end)
$$;

-- Trips of these routes that run on p_from or later.
create function private.timetable_running_trips(p_operator_id uuid, p_route_ids uuid[], p_from date)
returns setof public.trip
language sql
stable
set search_path = ''
as $$
  select t.*
    from public.trip_pattern p
    join public.trip t on t.operator_id = p.operator_id and t.pattern_id = p.id
    join public.service_calendar c on c.id = t.service_calendar_id
   where p.operator_id = p_operator_id and p.route_id = any (p_route_ids) and p.archived_at is null
     and (c.end_date >= p_from
          or exists (select 1 from public.calendar_exception e
                      where e.calendar_id = c.id and e.type = 'added' and e.end_date >= p_from))
$$;

-- False until a new timetable takes riders' follows and shifts along
-- (server#487) and patterns have dates (server#485). Until then only a route
-- without a running timetable can get one from a draft.
create function private.timetable_changeover_ready()
returns boolean
language sql
immutable
set search_path = ''
as $$ select false $$;

-- Today for the operator, by the clock: an apply that waited for a lock past
-- midnight must not count from yesterday.
create function private.timetable_today(p_operator_id uuid)
returns date
language sql
volatile
set search_path = ''
as $$
  select (clock_timestamp() at time zone o.timezone)::date from public.operator o where o.id = p_operator_id
$$;

-- -----------------------------------------------------------------------------
-- Checks
-- -----------------------------------------------------------------------------

-- What a person still has to look at, most important first:
--   must_fix  apply is refused
--   question  apply is refused until it is answered (timetable_draft.answers)
--             or the content says so
--   hint      worth knowing
-- Each: level, code, id, answered, and what it is about (stop, route, days:
-- keys of the document; trip: place in its list; other values by code). At
-- most 300, plus {"code": "more", "count": n}.
create function private.timetable_checks(p_draft public.timetable_draft)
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
  v_today constant date := private.timetable_today(p_draft.operator_id);
  -- The list is made for whole years.
  v_holidays_to constant date := (select make_date(extract(year from max(h.date))::integer, 12, 31) from public.national_holiday h);
  v_publishes constant boolean := exists (
    select 1 from public.gtfs_publication g where g.operator_id = p_draft.operator_id and g.enabled);
  v_runs constant boolean := exists (
    select 1 from private.timetable_running_trips(p_draft.operator_id, p_draft.route_ids, private.timetable_today(p_draft.operator_id)));
  v_out jsonb;
begin
  with times as materialized (
    select * from private.timetable_stop_times(v_doc)
  ),
  stops as materialized (
    select s.*, length(s.name_key) as len, own.location as own_location, coalesce(own.name, s.name) as real_name
      from private.timetable_stops(v_op, v_doc) s left join public.stop own on own.id = s.stop_id
  ),
  own_keys as materialized (
    select k.id, k.k, length(k.k) as len
      from (select o.id, private.timetable_name_key(o.name) as k from public.stop o where o.operator_id = v_op offset 0) k
     where length(k.k) >= 1
  ),
  trips as materialized (
    select (t.n - 1)::integer as trip, t.v ->> 'route' as route, t.v ->> 'direction' as direction, t.v ->> 'days' as days,
           coalesce(x.stops, 0) as stops, x.start, x.stop_keys, x.times, x.unreadable, x.backwards, x.long_wait, x.half_a_day
      from jsonb_array_elements(v_doc -> 'trips') with ordinality as t (v, n)
      left join (
        select b.trip, count(*) as stops, (array_agg(b.arrival order by b.seq))[1] as start,
               array_agg(b.stop_key order by b.seq) as stop_keys,
               array_agg(b.arrival * 1000000::bigint + b.departure order by b.seq) as times,
               min(b.seq) filter (where b.arrival is null or b.departure is null) as unreadable,
               min(b.seq) filter (where b.departure < b.arrival or b.arrival < b.p) as backwards,
               -- Hours at one stop or between two: more likely a wrong time.
               min(b.seq) filter (where b.departure - b.arrival > 14400 or b.arrival - b.p > 14400) as long_wait,
               coalesce(bool_or(b.departure - b.arrival > 43200 or b.arrival - b.p > 43200), false) as half_a_day
          from (select m.*, lag(m.departure) over (partition by m.trip order by m.seq) as p from times m) b
         group by b.trip) x on x.trip = t.n - 1
  ),
  days as materialized (
    select d ->> 'key' as key, d ->> 'name' as name, d
      from jsonb_array_elements(v_doc -> 'days') d
     where d ->> 'key' in (select t.days from trips t)
  ),
  routes as materialized (
    select r ->> 'key' as key, r -> 'name' as name, own.id, own.active, (r ->> 'route_id')::uuid as given
      from jsonb_array_elements(v_doc -> 'routes') r
      left join public.route own on own.operator_id = v_op and own.id = (r ->> 'route_id')::uuid
  ),
  own_routes as materialized (
    select o.id, private.timetable_name_key(o.name) as k from public.route o where o.operator_id = v_op
  ),
  gaps as (
    select t.*, t.start - lag(t.start) over w as gap_before, lead(t.start) over w - t.start as gap_after
      from trips t where t.start is not null
    window w as (partition by t.route, t.direction, t.days order by t.start, t.trip)
  ),
  usual as (
    select g.route, g.direction, g.days, percentile_disc(0.5) within group (order by g.gap_before) as gap
      from gaps g where g.gap_before is not null group by 1, 2, 3 having count(*) >= 2
  ),
  found (level, code, ref, data) as (
    -- Must be fixed ------------------------------------------------------------
    select 'must_fix', 'no_dates', '', '{}'::jsonb where v_from is null or v_until is null
    union all
    select 'must_fix', 'date_too_early', '', jsonb_build_object('earliest', e.day)
      from (select v_today + case when v_runs then 2 else 0 end as day) e where v_from < e.day
    union all
    select 'must_fix', 'until_beyond_holidays', '', jsonb_build_object('last', v_holidays_to)
     where v_until > v_holidays_to and exists (select 1 from days d where d.d ->> 'holidays' <> 'weekday')
    union all
    select 'must_fix', 'plan_without_timetables', '', '{}' where not private.entitlement_allows(v_op, 'scheduled_routes')
    union all
    select 'must_fix', 'running_route_not_yet', '', '{}' where v_runs and not private.timetable_changeover_ready()
    union all
    select 'must_fix', 'no_trips', '', '{}' where not exists (select 1 from trips)
    union all
    select 'must_fix', 'route_gone', r.key, jsonb_build_object('route', r.key) from routes r where r.given is not null and r.id is null
    union all
    select 'must_fix', 'trip_too_short', t.trip::text, jsonb_build_object('trip', t.trip) from trips t where t.stops < 2
    union all
    select 'must_fix', 'time_unreadable', t.trip::text, jsonb_build_object('trip', t.trip, 'stop_index', t.unreadable - 1)
      from trips t where t.unreadable is not null
    union all
    select 'must_fix', 'time_backwards', t.trip::text, jsonb_build_object('trip', t.trip, 'stop_index', t.backwards - 1)
      from trips t where t.backwards is not null
    union all
    select 'must_fix', 'starts_too_late', t.trip::text, jsonb_build_object('trip', t.trip) from trips t where t.start >= 172800
    union all
    select 'must_fix', 'stop_gone', s.key, jsonb_build_object('stop', s.key) from stops s where s.match = 'gone'
    union all
    select 'must_fix', 'stop_without_place', s.key, jsonb_build_object('stop', s.key) from stops s where s.match = 'new' and s.lat is null
    union all
    select 'must_fix', 'days_empty', d.key, jsonb_build_object('days', d.key)
      from days d
     where v_from is not null and v_until is not null
       and not exists (select 1 from generate_series(v_from::timestamp, v_until::timestamp, interval '1 day') g
                        where private.timetable_day_runs(d.d, g::date))
    union all
    -- An error in the feed, so it would no longer be renewed.
    select distinct 'must_fix', 'stop_without_reading', s.key, jsonb_build_object('stop', s.key)
      from stops s
      join times m on m.stop_key = s.key
      join trips t on t.trip = m.trip
      join routes r on r.key = t.route
     where v_publishes and coalesce(btrim(s.real_name ->> 'ja-Hrkt'), '') = ''
       and coalesce(s.real_name ->> 'ja', '') ~ '[^\x01-\x7f]'
       and case when r.id is not null then private.route_is_public(r.id)
                else (select o.default_visibility = 'public' from public.operator o where o.id = v_op) end
    union all
    -- Only the document can say which one: by stop_id, or "new": true.
    select 'must_fix', 'stop_several', s.key,
           jsonb_build_object('stop', s.key, 'stop_ids', (select jsonb_agg(o.id order by o.id) from own_keys o where o.k = s.name_key))
      from stops s where s.match = 'several'
    union all
    -- Questions ----------------------------------------------------------------
    select 'question', 'stop_similar', s.key, jsonb_build_object('stop', s.key, 'stop_ids', jsonb_agg(o.id order by o.id))
      from stops s
      join own_keys o on o.len >= 2 and o.len between s.len - 3 and s.len + 3 and o.k <> s.name_key
                     and (strpos(o.k, s.name_key) > 0 or strpos(s.name_key, o.k) > 0)
     where s.match = 'new' and s.len >= 2
       and s.key not in (select e ->> 'key' from jsonb_array_elements(v_doc -> 'stops') e where e -> 'new' = 'true')
     group by s.key
    union all
    select 'question', 'stops_same_name', min(s.key), jsonb_build_object('stops', jsonb_agg(s.key order by s.key))
      from stops s
     where s.match in ('new', 'name')
     group by s.name_key having count(*) > 1
    union all
    select 'question', 'days_unknown', d.key || ':' || coalesce(d.d ->> 'weekdays', '') || ':' || (d.d ->> 'holidays'),
           jsonb_build_object('days', d.key)
      from days d
     where d.d ->> 'weekdays' is null
        or normalize(d.name, NFKC) !~* '(平日|休日|祝|毎日|全日|[月火水木金土日]曜|^[月火水木金土日・、,~〜-]+$|weekday|weekend|holiday|daily|every ?day|monday|tuesday|wednesday|thursday|friday|saturday|sunday)'
    union all
    -- The same file twice would make every trip twice.
    select 'question', 'route_same_name', r.key,
           jsonb_build_object('route', r.key, 'route_ids', (select jsonb_agg(o.id order by o.id) from own_routes o where o.k = private.timetable_name_key(r.name)))
      from routes r
     where r.given is null and exists (select 1 from trips t where t.route = r.key)
       and private.timetable_name_key(r.name) in (select o.k from own_routes o)
    union all
    select case when t.half_a_day then 'must_fix' else 'question' end, 'long_wait', concat_ws(':', t.route, t.direction, t.days, t.start, t.long_wait),
           jsonb_build_object('trip', t.trip, 'stop_index', t.long_wait - 1)
      from trips t where t.long_wait is not null
    union all
    select 'question', 'route_without_trips', r.key, jsonb_build_object('route', r.key)
      from routes r
     where r.id is not null and not exists (select 1 from trips t where t.route = r.key) and exists (select 1 from trips)
    union all
    select 'question', 'trip_far_from_others', concat_ws(':', g.route, g.direction, g.days, g.start), jsonb_build_object('trip', g.trip)
      from gaps g join usual u on u.route = g.route and u.direction is not distinct from g.direction and u.days = g.days
     where coalesce(least(g.gap_before, g.gap_after), 0) > greatest(10800, 4 * u.gap)
    union all
    select 'question', 'trips_twice', concat_ws(':', t.route, t.direction, t.days, min(t.start), md5(t.stop_keys::text || t.times::text)),
           jsonb_build_object('trips', jsonb_agg(t.trip order by t.trip))
      from trips t where t.stops >= 2
     group by t.route, t.direction, t.days, t.stop_keys, t.times having count(*) > 1
    union all
    -- Hints --------------------------------------------------------------------
    select 'hint', 'too_fast', t.route || ':' || p.a || ':' || p.b,
           jsonb_build_object('trip', min(p.trip), 'stop', p.b, 'trips', count(*))
      from (select m.trip, lag(m.stop_key) over w as a, m.stop_key as b, m.arrival - lag(m.departure) over w as secs
              from times m window w as (partition by m.trip order by m.seq)) p
      join trips t on t.trip = p.trip
      join stops a on a.key = p.a
      join stops b on b.key = p.b
     where p.secs >= 0
       -- Times are whole minutes, so one more minute. 120 km/h, straight.
       and extensions.st_distance(
             coalesce(a.own_location, extensions.st_setsrid(extensions.st_makepoint(a.lng, a.lat), 4326)::extensions.geography),
             coalesce(b.own_location, extensions.st_setsrid(extensions.st_makepoint(b.lng, b.lat), 4326)::extensions.geography))
           > (p.secs + 60) * 33.4
     group by t.route, p.a, p.b
    union all
    select 'hint', 'stop_without_english', s.key, jsonb_build_object('stop', s.key)
      from stops s where coalesce(btrim(s.real_name ->> 'en'), '') = ''
    union all
    select 'hint', 'stop_without_reading', s.key, jsonb_build_object('stop', s.key)
      from stops s where not v_publishes and coalesce(btrim(s.real_name ->> 'ja-Hrkt'), '') = '' and coalesce(s.real_name ->> 'ja', '') ~ '[^\x01-\x7f]'
    union all
    select 'hint', 'dates_outside', d.key, jsonb_build_object('days', d.key)
      from days d
     where exists (select 1 from jsonb_array_elements(coalesce(nullif(d.d -> 'extra', 'null'), '[]')
                                                      || coalesce(nullif(d.d -> 'closed', 'null'), '[]')) x
                    where (x ->> 'from')::date < v_from or (x ->> 'to')::date > v_until)
    union all
    select 'hint', 'weekday_without_trips', w::text, jsonb_build_object('weekday', w)
      from generate_series(1, 5) w
     where exists (select 1 from days) and not exists (select 1 from days d where d.d ->> 'weekdays' is null)
       and not exists (select 1 from days d where ((d.d ->> 'weekdays')::integer & (1 << (w - 1))) <> 0)
    union all
    select 'hint', 'route_not_active', r.key, jsonb_build_object('route', r.key) from routes r where r.active = false
  ),
  listed as (
    select f.*, f.code || case when f.ref = '' then '' else ':' || f.ref end as id,
           row_number() over (order by array_position(array['must_fix', 'question', 'hint'], f.level),
                                       f.level = 'question' and p_draft.answers ? (f.code || ':' || f.ref),
                                       f.code, (f.data ->> 'trip')::integer, f.ref) as n
      from found f
  )
  select coalesce(jsonb_agg(l.data || jsonb_build_object('level', l.level, 'code', l.code, 'id', l.id)
                            || case when l.level = 'question' then jsonb_build_object('answered', p_draft.answers ? l.id) else '{}' end
                            order by l.n) filter (where l.n <= 300), '[]')
         || case when count(*) > 300 then jsonb_build_array(jsonb_build_object('level', 'hint', 'code', 'more', 'id', 'more', 'count', count(*) - 300))
                 else '[]' end
    into v_out from listed l;
  return v_out;
end;
$$;

-- -----------------------------------------------------------------------------
-- The calculation: what a draft without open points would do
-- -----------------------------------------------------------------------------

--   stops, routes      new ones to make
--   days               kinds of day that need a calendar (keys)
--   patterns           for new trips: pattern_id (in use) or stops and times,
--                      and line_from, a pattern whose line it takes over
--   trips              new trips
--   unchanged          [{trip, trip_id}]
--   ending             [trip_id]
--   calendars          calendars that change: calendar_id, days (runs on as
--                      this kind of day; null: ends), trip_ids, copy (other
--                      trips use it too)
create function private.timetable_plan(p_draft public.timetable_draft)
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
    select p.id, p.route_id::text as route, p.direction, p.name, p.shape_id, p.archived_at, p.updated_at, x.*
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
                      where o.route = p.route and o.archived_at is null and o.stops = p.stops and o.arr0 = p.arr0 and o.dep0 = p.dep0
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

-- -----------------------------------------------------------------------------
-- Preview, apply, take back
-- -----------------------------------------------------------------------------

-- A calendar's days, for changes and for telling whether it was edited.
create function private.timetable_calendar(p_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
           'name', c.name, 'weekdays', c.weekdays, 'start_date', c.start_date, 'end_date', c.end_date,
           'skip', c.skip_national_holidays, 'also', c.run_on_national_holidays,
           'exceptions', (select coalesce(jsonb_agg(jsonb_build_object('start_date', e.start_date, 'end_date', e.end_date, 'type', e.type, 'reason', e.reason)
                                                    order by e.start_date, e.end_date, e.type, e.reason, e.id), '[]')
                            from public.calendar_exception e where e.calendar_id = c.id))
    from public.service_calendar c where c.id = p_id
$$;

-- Sets a calendar's days (not its name).
create function private.set_timetable_calendar(p_id uuid, p_days jsonb)
returns void
language plpgsql
volatile
set search_path = ''
as $$
begin
  update public.service_calendar c
     set weekdays = (p_days ->> 'weekdays')::smallint, start_date = (p_days ->> 'start_date')::date, end_date = (p_days ->> 'end_date')::date,
         skip_national_holidays = (p_days ->> 'skip')::boolean, run_on_national_holidays = (p_days ->> 'also')::boolean
   where c.id = p_id;
  if private.timetable_calendar(p_id) -> 'exceptions' <> p_days -> 'exceptions' then
    delete from public.calendar_exception e where e.calendar_id = p_id;
    insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type, reason)
    select c.operator_id, c.id, (e ->> 'start_date')::date, (e ->> 'end_date')::date, (e ->> 'type')::public.calendar_exception_type, e ->> 'reason'
      from public.service_calendar c cross join lateral jsonb_array_elements(p_days -> 'exceptions') e
     where c.id = p_id;
  end if;
end;
$$;

-- The exceptions of a kind of day within p_from to p_until.
create function private.timetable_day_exceptions(p_day jsonb, p_from date, p_until date)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'start_date', greatest((x.v ->> 'from')::date, p_from), 'end_date', least((x.v ->> 'to')::date, p_until),
           'type', x.type, 'reason', x.v ->> 'reason')), '[]')
    from (select 'added' as type, v from jsonb_array_elements(coalesce(nullif(p_day -> 'extra', 'null'), '[]')) v
          union all
          select 'removed', v from jsonb_array_elements(coalesce(nullif(p_day -> 'closed', 'null'), '[]')) v) x
   where (x.v ->> 'from')::date <= p_until and (x.v ->> 'to')::date >= p_from
$$;

-- Everything an applied draft made or changed, as one value: it differs once
-- somebody has edited one of these trips, their stops, times or days, or put
-- another trip on them.
create function private.timetable_applied_state(p_operator_id uuid, p_changes jsonb)
returns text
language sql
stable
set search_path = ''
as $$
  with calendars as materialized (
    select v::uuid as id from jsonb_array_elements_text(p_changes -> 'calendars') v
    union
    select (c ->> 'calendar_id')::uuid from jsonb_array_elements(p_changes -> 'calendar_changes') c
  ),
  patterns as materialized (
    select v::uuid as id from jsonb_array_elements_text(p_changes -> 'patterns') v
  )
  select md5(concat_ws('|',
    (select string_agg(concat_ws(',', t.id, t.pattern_id, t.service_calendar_id, t.start_time, t.headsign), ';' order by t.id)
       from public.trip t
      where t.operator_id = p_operator_id
        and (t.id in (select v::uuid from jsonb_array_elements_text(p_changes -> 'trips') v)
             or t.service_calendar_id in (select c.id from calendars c)
             or t.pattern_id in (select p.id from patterns p))),
    (select string_agg(c.id || coalesce(private.timetable_calendar(c.id)::text, ''), ';' order by c.id) from calendars c),
    (select string_agg(concat_ws(',', ps.pattern_id, ps.stop_sequence, ps.stop_id, ps.arrival_offset, ps.departure_offset), ';'
                       order by ps.pattern_id, ps.stop_sequence)
       from public.pattern_stop ps where ps.pattern_id in (select p.id from patterns p))))
$$;

-- Why an applied draft can't be taken back, or null: too_late (its first day
-- is less than two days away), newer (a later draft of one of its routes),
-- has_runs, edited.
create function private.timetable_take_back_problem(p_draft public.timetable_draft)
returns text
language sql
volatile
set search_path = ''
as $$
  select case
    when p_draft.valid_from < private.timetable_today(p_draft.operator_id) + 2 then 'too_late'
    when exists (select 1 from public.timetable_draft d
                  where d.operator_id = p_draft.operator_id and d.status = 'applied' and d.id <> p_draft.id
                    and d.route_ids && p_draft.route_ids and d.applied_at > p_draft.applied_at) then 'newer'
    when exists (select 1 from public.trip_instance ti
                  where ti.operator_id = p_draft.operator_id
                    and (ti.trip_id in (select v::uuid from jsonb_array_elements_text(p_draft.changes -> 'trips') v)
                         or ti.pattern_id in (select v::uuid from jsonb_array_elements_text(p_draft.changes -> 'patterns') v))) then 'has_runs'
    when private.timetable_applied_state(p_draft.operator_id, p_draft.changes) <> p_draft.changes ->> 'state' then 'edited'
  end
$$;

-- Undoes an applied draft. Its new stops and routes stay, and lines driven for
-- it. The caller holds
-- the locks and has asked timetable_take_back_problem.
create function private.undo_timetable_draft(p_draft public.timetable_draft)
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
  -- Calendars that were changed themselves first: a copy goes back to its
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

-- One timetable at a time per operator, and not while the scheduler creates
-- the coming days' trips: it would still see the old timetable.
create function private.lock_timetable(p_operator_id uuid)
returns void
language sql
volatile
set search_path = ''
as $$
  select pg_advisory_xact_lock_shared(hashtextextended('timetable-scheduler', 0));
  select pg_advisory_xact_lock(hashtextextended('timetable:' || p_operator_id::text, 0));
$$;

-- What a calculated plan would go over: the operator's row limits, which
-- apply would run into, and 1,000 new patterns at once (each with its own
-- running times), so that apply stays within the API's 8 seconds.
create function private.timetable_plan_limits(p_operator_id uuid, p_plan jsonb)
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
          select 'new_patterns_per_draft', 1000, m.n from made m where m.table_name = 'trip_pattern' and m.n > 1000) x
$$;

-- For preview and apply: takes back applied drafts of these routes that would
-- start on the same day or later (preview undoes that again), then checks and
-- calculates. plan is null while something must be fixed.
create function private.prepare_timetable_draft(p_draft public.timetable_draft,
  out checks jsonb, out plan jsonb, out fingerprint text, out takes_back uuid[])
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_earlier public.timetable_draft;
  v_blocked jsonb := '[]';
  v_problem text;
begin
  takes_back := '{}';
  for v_earlier in
    select d.* from public.timetable_draft d
     where d.operator_id = p_draft.operator_id and d.status = 'applied'
       and d.route_ids && p_draft.route_ids and d.valid_from >= p_draft.valid_from
     order by d.applied_at desc, d.id
  loop
    -- Taking it back would also remove the timetable of a route that this
    -- draft doesn't replace.
    v_problem := case when not v_earlier.route_ids <@ p_draft.route_ids then 'other_routes'
                      else private.timetable_take_back_problem(v_earlier) end;
    if v_problem is null then
      perform private.undo_timetable_draft(v_earlier);
      takes_back := takes_back || v_earlier.id;
    else
      v_blocked := v_blocked || jsonb_build_object(
        'level', 'must_fix', 'code', 'waiting_timetable', 'id', 'waiting_timetable:' || v_earlier.id,
        'draft_id', v_earlier.id, 'valid_from', v_earlier.valid_from, 'reason', v_problem);
    end if;
  end loop;

  -- Taking back may have moved trips to another calendar: nobody puts a trip
  -- on it until this is done.
  perform 1 from public.service_calendar c
    where c.id in (select t.service_calendar_id from private.timetable_running_trips(p_draft.operator_id, p_draft.route_ids, p_draft.valid_from) t)
    order by c.id for update;

  checks := v_blocked || private.timetable_checks(p_draft);
  if not exists (select 1 from jsonb_array_elements(checks) c where c ->> 'level' = 'must_fix') then
    plan := private.timetable_plan(p_draft);
    v_blocked := private.timetable_plan_limits(p_draft.operator_id, plan);
    if v_blocked <> '[]' then
      checks := v_blocked || checks;
      plan := null;
    end if;
  end if;
  -- The draft, what it would do, and everything on its routes that it was
  -- worked out from.
  fingerprint := md5(concat_ws('|', p_draft.content, p_draft.answers, p_draft.valid_from, p_draft.valid_until, plan, takes_back,
    (select string_agg(concat_ws(',', t.id, t.pattern_id, t.service_calendar_id, t.start_time, t.headsign), ';' order by t.id)
       from private.timetable_running_trips(p_draft.operator_id, p_draft.route_ids, p_draft.valid_from) t),
    (select string_agg(c.id || private.timetable_calendar(c.id)::text, ';' order by c.id)
       from (select distinct t.service_calendar_id as id
               from private.timetable_running_trips(p_draft.operator_id, p_draft.route_ids, p_draft.valid_from) t) c)));
end;
$$;

-- The draft, locked, for somebody who may do this with it.
create function private.timetable_draft_for(p_id uuid, p_staff_only boolean, p_status text)
returns public.timetable_draft
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_draft public.timetable_draft;
begin
  select d.* into v_draft from public.timetable_draft d where d.id = p_id;
  -- The same answer for a draft that isn't there and one of somebody else.
  if v_draft.id is null or not private.can_edit(v_draft.operator_id) then
    raise exception 'timetable draft not found' using errcode = 'no_data_found';
  end if;
  if p_staff_only and not private.staff_has_role(v_draft.operator_id, '{owner,editor}') then
    raise exception 'only the operator''s own staff can do this' using errcode = 'insufficient_privilege';
  end if;
  perform private.lock_timetable(v_draft.operator_id);
  select d.* into v_draft from public.timetable_draft d where d.id = p_id for update;
  if v_draft.id is null then
    raise exception 'timetable draft not found' using errcode = 'no_data_found';
  end if;
  if v_draft.status <> p_status then
    raise exception 'timetable draft is %', v_draft.status
      using errcode = 'object_not_in_prerequisite_state', hint = 'timetable:' || v_draft.status;
  end if;
  return v_draft;
end;
$$;

-- What the draft would do. Returns
--   checks       see private.timetable_checks
--   can_apply    nothing must be fixed and no question is open
--   fingerprint  for apply_timetable_draft
--   routes       per route: key, route_id, new, unchanged, ending (trips)
--   trips        [{trip, trip_id}]: trip_id null for a new trip
--   ending       [{trip_id, route_id, pattern_id, start_time, headsign}]
--   stops        keys of the document → the existing stop each one means
--   new_stops, new_routes   keys
--   takes_back   applied drafts that this one replaces before they start
-- While something must be fixed, only checks and can_apply.
create function public.preview_timetable_draft(p_id uuid)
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

-- Puts the draft into service from its first day. p_fingerprint is the
-- preview's: if the draft or its routes changed since, nothing happens
-- (serialization_failure, hint "timetable:preview_again"). If something must
-- be fixed or answered, also since the preview, because the day changed for
-- example: check_violation, hint "timetable:open_points". Either way the
-- preview says what.
create function public.apply_timetable_draft(p_id uuid, p_fingerprint text)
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

  insert into public.trip_pattern (id, operator_id, route_id, name, direction, shape_id)
  select (v_patterns ->> (p ->> 'n'))::uuid, v_op, coalesce(v_routes ->> (p ->> 'route'), p ->> 'route')::uuid,
         left(coalesce(p ->> 'name', a.name || ' → ' || b.name), 200), (p ->> 'direction')::smallint,
         (select l.shape_id from public.trip_pattern l where l.id = (p ->> 'line_from')::uuid)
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

  v_changes := jsonb_build_object(
    'trips', to_jsonb(v_trips),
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

-- Undoes an applied draft, until two days before its first day.
create function public.take_back_timetable_draft(p_id uuid)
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
end;
$$;

create function public.discard_timetable_draft(p_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_draft public.timetable_draft := private.timetable_draft_for(p_id, false, 'open');
begin
  update public.timetable_draft d set status = 'discarded', closed_at = now(), closed_by = (select auth.uid()) where d.id = v_draft.id;
end;
$$;

-- The scheduler waits for a timetable that is being applied (as before
-- otherwise, 20270305100000).
create or replace function private.create_upcoming_trip_instances(p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  o record;
  local_today date;
  total integer := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended('timetable-scheduler', 0));
  for o in select id, timezone from public.operator loop
    local_today := (p_now at time zone o.timezone)::date;
    total := total + private.create_trip_instances(local_today, local_today + 1, o.id);
  end loop;

  -- Also those whose last weekly shift is gone but still have trips to link.
  for o in
    select w.operator_id as id from public.weekly_shift w
    union
    select tt.operator_id from public.planned_shift_timetable_trip tt
  loop
    begin
      perform private.fill_planned_shifts(o.id, p_now);
    exception when others then
      -- One operator's plan never stops the trips or the others' plans.
      raise warning 'weekly plan of operator % not filled: % (%)', o.id, sqlerrm, sqlstate;
    end;
  end loop;
  return total;
end;
$$;

-- -----------------------------------------------------------------------------
-- Retention
-- -----------------------------------------------------------------------------

-- Open drafts nobody touched for 30 days, closed ones after 30 days, applied
-- ones a year after their first day. The timetable itself stays.
create function private.purge_timetable_drafts()
returns integer
language sql
volatile
security definer
set search_path = ''
as $$
  with gone as (
    delete from public.timetable_draft d
     where (d.status = 'open' and d.updated_at < now() - interval '30 days')
        or (d.status in ('discarded', 'taken_back') and d.closed_at < now() - interval '30 days')
        or (d.status = 'applied' and d.applied_at < now() - interval '1 year' and d.valid_from < now() - interval '1 year')
    returning 1)
  select count(*)::integer from gone
$$;

select cron.schedule('buspilot-purge-timetable-drafts', '42 18 * * *', 'select private.purge_timetable_drafts()');

-- -----------------------------------------------------------------------------
-- Rights
-- -----------------------------------------------------------------------------

revoke execute on function
  private.timetable_time(text), private.timetable_name_key(jsonb), private.timetable_content_problem(jsonb),
  private.timetable_draft_before_write(), private.timetable_draft_limit(), private.timetable_stops(uuid, jsonb), private.timetable_stop_times(jsonb),
  private.timetable_day_runs(jsonb, date), private.timetable_running_trips(uuid, uuid[], date),
  private.timetable_changeover_ready(), private.timetable_today(uuid),
  private.timetable_checks(public.timetable_draft), private.timetable_plan(public.timetable_draft),
  private.timetable_calendar(uuid), private.set_timetable_calendar(uuid, jsonb), private.timetable_day_exceptions(jsonb, date, date),
  private.timetable_applied_state(uuid, jsonb), private.timetable_take_back_problem(public.timetable_draft),
  private.undo_timetable_draft(public.timetable_draft), private.lock_timetable(uuid), private.timetable_plan_limits(uuid, jsonb),
  private.prepare_timetable_draft(public.timetable_draft), private.timetable_draft_for(uuid, boolean, text),
  private.purge_timetable_drafts()
from public, anon, authenticated;
revoke execute on function
  public.preview_timetable_draft(uuid), public.apply_timetable_draft(uuid, text),
  public.take_back_timetable_draft(uuid), public.discard_timetable_draft(uuid)
from public, anon;
grant execute on function
  public.preview_timetable_draft(uuid), public.apply_timetable_draft(uuid, text),
  public.take_back_timetable_draft(uuid), public.discard_timetable_draft(uuid)
to authenticated;
