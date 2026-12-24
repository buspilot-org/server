-- Notify triggers fire only for statements that changed rows
-- (20270128120000_notify_changed_rows.sql, server#248). Notifications are
-- only delivered on commit, so the payloads are checked by the engine's
-- database test (engine/test/db/notify-changed-rows.test.ts); here: the
-- triggers, and that they run.
--
-- Fixture
--   Demo operator and its routes from seed.sql.
begin;
create extension if not exists pgtap with schema extensions;
select plan(13);

-- The notify triggers of every table, by trigger function.
create temporary table notify_trigger on commit drop as
select c.relname as tbl, t.tgname as name, p.proname as fn,
       (t.tgtype & 1) = 1 as row_level,
       (t.tgtype & 4) <> 0 as on_insert, (t.tgtype & 16) <> 0 as on_update,
       (t.tgtype & 8) <> 0 as on_delete, (t.tgtype & 32) <> 0 as on_truncate,
       t.tgnewtable as new_table, t.tgoldtable as old_table
  from pg_trigger t
  join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  join pg_proc p on p.oid = t.tgfoid
 where not t.tgisinternal
   and p.proname in ('notify_live_change', 'notify_shift_change', 'notify_changed_rows');

select is_empty(
  $$ select tbl, name from notify_trigger
      where fn in ('notify_live_change', 'notify_shift_change') and not row_level
        and (on_insert or on_update or on_delete) $$,
  'no statement trigger notifies inserts, updates or deletes without looking at the rows'
);

select set_eq(
  $$ select distinct tbl from notify_trigger where fn = 'notify_changed_rows' $$,
  array[
    'operator', 'route', 'stop', 'trip_pattern', 'pattern_stop', 'trip',
    'audience_route', 'membership', 'driver_vehicle', 'trip_instance_audience',
    'route_slug_history', 'stop_slug_history', 'operator_slug_history', 'print_sheet',
    'public_code', 'catalog_version', 'shape', 'staff_role', 'shift',
    'readable_link', 'readable_link_name'
  ],
  'every notifying table checks the changed rows'
);

select is_empty(
  $$ select tbl, name from notify_trigger
      where fn = 'notify_changed_rows'
        and (row_level
             or (on_insert::int + on_update::int + on_delete::int + on_truncate::int) <> 1
             or on_truncate
             or (on_delete and old_table is distinct from 'changed_rows')
             or ((on_insert or on_update) and new_table is distinct from 'changed_rows')) $$,
  'one event per trigger, each with the transition table changed_rows'
);

select set_eq(
  $$ select tbl from notify_trigger where fn = 'notify_changed_rows' and on_insert $$,
  $$ select distinct tbl from notify_trigger where fn = 'notify_changed_rows' $$,
  'inserts notify'
);
select set_eq(
  $$ select tbl from notify_trigger where fn = 'notify_changed_rows' and on_delete $$,
  $$ select distinct tbl from notify_trigger where fn = 'notify_changed_rows' $$,
  'deletes notify'
);
select set_eq(
  $$ select tbl from notify_trigger where on_truncate $$,
  $$ select distinct tbl from notify_trigger where fn = 'notify_changed_rows'
     union select 'trip_instance' union select 'trip_instance_stop' $$,
  'truncates still notify'
);
select set_eq(
  $$ select tbl from notify_trigger where fn = 'notify_changed_rows' and on_update $$,
  $$ select distinct tbl from notify_trigger where fn = 'notify_changed_rows' and tbl <> 'staff_role' $$,
  'updates notify from the changed rows, except staff_role'
);

-- staff_role: a row trigger on who has which role, not on names or seen_at.
select ok(
  (select row_level and on_update and fn = 'notify_live_change' from notify_trigger
    where tbl = 'staff_role' and name = 'notify_live_change_update'),
  'staff_role updates notify per row'
);
select ok(
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_live_change_update' and tgrelid = 'public.staff_role'::regclass))
    ~ 'old\.role IS DISTINCT FROM new\.role' and
  pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_live_change_update' and tgrelid = 'public.staff_role'::regclass))
    !~ 'seen_at',
  'only role changes of staff_role notify'
);

select is(
  (select name from notify_trigger where tbl = 'shift' and on_update),
  'notify_shift_change_update',
  'shift updates notify buspilot_shift from the changed rows'
);

-- The triggers run, with and without rows.
select lives_ok($$
  update public.route set name = name where false;
  update public.route set name = name where operator_id = 'd0000000-0000-4000-8000-000000000001';
  delete from public.route_slug_history where false
$$, 'route updates run, with and without rows');
select lives_ok($$
  update public.staff_role set seen_at = seen_at;
  update public.staff_role set role = role where false
$$, 'staff_role updates run');
select lives_ok($$
  update public.shift set ended_at = ended_at where false
$$, 'shift updates run');

select * from finish();
rollback;
