-- GTFS publishing, part 2 (server#44): build when the timetable changes.
--
-- 1. public.gtfs_feed: the result of the last build and what is stored for
--    each feed code. Written by the gtfs service only; staff read the result.
-- 2. Channel buspilot_gtfs: a notification with the operator's id when
--    something in its published timetable may have changed. Only for operators
--    with publishing on, so everyone else's edits wake nobody. An empty
--    payload means every operator (national holidays).
--
-- A missed notification is no harm: the service builds every feed when it
-- starts and once a day.

create table public.gtfs_feed (
  -- By feed code, and without the operator once it is deleted: the service
  -- still has to remove the stored file, then deletes the row.
  feed_code text primary key,
  operator_id uuid unique references public.operator (id) on delete set null,
  -- The last build. ok: its file is the stored one; blocked: the timetable
  -- has errors to fix; error: our checks could not run, tried again by itself.
  status text not null default 'pending' check (status in ('pending', 'ok', 'blocked', 'error')),
  checked_at timestamptz not null default now(),
  -- Our own checks (gtfs/src/export/build.ts, Problem) and the validators' findings.
  problems jsonb not null default '[]' check (jsonb_typeof(problems) = 'array'),
  findings jsonb not null default '[]' check (jsonb_typeof(findings) = 'array'),
  -- The stored file: the last good build, null if there is none. The key is
  -- set before the upload, so a stored file always has a row.
  storage_key text,
  version text,
  published_at timestamptz,
  licence text,
  starts_on date,
  ends_on date,
  size_bytes integer,
  sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
  content_hash text check (content_hash ~ '^[0-9a-f]{64}$'),
  route_ids uuid[] not null default '{}'
);

comment on table public.gtfs_feed is
  'The last build of each operator''s GTFS-JP file and the file that is stored (server#44). Written by the gtfs service; staff read all but the storage details.';

alter table public.gtfs_feed enable row level security;
revoke all on public.gtfs_feed from anon, authenticated;
grant select (feed_code, operator_id, status, checked_at, problems, findings, version, published_at, licence, starts_on, ends_on, size_bytes)
  on public.gtfs_feed to authenticated;

create policy "staff read the feed" on public.gtfs_feed
  for select to authenticated using (private.is_staff(operator_id));

-- Statement trigger with the transition table changed_rows, on tables with an
-- operator_id. Definer: the writer may not be allowed to read the settings.
create function private.notify_gtfs_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_gtfs', c.operator_id::text)
    from (select distinct r.operator_id from changed_rows r) c
    join public.gtfs_publication g on g.operator_id = c.operator_id and g.enabled;
  return null;
end;
$$;

-- The settings themselves: also when publishing is switched off or the
-- operator is deleted, so that the file goes away.
create function private.notify_gtfs_publication()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_gtfs', coalesce(new.operator_id, old.operator_id)::text);
  return null;
end;
$$;

create function private.notify_gtfs_operator()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select from public.gtfs_publication g where g.operator_id = new.id and g.enabled) then
    perform pg_notify('buspilot_gtfs', new.id::text);
  end if;
  return null;
end;
$$;

create function private.notify_gtfs_all()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_gtfs', '');
  return null;
end;
$$;

revoke execute on function private.notify_gtfs_change() from public;
revoke execute on function private.notify_gtfs_publication() from public;
revoke execute on function private.notify_gtfs_operator() from public;
revoke execute on function private.notify_gtfs_all() from public;

do $$
declare
  t text;
begin
  foreach t in array array['route', 'stop', 'shape', 'trip_pattern', 'pattern_stop', 'trip', 'service_calendar',
                           'calendar_exception', 'operator_entitlement_override'] loop
    execute format('create trigger notify_gtfs_insert after insert on public.%I referencing new table as changed_rows '
                   'for each statement execute function private.notify_gtfs_change()', t);
    execute format('create trigger notify_gtfs_update after update on public.%I referencing new table as changed_rows '
                   'for each statement execute function private.notify_gtfs_change()', t);
    execute format('create trigger notify_gtfs_delete after delete on public.%I referencing old table as changed_rows '
                   'for each statement execute function private.notify_gtfs_change()', t);
  end loop;
end;
$$;

create trigger notify_gtfs after insert or update or delete on public.gtfs_publication
  for each row execute function private.notify_gtfs_publication();
create trigger notify_gtfs after update of name, timezone, default_visibility, plan on public.operator
  for each row
  when ((old.name, old.timezone, old.default_visibility, old.plan) is distinct from (new.name, new.timezone, new.default_visibility, new.plan))
  execute function private.notify_gtfs_operator();
create trigger notify_gtfs after insert or update or delete on public.national_holiday
  for each statement execute function private.notify_gtfs_all();
