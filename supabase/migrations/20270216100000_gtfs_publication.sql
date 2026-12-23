-- GTFS publishing, part 1 (server#44): what an operator publishes and how.
--
-- 1. public.gtfs_publication: the operator's switch (off by default), licence
--    and the details GTFS-JP asks for. One row per operator, made when Office
--    first saves the settings. Its feed code is part of the public address
--    and never changes.
-- 2. route.fare_kind / fare_yen: one fare per route (free, flat or varies).
--    GTFS-JP 4.0 requires fare_attributes.txt.
-- 3. private.gtfs_export_scope(): the one place that decides what is
--    published. The export, the realtime feeds (server#45) and Office's
--    preview use it; nobody writes the filter a second time.
-- 4. private.gtfs_export_days(): the days each exported calendar runs, by the
--    scheduler's own rule (private.calendar_runs_on), so the published
--    timetable and the live system never disagree.
--
-- Nothing is published yet: no service reads the switch until part 2.

-- The check digit of a 法人番号 (National Tax Agency): 9 - (sum of P_n × Q_n
-- mod 9), P_n the n-th digit from the right without the check digit, Q_n 1
-- for odd and 2 for even n.
create function private.is_corporate_number(p_value text)
returns boolean
language sql
immutable
strict
set search_path = ''
as $$
  select case when p_value ~ '^[0-9]{13}$' then
    substr(p_value, 1, 1)::integer = 9 - (
      select sum(substr(p_value, 14 - n, 1)::integer * case when n % 2 = 1 then 1 else 2 end)::integer % 9
        from generate_series(1, 12) n
    )
  else false end
$$;

-- The check constraint runs as the staff member who saves.
revoke execute on function private.is_corporate_number(text) from public;
grant execute on function private.is_corporate_number(text) to authenticated, service_role;

create table public.gtfs_publication (
  operator_id uuid primary key references public.operator (id) on delete cascade,
  enabled boolean not null default false,
  -- Part of the public address; never changes, so a consumer's link never breaks.
  -- Set by the database (gtfs_publication_feed_code), like the printed codes.
  feed_code text not null unique
    check (feed_code ~ '^[0-9a-hjkmnp-tv-z]{7}$'),
  -- SPDX identifiers.
  licence text not null default 'CC-BY-4.0' check (licence in ('CC-BY-4.0', 'CC0-1.0')),
  -- 法人番号, recommended by GTFS-JP as agency_id; without it the operator's id is used.
  corporate_number text check (private.is_corporate_number(corporate_number)),
  -- Required by GTFS (agency_url); percent-encoded, so ASCII only.
  website text check (website ~ '^https?://[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+(:[0-9]+)?([/?#][A-Za-z0-9/?#@!$&''()*+,;=:%._~-]*)?$' and char_length(website) <= 500),
  -- With the area code and hyphens (GTFS-JP 4.0 §4.13).
  phone text check (phone ~ '^0[0-9]{1,4}-[0-9]{1,4}-[0-9]{3,4}$'),
  -- Published in the feed: an address for questions about the data.
  contact_email text check (contact_email ~ '^[A-Za-z0-9!#$%&''*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&''*+/=?^_`{|}~-]+)*@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$' and char_length(contact_email) <= 254),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.gtfs_publication is
  'What an operator publishes as GTFS-JP (server#44). Staff read it; owners insert or update it (no upsert: operator_id cannot be updated), except feed_code.';

-- Staff may not run the code generator, so the row gets its code here.
create function private.gtfs_publication_feed_code()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.feed_code := private.generate_public_code();
  return new;
end;
$$;
revoke execute on function private.gtfs_publication_feed_code() from public;

create trigger gtfs_publication_feed_code before insert on public.gtfs_publication
  for each row execute function private.gtfs_publication_feed_code();
create trigger set_updated_at before update on public.gtfs_publication
  for each row execute function private.set_updated_at();
create trigger z_support_change after insert or update or delete on public.gtfs_publication
  for each row execute function private.log_support_change('operator_id');

alter table public.gtfs_publication enable row level security;
revoke all on public.gtfs_publication from anon, authenticated;
grant select on public.gtfs_publication to authenticated;
grant insert (operator_id, enabled, licence, corporate_number, website, phone, contact_email)
  on public.gtfs_publication to authenticated;
grant update (enabled, licence, corporate_number, website, phone, contact_email)
  on public.gtfs_publication to authenticated;

create policy "staff read the publication" on public.gtfs_publication
  for select to authenticated using (private.is_staff(operator_id));
create policy "owners add the publication" on public.gtfs_publication
  for insert to authenticated with check (private.is_owner(operator_id));
create policy "owners change the publication" on public.gtfs_publication
  for update to authenticated using (private.is_owner(operator_id)) with check (private.is_owner(operator_id));

-- One fare per route. Null: not entered yet, which blocks publishing.
alter table public.route
  add column fare_kind text,
  add column fare_yen integer,
  add constraint route_fare_kind_check check (fare_kind in ('free', 'flat', 'varies')),
  add constraint route_fare_yen_check check (fare_yen between 1 and 100000),
  add constraint route_fare_yen_with_flat check ((fare_kind is not distinct from 'flat') = (fare_yen is not null));

comment on column public.route.fare_kind is
  'free, flat (fare_yen for any distance) or varies (no price is published); null: not entered.';

-- Publishing is on: the operator's switch and its plan.
create function private.gtfs_publishing_on(p_operator_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.gtfs_publication g where g.operator_id = p_operator_id and g.enabled)
     and private.entitlement_allows(p_operator_id, 'gtfs_publishing')
$$;

-- The published trips, with everything they pull in. A route is public by the
-- same rule as the printed codes (private.route_is_public). Imported
-- operators are left out: their data is already published by its owner.
create function private.gtfs_export_scope(p_operator_id uuid)
returns table (trip_id uuid, pattern_id uuid, route_id uuid, calendar_id uuid, shape_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  select t.id, p.id, p.route_id, t.service_calendar_id, p.shape_id
    from public.operator o
    join public.trip_pattern p on p.operator_id = o.id and p.archived_at is null
    join public.trip t on t.operator_id = o.id and t.pattern_id = p.id
   where o.id = p_operator_id
     and o.source = 'office'
     and private.route_is_public(p.route_id)
$$;

-- Every day from p_from to p_to on which an exported calendar runs, or would
-- run by its weekdays alone. `runs` is the scheduler's answer; `regular` is
-- what calendar.txt says, so the days where they differ are calendar_dates.txt.
create function private.gtfs_export_days(p_operator_id uuid, p_from date, p_to date)
returns table (calendar_id uuid, day date, regular boolean, runs boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select x.id, x.day, x.regular, x.runs
    from (
      select c.id, d::date as day,
             d::date between c.start_date and c.end_date
               and (c.weekdays & (1 << (extract(isodow from d)::integer - 1))) <> 0 as regular,
             private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, d::date) as runs
        from public.service_calendar c
        cross join generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') d
       where c.operator_id = p_operator_id
         and c.id in (select s.calendar_id from private.gtfs_export_scope(p_operator_id) s)
    ) x
   where x.regular or x.runs
$$;

-- Only the gtfs service (a role that bypasses RLS) runs these.
revoke execute on function private.gtfs_publishing_on(uuid) from public, anon, authenticated;
revoke execute on function private.gtfs_export_scope(uuid) from public, anon, authenticated;
revoke execute on function private.gtfs_export_days(uuid, date, date) from public, anon, authenticated;
