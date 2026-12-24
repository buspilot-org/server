-- "Listed in search" (server#113): an operator's public routes can be found
-- in the rider app's search.
--
-- `public` means "anyone with the link" (internal concept
-- privacy-and-access.md). Being found by people who don't know the operator
-- is more, so it is a choice of its own, off by default.
--
-- 1. operator.listed_in_search: the operator's switch, changed by owners.
--    Always true for imported operators, which publish open timetables; a
--    feed is left out with gtfs/sources.json. It stays on when such an
--    operator is claimed: its riders found it before.
-- 2. route.hide_from_search: leaves one route out.
-- 3. private.search_scope(): the one place that decides what is listed. The
--    engine builds the listed area files from it (docs/area-files.md).
--
-- The engine hears of every change through catalog_version: both columns and
-- the visibility count as `places`, timetables and holidays as `timetable`.

alter table public.operator add column listed_in_search boolean not null default false;
comment on column public.operator.listed_in_search is
  'The operator''s public routes are found in the rider app''s search (server#113). Always true for imported operators.';
grant update (listed_in_search) on public.operator to authenticated;

update public.operator set listed_in_search = true where source = 'import';

create function private.list_imported_operator()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.listed_in_search := true;
  return new;
end;
$$;
revoke execute on function private.list_imported_operator() from public;

create trigger list_imported_operator before insert or update of source, listed_in_search on public.operator
  for each row when (new.source = 'import')
  execute function private.list_imported_operator();

alter table public.operator
  add constraint operator_import_listed check (source <> 'import' or listed_in_search);

alter table public.route add column hide_from_search boolean not null default false;
comment on column public.route.hide_from_search is
  'Leaves this route out of the rider app''s search although its operator is listed (server#113). Without effect on a route that is not public.';

-- Narrows the published scope, so "public" is defined once
-- (private.route_is_public): active public routes of Office operators,
-- patterns in use, and their trips.
create function private.search_scope(p_operator_id uuid)
returns table (trip_id uuid, pattern_id uuid, route_id uuid, calendar_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  select s.trip_id, s.pattern_id, s.route_id, s.calendar_id
    from private.gtfs_export_scope(p_operator_id) s
    join public.route r on r.id = s.route_id
    join public.operator o on o.id = r.operator_id
   where o.listed_in_search
     and not r.hide_from_search
$$;
comment on function private.search_scope(uuid) is
  'The trips of an Office operator that the rider app''s search shows (server#113). Whatever is not in here must not be in any area file.';

-- Only the engine (a role that bypasses RLS) runs it.
revoke execute on function private.search_scope(uuid) from public, anon, authenticated;
