-- Catalog versions per operator (server#253, step 1; design server#251).
--
-- Apps load an operator's catalog (routes, stops, timetable, posts) from
-- Supabase and, until now, reloaded it on a timer to catch staff changes.
-- Now every write that changes what riders see of an Office operator raises
-- a counter of that operator, for the part that changed:
--
-- - `places`: operator (rider-facing columns: name, slug, timezone,
--   languages, branding, default visibility, source), operator_link, route,
--   stop (also its location);
-- - `timetable`: trip_pattern, pattern_stop, trip, service_calendar,
--   calendar_exception, shape; and national_holiday (global) for every
--   Office operator with a calendar that skips national holidays;
-- - `posts`: post, published ones only (a draft riders cannot see bumps
--   nothing until it is published, or a published one is made a draft).
--
-- The engine holds the counters in memory (live part `versions`) and answers
-- GET /v1/live/catalog-versions, so an app asks one small, cacheable
-- question ("did anything change?") and reloads only the part whose counter
-- moved. Later the counters are sent on the app's topic stream (server#253).
--
-- Not counted:
-- - imported operators (operator.source = 'import'): their catalog comes
--   from the timetable files;
-- - slug histories, public codes, print sheets: staff only or not part of
--   the app's catalog;
-- - updates that change no counted column (an `updated_at` touch, a staff
--   setting of the operator, a trip's default vehicle, an edit of a draft);
-- - statements that change no row, and truncates (no transition tables);
-- - time passing: a post whose published_at is in the future, or whose
--   expires_at passes, changes visibility without a write. Clients compare
--   those times themselves.
--
-- Not counted on purpose, deferred to the device topic (server#253, later
-- steps): access. Which routes, stops and posts a member gets also depends
-- on membership, audience and audience_route; those are per device, not per
-- operator catalog. Until the device topic exists, clients must keep a slow
-- reload of what depends on access (e.g. rpc/my_routes) besides the
-- versions.
--
-- The counters move on any counted change of the operator, also one the
-- viewer cannot see (an invite-only route, a post for another audience). A
-- viewer of the operator learns only that and when something changed, not
-- what (see threat-model.md, P-LIVE-MIRRORS-RLS).
--
-- Cost: one statement trigger per table and event. Each firing reads the
-- statement's transition tables once and writes one upsert covering every
-- operator touched (ordered by operator id), so an Office timetable save of
-- thousands of rows, the gtfs service and purge jobs add one small statement
-- per statement, not per row. Updates compare old and new rows as jsonb
-- (minus the ignored columns), which costs about a row-to-jsonb per changed
-- row.
--
-- A migration that updates a whole counted table bumps every Office operator
-- once and pays the jsonb comparison for every row; for very large backfills
-- disable the catalog_version_* triggers for that statement (and bump the
-- counters once by hand) if the time matters.
--
-- Locking: the counter row of an operator is locked until commit by the
-- upsert, so two transactions changing the same operator's catalog wait for
-- each other at that point (Office saves are short). A transaction that
-- writes an operator's child tables (raising its counter row) and then its
-- `operator` row can deadlock with a concurrent update of that operator row
-- followed by a catalog write: write `operator` first.

create table public.catalog_version (
  operator_id uuid primary key references public.operator (id) on delete cascade,
  timetable bigint not null default 0,
  places bigint not null default 0,
  posts bigint not null default 0,
  updated_at timestamptz not null default now()
);

comment on table public.catalog_version is
  'Counters per Office operator, raised by trigger whenever riders'' view of its catalog changes: places (operator, links, routes, stops), timetable (patterns, trips, calendars, shapes), posts (published posts) (server#253). Read by the engine only; clients get them from the live API. No row: all 0.';
comment on column public.catalog_version.timetable is
  'Raised on changes of trip_pattern, pattern_stop, trip, service_calendar, calendar_exception, shape.';
comment on column public.catalog_version.places is
  'Raised on changes of the operator''s rider-facing columns, operator_link, route, stop.';
comment on column public.catalog_version.posts is
  'Raised on changes of published posts (or a post being published or made a draft).';

-- The engine reads it with its own (RLS-bypassing) role; clients ask the
-- live API, which applies the operator's visibility (private.can_see_operator).
alter table public.catalog_version enable row level security;
revoke all on public.catalog_version from anon, authenticated;

-- -----------------------------------------------------------------------------
-- Raising the counters
-- -----------------------------------------------------------------------------

-- Adds 1 to `p_part` of each of these operators that is an Office operator,
-- in one statement. A deleted operator (a cascade) is skipped: its row is
-- gone with it. Without an Office operator nothing is written, so imports
-- do not notify the engine either.
create function private.bump_catalog_version(p_operators uuid[], p_part text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_office uuid[];
begin
  select array_agg(o.id order by o.id) into v_office
    from public.operator o
   where o.id = any(p_operators) and o.source = 'office';
  if v_office is null then
    return;
  end if;
  -- In operator order, so two statements lock the counter rows in the same order.
  insert into public.catalog_version as cv (operator_id, timetable, places, posts)
  select x.id, (p_part = 'timetable')::int, (p_part = 'places')::int, (p_part = 'posts')::int
    from unnest(v_office) with ordinality x(id, n)
   order by x.n
  on conflict (operator_id) do update
    set timetable = cv.timetable + (p_part = 'timetable')::int,
        places = cv.places + (p_part = 'places')::int,
        posts = cv.posts + (p_part = 'posts')::int,
        updated_at = now();
end;
$$;

comment on function private.bump_catalog_version(uuid[], text) is
  'Adds 1 to a catalog_version counter (timetable, places or posts) of each Office operator given, in one upsert (server#253).';

-- Statement trigger with transition tables (new_rows on insert and update,
-- old_rows on update and delete). Arguments: the counter, then the columns
-- an update may change without bumping. The operator is `operator_id`, on
-- public.operator its `id`. On post, only rows published (published_at set)
-- before or after count.
create function private.catalog_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_part constant text := tg_argv[0];
  v_ignore constant text[] := coalesce(tg_argv[1:], '{}');
  v_key constant text := case when tg_table_name = 'operator' then 'id' else 'operator_id' end;
  v_posts constant boolean := tg_table_name = 'post';
  v_ops uuid[];
begin
  -- PL/pgSQL plans each query when it first runs, per table, so a branch
  -- may name columns only its tables have.
  if tg_table_name = 'operator' and tg_op = 'INSERT' then
    select array_agg(n.id) into v_ops from new_rows n;
  elsif tg_table_name = 'operator' and tg_op = 'DELETE' then
    -- Its counters are deleted with it.
    return null;
  elsif v_posts and tg_op = 'INSERT' then
    select array_agg(distinct n.operator_id) into v_ops from new_rows n where n.published_at is not null;
  elsif v_posts and tg_op = 'DELETE' then
    select array_agg(distinct o.operator_id) into v_ops from old_rows o where o.published_at is not null;
  elsif tg_op = 'INSERT' then
    select array_agg(distinct n.operator_id) into v_ops from new_rows n;
  elsif tg_op = 'DELETE' then
    select array_agg(distinct o.operator_id) into v_ops from old_rows o;
  else
    -- Rows that differ in a counted column: the new ones not among the old
    -- ones, and the other way round (both name their operator).
    select array_agg(distinct (d.j ->> v_key)::uuid) into v_ops
      from (
        (select to_jsonb(n) - v_ignore as j from new_rows n
         except all
         select to_jsonb(o) - v_ignore from old_rows o)
        union all
        (select to_jsonb(o) - v_ignore from old_rows o
         except all
         select to_jsonb(n) - v_ignore from new_rows n)
      ) d
     where not v_posts or d.j ->> 'published_at' is not null;
  end if;
  if v_ops is not null then
    perform private.bump_catalog_version(v_ops, v_part);
  end if;
  return null;
end;
$$;

comment on function private.catalog_changed() is
  'Statement trigger: raises catalog_version (argument 1: timetable, places or posts) of each Office operator whose rows the statement changed; later arguments: columns whose updates do not count (server#253).';

-- One trigger per event, as transition tables require.
do $$
declare
  t record;
begin
  for t in
    select * from (values
      ('operator', 'places', array['updated_at', 'created_at', 'plan', 'boarding_check_enabled', 'shift_log_retention_days',
        'shift_end_margin_minutes', 'shift_idle_end_minutes', 'alcohol_check_kind', 'alcohol_check_hours']),
      ('operator_link', 'places', array[]::text[]),
      ('route', 'places', array['updated_at']),
      ('stop', 'places', array['updated_at']),
      ('trip_pattern', 'timetable', array['updated_at']),
      ('pattern_stop', 'timetable', array[]::text[]),
      -- The default vehicle is not shown to riders.
      ('trip', 'timetable', array['updated_at', 'vehicle_id']),
      ('service_calendar', 'timetable', array['updated_at']),
      ('calendar_exception', 'timetable', array[]::text[]),
      ('shape', 'timetable', array['updated_at']),
      -- Whether a post is pushed is not shown.
      ('post', 'posts', array['updated_at', 'send_push'])
    ) v(tbl, part, ignore)
  loop
    execute format(
      'create trigger catalog_version_ins after insert on public.%I
         referencing new table as new_rows for each statement
         execute function private.catalog_changed(%L)',
      t.tbl, t.part);
    execute format(
      'create trigger catalog_version_upd after update on public.%I
         referencing old table as old_rows new table as new_rows for each statement
         execute function private.catalog_changed(%s)',
      t.tbl, (select string_agg(quote_literal(a), ', ') from unnest(array[t.part] || t.ignore) a));
    execute format(
      'create trigger catalog_version_del after delete on public.%I
         referencing old table as old_rows for each statement
         execute function private.catalog_changed(%L)',
      t.tbl, t.part);
  end loop;
end;
$$;

-- National holidays decide the service days of calendars that skip them
-- (skip_national_holidays): a statement that changes a holiday raises
-- `timetable` of every Office operator with such a calendar. The table is
-- global and changes once or twice a year.
create function private.national_holidays_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ops uuid[];
begin
  if tg_op = 'DELETE' then
    if not exists (select 1 from old_rows) then
      return null;
    end if;
  elsif not exists (select 1 from new_rows) then
    return null;
  end if;
  select array_agg(distinct c.operator_id) into v_ops
    from public.service_calendar c
   where c.skip_national_holidays;
  if v_ops is not null then
    perform private.bump_catalog_version(v_ops, 'timetable');
  end if;
  return null;
end;
$$;

comment on function private.national_holidays_changed() is
  'Statement trigger on national_holiday: raises catalog_version.timetable of every Office operator with a calendar that skips national holidays (server#253).';

create trigger catalog_version_ins after insert on public.national_holiday
  referencing new table as new_rows for each statement
  execute function private.national_holidays_changed();
create trigger catalog_version_upd after update on public.national_holiday
  referencing new table as new_rows for each statement
  execute function private.national_holidays_changed();
create trigger catalog_version_del after delete on public.national_holiday
  referencing old table as old_rows for each statement
  execute function private.national_holidays_changed();

-- -----------------------------------------------------------------------------
-- Change notification for the engine (20261127100000_live_api.sql)
-- -----------------------------------------------------------------------------

-- Payload `catalog_version`: the engine reloads its `versions` part (one
-- small row per Office operator).
create trigger notify_live_change
  after insert or update or delete or truncate on public.catalog_version
  for each statement execute function private.notify_live_change();

revoke execute on function private.bump_catalog_version(uuid[], text) from public, anon, authenticated;
revoke execute on function private.catalog_changed() from public, anon, authenticated;
revoke execute on function private.national_holidays_changed() from public, anon, authenticated;
