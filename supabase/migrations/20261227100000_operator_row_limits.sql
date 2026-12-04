-- Limits on how many rows staff create per operator (server#135).
--
-- server#98 capped sizes and a few rows per parent (20261223100000_input_limits.sql),
-- but not how many routes, stops, posts, audiences, invite codes,
-- checklists or live trips an operator's staff can create. One operator
-- account, or a stolen staff session, could fill the database every
-- operator shares (threat model: D-INPUT-SIZE, D-SHARED-CAPACITY).
--
-- Two kinds of limit, both in private.operator_row_limit (the one place to
-- read or change them):
--
-- * Rows per operator (catalogue data that stays): all rows of the
--   operator are counted, imported ones too, after each statement that
--   adds rows. An update is refused only when it moves rows to an operator
--   over the limit.
-- * Rows per operator and day (data that piles up over time: posts,
--   invite codes, live trips, route recordings, planned shifts): rows that
--   staff and riders created on the operator's local calendar day, kept in
--   private.operator_daily_rows. Deleting rows does not give the day's
--   quota back, and rows the engine or a GTFS import writes are not
--   counted.
--
-- Only writes from the apps are checked: the Data API and RPCs called with
-- an anon or authenticated JWT (request.jwt.claims role). The service
-- role, the engine and the GTFS importer (direct database connections)
-- are not limited, so an import of a large feed is never refused.
--
-- The limits are sized to what staff enter by hand in the apps, well above
-- a large operator's needs. Large GTFS feeds come in through the importer,
-- which is not limited; an imported operator above a limit can still edit
-- and delete, only not add. They bound how fast one operator can grow the
-- database, and the size of its catalogue; data that piles up (per-day
-- limits) still grows over months.
--
--   per operator                              per operator and day
--     routes                        2000        posts                  500
--     stops                        10000        invite codes          1000
--     patterns                      5000        live trips (started   5000
--     trips                       100000          from the apps)
--     calendars                     5000        route recordings       500
--     calendar exceptions          20000        planned shifts        2000
--     shapes                        5000
--     audiences                     1000      per parent (input_limits.sql
--     audience routes             100000        style)
--     checklists                     500        trips per planned
--     checklist vehicles           50000          shift                200
--     vehicles                      5000
--     vehicle credentials          10000
--     driver vehicles             100000
--     tags                         20000
--     operator links                 100
--     print sheets                 20000
--
-- Error, as for the per-parent limits: 54000 (program_limit_exceeded),
-- message 'limit exceeded: <what> (at most <n>)', hint
-- 'limit:<key>:<n>', for example hint 'limit:stops_per_operator:10000' or
-- 'limit:posts_per_day:500'. The statement changes nothing.
--
-- Concurrent writes: app writes now take a transaction-level advisory lock
-- per table and parent before they count, for these limits and for the
-- per-parent limits of input_limits.sql, so two app writes at the same
-- moment can no longer together go over a limit. This relies on read
-- committed (the PostgREST and server default): each count takes a fresh
-- snapshot after the lock. The service role and direct connections take no
-- lock, so their writes can still race with app writes on a per-parent
-- limit. The per-day counters are exact by their row lock.

-- -----------------------------------------------------------------------------
-- The limits
-- -----------------------------------------------------------------------------

create table private.operator_row_limit (
  table_name text primary key,
  max_rows integer not null check (max_rows > 0),
  per_day boolean not null,
  what text not null,
  key text not null unique
);

comment on table private.operator_row_limit is
  'Limits on rows the apps create per operator (server#135): per_day false counts all rows of the operator, true the rows created from the apps on the operator''s local day.';

insert into private.operator_row_limit (table_name, max_rows, per_day, what, key) values
  ('route',              2000,   false, 'routes per operator',              'routes_per_operator'),
  ('stop',               10000,  false, 'stops per operator',               'stops_per_operator'),
  ('trip_pattern',       5000,   false, 'patterns per operator',            'patterns_per_operator'),
  ('trip',               100000, false, 'trips per operator',               'trips_per_operator'),
  ('service_calendar',   5000,   false, 'calendars per operator',           'calendars_per_operator'),
  ('calendar_exception', 20000,  false, 'calendar exceptions per operator', 'calendar_exceptions_per_operator'),
  ('shape',              5000,   false, 'shapes per operator',              'shapes_per_operator'),
  ('audience',           1000,   false, 'audiences per operator',           'audiences_per_operator'),
  ('audience_route',     100000, false, 'audience routes per operator',     'audience_routes_per_operator'),
  ('checklist',          500,    false, 'checklists per operator',          'checklists_per_operator'),
  ('checklist_vehicle',  50000,  false, 'checklist vehicles per operator',  'checklist_vehicles_per_operator'),
  ('vehicle',            5000,   false, 'vehicles per operator',            'vehicles_per_operator'),
  ('vehicle_credential', 10000,  false, 'vehicle credentials per operator', 'vehicle_credentials_per_operator'),
  ('driver_vehicle',     100000, false, 'driver vehicles per operator',     'driver_vehicles_per_operator'),
  ('tag',                20000,  false, 'tags per operator',                'tags_per_operator'),
  ('operator_link',      100,    false, 'links per operator',               'links_per_operator'),
  ('print_sheet',        20000,  false, 'print sheets per operator',        'print_sheets_per_operator'),
  ('post',               500,    true,  'posts per day',                    'posts_per_day'),
  ('invite_code',        1000,   true,  'invite codes per day',             'invite_codes_per_day'),
  ('trip_instance',      5000,   true,  'live trips per day',               'live_trips_per_day'),
  ('route_recording',    500,    true,  'route recordings per day',         'route_recordings_per_day'),
  ('planned_shift',      2000,   true,  'planned shifts per day',           'planned_shifts_per_day');

-- Rows created from the apps per operator, table and local day.
create table private.operator_daily_rows (
  operator_id uuid not null references public.operator (id) on delete cascade,
  table_name text not null,
  day date not null,
  created integer not null,
  primary key (operator_id, table_name, day)
);

comment on table private.operator_daily_rows is
  'Rows the apps created per operator, table and local day, for the per-day limits in private.operator_row_limit (server#135). Days before yesterday are removed on the next write.';

-- The private schema is not exposed; only the trigger functions (security
-- definer) read and write these tables.
revoke all on private.operator_row_limit, private.operator_daily_rows from public, anon, authenticated;

-- audience_route had no index that starts with operator_id.
create index audience_route_operator_id_idx on public.audience_route (operator_id);

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------

-- True for a write from the apps: a request with an anon or authenticated
-- JWT (also inside a security definer RPC). False for the service role and
-- for direct connections (engine, GTFS importer, cron, migrations).
create function private.is_app_write()
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '')
         in ('anon', 'authenticated')
$$;

-- Serialises counting writes per table and parent until the end of the
-- transaction, so two writes at the same moment cannot both pass a limit.
-- A statement that touches many parents takes one lock for the whole table
-- instead of one per parent (which a shared table lock lets the others
-- take), so a bulk write cannot use up the lock table. That table lock
-- holds app writes of every operator to the table until it commits; the
-- apps write one parent at a time, so it is rare.
-- Locks are held to the end of the transaction: an RPC must not insert
-- parent by parent in a loop (one lock each), but in one statement.
create function private.lock_row_limit(p_table text, p_parents text[])
returns void
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_parent text;
begin
  if cardinality(p_parents) > 20 then
    perform pg_advisory_xact_lock(hashtextextended('row_limit:' || p_table, 0));
  else
    perform pg_advisory_xact_lock_shared(hashtextextended('row_limit:' || p_table, 0));
    -- In order, so two writers never wait for each other crosswise.
    foreach v_parent in array (select array_agg(p order by p) from unnest(p_parents) p) loop
      perform pg_advisory_xact_lock(hashtextextended('row_limit:' || p_table || ':' || v_parent, 0));
    end loop;
  end if;
end;
$$;

revoke execute on function private.is_app_write() from public;
revoke execute on function private.lock_row_limit(text, text[]) from public;

-- -----------------------------------------------------------------------------
-- Per-parent limits (input_limits.sql): lock before counting
-- -----------------------------------------------------------------------------
-- Unchanged otherwise: still applies to every writer, the service role
-- included; only app writes take the lock.

create or replace function private.limit_rows_per_parent()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_parent text := tg_argv[0];
  v_max integer := tg_argv[1]::integer;
  v_parents text[];
  v_over boolean;
begin
  -- Parents that gained rows: every parent of an insert; on an update only
  -- parents with more new rows than old ones (a moved row).
  if tg_op = 'INSERT' then
    execute format('select array_agg(distinct %1$I::text) from new_rows', v_parent)
      into v_parents;
  else
    execute format(
      'select array_agg(n.p) from (select %1$I::text as p, count(*) as c from new_rows group by 1) n
        where n.c > (select count(*) from old_rows o where o.%1$I::text = n.p)',
      v_parent)
      into v_parents;
  end if;
  if v_parents is null then
    return null;
  end if;
  if private.is_app_write() then
    perform private.lock_row_limit(tg_table_name, v_parents);
  end if;
  -- Counted in the column's own type, so the parent's index is used.
  if tg_op = 'INSERT' then
    execute format(
      'select exists (select 1 from (select distinct %1$I as p from new_rows) n
                       where (select count(*) from %2$I.%3$I t where t.%1$I = n.p) > $1)',
      v_parent, tg_table_schema, tg_table_name)
      into v_over using v_max;
  else
    execute format(
      'select exists (select 1 from (select %1$I as p, count(*) as c from new_rows group by 1) n
                       where n.c > (select count(*) from old_rows o where o.%1$I = n.p)
                         and (select count(*) from %2$I.%3$I t where t.%1$I = n.p) > $1)',
      v_parent, tg_table_schema, tg_table_name)
      into v_over using v_max;
  end if;
  if v_over then
    perform private.raise_limit(tg_argv[2], tg_argv[3], v_max);
  end if;
  return null;
end;
$$;

-- -----------------------------------------------------------------------------
-- Per-operator limits
-- -----------------------------------------------------------------------------

-- Rows per operator (per_day false): after each insert or update statement.
create function private.limit_rows_per_operator()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit private.operator_row_limit;
  v_ops text[];
  v_over boolean;
begin
  if not private.is_app_write() then
    return null;
  end if;
  select * into v_limit from private.operator_row_limit l
   where l.table_name = tg_table_name and not l.per_day;
  if not found then
    return null;
  end if;
  if tg_op = 'INSERT' then
    select array_agg(distinct n.operator_id::text) into v_ops from new_rows n;
  else
    select array_agg(n.p) into v_ops
      from (select operator_id::text as p, count(*) as c from new_rows group by 1) n
     where n.c > (select count(*) from old_rows o where o.operator_id::text = n.p);
  end if;
  if v_ops is null then
    return null;
  end if;
  perform private.lock_row_limit(tg_table_name, v_ops);
  execute format(
    'select exists (select 1 from unnest($2) n(p)
                     where (select count(*) from %1$I.%2$I t where t.operator_id = n.p::uuid) > $1)',
    tg_table_schema, tg_table_name)
    into v_over using v_limit.max_rows, v_ops;
  if v_over then
    perform private.raise_limit(v_limit.what, v_limit.key, v_limit.max_rows);
  end if;
  return null;
end;
$$;

-- Rows per operator and day (per_day true): after each insert statement,
-- adds the statement's rows to the operator's counter for its local day.
-- The counter row's lock serialises parallel writes; a refused statement
-- rolls its addition back.
create function private.limit_rows_per_operator_day()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit private.operator_row_limit;
  r record;
  v_day date;
  v_rows integer;
begin
  if not private.is_app_write() then
    return null;
  end if;
  select * into v_limit from private.operator_row_limit l
   where l.table_name = tg_table_name and l.per_day;
  if not found then
    return null;
  end if;
  for r in
    select n.operator_id, count(*)::integer as c, (now() at time zone o.timezone)::date as day
      from new_rows n
      join public.operator o on o.id = n.operator_id
     group by n.operator_id, o.timezone
     order by n.operator_id
  loop
    insert into private.operator_daily_rows as d (operator_id, table_name, day, created)
    values (r.operator_id, tg_table_name, r.day, r.c)
    on conflict (operator_id, table_name, day) do update set created = d.created + excluded.created
    returning d.created into v_rows;
    if v_rows > v_limit.max_rows then
      perform private.raise_limit(v_limit.what, v_limit.key, v_limit.max_rows);
    end if;
    delete from private.operator_daily_rows d
     where d.operator_id = r.operator_id and d.table_name = tg_table_name and d.day < r.day - 1;
  end loop;
  return null;
end;
$$;

revoke execute on function private.limit_rows_per_operator() from public;
revoke execute on function private.limit_rows_per_operator_day() from public;

-- One trigger per event, as transition tables require.
do $$
declare
  l private.operator_row_limit;
begin
  for l in select * from private.operator_row_limit order by table_name loop
    if l.per_day then
      execute format(
        'create trigger %1$I after insert on public.%2$I
           referencing new table as new_rows for each statement
           execute function private.limit_rows_per_operator_day()',
        l.table_name || '_operator_day_limit_ins', l.table_name);
    else
      execute format(
        'create trigger %1$I after insert on public.%2$I
           referencing new table as new_rows for each statement
           execute function private.limit_rows_per_operator()',
        l.table_name || '_operator_limit_ins', l.table_name);
      execute format(
        'create trigger %1$I after update on public.%2$I
           referencing old table as old_rows new table as new_rows for each statement
           execute function private.limit_rows_per_operator()',
        l.table_name || '_operator_limit_upd', l.table_name);
    end if;
  end loop;
end;
$$;

-- Trips per planned shift: planned_shift_trip has no date of its own, so it
-- gets a per-parent limit like the lists in input_limits.sql.
create trigger planned_shift_trip_limit_ins after insert on public.planned_shift_trip
  referencing new table as new_rows for each statement
  execute function private.limit_rows_per_parent('planned_shift_id', '200', 'trips per planned shift', 'trips_per_planned_shift');
create trigger planned_shift_trip_limit_upd after update on public.planned_shift_trip
  referencing old table as old_rows new table as new_rows for each statement
  execute function private.limit_rows_per_parent('planned_shift_id', '200', 'trips per planned shift', 'trips_per_planned_shift');
