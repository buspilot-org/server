-- Change notifications only for statements that changed rows (server#248).
--
-- The notify triggers of the engine (buspilot_live, 20261127100000_live_api.sql,
-- and buspilot_shift, 20261130100000_shifts.sql) were statement triggers
-- without a condition: a statement fired them even when it inserted, updated
-- or deleted no row, and the engine reloaded a part of its directory (or its
-- shifts) for nothing. Seen in the resource audit after server#239:
--
-- - private.sync_public_codes_of_feed (20270111100000_ref_publish.sql) runs
--   its updates of public_code once per built feed file, almost always with
--   no row to change: ~55 schedule reloads after a schema version bump.
-- - Any other statement that finds nothing to do: an `on conflict do
--   nothing` of rows that exist, an update or delete whose `where` matches
--   no row (the engine's automatic shift end of a shift ended meanwhile).
--
-- The hourly trip instance creation writes trip_instance, whose triggers
-- read their transition tables since server#241 and send nothing for no
-- rows, and stop_event, which does not notify; the engine's database test
-- (engine/test/db/notify-changed-rows.test.ts) now checks that a run that
-- creates nothing notifies nothing.
--
-- Now every such trigger is three triggers, one per event, each with a
-- transition table (`changed_rows`: the new rows of an insert or update, the
-- old rows of a delete), and private.notify_changed_rows() notifies only if
-- it has a row. Postgres allows a transition table only on a trigger for a
-- single event and without a column list, hence three triggers. Truncate
-- (no transition table) keeps notifying as before.
--
-- staff_role notified updates only of operator_id, user_id and role (a
-- column list, 20261203100000_staff.sql): its update trigger is now a row
-- trigger with the same condition, which also skips rows whose values did
-- not change. Role updates are rare and touch one row.
--
-- trip_instance and trip_instance_stop already work this way
-- (20270120100000_live_trip_instance_ids.sql, server#241): unchanged.
--
-- Cost: a statement with a transition table keeps its changed rows for the
-- trigger (in memory up to work_mem, then on disk). The notifying tables are
-- written by Office edits and small jobs; imported timetables are no longer
-- written row by row to Postgres (server#175).

create function private.notify_changed_rows()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- tg_argv[0]: the channel (buspilot_live or buspilot_shift); the payload is
  -- the table, as before on buspilot_live (buspilot_shift had an empty one,
  -- which the engine ignores).
  if exists (select from changed_rows) then
    perform pg_notify(tg_argv[0], tg_table_name);
  end if;
  return null;
end;
$$;

comment on function private.notify_changed_rows() is
  'Statement trigger with the transition table changed_rows: notifies channel tg_argv[0] with the table name if the statement changed a row (server#248).';

-- Replaces the trigger `p_old` of public.p_table (a statement trigger for
-- insert, update, delete and truncate) by one trigger per event.
create function private.split_notify_trigger(p_table text, p_old text, p_channel text, p_with_update boolean default true)
returns void
language plpgsql
set search_path = ''
as $$
begin
  execute format('drop trigger %I on public.%I', p_old, p_table);
  execute format(
    'create trigger %I after insert on public.%I referencing new table as changed_rows '
    'for each statement execute function private.notify_changed_rows(%L)',
    p_old || '_insert', p_table, p_channel);
  if p_with_update then
    execute format(
      'create trigger %I after update on public.%I referencing new table as changed_rows '
      'for each statement execute function private.notify_changed_rows(%L)',
      p_old || '_update', p_table, p_channel);
  end if;
  execute format(
    'create trigger %I after delete on public.%I referencing old table as changed_rows '
    'for each statement execute function private.notify_changed_rows(%L)',
    p_old || '_delete', p_table, p_channel);
  execute format(
    'create trigger %I after truncate on public.%I '
    'for each statement execute function private.%I()',
    p_old || '_truncate', p_table,
    case p_channel when 'buspilot_live' then 'notify_live_change' else 'notify_shift_change' end);
end;
$$;

-- Every table that notified buspilot_live with a statement trigger.
do $$
declare
  t text;
begin
  foreach t in array array[
    -- 20261127100000_live_api.sql
    'operator', 'route', 'stop', 'trip_pattern', 'pattern_stop', 'trip',
    'audience_route', 'membership', 'driver_vehicle', 'trip_instance_audience',
    -- 20261209100000_public_links.sql
    'route_slug_history', 'stop_slug_history', 'operator_slug_history', 'print_sheet',
    -- 20261210100000_public_codes.sql
    'public_code',
    -- 20270121100000_catalog_versions.sql
    'catalog_version',
    -- 20270125100000_shape_notify.sql
    'shape'
  ] loop
    perform private.split_notify_trigger(t, 'notify_live_change', 'buspilot_live');
  end loop;
end;
$$;

-- staff_role: inserts and deletes as above; updates of who has which role
-- only (not names or seen_at, 20261203100000_staff.sql).
select private.split_notify_trigger('staff_role', 'notify_live_change', 'buspilot_live', false);

create trigger notify_live_change_update
  after update on public.staff_role
  for each row
  when (
    old.operator_id is distinct from new.operator_id
    or old.user_id is distinct from new.user_id
    or old.role is distinct from new.role
  )
  execute function private.notify_live_change();

-- shift (buspilot_shift): the engine's automatic shift end and the crew
-- apps' updates find no open shift often enough.
select private.split_notify_trigger('shift', 'notify_shift_change', 'buspilot_shift');

drop function private.split_notify_trigger(text, text, text, boolean);

revoke execute on function private.notify_changed_rows() from public, anon, authenticated;
