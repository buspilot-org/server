-- A new timetable may now replace the one of a route that already runs
-- (server#523). What it needs was built before: patterns with dates
-- (server#485), pairs, follows and shifts that move along (server#487).
--
-- Merge this only once the rider app that knows the dates of patterns and the
-- notice "moved" (1.4.0) is in the store: older versions show the old and the
-- new timetable side by side, and tell a rider whose follow moved that its
-- alerts have stopped, although they go on.
--
-- The switch stays a function: a later migration can turn it off again, and
-- then only routes without a running timetable can get a new one. A changeover
-- that was applied before goes on.

create or replace function private.timetable_changeover_ready()
returns boolean
language sql
immutable
set search_path = ''
as $$ select true $$;
comment on function private.timetable_changeover_ready() is
  'Whether a draft may replace the timetable of a route that already runs (server#523).';
