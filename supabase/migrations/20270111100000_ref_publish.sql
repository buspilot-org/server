-- Codes and follow endings of imported timetables by ref, at publish
-- (server#174, step 3b).
--
-- Once the imported routes and stops leave Postgres (server#175), no row
-- trigger issues their public codes, and no row delete ends the follows of a
-- stop, route or trip that left a feed. The gtfs service does both from the
-- timetable files:
--
-- * When it builds a feed's file, private.sync_public_codes_of_feed gives
--   every route, and every stop on a route, a code by ref if it has none, and
--   marks codes whose target left the feed as gone (a tombstone). A ref that
--   comes back gets its old code again.
-- * Before it publishes a build, private.end_ref_follows ends or narrows
--   follows by ref whose stop, route or trip left the build, with a notice
--   whose names come from the previous build, and removes joined public
--   routes by ref that left.
--
-- While a feed's rows are in Postgres, codes are issued by row as before; a
-- code whose route or stop row is deleted is now marked gone at once.
-- resolve_public_code_ref answers a live code by ref without a row.

-- -----------------------------------------------------------------------------
-- Codes by ref
-- -----------------------------------------------------------------------------

alter table public.public_code add column gone_at timestamptz;

comment on column public.public_code.gone_at is
  'When the code''s route or stop left: its row was deleted, or (by ref, server#174) it left the feed''s timetable. A tombstone; a ref that comes back clears it.';

-- Every code without a target so far is a tombstone of a deleted row.
update public.public_code set gone_at = now()
 where route_id is null and stop_id is null and gone_at is null;

-- One live code per imported route or stop, by row or by ref.
create unique index public_code_ref_live_idx on public.public_code (kind, ref)
  where ref is not null and revoked_at is null and gone_at is null;

-- As in 20270107100000_imported_refs.sql, plus: a code losing its route or
-- stop row becomes a tombstone (gone_at), and a code inserted by ref keeps
-- its ref after a check (of its operator's feed, canonical).
create or replace function private.public_code_set_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target uuid := coalesce(new.route_id, new.stop_id);
begin
  if tg_op = 'UPDATE' and v_target is null and coalesce(old.route_id, old.stop_id) is not null then
    new.gone_at := coalesce(new.gone_at, now());
  end if;
  -- A tombstone (target deleted) keeps the ref it had, also when its
  -- operator is deleted (public_code_tombstone clears operator_id first).
  if v_target is null or new.operator_id is null then
    if tg_op = 'INSERT' then
      if new.ref is not null and new.operator_id is not null then
        if private.import_feed_operator(new.feed_key) is distinct from new.operator_id
           or not private.is_ref_of(new.ref, new.feed_key) then
          raise exception 'a code by ref needs the feed key of its operator and a ref of that feed'
            using errcode = 'check_violation';
        end if;
      else
        new.feed_key := null;
        new.ref := null;
      end if;
    end if;
    return new;
  end if;
  new.feed_key := private.import_feed_key(new.operator_id);
  new.ref := case when new.feed_key is null then null else private.import_ref(new.kind, v_target) end;
  return new;
end;
$$;

-- The codes of one imported feed after its timetable file is built: refs of
-- its routes and of the stops on them. Codes by ref (no row) whose target is
-- not listed are marked gone. While the feed's rows are in Postgres, the row
-- triggers issue codes, so nothing is issued or revived here; afterwards
-- (server#175) a listed ref without a live code gets its latest gone code
-- back, or a new one. Revoked codes stay revoked.
create function private.sync_public_codes_of_feed(p_feed_key text, p_route_refs text[], p_stop_refs text[])
returns table (issued integer, revived integer, gone integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_operator_id uuid := private.import_feed_operator(p_feed_key);
  v_kinds text[];
  v_refs text[];
  v_issued integer := 0;
  v_revived integer := 0;
  v_gone integer := 0;
  v_n integer;
  v_tries integer := 0;
begin
  if v_operator_id is null then
    raise exception 'unknown feed %', p_feed_key using errcode = 'no_data_found';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('public_code_feed:' || p_feed_key, 0));

  select coalesce(array_agg(w.kind order by w.kind, w.ref), '{}'), coalesce(array_agg(w.ref order by w.kind, w.ref), '{}')
    into v_kinds, v_refs
    from (select 'route' as kind, r as ref from unnest(p_route_refs) r
          union
          select 'stop', s from unnest(p_stop_refs) s) w
   where private.is_ref_of(w.ref, p_feed_key);

  update public.public_code c set gone_at = now()
   where c.feed_key = p_feed_key and c.route_id is null and c.stop_id is null
     and c.gone_at is null and c.revoked_at is null
     and not exists (select 1 from unnest(v_kinds, v_refs) w(kind, ref) where w.kind = c.kind and w.ref = c.ref);
  get diagnostics v_gone = row_count;

  if private.import_has_rows(v_operator_id) then
    return query select v_issued, v_revived, v_gone;
    return;
  end if;

  update public.public_code c set gone_at = null
    from (select distinct on (g.kind, g.ref) g.code
            from public.public_code g
            join unnest(v_kinds, v_refs) w(kind, ref) on w.kind = g.kind and w.ref = g.ref
           where g.feed_key = p_feed_key and g.route_id is null and g.stop_id is null
             and g.gone_at is not null and g.revoked_at is null
             and not exists (select 1 from public.public_code l
                              where l.kind = g.kind and l.ref = g.ref and l.revoked_at is null and l.gone_at is null)
           order by g.kind, g.ref, g.gone_at desc, g.code) p
   where c.code = p.code;
  get diagnostics v_revived = row_count;

  loop
    insert into public.public_code (code, kind, operator_id, feed_key, ref)
    select private.generate_public_code(), w.kind, v_operator_id, p_feed_key, w.ref
      from unnest(v_kinds, v_refs) w(kind, ref)
     where not exists (select 1 from public.public_code l
                        where l.kind = w.kind and l.ref = w.ref and l.revoked_at is null and l.gone_at is null)
    on conflict do nothing;
    get diagnostics v_n = row_count;
    v_issued := v_issued + v_n;
    exit when not exists (
      select 1 from unnest(v_kinds, v_refs) w(kind, ref)
       where not exists (select 1 from public.public_code l
                          where l.kind = w.kind and l.ref = w.ref and l.revoked_at is null and l.gone_at is null));
    v_tries := v_tries + 1;
    if v_tries >= 10 then
      raise exception 'public codes of feed % not issued after 10 tries', p_feed_key;
    end if;
  end loop;
  return query select v_issued, v_revived, v_gone;
end;
$$;

revoke execute on function private.sync_public_codes_of_feed(text, text[], text[]) from public;

comment on function private.sync_public_codes_of_feed(text, text[], text[]) is
  'Codes of an imported feed by ref, called by the gtfs service when it builds the feed''s timetable file (server#174).';

-- As in 20270107100000_imported_refs.sql, plus a live code by ref without a
-- row: route_refs is the route for a route code, and null for a stop code
-- (the app finds the stop's routes in the area file).
create or replace function public.resolve_public_code_ref(p_code text)
returns table (kind text, ref text, feed_key text, code text, route_refs text[], id uuid, operator_id uuid)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_row public.public_code;
begin
  select c.* into v_row
    from public.public_code c
   where c.code = lower(btrim(p_code))
     and c.revoked_at is null;
  if v_row.code is null then
    return;
  end if;
  if v_row.route_id is null and v_row.stop_id is null then
    if v_row.ref is null or v_row.gone_at is not null or v_row.operator_id is null
       or private.import_has_rows(v_row.operator_id) or not private.import_is_public(v_row.operator_id) then
      return;
    end if;
    return query select v_row.kind, v_row.ref, v_row.feed_key, v_row.code,
                        case v_row.kind when 'route' then array[v_row.ref] end, null::uuid, v_row.operator_id;
    return;
  end if;
  return query
    select r.kind,
           private.import_ref(r.kind, r.id),
           private.import_feed_key(r.operator_id),
           r.code,
           case when private.import_feed_key(r.operator_id) is null then null else
             array(select private.import_ref('route', x) from unnest(r.route_ids) with ordinality as u(x, n) order by n) end,
           r.id,
           r.operator_id
      from public.resolve_public_code(p_code) r;
end;
$$;

-- -----------------------------------------------------------------------------
-- Ending follows by ref
-- -----------------------------------------------------------------------------

-- Ends or narrows follows by ref of one imported feed, as end_follows and
-- remove_follow_routes do for rows, and removes joined public routes by ref
-- that left. Called by the gtfs service before it publishes a build; it
-- decides from the timetable files and passes, per follow (p_changes, a JSON
-- array):
--   id               the follow (skipped unless a follow by ref of the feed)
--   reason           stop_removed, trip_removed, trip_skips_stop or route_removed
--   route_refs       for route_removed: the follow's routes that left
--   stop_name        the stop's name, from the previous build
--   route_names      names of the follow's routes, by ref
--   trip_start_time, trip_stop_time   seconds, from the previous build
--   nearby_stop_ref, nearby_stop_name a stop to follow instead (kept for
--                    stop_removed, routes_gone and trip_skips_stop)
-- A follow whose routes all left ends (routes_gone).
create function private.end_ref_follows(p_feed_key text, p_changes jsonb, p_gone_route_refs text[] default '{}')
returns table (ended integer, narrowed integer, left_routes integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_change jsonb;
  v_sub public.subscription;
  v_all text[];
  v_removed text[];
  v_reason public.follow_notice_reason;
  v_kind public.follow_notice_kind;
  v_refs text[];
  v_ended integer := 0;
  v_narrowed integer := 0;
  v_left integer := 0;
begin
  for v_change in select value from jsonb_array_elements(coalesce(p_changes, '[]')) loop
    select s.* into v_sub
      from public.subscription s
     where s.id = (v_change->>'id')::uuid and s.feed_key = p_feed_key
       and s.stop_id is null and s.trip_instance_id is null
       for update;
    continue when v_sub.id is null;

    v_all := array(select sr.route_ref from public.subscription_route sr
                    where sr.subscription_id = v_sub.id order by sr.route_ref);
    v_reason := (v_change->>'reason')::public.follow_notice_reason;
    if v_reason = 'route_removed' then
      v_removed := array(select r from jsonb_array_elements_text(coalesce(v_change->'route_refs', '[]')) r
                          where r = any(v_all) order by r);
      continue when cardinality(v_removed) = 0;
      if cardinality(v_removed) = cardinality(v_all) then
        v_kind := 'ended';
        v_reason := 'routes_gone';
        v_refs := v_all;
      else
        v_kind := 'narrowed';
        v_refs := v_removed;
      end if;
    elsif v_reason in ('stop_removed', 'trip_removed', 'trip_skips_stop') then
      v_kind := 'ended';
      v_refs := v_all;
    else
      raise exception 'reason % is not ended by ref', v_reason using errcode = 'invalid_parameter_value';
    end if;

    -- Not while the device itself is being deleted.
    if exists (select 1 from public.device d where d.id = v_sub.device_id) then
      insert into public.follow_notice (
        device_id, operator_id, subscription_id, kind, reason, scope, stop_name, trip_start_time, trip_stop_time,
        route_ids, route_names, nearby_stop_name, feed_key, stop_ref, trip_ref, route_refs, nearby_stop_ref
      ) values (
        v_sub.device_id, v_sub.operator_id, v_sub.id, v_kind, v_reason, v_sub.scope,
        nullif(v_change->'stop_name', 'null'::jsonb),
        (v_change->>'trip_start_time')::integer, (v_change->>'trip_stop_time')::integer,
        '{}',
        coalesce((select jsonb_agg(coalesce(v_change->'route_names'->r, 'null'::jsonb) order by n)
                    from unnest(v_refs) with ordinality as u(r, n)), '[]'),
        case when v_reason in ('stop_removed', 'routes_gone', 'trip_skips_stop') then nullif(v_change->'nearby_stop_name', 'null'::jsonb) end,
        v_sub.feed_key, v_sub.stop_ref, v_sub.trip_ref, v_refs,
        case when v_reason in ('stop_removed', 'routes_gone', 'trip_skips_stop') then v_change->>'nearby_stop_ref' end
      );
    end if;

    if v_kind = 'ended' then
      delete from public.subscription s where s.id = v_sub.id;
      v_ended := v_ended + 1;
    else
      delete from public.subscription_route sr where sr.subscription_id = v_sub.id and sr.route_ref = any(v_removed);
      v_narrowed := v_narrowed + 1;
    end if;
  end loop;

  delete from public.public_route_member m
   where m.feed_key = p_feed_key and m.route_id is null and m.route_ref = any(coalesce(p_gone_route_refs, '{}'));
  get diagnostics v_left = row_count;
  return query select v_ended, v_narrowed, v_left;
end;
$$;

revoke execute on function private.end_ref_follows(text, jsonb, text[]) from public;

comment on function private.end_ref_follows(text, jsonb, text[]) is
  'Ends or narrows follows by ref of an imported feed whose stop, route or trip left, with notices; called by the gtfs service before it publishes a build (server#174).';

-- -----------------------------------------------------------------------------
-- One live code per ref, also where rows and refs meet
-- -----------------------------------------------------------------------------

-- As in 20261210100000_public_codes.sql, plus: a route or stop row that gets
-- a code while its ref has a live code by ref (rows back after server#175)
-- takes that code over, so its printed code keeps working.
create or replace function private.ensure_public_code(p_kind text, p_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_operator_id uuid;
  v_code text;
  v_inserted text;
  v_ref text;
begin
  if p_kind = 'route' then
    select r.operator_id into v_operator_id from public.route r where r.id = p_id;
  elsif p_kind = 'stop' then
    select s.operator_id into v_operator_id from public.stop s where s.id = p_id;
  else
    raise exception 'unknown kind %', p_kind using errcode = 'invalid_parameter_value';
  end if;
  if v_operator_id is null then
    return null;
  end if;

  -- Most calls find the code: no lock then (bulk changes would otherwise
  -- hold one advisory lock per stop until commit).
  v_code := private.active_public_code(p_kind, p_id);
  if v_code is not null then
    return v_code;
  end if;

  -- One code per route or stop, also when two transactions ask at once
  -- (the partial unique indexes back this up).
  perform private.lock_public_code(p_kind, p_id);
  v_code := private.active_public_code(p_kind, p_id);
  if v_code is not null then
    return v_code;
  end if;

  v_ref := private.import_ref(p_kind, p_id);
  if v_ref is not null then
    update public.public_code c
       set route_id = case p_kind when 'route' then p_id end,
           stop_id = case p_kind when 'stop' then p_id end
     where c.kind = p_kind and c.ref = v_ref and c.route_id is null and c.stop_id is null
       and c.revoked_at is null and c.gone_at is null
    returning c.code into v_code;
    if v_code is not null then
      return v_code;
    end if;
  end if;

  loop
    insert into public.public_code (code, kind, operator_id, route_id, stop_id)
    values (private.generate_public_code(), p_kind, v_operator_id,
            case p_kind when 'route' then p_id end,
            case p_kind when 'stop' then p_id end)
    on conflict (code) do nothing
    returning code into v_inserted;
    exit when v_inserted is not null;
  end loop;
  return v_inserted;
end;
$$;

-- As in 20270107100000_imported_refs.sql, but the operator a feed leaves is
-- refreshed first: its rows give up the feed's refs before the new
-- operator's rows take them (one live code per ref).
create or replace function private.gtfs_source_refresh_refs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op <> 'INSERT' and old.operator_id is not null
     and (tg_op = 'DELETE' or old.operator_id is distinct from new.operator_id) then
    perform private.refresh_import_refs(old.operator_id);
  end if;
  if tg_op <> 'DELETE' and new.operator_id is not null then
    perform private.refresh_import_refs(new.operator_id);
  end if;
  return null;
end;
$$;
