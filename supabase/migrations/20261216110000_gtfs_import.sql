-- GTFS import, part 2: imported operators and the fields the mapping needs
-- (server#46). Design: internal/concept/gtfs.md §2 and gtfs-design.md.
--
-- - operator.source: 'office' (made and edited in Office, as until now) or
--   'import' (one read-only operator per imported feed, written only by the
--   gtfs service). An imported operator has no staff, so nobody can edit its
--   schedule through the Data API (RLS checks staff roles); a trigger keeps it
--   that way until a claim (gtfs.md, "When the real operator becomes a
--   customer") turns it into an office operator on purpose.
-- - route.route_type: GTFS route_type. Buspilot's own routes are buses (3);
--   imported feeds also have trams (0) and ferries (4).
-- - stop.platform_code: GTFS platform_code (のりば), shown with the stop.
-- - trip_pattern.import_key: patterns have no GTFS id. The import derives
--   them from trips with the same route, direction, shape, stops and times,
--   and keys them by a hash of exactly that, so an unchanged pattern keeps
--   its row (and its id) across timetable refreshes.

alter table public.operator
  add column source text not null default 'office' check (source in ('office', 'import'));

comment on column public.operator.source is
  'office: made and edited in Office. import: read-only, one per imported GTFS feed (gtfs_source.operator_id), written by the gtfs service only.';

create function private.staff_role_reject_import()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.operator o where o.id = new.operator_id and o.source = 'import') then
    raise exception 'an imported operator has no staff' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke execute on function private.staff_role_reject_import() from public;

create trigger staff_role_reject_import
  before insert or update of operator_id on public.staff_role
  for each row execute function private.staff_role_reject_import();

alter table public.route
  add column route_type smallint not null default 3 check (route_type between 0 and 1702);

comment on column public.route.route_type is
  'GTFS route_type: 3 bus (all of Buspilot''s own routes), 0 tram, 4 ferry, … (imported feeds).';

alter table public.stop
  add column platform_code text check (length(platform_code) <= 50);

comment on column public.stop.platform_code is 'GTFS platform_code: the pole or bay at a stop (のりば), from imported feeds.';

-- Not sensitive; readable like the other public stop columns.
grant select (platform_code) on public.stop to anon, authenticated;

alter table public.trip_pattern
  add column import_key text check (import_key ~ '^[0-9a-f]{32}$'),
  add constraint trip_pattern_operator_import_key_key unique (operator_id, import_key);

comment on column public.trip_pattern.import_key is
  'Imported patterns only: hash of route, direction, shape, stops and times (gtfs/src/model.ts), so an unchanged pattern keeps its row across refreshes.';
