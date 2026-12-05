-- Rider data of imported timetables by stable ref (server#174, step 1).
--
-- Imported routes, stops and trips leave Postgres in server#175; rider data
-- will then refer to them by their ref, `<feed key>:<GTFS id>` (server#171),
-- and to their operator by its feed key. This step adds the refs next to the
-- Postgres ids and changes nothing else:
--
-- - ref columns on subscription, subscription_route, follow_notice,
--   alert_delivery, public_route_member and public_code, filled from
--   today's rows below;
-- - triggers keep them filled for every writer (the rider app, the engine,
--   the follow and code triggers): refs are always derived from the ids
--   while the rows exist, never taken from the writer. They are filled
--   again when a feed gets its key or operator, or an operator is claimed
--   (Office: no refs). A short code keeps its ref when its route or stop is
--   deleted (a tombstone); follow notices and alert deliveries keep the refs
--   they were written with;
-- - follow_stop_ref, join_public_route_ref and resolve_public_code_ref take
--   and return refs, so the rider app can switch to refs now
--   (rider-app#127). They map refs to rows while the rows exist; server#174
--   step 3 checks follows against the timetable file instead.
--
-- Office operators' rows have no refs: their columns stay null.

-- -----------------------------------------------------------------------------
-- Refs
-- -----------------------------------------------------------------------------

-- `<feed key>:<GTFS id>`, the GTFS id encoded like JavaScript's
-- encodeURIComponent (engine/src/ref.ts, gtfs/src/areas/rows.ts).
create function private.stable_ref(p_feed_key text, p_gtfs_id text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_out text := '';
  v_char text;
begin
  if p_feed_key is null or p_feed_key = '' or p_gtfs_id is null or p_gtfs_id = '' then
    return null;
  end if;
  foreach v_char in array regexp_split_to_array(p_gtfs_id, '') loop
    if v_char ~ '^[A-Za-z0-9_.!~*''()-]$' then
      v_out := v_out || v_char;
    else
      v_out := v_out || regexp_replace(upper(encode(convert_to(v_char, 'UTF8'), 'hex')), '(..)', '%\1', 'g');
    end if;
  end loop;
  return p_feed_key || ':' || v_out;
end;
$$;

comment on function private.stable_ref(text, text) is
  'Stable id of an imported row (server#171): <feed key>:<GTFS id encoded like encodeURIComponent>. Null without a key or GTFS id.';

-- The GTFS id of a ref, or null if the ref is not one stable_ref makes.
create function private.ref_gtfs_id(p_ref text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_key text := split_part(p_ref, ':', 1);
  v_rest text := substr(p_ref, length(split_part(p_ref, ':', 1)) + 2);
  v_bytes bytea := ''::bytea;
  v_i integer := 1;
  v_char text;
  v_id text;
begin
  if p_ref is null or v_key = '' or v_rest = '' then
    return null;
  end if;
  while v_i <= length(v_rest) loop
    v_char := substr(v_rest, v_i, 1);
    if v_char = '%' then
      if substr(v_rest, v_i + 1, 2) !~ '^[0-9A-F]{2}$' then
        return null;
      end if;
      v_bytes := v_bytes || decode(substr(v_rest, v_i + 1, 2), 'hex');
      v_i := v_i + 3;
    else
      v_bytes := v_bytes || convert_to(v_char, 'UTF8');
      v_i := v_i + 1;
    end if;
  end loop;
  v_id := convert_from(v_bytes, 'UTF8');
  -- Only the canonical form (the one stable_ref gives) names a row.
  if private.stable_ref(v_key, v_id) is distinct from p_ref then
    return null;
  end if;
  return v_id;
exception when character_not_in_repertoire or untranslatable_character then
  return null;
end;
$$;

-- An imported operator's feed key (the first by key if it has more than one
-- feed), or null for an Office operator or a feed without a key yet.
create function private.import_feed_key(p_operator_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select s.feed_key
    from public.gtfs_source s join public.operator o on o.id = s.operator_id and o.source = 'import'
   where s.operator_id = p_operator_id and s.feed_key is not null
   order by s.feed_key
   limit 1;
$$;

-- The ref of an imported route, stop or trip row; null for an Office row.
create function private.import_ref(p_kind text, p_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_operator_id uuid;
  v_gtfs_id text;
begin
  if p_id is null then
    return null;
  end if;
  case p_kind
    when 'route' then select x.operator_id, x.gtfs_id into v_operator_id, v_gtfs_id from public.route x where x.id = p_id;
    when 'stop' then select x.operator_id, x.gtfs_id into v_operator_id, v_gtfs_id from public.stop x where x.id = p_id;
    when 'trip' then select x.operator_id, x.gtfs_id into v_operator_id, v_gtfs_id from public.trip x where x.id = p_id;
    else raise exception 'unknown kind %', p_kind;
  end case;
  return private.stable_ref(private.import_feed_key(v_operator_id), v_gtfs_id);
end;
$$;

-- The imported route, stop or trip row a ref names, or null.
create function private.import_row(p_kind text, p_ref text)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_gtfs_id text := private.ref_gtfs_id(p_ref);
  v_operator_id uuid;
  v_id uuid;
begin
  if v_gtfs_id is null then
    return null;
  end if;
  select s.operator_id into v_operator_id
    from public.gtfs_source s join public.operator o on o.id = s.operator_id and o.source = 'import'
   where s.feed_key = split_part(p_ref, ':', 1);
  if v_operator_id is null then
    return null;
  end if;
  case p_kind
    when 'route' then select x.id into v_id from public.route x where x.operator_id = v_operator_id and x.gtfs_id = v_gtfs_id;
    when 'stop' then select x.id into v_id from public.stop x where x.operator_id = v_operator_id and x.gtfs_id = v_gtfs_id;
    when 'trip' then select x.id into v_id from public.trip x where x.operator_id = v_operator_id and x.gtfs_id = v_gtfs_id;
    else raise exception 'unknown kind %', p_kind;
  end case;
  return v_id;
end;
$$;

revoke execute on function private.stable_ref(text, text) from public;
revoke execute on function private.ref_gtfs_id(text) from public;
revoke execute on function private.import_feed_key(uuid) from public;
revoke execute on function private.import_ref(text, uuid) from public;
revoke execute on function private.import_row(text, text) from public;
-- follow_stop_ref runs as the rider.
grant execute on function private.import_row(text, text) to authenticated;

-- -----------------------------------------------------------------------------
-- Columns
-- -----------------------------------------------------------------------------

alter table public.subscription
  add column feed_key text,
  add column stop_ref text,
  add column trip_ref text;
alter table public.subscription_route add column route_ref text;
alter table public.follow_notice
  add column feed_key text,
  add column stop_ref text,
  add column trip_ref text,
  add column route_refs text[],
  add column nearby_stop_ref text;
alter table public.alert_delivery add column trip_ref text;
alter table public.public_route_member
  add column feed_key text,
  add column route_ref text;
alter table public.public_code
  add column feed_key text,
  add column ref text;

comment on column public.subscription.feed_key is 'Imported operators: the feed key (server#174); null for Office operators. Set by trigger.';
comment on column public.subscription.stop_ref is 'Imported stops: the stop''s ref <feed key>:<GTFS id> (server#174). Set by trigger.';
comment on column public.subscription.trip_ref is 'Imported trips: the trip''s ref (server#174). Set by trigger.';
comment on column public.subscription_route.route_ref is 'Imported routes: the route''s ref (server#174). Set by trigger.';
comment on column public.follow_notice.route_refs is 'Imported routes: refs in the order of route_ids (server#174). Set by trigger.';
comment on column public.alert_delivery.trip_ref is 'Imported trips: the trip''s ref (server#174). Set by trigger.';
comment on column public.public_route_member.route_ref is 'Imported routes: the route''s ref (server#174). Set by trigger.';
comment on column public.public_code.ref is 'Imported routes and stops: the target''s ref (server#174), kept when the target is deleted. Set by trigger.';

-- By feed and by ref: ending follows against the timetable file (server#174 step 3).
create index subscription_feed_key_idx on public.subscription (feed_key) where feed_key is not null;
create index subscription_stop_ref_idx on public.subscription (stop_ref) where stop_ref is not null;
create index subscription_trip_ref_idx on public.subscription (trip_ref) where trip_ref is not null;
-- text_pattern_ops: also a feed's routes, route_ref like '<feed key>:%'.
create index subscription_route_route_ref_idx on public.subscription_route (route_ref text_pattern_ops) where route_ref is not null;
create index public_route_member_route_ref_idx on public.public_route_member (route_ref) where route_ref is not null;
-- Not unique: a tombstone keeps its ref, and a route or stop that comes back gets a new code today.
create index public_code_ref_idx on public.public_code (ref) where ref is not null;
create index public_code_feed_key_idx on public.public_code (feed_key) where feed_key is not null;

-- -----------------------------------------------------------------------------
-- Triggers: refs derived from the ids, never from the writer
-- -----------------------------------------------------------------------------
-- Security definer: riders write these rows, and the helpers above are not
-- theirs to call.

create function private.subscription_set_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.feed_key := private.import_feed_key(new.operator_id);
  new.stop_ref := case when new.feed_key is null then null else private.import_ref('stop', new.stop_id) end;
  new.trip_ref := case when new.feed_key is null then null else private.import_ref('trip', new.trip_id) end;
  return new;
end;
$$;

-- After subscription_before_write (alphabetical), which fills a live trip's stop.
create trigger subscription_set_refs
  before insert or update of operator_id, stop_id, trip_id, trip_instance_id, stop_sequence, feed_key, stop_ref, trip_ref
  on public.subscription
  for each row execute function private.subscription_set_refs();

create function private.subscription_route_set_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.route_ref := private.import_ref('route', new.route_id);
  return new;
end;
$$;

create trigger subscription_route_set_refs
  before insert or update on public.subscription_route
  for each row execute function private.subscription_route_set_refs();

create function private.follow_notice_set_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.feed_key := private.import_feed_key(new.operator_id);
  if new.feed_key is null then
    new.stop_ref := null;
    new.trip_ref := null;
    new.nearby_stop_ref := null;
    new.route_refs := null;
  else
    new.stop_ref := private.import_ref('stop', new.stop_id);
    new.trip_ref := private.import_ref('trip', new.trip_id);
    new.nearby_stop_ref := private.import_ref('stop', new.nearby_stop_id);
    new.route_refs := case when new.route_ids is null then null else
      array(select private.import_ref('route', r) from unnest(new.route_ids) with ordinality as u(r, n) order by n) end;
  end if;
  return new;
end;
$$;

-- Notices are a record: refs are set when written (before the deleted row
-- goes, end_follows_of_deleted) and are not refreshed later.
create trigger follow_notice_set_refs
  before insert or update of operator_id on public.follow_notice
  for each row execute function private.follow_notice_set_refs();

create function private.alert_delivery_trip_ref()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.trip_ref := private.import_ref('trip', new.trip_id);
  return new;
end;
$$;

-- After alert_delivery_set_trip (alphabetical), which fills trip_id from the trip instance.
create trigger alert_delivery_trip_ref
  before insert or update of trip_id, trip_instance_id on public.alert_delivery
  for each row execute function private.alert_delivery_trip_ref();

create function private.public_route_member_set_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.feed_key := private.import_feed_key(new.operator_id);
  new.route_ref := case when new.feed_key is null then null else private.import_ref('route', new.route_id) end;
  return new;
end;
$$;

create trigger public_route_member_set_refs
  before insert or update on public.public_route_member
  for each row execute function private.public_route_member_set_refs();

create function private.public_code_set_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target uuid := coalesce(new.route_id, new.stop_id);
begin
  -- A tombstone (target deleted) keeps the ref it had, also when its
  -- operator is deleted (public_code_tombstone clears operator_id first).
  if v_target is null or new.operator_id is null then
    if tg_op = 'INSERT' then
      new.feed_key := null;
      new.ref := null;
    end if;
    return new;
  end if;
  new.feed_key := private.import_feed_key(new.operator_id);
  new.ref := case when new.feed_key is null then null else private.import_ref(new.kind, v_target) end;
  return new;
end;
$$;

create trigger public_code_set_refs
  before insert or update of route_id, stop_id, operator_id on public.public_code
  for each row execute function private.public_code_set_refs();

revoke execute on function private.subscription_set_refs() from public;
revoke execute on function private.subscription_route_set_refs() from public;
revoke execute on function private.follow_notice_set_refs() from public;
revoke execute on function private.alert_delivery_trip_ref() from public;
revoke execute on function private.public_route_member_set_refs() from public;
revoke execute on function private.public_code_set_refs() from public;

-- -----------------------------------------------------------------------------
-- Refilling: today's rows, and when an operator's feed key or source changes
-- -----------------------------------------------------------------------------

-- Fires the triggers above on an operator's rows (all operators when null).
-- Not on follow_notice and alert_delivery: they are records, filled when
-- written, and their route, stop or trip may be gone by now.
create function private.refresh_import_refs(p_operator_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.subscription set operator_id = operator_id
   where p_operator_id is null or operator_id = p_operator_id;
  update public.subscription_route set route_id = route_id
   where p_operator_id is null or operator_id = p_operator_id;
  update public.public_route_member set route_id = route_id
   where p_operator_id is null or operator_id = p_operator_id;
  -- Tombstones keep their ref.
  update public.public_code set operator_id = operator_id
   where (p_operator_id is null or operator_id = p_operator_id) and coalesce(route_id, stop_id) is not null;
end;
$$;

revoke execute on function private.refresh_import_refs(uuid) from public;

-- A feed gets its key or its operator after rider data exists, or is deleted
-- (its rows then have no ref).
create function private.gtfs_source_refresh_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op <> 'DELETE' and new.operator_id is not null then
    perform private.refresh_import_refs(new.operator_id);
  end if;
  if tg_op <> 'INSERT' and old.operator_id is not null
     and (tg_op = 'DELETE' or old.operator_id is distinct from new.operator_id) then
    perform private.refresh_import_refs(old.operator_id);
  end if;
  return null;
end;
$$;

create trigger gtfs_source_refresh_refs
  after insert or delete or update of feed_key, operator_id on public.gtfs_source
  for each row execute function private.gtfs_source_refresh_refs();

-- An imported operator is claimed (Office from then on: no refs), or back.
create function private.operator_refresh_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.refresh_import_refs(new.id);
  return null;
end;
$$;

create trigger operator_refresh_refs
  after update of source on public.operator
  for each row
  when (old.source is distinct from new.source)
  execute function private.operator_refresh_refs();

-- A route, stop or trip gets another GTFS id or operator (the importer
-- upserts by GTFS id, so only by hand).
create function private.import_row_refresh_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.refresh_import_refs(new.operator_id);
  if old.operator_id is distinct from new.operator_id then
    perform private.refresh_import_refs(old.operator_id);
  end if;
  return null;
end;
$$;

create trigger import_row_refresh_refs
  after update of gtfs_id, operator_id on public.route
  for each row
  when (old.gtfs_id is distinct from new.gtfs_id or old.operator_id is distinct from new.operator_id)
  execute function private.import_row_refresh_refs();
create trigger import_row_refresh_refs
  after update of gtfs_id, operator_id on public.stop
  for each row
  when (old.gtfs_id is distinct from new.gtfs_id or old.operator_id is distinct from new.operator_id)
  execute function private.import_row_refresh_refs();
create trigger import_row_refresh_refs
  after update of gtfs_id, operator_id on public.trip
  for each row
  when (old.gtfs_id is distinct from new.gtfs_id or old.operator_id is distinct from new.operator_id)
  execute function private.import_row_refresh_refs();

revoke execute on function private.gtfs_source_refresh_refs() from public;
revoke execute on function private.operator_refresh_refs() from public;
revoke execute on function private.import_row_refresh_refs() from public;

select private.refresh_import_refs(null);
update public.follow_notice set operator_id = operator_id;
update public.alert_delivery set trip_id = trip_id;

-- -----------------------------------------------------------------------------
-- Functions by ref
-- -----------------------------------------------------------------------------

create function public.follow_stop_ref(
  p_stop_ref text,
  p_scope public.follow_scope default 'stop',
  p_route_refs text[] default null,
  p_trip_ref text default null,
  p_schedule public.follow_schedule default 'service_days',
  p_weekdays smallint default null,
  p_on_date date default null,
  p_trigger public.alert_trigger default 'minutes',
  p_trigger_value integer default 5,
  p_notify_passed boolean default false
)
returns public.subscription
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_stop uuid := private.import_row('stop', p_stop_ref);
  v_trip uuid;
  v_routes uuid[];
begin
  if p_scope not in ('stop', 'routes', 'trip') then
    raise exception 'imported stops are followed with scope stop, routes or trip' using errcode = 'invalid_parameter_value';
  end if;
  if v_stop is null then
    raise exception 'stop not found' using errcode = 'no_data_found';
  end if;
  if p_trip_ref is not null then
    v_trip := private.import_row('trip', p_trip_ref);
    if v_trip is null then
      raise exception 'trip not found' using errcode = 'no_data_found';
    end if;
  end if;
  if p_route_refs is not null then
    v_routes := array(select private.import_row('route', r) from unnest(p_route_refs) as r);
    if array_position(v_routes, null) is not null then
      raise exception 'route not found' using errcode = 'no_data_found';
    end if;
  end if;
  return public.follow_stop(
    v_stop, p_scope, v_routes, v_trip, p_schedule, p_weekdays, p_on_date, p_trigger, p_trigger_value, p_notify_passed, null
  );
end;
$$;

comment on function public.follow_stop_ref(text, public.follow_scope, text[], text, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean) is
  'follow_stop for an imported stop, its routes and trip by ref (server#174). The same checks and limits as follow_stop.';

revoke execute on function public.follow_stop_ref(text, public.follow_scope, text[], text, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean) from public, anon;
grant execute on function public.follow_stop_ref(text, public.follow_scope, text[], text, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean)
  to authenticated;

create function public.join_public_route_ref(p_route_ref text)
returns table (status text, route_ref text, feed_key text)
language sql
volatile
security definer
set search_path = ''
as $$
  select j.status,
         case when j.route_id is null then null else p_route_ref end,
         private.import_feed_key(j.operator_id)
    from public.join_public_route(private.import_row('route', p_route_ref)) j;
$$;

comment on function public.join_public_route_ref(text) is
  'join_public_route for an imported route by ref (server#174). Leave it by deleting the public_route_member row (route_ref).';

revoke execute on function public.join_public_route_ref(text) from public, anon;
grant execute on function public.join_public_route_ref(text) to authenticated;

create function public.resolve_public_code_ref(p_code text)
returns table (kind text, ref text, feed_key text, code text, route_refs text[], id uuid, operator_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  select r.kind,
         private.import_ref(r.kind, r.id),
         private.import_feed_key(r.operator_id),
         r.code,
         case when private.import_feed_key(r.operator_id) is null then null else
           array(select private.import_ref('route', x) from unnest(r.route_ids) with ordinality as u(x, n) order by n) end,
         r.id,
         r.operator_id
    from public.resolve_public_code(p_code) r;
$$;

comment on function public.resolve_public_code_ref(text) is
  'resolve_public_code with refs (server#174): ref, feed_key and route_refs for imported operators (null for Office ones, which keep id and operator_id). Like resolve_public_code it answers live codes only; a tombstone''s stored ref (public_code.ref) is used from server#174 step 3.';

revoke execute on function public.resolve_public_code_ref(text) from public;
grant execute on function public.resolve_public_code_ref(text) to anon, authenticated;
