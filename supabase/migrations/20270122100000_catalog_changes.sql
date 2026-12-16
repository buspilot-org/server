-- Delta reads of an operator's catalog (server#253, step 3; design server#251).
--
-- Since 20270121100000_catalog_versions.sql every counted write raises a
-- counter of the Office operator (timetable, places, posts). An app that
-- sees a counter move had to reload the whole part. Now the same statement
-- triggers also log which rows changed, so the app asks
--
--   select catalog_changes(operator, part, since)
--
-- and fetches only those rows (by id, through the normal RLS reads).
--
-- The log (`catalog_change`): one row per changed row and statement, with
-- the part's counter after that statement's raise (`version`). Rows:
--
-- - `table_name`, `row_id`: the row's table and id; for `pattern_stop`
--   (no id of its own) the pattern's id, meaning "the stops of this pattern
--   changed": fetch them all again; for `national_holiday` (global) one row
--   per operator raised, with `row_id` null: fetch the holidays and service
--   days again;
-- - `deleted`: the statement deleted the row (never for `pattern_stop`, as
--   a pattern can lose some of its stops and keep others).
--
-- Within one statement each row is logged once. Nothing is logged where
-- nothing is counted (see the versions migration: imported operators,
-- updates of ignored columns, drafts, statements without rows).
--
-- Reading: `public.catalog_changes(p_operator, p_part, p_since)` (signed-in
-- users only). It answers for an Office operator the caller may see
-- (`private.can_see_operator`, as the engine's catalog versions) and
-- returns null for every other operator, unknown, imported or hidden alike.
-- Otherwise
--
--   {"version": 42, "reset": false, "holidays": false,
--    "changed": {"trip": ["<id>", …], "pattern_stop": ["<pattern id>"]},
--    "deleted": {"trip": ["<id>"]}}
--
-- with the latest state per row since `p_since` (a row changed and then
-- deleted is only in `deleted`), or {"version": 42, "reset": true} when the
-- log cannot tell: `p_since` null, negative or ahead of the counter, a
-- version in between not in the log (older than the retention, before this
-- migration, or a counter raised by hand), more than 20,000 log rows or
-- more than 2,000 distinct rows since then. The app then reloads the part
-- and stores `version`.
--
-- Visibility: the ids are not filtered by what the caller may read. A
-- changed id the app then fetches and does not get is gone for this viewer
-- (deleted, made a draft, hidden from them): the app drops it. Filtering
-- them out here would leave the app holding rows it can no longer see, so
-- the ids of rows the viewer cannot read (an invite-only route, a post for
-- another audience) are listed too. They are random uuids, never content;
-- a viewer learns that such a row changed and whether it was deleted,
-- slightly more than the counters tell (threat-model.md,
-- P-LIVE-MIRRORS-RLS).
--
-- Retention: 7 days (hourly job). An app away longer reloads the parts that
-- moved. Pruning by time may leave a gap in the versions kept (a long
-- transaction's older `changed_at`); any gap answers `reset`, never a
-- partial list.
--
-- Cost: the triggers write one log row per changed row (about 130 bytes
-- with its index entry) in the same statement that raises the counter, so
-- an Office timetable save of 4,000 pattern stops on 8 patterns adds 8 rows,
-- one of 4,000 trips 4,000 rows (measured locally: about 5 ms more for
-- that statement, which takes 120-150 ms in all). A migration that updates
-- a whole counted table logs every row of every Office operator; for large
-- backfills disable the catalog_version_* triggers for that statement and
-- raise the counters by hand with private.bump_catalog_version (which logs
-- nothing: apps holding an older version get `reset` and reload that part).
--
-- Claimed operators: writes of an imported operator log nothing (and raise
-- nothing). When an operator becomes an Office operator (source changes to
-- 'office'), all three counters are first raised without a log row, so a
-- version from before (0, or one from an earlier Office spell) hits a gap
-- and gets `reset`. Version 0 is otherwise a normal version ("never
-- changed"): an operator created in Office has its whole history logged.

create table public.catalog_change (
  operator_id uuid not null,
  version bigint not null,
  changed_at timestamptz not null default now(),
  row_id uuid,
  part text not null check (part in ('timetable', 'places', 'posts')),
  table_name text not null,
  deleted boolean not null default false
);

-- No foreign key to the operator: a check per logged row is not needed;
-- an operator's rows are deleted with it (trigger below) and otherwise age
-- out.
create index catalog_change_version_idx on public.catalog_change (operator_id, part, version);

comment on table public.catalog_change is
  'Which rows of an Office operator''s catalog changed, per part and version, written by the catalog_version triggers; kept 7 days. Clients read it only through catalog_changes() (server#253).';
comment on column public.catalog_change.version is
  'The part''s counter (catalog_version) after the statement that changed the row.';
comment on column public.catalog_change.row_id is
  'The changed row''s id; for pattern_stop the pattern''s id (all its stops); null for national_holiday.';
comment on column public.catalog_change.deleted is
  'The statement deleted the row (never set for pattern_stop).';

alter table public.catalog_change enable row level security;
revoke all on public.catalog_change from anon, authenticated;

-- -----------------------------------------------------------------------------
-- Writing: raise the counters and log the rows in one statement
-- -----------------------------------------------------------------------------

-- Raises `p_part` of each Office operator among `p_operators` by 1 (as
-- private.bump_catalog_version) and logs the rows given in parallel arrays
-- (`p_rows[i]` of `p_operators[i]`, already distinct per statement) with
-- the new counter. Other operators are skipped (imported, or deleted by
-- the statement's cascade). Without an Office operator nothing is written,
-- so imports do not notify the engine either (an insert of no rows would
-- still fire the counters' statement trigger).
create function private.log_catalog_changes(
  p_part text, p_table text, p_operators uuid[], p_rows uuid[], p_deleted boolean
)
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
  with bumped as (
    -- In operator order, so two statements lock the counter rows in the same order.
    insert into public.catalog_version as cv (operator_id, timetable, places, posts)
    select x.id, (p_part = 'timetable')::int, (p_part = 'places')::int, (p_part = 'posts')::int
      from unnest(v_office) with ordinality x(id, n)
     order by x.n
    on conflict (operator_id) do update
      set timetable = cv.timetable + (p_part = 'timetable')::int,
          places = cv.places + (p_part = 'places')::int,
          posts = cv.posts + (p_part = 'posts')::int,
          updated_at = now()
    returning cv.operator_id,
              case p_part when 'timetable' then cv.timetable when 'places' then cv.places else cv.posts end as version
  )
  insert into public.catalog_change (operator_id, version, row_id, part, table_name, deleted)
  select c.operator_id, b.version, c.row_id, p_part, p_table, p_deleted
    from unnest(p_operators, p_rows) c(operator_id, row_id)
    join bumped b on b.operator_id = c.operator_id;
end;
$$;

comment on function private.log_catalog_changes(text, text, uuid[], uuid[], boolean) is
  'Raises a catalog_version counter of each Office operator given and logs the changed rows with the new counter in catalog_change, in one statement (server#253).';

-- The statement trigger of the versions migration, now with the rows.
-- Arguments as before: the counter, then the columns an update may change
-- without counting.
create or replace function private.catalog_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_part constant text := tg_argv[0];
  v_ignore constant text[] := coalesce(tg_argv[1:], '{}');
  v_key constant text := case when tg_table_name = 'operator' then 'id' else 'operator_id' end;
  v_row constant text := case when tg_table_name = 'pattern_stop' then 'pattern_id' else 'id' end;
  v_posts constant boolean := tg_table_name = 'post';
  v_ops uuid[];
  v_rows uuid[];
  v_claimed uuid[];
begin
  -- PL/pgSQL plans each query when it first runs, per table, so a branch
  -- may name columns only its tables have.
  if tg_table_name = 'operator' and tg_op = 'INSERT' then
    select array_agg(n.id), array_agg(n.id) into v_ops, v_rows from new_rows n;
  elsif tg_table_name = 'operator' and tg_op = 'DELETE' then
    -- Its counters are deleted with it (foreign key); its log here.
    delete from public.catalog_change c using old_rows o where c.operator_id = o.id;
    return null;
  elsif tg_table_name = 'pattern_stop' and tg_op = 'INSERT' then
    select array_agg(d.operator_id), array_agg(d.pattern_id) into v_ops, v_rows
      from (select distinct n.operator_id, n.pattern_id from new_rows n) d;
  elsif tg_table_name = 'pattern_stop' and tg_op = 'DELETE' then
    select array_agg(d.operator_id), array_agg(d.pattern_id) into v_ops, v_rows
      from (select distinct o.operator_id, o.pattern_id from old_rows o) d;
  elsif v_posts and tg_op = 'INSERT' then
    select array_agg(n.operator_id), array_agg(n.id) into v_ops, v_rows from new_rows n where n.published_at is not null;
  elsif v_posts and tg_op = 'DELETE' then
    select array_agg(o.operator_id), array_agg(o.id) into v_ops, v_rows from old_rows o where o.published_at is not null;
  elsif tg_op = 'INSERT' then
    select array_agg(n.operator_id), array_agg(n.id) into v_ops, v_rows from new_rows n;
  elsif tg_op = 'DELETE' then
    select array_agg(o.operator_id), array_agg(o.id) into v_ops, v_rows from old_rows o;
  else
    if tg_table_name = 'operator' then
      -- Claimed for Office: raise every part once without a log row, so
      -- versions from before (whose writes were not logged) answer reset.
      select array_agg(n.id) into v_claimed
        from new_rows n join old_rows o on o.id = n.id
       where n.source = 'office' and o.source is distinct from 'office';
      if v_claimed is not null then
        perform private.bump_catalog_version(v_claimed, p) from unnest(array['timetable', 'places', 'posts']) p;
      end if;
    end if;
    -- Rows that differ in a counted column: the new ones not among the old
    -- ones, and the other way round (both name their operator and row).
    select array_agg(d.op), array_agg(d.id) into v_ops, v_rows
      from (
        select distinct (x.j ->> v_key)::uuid as op, (x.j ->> v_row)::uuid as id
          from (
            (select to_jsonb(n) - v_ignore as j from new_rows n
             except all
             select to_jsonb(o) - v_ignore from old_rows o)
            union all
            (select to_jsonb(o) - v_ignore from old_rows o
             except all
             select to_jsonb(n) - v_ignore from new_rows n)
          ) x
         where not v_posts or x.j ->> 'published_at' is not null
      ) d;
  end if;
  if v_ops is not null then
    perform private.log_catalog_changes(
      v_part, tg_table_name, v_ops, v_rows, tg_op = 'DELETE' and tg_table_name <> 'pattern_stop');
  end if;
  return null;
end;
$$;

comment on function private.catalog_changed() is
  'Statement trigger: raises catalog_version (argument 1: timetable, places or posts) of each Office operator whose rows the statement changed and logs the rows in catalog_change; later arguments: columns whose updates do not count (server#253).';

-- National holidays: one row per operator raised, without a row id.
create or replace function private.national_holidays_changed()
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
    perform private.log_catalog_changes(
      'timetable', 'national_holiday', v_ops, array_fill(null::uuid, array[cardinality(v_ops)]), false);
  end if;
  return null;
end;
$$;

comment on function private.national_holidays_changed() is
  'Statement trigger on national_holiday: raises catalog_version.timetable of every Office operator with a calendar that skips national holidays and logs one catalog_change row (national_holiday, no row id) for each (server#253).';

-- -----------------------------------------------------------------------------
-- Reading
-- -----------------------------------------------------------------------------

-- Stable: every query in it sees the same snapshot, so the counter and the
-- log agree.
create function public.catalog_changes(p_operator uuid, p_part text, p_since bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  c_max_rows constant integer := 20000;
  c_max_ids constant integer := 2000;
  v_version bigint;
  v_rows integer;
  v_versions bigint;
  v_ids integer;
  v_result jsonb;
begin
  if p_part is null or p_part not in ('timetable', 'places', 'posts') then
    raise exception 'unknown catalog part: %', p_part using errcode = '22023';
  end if;
  if p_operator is null
     or not exists (select 1 from public.operator o where o.id = p_operator and o.source = 'office')
     or not private.can_see_operator(p_operator) then
    return null;
  end if;

  select case p_part when 'timetable' then cv.timetable when 'places' then cv.places else cv.posts end
    into v_version
    from public.catalog_version cv where cv.operator_id = p_operator;
  v_version := coalesce(v_version, 0);

  if p_since is null or p_since < 0 or p_since > v_version then
    return jsonb_build_object('version', v_version, 'reset', true);
  end if;
  if p_since = v_version then
    return jsonb_build_object('version', v_version, 'reset', false, 'holidays', false,
                              'changed', '{}'::jsonb, 'deleted', '{}'::jsonb);
  end if;

  -- Complete only if every version after p_since is in the log.
  select count(*)::integer, count(distinct x.version) into v_rows, v_versions
    from (select c.version from public.catalog_change c
           where c.operator_id = p_operator and c.part = p_part
             and c.version > p_since and c.version <= v_version
           limit c_max_rows + 1) x;
  if v_rows > c_max_rows or v_versions <> v_version - p_since then
    return jsonb_build_object('version', v_version, 'reset', true);
  end if;

  -- The latest entry per row.
  with latest as (
    select distinct on (c.table_name, c.row_id) c.table_name, c.row_id, c.deleted
      from public.catalog_change c
     where c.operator_id = p_operator and c.part = p_part
       and c.version > p_since and c.version <= v_version
     order by c.table_name, c.row_id, c.version desc
  )
  select count(*)::integer,
         jsonb_build_object(
           'version', v_version,
           'reset', false,
           'holidays', coalesce(bool_or(l.table_name = 'national_holiday'), false),
           'changed', coalesce((select jsonb_object_agg(g.table_name, g.ids)
                                  from (select l2.table_name, jsonb_agg(l2.row_id order by l2.row_id) as ids
                                          from latest l2
                                         where not l2.deleted and l2.row_id is not null
                                         group by l2.table_name) g), '{}'::jsonb),
           'deleted', coalesce((select jsonb_object_agg(g.table_name, g.ids)
                                  from (select l2.table_name, jsonb_agg(l2.row_id order by l2.row_id) as ids
                                          from latest l2
                                         where l2.deleted
                                         group by l2.table_name) g), '{}'::jsonb))
    into v_ids, v_result
    from latest l;
  if v_ids > c_max_ids then
    return jsonb_build_object('version', v_version, 'reset', true);
  end if;
  return v_result;
end;
$$;

comment on function public.catalog_changes(uuid, text, bigint) is
  'Delta read of an Office operator''s catalog part (timetable, places, posts) since a version: {version, reset, holidays, changed: {table: [ids]}, deleted: {table: [ids]}}, or {version, reset: true} when the log cannot tell; null for an operator the caller may not see, an unknown or an imported one (server#253).';

revoke execute on function public.catalog_changes(uuid, text, bigint) from public, anon;
grant execute on function public.catalog_changes(uuid, text, bigint) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Retention: 7 days, hourly
-- -----------------------------------------------------------------------------

create function private.purge_catalog_changes()
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.catalog_change where changed_at < now() - interval '7 days';
$$;

comment on function private.purge_catalog_changes() is
  'Deletes catalog_change rows older than 7 days (hourly, pg_cron; server#253).';

revoke execute on function private.log_catalog_changes(text, text, uuid[], uuid[], boolean) from public, anon, authenticated;
revoke execute on function private.purge_catalog_changes() from public, anon, authenticated;

select cron.schedule('buspilot-purge-catalog-changes', '37 * * * *', 'select private.purge_catalog_changes()');
