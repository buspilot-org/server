-- Readable public links (server#71): an operator may switch on addresses
-- with a name it chooses, buspilot.org/s/hotel-sakura/lobby for a stop and
-- /r/hotel-sakura/airport for a route.
--
-- Off by default. The short code (20261210100000_public_codes.sql) stays the
-- normal address and the one on printed sheets; a readable address only
-- forwards to it. The last part is the stop's or route's slug, current or
-- earlier (20261209100000_public_links.sql); editors change it.
--
-- 1. readable_link: the operator's switch and its name now.
--    readable_link_name: every name an operator took. Links with an earlier
--    name keep working, and a name never goes to another operator, also not
--    after a rename or when the operator is deleted (operator_id null).
-- 2. private.readable_link_word: names we keep for ourselves, and names of
--    well-known companies and places, which wait until the team approves.
-- 3. set_readable_links(): the only way in, for owners. It gives one answer,
--    'unavailable', for a name that is taken, was taken or is kept back. A
--    new name needs a public route, so an operator that only has private
--    ones is not in the list of names and can't be found by asking.
-- 4. The engine resolves the links (GET /v1/public/links/…), where the
--    limit against guessing is. resolve_public_link() goes: it answered for
--    every operator by its internal slug, whether the operator wanted
--    readable links or not.

drop function public.resolve_public_link(text, text, text);
drop function private.operator_by_slug(text);

comment on column public.route.slug is
  'Last part of the route''s readable link (server#71), unique per operator: buspilot.org/r/<name>/<slug>, only while the operator has readable links on. Generated on insert if not given; a replaced slug stays in route_slug_history and keeps resolving.';
comment on column public.stop.slug is
  'Last part of the stop''s readable link (server#71), unique per operator: buspilot.org/s/<name>/<slug>, only while the operator has readable links on. Generated on insert if not given; a replaced slug stays in stop_slug_history and keeps resolving.';

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------

create table public.readable_link_name (
  name text primary key check (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and name ~ '[a-z]' and length(name) between 3 and 40),
  -- Null once the operator is deleted: the name stays taken.
  operator_id uuid references public.operator (id) on delete set null,
  state text not null default 'approved' check (state in ('approved', 'waiting', 'refused')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz
);
create index readable_link_name_operator_id_idx on public.readable_link_name (operator_id);
-- hotel-sakura and hotelsakura are the same name to a reader.
create index readable_link_name_plain_idx on public.readable_link_name (replace(name, '-', ''));
-- hote1-sakura and hotel-sakura look the same: the second one waits.
create index readable_link_name_look_idx on public.readable_link_name (translate(name, '01i345-', 'olleas'));

comment on table public.readable_link_name is
  'Names operators took for readable links (server#71), current and earlier. Never given to another operator. Only approved ones work. Written by set_readable_links() and the team.';

create table public.readable_link (
  operator_id uuid primary key references public.operator (id) on delete cascade,
  enabled boolean not null default false,
  name text references public.readable_link_name (name),
  updated_at timestamptz not null default now(),
  check (not enabled or name is not null)
);
create index readable_link_name_idx on public.readable_link (name);

comment on table public.readable_link is
  'Readable links of an operator (server#71): the switch and the name now. No row: never switched on. Written by set_readable_links().';

alter table public.readable_link enable row level security;
alter table public.readable_link_name enable row level security;
revoke all on public.readable_link, public.readable_link_name from anon, authenticated;
grant select on public.readable_link, public.readable_link_name to authenticated;

create policy "editors read readable links" on public.readable_link
  for select to authenticated using (private.can_edit(operator_id));
create policy "editors read readable link names" on public.readable_link_name
  for select to authenticated using (private.can_edit(operator_id));

-- As in 20270128120000_notify_changed_rows.sql: only statements that changed rows.
create trigger notify_live_change_insert after insert on public.readable_link referencing new table as changed_rows
  for each statement execute function private.notify_changed_rows('buspilot_live');
create trigger notify_live_change_update after update on public.readable_link referencing new table as changed_rows
  for each statement execute function private.notify_changed_rows('buspilot_live');
create trigger notify_live_change_delete after delete on public.readable_link referencing old table as changed_rows
  for each statement execute function private.notify_changed_rows('buspilot_live');
create trigger notify_live_change_truncate after truncate on public.readable_link
  for each statement execute function private.notify_live_change();
create trigger notify_live_change_insert after insert on public.readable_link_name referencing new table as changed_rows
  for each statement execute function private.notify_changed_rows('buspilot_live');
create trigger notify_live_change_update after update on public.readable_link_name referencing new table as changed_rows
  for each statement execute function private.notify_changed_rows('buspilot_live');
create trigger notify_live_change_delete after delete on public.readable_link_name referencing old table as changed_rows
  for each statement execute function private.notify_changed_rows('buspilot_live');
create trigger notify_live_change_truncate after truncate on public.readable_link_name
  for each statement execute function private.notify_live_change();

create trigger z_support_change
  after insert or update or delete on public.readable_link
  for each row execute function private.log_support_change('operator_id');
create trigger z_support_change
  after insert or update or delete on public.readable_link_name
  for each row execute function private.log_support_change('name');

-- -----------------------------------------------------------------------------
-- Names that are kept back
-- -----------------------------------------------------------------------------

-- own:   refused when the name contains it (our own name);
-- word:  refused when it is the whole name;
-- brand: waits when the name contains it as a word, or anywhere if it has at
--        least six letters (hotel-nishitetsu, nishitetsuhotel), a shorter
--        one also with words such as bus or hotel (keiobus);
-- place: waits when the name is only the place, also with a word such as
--        city or bus (kobe, kobe-city, kobeshi), not hotel-kobe.
create table private.readable_link_word (
  word text primary key check (word ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  rule text not null check (rule in ('own', 'word', 'brand', 'place'))
);
alter table private.readable_link_word enable row level security;
revoke all on private.readable_link_word from public, anon, authenticated;
comment on table private.readable_link_word is
  'Names kept back for readable links (server#71): own and word are refused, brand and place wait for the team. The team may add rows.';

insert into private.readable_link_word (word, rule)
select unnest(array['buspilot', 'cyclepilot']), 'own'
union all
select unnest(array[
  'about', 'account', 'admin', 'administrator', 'api', 'app', 'apps', 'billing', 'blog', 'bus', 'contact', 'crew', 'demo', 'dev',
  'docs', 'download', 'driver', 'email', 'engine', 'example', 'feedback', 'help', 'home', 'hosted', 'info', 'invite', 'join',
  'legal', 'link', 'live', 'login', 'logout', 'mail', 'map', 'maps', 'news', 'null', 'office', 'official', 'operator', 'pay',
  'payment', 'press', 'pricing', 'privacy', 'public', 'rider', 'root', 'route', 'routes', 'search', 'security', 'settings',
  'shop', 'sign-in', 'sign-up', 'signin', 'signup', 'staff', 'status', 'stop', 'stops', 'store', 'support', 'system', 'team',
  'terms', 'test', 'undefined', 'updates', 'user', 'webmaster', 'www']), 'word'
union all
select unnest(array[
  -- Bus and rail companies
  'jr', 'jr-bus', 'hato-bus', 'willer', 'toei', 'tokyo-metro', 'osaka-metro', 'tokyu', 'keio', 'odakyu', 'seibu', 'tobu', 'keisei',
  'keikyu', 'sotetsu', 'meitetsu', 'kintetsu', 'nankai', 'hankyu', 'hanshin', 'keihan', 'sanyo', 'nishitetsu', 'shinki', 'shinki-bus',
  'kokusai-kogyo', 'kanachu', 'kanto-bus', 'chuo-bus', 'jotetsu', 'iyotetsu', 'hiroden', 'ryobi', 'okaden', 'nagaden', 'alpico',
  'fujikyu', 'enoden', 'izuhakone', 'shizutetsu', 'entetsu', 'mitsubishi', 'mitsui', 'sumitomo', 'nohi-bus', 'miyako-kotsu',
  'dohoku', 'dohnan', 'kotoden', 'kyushu-sanko', 'sanco', 'sanko-bus', 'ryukyu-bus',
  -- Travel, hotels, airlines, taxi, technology
  'ana', 'jal', 'jtb', 'his', 'rakuten', 'jalan', 'booking', 'expedia', 'airbnb', 'agoda', 'uber', 'didi', 'mk-taxi', 'nihon-kotsu',
  'hilton', 'hyatt', 'marriott', 'sheraton', 'westin', 'ritz-carlton', 'intercontinental', 'prince-hotel', 'prince-hotels', 'okura',
  'new-otani', 'apa', 'apa-hotel', 'toyoko-inn', 'toyokoinn', 'route-inn', 'super-hotel', 'dormy-inn', 'hoshino', 'hoshinoya',
  'disney', 'universal-studios', 'usj', 'google', 'apple', 'amazon', 'microsoft', 'facebook', 'instagram', 'line', 'yahoo',
  'paypay', 'softbank', 'docomo', 'kddi', 'navitime', 'jorudan', 'toyota', 'nissan', 'honda', 'hino', 'isuzu', 'aeon',
  'seven-eleven', 'familymart', 'lawson', 'geolonia',
  -- Public bodies
  'gov', 'mlit', 'kokudokotsusho', 'police', 'keisatsu', 'japan-post', 'yubin']), 'brand'
union all
select unnest(array[
  'japan', 'nihon', 'nippon',
  'hokkaido', 'aomori', 'iwate', 'miyagi', 'akita', 'yamagata', 'fukushima', 'ibaraki', 'tochigi', 'gunma', 'saitama', 'chiba',
  'tokyo', 'kanagawa', 'niigata', 'toyama', 'ishikawa', 'fukui', 'yamanashi', 'nagano', 'gifu', 'shizuoka', 'aichi', 'mie',
  'shiga', 'kyoto', 'osaka', 'hyogo', 'nara', 'wakayama', 'tottori', 'shimane', 'okayama', 'hiroshima', 'yamaguchi', 'tokushima',
  'kagawa', 'ehime', 'kochi', 'fukuoka', 'saga', 'nagasaki', 'kumamoto', 'oita', 'miyazaki', 'kagoshima', 'okinawa',
  'sapporo', 'sendai', 'yokohama', 'kawasaki', 'sagamihara', 'hamamatsu', 'nagoya', 'sakai', 'kobe', 'kitakyushu', 'naha',
  'kanazawa', 'matsuyama', 'takamatsu', 'himeji', 'utsunomiya', 'maebashi', 'mito', 'morioka', 'kofu', 'otsu', 'matsue']), 'place';

-- 'ok', 'review' or 'refuse' for a well-formed name. A name that is on the
-- list only once its digits are read as letters (busp1lot, supp0rt) waits.
create function private.check_readable_link_name(p_name text)
returns text
language sql
stable
set search_path = ''
as $$
  with n as (select v.name, replace(v.name, '-', '') as plain, v.name <> p_name as digits_read
               from (values (p_name), (translate(p_name, '01345', 'oleas')), (translate(p_name, '01345', 'oieas'))) v(name)),
       hit as (
         select w.rule, n.digits_read
           from private.readable_link_word w, n,
                lateral (select replace(w.word, '-', '') as plain) p,
                (select '(bus|basu|kotsu|koutsu|taxi|hotel|hotels|railway|rail|train|line|lines|east|west|group|travel|tours|kanko|tourism|transport|station|airport|official|app|japan|jp)*' as words) g
          where case w.rule
                  when 'own' then strpos(n.plain, p.plain) > 0
                  when 'word' then n.plain = p.plain
                  when 'brand' then ('-' || n.name || '-') like ('%-' || w.word || '-%')
                                 or (length(p.plain) >= 6 and strpos(n.plain, p.plain) > 0)
                                 -- keiobus, anahotel, jreast; not anago-hotel
                                 or n.plain ~ ('^' || g.words || p.plain || g.words || '$')
                  when 'place' then n.plain ~ ('^' || p.plain
                                 || '(city|shi|ken|fu|to|ku|pref|prefecture|town|cho|machi|mura|village|bus|basu|kotsu|koutsu|kanko|tourism|transport|station|airport|official|jp|japan)*$')
                end
       )
  select case when exists (select 1 from hit where rule in ('own', 'word') and not digits_read) then 'refuse'
              when exists (select 1 from hit) then 'review'
              else 'ok' end
$$;

-- -----------------------------------------------------------------------------
-- Owners switch it on and choose the name
-- -----------------------------------------------------------------------------

-- Names an owner asked for, to bound guessing. Rows go after a day.
create table private.readable_link_try (
  operator_id uuid not null references public.operator (id) on delete cascade,
  tried_at timestamptz not null default now()
);
create index readable_link_try_idx on private.readable_link_try (operator_id, tried_at);
alter table private.readable_link_try enable row level security;
revoke all on private.readable_link_try from public, anon, authenticated;
comment on table private.readable_link_try is
  'When an operator asked for a new readable link name (server#71): at most 20 in 24 hours. Not which name.';

-- Returns
--   off          switched off (the name is kept)
--   on           switched on, the name works
--   waiting      switched on, the name waits for the team; links with an
--                earlier name work meanwhile
--   invalid      not 3 to 40 letters a-z, digits and single hyphens with at
--                least one letter
--   no_public_route  a new name needs an active public route
--   unavailable  taken, taken before, too close to one, or kept back
--   too_many     20 new names asked for in 24 hours, 3 taken in 30 days or
--                10 in all
-- The last four change nothing.
create function public.set_readable_links(p_operator_id uuid, p_enabled boolean, p_name text default null)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name text := lower(btrim(p_name));
  v_row public.readable_link_name;
  v_check text;
begin
  if p_enabled is null or not coalesce(private.is_owner(p_operator_id), false) then
    raise exception 'only an owner may change readable links' using errcode = 'insufficient_privilege';
  end if;
  -- One at a time: two operators asking for one name, or for two that read
  -- the same.
  perform pg_advisory_xact_lock(hashtextextended('readable_link_name', 0));

  if not p_enabled then
    update public.readable_link l set enabled = false, updated_at = now()
     where l.operator_id = p_operator_id and l.enabled;
    return 'off';
  end if;

  if v_name is null then
    select l.name into v_name from public.readable_link l where l.operator_id = p_operator_id;
  end if;
  if v_name is null or v_name !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or v_name !~ '[a-z]' or length(v_name) not between 3 and 40 then
    return 'invalid';
  end if;

  select n.* into v_row from public.readable_link_name n where n.name = v_name and n.operator_id = p_operator_id;
  if v_row.name is null then
    if not exists (select 1 from public.route r where r.operator_id = p_operator_id and r.active and private.route_is_public(r.id)) then
      return 'no_public_route';
    end if;
    delete from private.readable_link_try t where t.tried_at < now() - interval '1 day';
    if (select count(*) from private.readable_link_try t where t.operator_id = p_operator_id) >= 20
       or (select count(*) from public.readable_link_name n
            where n.operator_id = p_operator_id and n.state <> 'waiting') >= 10
       or (select count(*) from public.readable_link_name n
            where n.operator_id = p_operator_id and n.state <> 'waiting' and n.created_at > now() - interval '30 days') >= 3 then
      return 'too_many';
    end if;
    insert into private.readable_link_try (operator_id) values (p_operator_id);

    v_check := private.check_readable_link_name(v_name);
    if v_check = 'refuse'
       or exists (select 1 from public.readable_link_name n
                   where replace(n.name, '-', '') = replace(v_name, '-', '')
                     and (n.operator_id is distinct from p_operator_id or n.state = 'refused')) then
      return 'unavailable';
    end if;
    if exists (select 1 from public.readable_link_name n
                where translate(n.name, '01i345-', 'olleas') = translate(v_name, '01i345-', 'olleas')
                  and (n.operator_id is distinct from p_operator_id or n.state = 'refused')) then
      v_check := 'review';
    end if;
    insert into public.readable_link_name (name, operator_id, state)
    values (v_name, p_operator_id, case v_check when 'review' then 'waiting' else 'approved' end)
    returning * into v_row;
  elsif v_row.state = 'refused' then
    return 'unavailable';
  end if;

  insert into public.readable_link as l (operator_id, enabled, name) values (p_operator_id, true, v_name)
  on conflict (operator_id) do update set enabled = true, name = excluded.name, updated_at = now()
    where not l.enabled or l.name is distinct from excluded.name;
  -- A name that never worked is on no sign: give it back.
  delete from public.readable_link_name n
   where n.operator_id = p_operator_id and n.state = 'waiting' and n.name <> v_name;
  return case v_row.state when 'approved' then 'on' else 'waiting' end;
end;
$$;

comment on function public.set_readable_links(uuid, boolean, text) is
  'Owners: switches readable links on (with a name, or the one before) or off (server#71). Returns off, on, waiting, invalid, no_public_route, unavailable or too_many.';

-- -----------------------------------------------------------------------------
-- The team (SQL as postgres only)
-- -----------------------------------------------------------------------------

create view private.readable_link_waiting as
  select n.name, n.operator_id, o.name as operator_name, n.created_at
    from public.readable_link_name n
    left join public.operator o on o.id = n.operator_id
   where n.state = 'waiting'
   order by n.created_at;
revoke all on private.readable_link_waiting from public, anon, authenticated;
comment on view private.readable_link_waiting is
  'Readable link names that wait for the team (server#71); decide with private.review_readable_link_name(). Without an operator (deleted): private.free_readable_link_name().';

-- Approves a name, or refuses it: one that waits, or takes away one in use.
create function private.review_readable_link_name(p_name text, p_approve boolean)
returns void
language plpgsql
volatile
set search_path = ''
as $$
begin
  update public.readable_link_name n
     set state = case when p_approve then 'approved' else 'refused' end, reviewed_at = now()
   where n.name = p_name and n.operator_id is not null and p_approve is not null;
  if not found then
    raise exception 'no operator has the name %', p_name using errcode = 'no_data_found';
  end if;
end;
$$;

-- Frees a name for anyone: old signs and mails may then lead to another
-- operator. Switches readable links off for an operator that uses it now.
create function private.free_readable_link_name(p_name text)
returns void
language plpgsql
volatile
set search_path = ''
as $$
begin
  update public.readable_link l set enabled = false, name = null, updated_at = now() where l.name = p_name;
  delete from public.readable_link_name n where n.name = p_name;
  if not found then
    raise exception 'the name % is not taken', p_name using errcode = 'no_data_found';
  end if;
end;
$$;

revoke execute on function private.check_readable_link_name(text) from public, anon, authenticated;
revoke execute on function private.review_readable_link_name(text, boolean) from public, anon, authenticated;
revoke execute on function private.free_readable_link_name(text) from public, anon, authenticated;
revoke execute on function public.set_readable_links(uuid, boolean, text) from public, anon;
grant execute on function public.set_readable_links(uuid, boolean, text) to authenticated;
