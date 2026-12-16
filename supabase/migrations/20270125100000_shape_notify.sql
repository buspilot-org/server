-- Shape edits notify the engine (server#264).
--
-- The engine keeps each pattern's shape in memory: it follows the buses
-- along it, and since server#263 drivers see it as the trip's line. A shape
-- changed in place (Office edits `shape.geom`) reached the engine only at
-- its periodic reload (CACHE_RELOAD_SECONDS, 5 min by default): `shape` was
-- not one of the notifying tables of 20261127100000_live_api.sql. Changes to
-- `trip_pattern.shape_id` and the pattern's stops already notified.
--
-- Statement level, as the other notifying tables: an import writing many
-- shapes in one statement sends one notification. The engine reloads its
-- timetables (debounced) and no part of the live directory (it holds no
-- shapes).

create trigger notify_live_change
  after insert or update or delete or truncate on public.shape
  for each statement execute function private.notify_live_change();
