-- Stable public links for stops and routes of public routes, joining a
-- public route without an invite code, and scan counts of printed sheets
-- (buspilot-org/server#65).
--
-- Design: internal/concept/public-web.md, "QR codes in public places: app or
-- browser". A printed QR code holds buspilot.org/r/<operator>/<route> or
-- buspilot.org/s/<operator>/<stop> and may hang in a lobby for years, so:
--
-- - every route and stop has a slug (generated once on insert, never from a
--   later rename), unique per operator and editable by editors;
-- - a slug that staff replace stays in a slug history and keeps resolving to
--   the same route or stop; another route or stop cannot take it while it is
--   there (editors may delete a history row to free it on purpose);
-- - a link resolves only while the route is active and public (a stop: while
--   an active public route serves it); private, inactive and deleted ones
--   all answer "not found", the same as a slug that never existed.

-- -----------------------------------------------------------------------------
-- Slug generation
-- -----------------------------------------------------------------------------

-- Postgres cannot turn kanji into romaji, so a generated slug comes from a
-- Latin-script name when there is one: the English name, else the romaji
-- name (`ja-Latn`), else any other name that has letters or digits a-z/0-9
-- after Unicode compatibility folding (full-width ＡＢＣ, accents). Names in
-- kana or kanji only give a short ID-based slug (`stop-3f9a1c`,
-- `route-8b02de`), which staff can replace with a readable one before
-- printing. Up to 50 characters, so a "-2" suffix still fits in 63.
create function private.slugify(p_text text)
returns text
language sql
immutable
set search_path = ''
as $$
  select nullif(
    trim(both '-' from left(
      trim(both '-' from regexp_replace(
        lower(regexp_replace(normalize(coalesce(p_text, ''), NFKD), '[̀-ͯ]', '', 'g')),
        '[^a-z0-9]+', '-', 'g'
      )),
      50
    )),
    ''
  )
$$;

comment on function private.slugify(text) is
  'URL slug from Latin-script text (lower case a-z, 0-9 and dashes, up to 50 characters), or null if nothing is left.';

-- The base slug for a name (i18n jsonb): English, romaji, any other key in
-- key order whose slug has at least three letters; else
-- <prefix>-<first 6 hex digits of the id>.
create function private.slug_base(p_name jsonb, p_prefix text, p_id uuid)
returns text
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    private.slugify(p_name ->> 'en'),
    private.slugify(p_name ->> 'ja-Latn'),
    (select private.slugify(e.value #>> '{}')
       from jsonb_each(case when jsonb_typeof(p_name) = 'object' then p_name else '{}'::jsonb end) as e(key, value)
      where jsonb_typeof(e.value) = 'string'
        -- A Japanese name with a stray "1番" or "（A）" must not become "1" or "a".
        and private.slugify(e.value #>> '{}') ~ '([a-z][^a-z]*){3}'
      order by e.key
      limit 1),
    p_prefix || '-' || left(replace(p_id::text, '-', ''), 6)
  )
$$;

-- -----------------------------------------------------------------------------
-- Slug history
-- -----------------------------------------------------------------------------

-- Slugs a route or stop had before; links with them keep working. Rows are
-- written by triggers only. Deleted with the route or stop (its links then
-- answer "not found").
create table public.route_slug_history (
  operator_id uuid not null,
  slug text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 63),
  route_id uuid not null,
  retired_at timestamptz not null default now(),
  primary key (operator_id, slug),
  foreign key (operator_id, route_id) references public.route (operator_id, id) on delete cascade
);

create index route_slug_history_route_id_idx on public.route_slug_history (route_id);

create table public.stop_slug_history (
  operator_id uuid not null,
  slug text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 63),
  stop_id uuid not null,
  retired_at timestamptz not null default now(),
  primary key (operator_id, slug),
  foreign key (operator_id, stop_id) references public.stop (operator_id, id) on delete cascade
);

create index stop_slug_history_stop_id_idx on public.stop_slug_history (stop_id);

-- operator.slug is changed by the service role only (onboarding), but it is
-- part of every printed link too. Kept when the operator is deleted
-- (operator_id null, resolving to nothing), so a new operator can never take
-- the slug and receive a defunct operator's printed codes.
create table public.operator_slug_history (
  slug text primary key check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 63),
  operator_id uuid references public.operator (id) on delete set null,
  retired_at timestamptz not null default now()
);

create index operator_slug_history_operator_id_idx on public.operator_slug_history (operator_id);

comment on table public.route_slug_history is
  'Earlier slugs of a route; old links keep resolving. Editors may delete a row to free the slug (old printed codes then stop working).';
comment on table public.stop_slug_history is
  'Earlier slugs of a stop; old links keep resolving. Editors may delete a row to free the slug (old printed codes then stop working).';
comment on table public.operator_slug_history is
  'Earlier slugs of an operator; old links keep resolving.';

-- 10 random characters from a-z and 2-9 without l, o (32 characters, 50
-- bits): printed sheet IDs, and slug suffixes (the first 4).
create function private.generate_sheet_id()
returns text
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_alphabet constant text := 'abcdefghijkmnpqrstuvwxyz23456789';  -- 32 characters
  v_bytes bytea := extensions.gen_random_bytes(10);
  v_id text := '';
begin
  for i in 0..9 loop
    v_id := v_id || substr(v_alphabet, get_byte(v_bytes, i) % 32 + 1, 1);
  end loop;
  return v_id;
end;
$$;

-- True if the slug is taken (current or in the history) by another route
-- (p_kind 'route') or stop ('stop') of the operator than p_self.
create function private.slug_taken(p_kind text, p_operator_id uuid, p_slug text, p_self uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case p_kind
    when 'route' then
      exists (select 1 from public.route r
               where r.operator_id = p_operator_id and r.slug = p_slug and r.id is distinct from p_self)
      or exists (select 1 from public.route_slug_history h
                  where h.operator_id = p_operator_id and h.slug = p_slug and h.route_id is distinct from p_self)
    when 'stop' then
      exists (select 1 from public.stop s
               where s.operator_id = p_operator_id and s.slug = p_slug and s.id is distinct from p_self)
      or exists (select 1 from public.stop_slug_history h
                  where h.operator_id = p_operator_id and h.slug = p_slug and h.stop_id is distinct from p_self)
  end
$$;

-- A free slug from the base: the base, else the base plus a random
-- 4-character suffix (base-k3f9). Not base-2: a public "sakura-school-2"
-- would hint that another, maybe private, route or stop of that name exists.
create function private.unique_slug(p_kind text, p_operator_id uuid, p_base text, p_self uuid)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_slug text := p_base;
begin
  while private.slug_taken(p_kind, p_operator_id, v_slug, p_self) loop
    v_slug := p_base || '-' || left(private.generate_sheet_id(), 4);
  end loop;
  return v_slug;
end;
$$;

-- Before insert or update of a route or stop: generate a missing slug,
-- refuse a slug that is in another row's history, take back an own old
-- slug, and keep the replaced slug in the history.
create function private.route_stop_slug()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text := tg_table_name;  -- 'route' or 'stop'
begin
  -- Serialise slug changes per operator and kind, so two inserts with the
  -- same name cannot both pick the same free slug.
  perform pg_advisory_xact_lock(hashtextextended('slug:' || v_kind || ':' || new.operator_id::text, 0));

  if tg_op = 'INSERT' and new.slug is null then
    new.slug := private.unique_slug(v_kind, new.operator_id,
      private.slug_base(new.name, v_kind, new.id), new.id);
    return new;
  end if;

  if tg_op = 'UPDATE' and new.slug is not distinct from old.slug and new.operator_id = old.operator_id then
    return new;
  end if;

  if new.slug is not null and private.slug_taken(v_kind, new.operator_id, new.slug, new.id) then
    raise exception 'slug "%" is used or was used by another % of this operator; printed codes may point to it', new.slug, v_kind
      using errcode = 'unique_violation',
            hint = 'Choose another slug, or delete it from the slug history first.';
  end if;

  if v_kind = 'route' then
    delete from public.route_slug_history h
     where h.operator_id = new.operator_id and h.slug = new.slug and h.route_id = new.id;
    if tg_op = 'UPDATE' and old.slug is not null and old.slug is distinct from new.slug and old.operator_id = new.operator_id then
      insert into public.route_slug_history (operator_id, slug, route_id)
      values (old.operator_id, old.slug, old.id)
      on conflict (operator_id, slug) do nothing;
    end if;
  else
    delete from public.stop_slug_history h
     where h.operator_id = new.operator_id and h.slug = new.slug and h.stop_id = new.id;
    if tg_op = 'UPDATE' and old.slug is not null and old.slug is distinct from new.slug and old.operator_id = new.operator_id then
      insert into public.stop_slug_history (operator_id, slug, stop_id)
      values (old.operator_id, old.slug, old.id)
      on conflict (operator_id, slug) do nothing;
    end if;
  end if;
  return new;
end;
$$;

create trigger route_slug
  before insert or update of slug, operator_id on public.route
  for each row execute function private.route_stop_slug();

create trigger stop_slug
  before insert or update of slug, operator_id on public.stop
  for each row execute function private.route_stop_slug();

create function private.operator_slug()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.slug = old.slug then
    return new;
  end if;
  if exists (select 1 from public.operator_slug_history h where h.slug = new.slug and h.operator_id is distinct from new.id) then
    raise exception 'operator slug "%" was used by another operator; printed codes may point to it', new.slug
      using errcode = 'unique_violation';
  end if;
  delete from public.operator_slug_history h where h.slug = new.slug and h.operator_id = new.id;
  if tg_op = 'UPDATE' then
    insert into public.operator_slug_history (slug, operator_id) values (old.slug, old.id)
    on conflict (slug) do nothing;
  end if;
  return new;
end;
$$;

create trigger operator_slug
  before insert or update of slug on public.operator
  for each row execute function private.operator_slug();

-- A deleted operator's slug stays reserved (a tombstone).
create function private.operator_slug_tombstone()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.operator_slug_history (slug, operator_id) values (old.slug, null)
  on conflict (slug) do nothing;
  return old;
end;
$$;

create trigger operator_slug_tombstone
  before delete on public.operator
  for each row execute function private.operator_slug_tombstone();

-- Every existing route and stop gets a slug; from now on a slug is required
-- (the insert trigger fills it in).
update public.route r
   set slug = private.unique_slug('route', r.operator_id, private.slug_base(r.name, 'route', r.id), r.id)
 where r.slug is null;
update public.stop s
   set slug = private.unique_slug('stop', s.operator_id, private.slug_base(s.name, 'stop', s.id), s.id)
 where s.slug is null;

-- Setting the slug while backfilling wrote no history (old slug was null).
alter table public.route alter column slug set not null;
alter table public.stop alter column slug set not null;

comment on column public.route.slug is
  'URL name of the route, unique per operator: buspilot.org/r/<operator.slug>/<route.slug> (public routes only). Generated on insert if not given; a replaced slug stays in route_slug_history and keeps resolving.';
comment on column public.stop.slug is
  'URL name of the stop, unique per operator: buspilot.org/s/<operator.slug>/<stop.slug> (stops of public routes only). Generated on insert if not given; a replaced slug stays in stop_slug_history and keeps resolving.';

alter table public.route_slug_history enable row level security;
alter table public.stop_slug_history enable row level security;
alter table public.operator_slug_history enable row level security;

revoke all on public.route_slug_history, public.stop_slug_history, public.operator_slug_history from anon, authenticated;
grant select, delete on public.route_slug_history, public.stop_slug_history to authenticated;
grant select on public.operator_slug_history to authenticated;

create policy "staff read route slug history" on public.route_slug_history
  for select to authenticated using (private.is_staff(operator_id));
create policy "editors free route slugs" on public.route_slug_history
  for delete to authenticated using (private.can_edit(operator_id));
create policy "staff read stop slug history" on public.stop_slug_history
  for select to authenticated using (private.is_staff(operator_id));
create policy "editors free stop slugs" on public.stop_slug_history
  for delete to authenticated using (private.can_edit(operator_id));
create policy "staff read operator slug history" on public.operator_slug_history
  for select to authenticated using (private.is_staff(operator_id));

-- -----------------------------------------------------------------------------
-- Resolving public links
-- -----------------------------------------------------------------------------

-- Public, whoever asks: an active route whose visibility (or the operator's
-- default) is `public`. Unlike private.route_access this does not depend on
-- the caller, so a member of a private route cannot resolve its link either.
create function private.route_is_public(p_route_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.route r
      join public.operator o on o.id = r.operator_id
     where r.id = p_route_id
       and r.active
       and coalesce(r.visibility, o.default_visibility) = 'public'
  )
$$;

-- Active public routes serving a stop (through a trip pattern), in route
-- order. Empty: the stop has no public page.
create function private.public_routes_of_stop(p_stop_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(x.id order by x.sort_order, x.id), '{}')
    from (
      select distinct r.id, r.sort_order
        from public.pattern_stop ps
        join public.trip_pattern p on p.id = ps.pattern_id
        join public.route r on r.id = p.route_id
       where ps.stop_id = p_stop_id
         and private.route_is_public(r.id)
    ) x
$$;

-- The operator for a current or earlier slug.
create function private.operator_by_slug(p_slug text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select o.id from public.operator o where o.slug = p_slug),
    (select h.operator_id from public.operator_slug_history h where h.slug = p_slug)
  )
$$;

-- Resolves a public link (the path of buspilot.org/r/… or /s/…):
--   p_kind 'route' or 'stop', the operator slug and the route or stop slug,
--   current or earlier ones.
-- Returns one row while the route is public (a stop: while an active public
-- route serves it), else no row, whether the link is unknown, private,
-- inactive or deleted. `operator_slug` and `slug` are the current ones;
-- `moved` is true if the link used an earlier slug (the page should
-- redirect to the current link). `route_ids`: for a route its own id, for a
-- stop the public routes serving it (the rider app adds these).
-- Anyone may call it (anon too).
create function public.resolve_public_link(p_kind text, p_operator_slug text, p_slug text)
returns table (kind text, id uuid, operator_id uuid, operator_slug text, slug text, moved boolean, route_ids uuid[])
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_operator_id uuid := private.operator_by_slug(p_operator_slug);
  v_id uuid;
  v_routes uuid[];
begin
  if v_operator_id is null then
    return;
  end if;

  if p_kind = 'route' then
    select coalesce(
      (select r.id from public.route r where r.operator_id = v_operator_id and r.slug = p_slug),
      (select h.route_id from public.route_slug_history h where h.operator_id = v_operator_id and h.slug = p_slug)
    ) into v_id;
    if v_id is null or not private.route_is_public(v_id) then
      return;
    end if;
    return query
      select 'route'::text, r.id, o.id, o.slug, r.slug, (o.slug <> p_operator_slug or r.slug <> p_slug), array[r.id]
        from public.route r join public.operator o on o.id = r.operator_id
       where r.id = v_id;
  elsif p_kind = 'stop' then
    select coalesce(
      (select s.id from public.stop s where s.operator_id = v_operator_id and s.slug = p_slug),
      (select h.stop_id from public.stop_slug_history h where h.operator_id = v_operator_id and h.slug = p_slug)
    ) into v_id;
    if v_id is null then
      return;
    end if;
    v_routes := private.public_routes_of_stop(v_id);
    if cardinality(v_routes) = 0 then
      return;
    end if;
    return query
      select 'stop'::text, s.id, o.id, o.slug, s.slug, (o.slug <> p_operator_slug or s.slug <> p_slug), v_routes
        from public.stop s join public.operator o on o.id = s.operator_id
       where s.id = v_id;
  end if;
end;
$$;

comment on function public.resolve_public_link(text, text, text) is
  'Resolves buspilot.org/r/<operator>/<route> or /s/<operator>/<stop> (current or earlier slugs) to the current link, only for public routes and their stops.';

revoke execute on function public.resolve_public_link(text, text, text) from public;
grant execute on function public.resolve_public_link(text, text, text) to anon, authenticated;

-- -----------------------------------------------------------------------------
-- Joining a public route without a code (rider app)
-- -----------------------------------------------------------------------------

-- A public route a device added from a link or QR code. It gives exactly
-- what a visitor of the public page has (public routes are readable by
-- anyone anyway); it is not a membership, so the device does not become a
-- member of the operator (no general posts, no other routes). It only makes
-- the route show up in my_routes(). Rows go when the route stops being
-- public, or with the route or device.
create table public.public_route_member (
  device_id uuid not null references public.device (id) on delete cascade,
  operator_id uuid not null,
  route_id uuid not null,
  joined_at timestamptz not null default now(),
  primary key (device_id, route_id),
  foreign key (operator_id, route_id) references public.route (operator_id, id) on delete cascade
);

create index public_route_member_route_id_idx on public.public_route_member (route_id);
create index public_route_member_operator_id_idx on public.public_route_member (operator_id);

comment on table public.public_route_member is
  'Public routes a rider device added without a code (from a link or QR code). Public access only; not a membership.';

alter table public.public_route_member enable row level security;
revoke all on public.public_route_member from anon, authenticated;
grant select, delete on public.public_route_member to authenticated;

create policy "own public routes" on public.public_route_member
  for select to authenticated using (device_id = (select auth.uid()));
create policy "leave public routes" on public.public_route_member
  for delete to authenticated using (device_id = (select auth.uid()));

-- Adds a public route to the calling device. Returns status:
--   joined          added
--   already_joined  it was added before
--   not_found       unknown, private, inactive or deleted route (not told apart)
--   limit_reached   the device has 50 public routes already
--   rate_limited    30 of the device's routes were added within the last
--                   hour (leaving and joining again is not counted
--                   separately; it only rewrites the device's own rows)
-- Abuse: the route is readable by anyone already, so joining grants
-- nothing new; the limits only bound how many rows one anonymous device
-- can write (a new anonymous sign-in needs the sign-in CAPTCHA).
-- Creates the device row if the app has not done so yet.
create function public.join_public_route(p_route_id uuid)
returns table (status text, route_id uuid, operator_id uuid)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_operator_id uuid;
begin
  if v_uid is null then
    raise exception 'sign in (anonymously) first' using errcode = 'insufficient_privilege';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('join_public_route:' || v_uid::text, 0));

  -- Lock the route against a concurrent change of visibility: that update
  -- waits for this join, and its trigger then removes the new row.
  perform 1 from public.route r where r.id = p_route_id for share;
  if p_route_id is null or not private.route_is_public(p_route_id) then
    return query select 'not_found'::text, null::uuid, null::uuid;
    return;
  end if;
  select r.operator_id into v_operator_id from public.route r where r.id = p_route_id;

  if exists (select 1 from public.public_route_member m where m.device_id = v_uid and m.route_id = p_route_id) then
    return query select 'already_joined'::text, p_route_id, v_operator_id;
    return;
  end if;
  if (select count(*) from public.public_route_member m where m.device_id = v_uid) >= 50 then
    return query select 'limit_reached'::text, null::uuid, null::uuid;
    return;
  end if;
  if (select count(*) from public.public_route_member m
       where m.device_id = v_uid and m.joined_at > now() - interval '1 hour') >= 30 then
    return query select 'rate_limited'::text, null::uuid, null::uuid;
    return;
  end if;

  insert into public.device (id) values (v_uid)
  on conflict (id) do update set last_seen_at = now();

  insert into public.public_route_member (device_id, operator_id, route_id)
  values (v_uid, v_operator_id, p_route_id);

  return query select 'joined'::text, p_route_id, v_operator_id;
end;
$$;

comment on function public.join_public_route(uuid) is
  'Adds a public route to the calling rider device without a code (public access only). Status: joined, already_joined, not_found, limit_reached, rate_limited.';

revoke execute on function public.join_public_route(uuid) from public, anon;
grant execute on function public.join_public_route(uuid) to authenticated;

-- A route that is no longer public leaves every device's list. Row-level
-- and only on a real change, so saving a route form does not scan the table.
create function private.drop_non_public_route_members()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'route' then
    delete from public.public_route_member m
     where m.route_id = new.id and not private.route_is_public(new.id);
  else
    delete from public.public_route_member m
     where m.operator_id = new.id and not private.route_is_public(m.route_id);
  end if;
  return null;
end;
$$;

create trigger drop_non_public_route_members
  after update of active, visibility on public.route
  for each row
  when (old.active is distinct from new.active or old.visibility is distinct from new.visibility)
  execute function private.drop_non_public_route_members();

create trigger drop_non_public_route_members
  after update of default_visibility on public.operator
  for each row
  when (old.default_visibility is distinct from new.default_visibility)
  execute function private.drop_non_public_route_members();

-- my_routes(): also the public routes the device added. Still security
-- invoker, so RLS decides what is returned.
create or replace function public.my_routes()
returns setof public.route
language sql
stable
security invoker
set search_path = ''
as $$
  select r.*
    from public.route r
   where exists (
           select 1
             from public.membership m
            where m.operator_id = r.operator_id
              and m.device_id = (select auth.uid())
              and m.revoked_at is null
         )
      or exists (
           select 1
             from public.public_route_member pm
            where pm.device_id = (select auth.uid())
              and pm.route_id = r.id
         )
      or exists (
           select 1
             from public.subscription s
             join public.trip_pattern p on p.id = s.pattern_id
            where s.device_id = (select auth.uid())
              and p.route_id = r.id
         )
      or exists (
           select 1
             from public.subscription s
             join public.trip_instance ti on ti.id = s.trip_instance_id
            where s.device_id = (select auth.uid())
              and ti.route_id = r.id
         )
   order by r.operator_id, r.sort_order, r.id
$$;

comment on function public.my_routes() is
  'Visible routes of the operators the device is a member of, public routes it added, plus routes it follows. Embeddable (returns route rows).';

-- -----------------------------------------------------------------------------
-- Printed sheets and their scan counts
-- -----------------------------------------------------------------------------


-- A printed sheet (card, poster) Office made for a public route or stop.
-- Its QR code links to …?src=<id>; scans are counted per sheet and day.
create table public.print_sheet (
  id text primary key default private.generate_sheet_id() check (id ~ '^[a-z0-9]{6,32}$'),
  operator_id uuid not null references public.operator (id) on delete cascade,
  route_id uuid,
  stop_id uuid,
  label text check (length(label) <= 200),
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  check (num_nonnulls(route_id, stop_id) = 1),
  foreign key (operator_id, route_id) references public.route (operator_id, id) on delete cascade,
  foreign key (operator_id, stop_id) references public.stop (operator_id, id) on delete cascade
);

create index print_sheet_operator_id_idx on public.print_sheet (operator_id);
create index print_sheet_route_id_idx on public.print_sheet (route_id) where route_id is not null;
create index print_sheet_stop_id_idx on public.print_sheet (stop_id) where stop_id is not null;

comment on table public.print_sheet is
  'A printed QR sheet for a public route or stop; its link carries ?src=<id> so scans can be counted per sheet.';

-- Scans per sheet and local day (operator time zone). Aggregates only:
-- nothing about who scanned. Written by the engine (POST /v1/public/scans).
create table public.print_sheet_scan (
  sheet_id text not null references public.print_sheet (id) on delete cascade,
  operator_id uuid not null references public.operator (id) on delete cascade,
  day date not null,
  scans integer not null default 0 check (scans >= 0),
  primary key (sheet_id, day)
);

create index print_sheet_scan_operator_day_idx on public.print_sheet_scan (operator_id, day);

comment on table public.print_sheet_scan is
  'Scans of a printed sheet per local day. Counts only, nothing per visitor. Written by the engine.';

alter table public.print_sheet enable row level security;
alter table public.print_sheet_scan enable row level security;

-- Editors create sheets (the id is generated) and relabel or delete them.
revoke all on public.print_sheet, public.print_sheet_scan from anon, authenticated;
grant select, delete on public.print_sheet to authenticated;
grant insert (operator_id, route_id, stop_id, label) on public.print_sheet to authenticated;
grant update (label) on public.print_sheet to authenticated;
grant select on public.print_sheet_scan to authenticated;

create policy "staff read print sheets" on public.print_sheet
  for select to authenticated using (private.is_staff(operator_id));
create policy "editors manage print sheets" on public.print_sheet
  for all to authenticated
  using (private.can_edit(operator_id))
  with check (private.can_edit(operator_id));
create policy "staff read sheet scans" on public.print_sheet_scan
  for select to authenticated using (private.is_staff(operator_id));

-- -----------------------------------------------------------------------------
-- Change notifications for the engine (20261127100000_live_api.sql)
-- -----------------------------------------------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array['route_slug_history', 'stop_slug_history', 'operator_slug_history', 'print_sheet'] loop
    execute format(
      'create trigger notify_live_change after insert or update or delete or truncate on public.%I '
      'for each statement execute function private.notify_live_change()',
      t
    );
  end loop;
end;
$$;

revoke execute on all functions in schema private from public;
-- The default of print_sheet.id runs with the inserting editor's rights.
grant execute on function private.generate_sheet_id() to authenticated;
