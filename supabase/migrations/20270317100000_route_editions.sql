-- Riders move on to a route's next edition (server#498).
--
-- Some publishers put the date of the timetable edition in their route and
-- trip ids, so each edition of a line is another route to us. The gtfs
-- service finds a route's next edition from the timetable files (same name
-- and stops, dates that follow on, only one; gtfs/src/editions.ts) and calls
-- these functions with it:
--
-- * private.move_ref_follows: follows of chosen routes and joined public
--   routes get the next editions added, and lose the ones that are over; a
--   follow of one departure moves to the same departure of the next edition.
--   Without a notice: for the rider nothing changed.
-- * private.forward_route_codes: the code of a route that left the feed leads
--   to its next edition.

-- -----------------------------------------------------------------------------
-- Follows and joined routes
-- -----------------------------------------------------------------------------

-- As in 20270109100000_ref_follows.sql, except that move_ref_follows may
-- change the trip of a follow by ref.
create or replace function private.subscription_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and (
       new.device_id <> old.device_id or new.operator_id <> old.operator_id or new.scope <> old.scope
       or new.trip_id is distinct from old.trip_id or new.trip_instance_id is distinct from old.trip_instance_id
       or new.audience_id is distinct from old.audience_id
       or (new.trip_instance_id is null and new.stop_id is distinct from old.stop_id)
       or (old.stop_id is null and (new.feed_key is distinct from old.feed_key or new.stop_ref is distinct from old.stop_ref
                                    or (new.trip_ref is distinct from old.trip_ref
                                        and (current_user in ('anon', 'authenticated')
                                             or coalesce(current_setting('buspilot.move_ref_follows', true), '') <> 'on'))))) then
    raise exception 'what a follow targets cannot change; make a new follow' using errcode = 'check_violation';
  end if;
  -- The rider app's live-trip insert (trip_instance_id, stop_sequence) works
  -- unchanged: scope and stop are filled in.
  if tg_op = 'INSERT' and new.trip_instance_id is not null and new.scope = 'stop' then
    new.scope := 'live_trip';
  end if;
  if new.trip_instance_id is not null and (tg_op = 'INSERT' or new.stop_sequence <> old.stop_sequence) then
    select tis.stop_id into new.stop_id
      from public.trip_instance_stop tis
     where tis.trip_instance_id = new.trip_instance_id and tis.stop_sequence = new.stop_sequence;
  end if;
  return new;
end;
$$;

-- p_moves, a JSON array, per follow by ref of the feed:
--   id                       the follow (skipped if it is gone meanwhile)
--   add_routes, drop_routes  refs, for a follow of chosen routes; the last
--                            route is never dropped
--   from_trip, to_trip       refs, for a follow of one departure
-- p_joined, a JSON array, per joined route of the feed:
--   route_ref, add_routes, drop
-- failed: follows that could not be moved and stay as they were.
create function private.move_ref_follows(p_feed_key text, p_moves jsonb, p_joined jsonb default '[]')
returns table (moved integer, joined integer, failed integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_move jsonb;
  v_sub public.subscription;
  v_add text[];
  v_drop text[];
  v_moved integer := 0;
  v_joined integer := 0;
  v_failed integer := 0;
  v_n integer;
  v_changed boolean;
begin
  for v_move in select value from jsonb_array_elements(coalesce(p_moves, '[]')) loop
    -- One follow that can't be moved must not hold back the others of the feed.
    begin
      select s.* into v_sub
        from public.subscription s
       where s.id = (v_move->>'id')::uuid and s.feed_key = p_feed_key
         and s.stop_id is null and s.trip_instance_id is null
         for update;
      continue when v_sub.id is null;

      if v_sub.scope = 'trip' then
        -- Only to a trip of the same feed, and only from the one it was found for.
        continue when v_sub.trip_ref is distinct from v_move->>'from_trip'
          or not private.is_ref_of(v_move->>'to_trip', p_feed_key);
        perform set_config('buspilot.move_ref_follows', 'on', true);
        update public.subscription s set trip_ref = v_move->>'to_trip' where s.id = v_sub.id;
        perform set_config('buspilot.move_ref_follows', '', true);
        v_moved := v_moved + 1;
      elsif v_sub.scope = 'routes' then
        v_add := array(select jsonb_array_elements_text(coalesce(v_move->'add_routes', '[]')));
        v_drop := array(select jsonb_array_elements_text(coalesce(v_move->'drop_routes', '[]')));
        -- Off before on: the limit of routes per follow is checked after each statement.
        delete from public.subscription_route sr
         where sr.subscription_id = v_sub.id and sr.route_ref = any(v_drop)
           and (exists (select 1 from unnest(v_add) r where r <> all(v_drop))
                or exists (select 1 from public.subscription_route k
                            where k.subscription_id = v_sub.id and k.route_ref <> all(v_drop)));
        get diagnostics v_n = row_count;
        v_changed := v_n > 0;
        insert into public.subscription_route (operator_id, subscription_id, route_ref)
        select v_sub.operator_id, v_sub.id, r from unnest(v_add) r group by r
        on conflict do nothing;
        get diagnostics v_n = row_count;
        if v_changed or v_n > 0 then
          v_moved := v_moved + 1;
        end if;
      end if;
    exception when others then
      raise warning 'follow % not moved to the next edition: %', v_move->>'id', sqlerrm;
      v_failed := v_failed + 1;
    end;
  end loop;

  for v_move in select value from jsonb_array_elements(coalesce(p_joined, '[]')) loop
    v_add := array(select jsonb_array_elements_text(coalesce(v_move->'add_routes', '[]')));
    insert into public.public_route_member (device_id, operator_id, feed_key, route_ref, joined_at)
    select m.device_id, m.operator_id, m.feed_key, r, m.joined_at
      from public.public_route_member m cross join unnest(v_add) r
     where m.feed_key = p_feed_key and m.route_id is null and m.route_ref = v_move->>'route_ref'
    on conflict do nothing;
    get diagnostics v_n = row_count;
    v_joined := v_joined + v_n;
    if (v_move->>'drop')::boolean and cardinality(v_add) > 0 then
      delete from public.public_route_member m
       where m.feed_key = p_feed_key and m.route_id is null and m.route_ref = v_move->>'route_ref';
    end if;
  end loop;
  return query select v_moved, v_joined, v_failed;
end;
$$;

revoke execute on function private.move_ref_follows(text, jsonb, jsonb) from public;

comment on function private.move_ref_follows(text, jsonb, jsonb) is
  'Moves follows by ref and joined public routes of an imported feed to the next edition of their route or trip, without a notice; called by the gtfs service with every daily check (server#498).';

-- -----------------------------------------------------------------------------
-- Codes
-- -----------------------------------------------------------------------------

alter table public.public_code
  add column next_ref text,
  add constraint public_code_next_ref check (next_ref is null or (kind = 'route' and feed_key is not null and next_ref <> ref));

comment on column public.public_code.next_ref is
  'The route (by ref) that a route which left the feed goes on in (server#498). Counts only while gone_at is set.';

-- p_moves, a JSON array: from, to (refs of routes of the feed): the routes of
-- the published timetable that are not in the next one. The code of `from`
-- goes on to `to`, and so do codes led to `from` before. A build that was
-- never published may have led them further already: a code still pointing
-- where that build led `from`, to a route that is gone again, follows too.
-- Also where the code of `from` is not marked gone yet (its sync failed):
-- next_ref counts only once it is.
create function private.forward_route_codes(p_feed_key text, p_moves jsonb)
returns integer
language sql
security definer
set search_path = ''
as $$
  with m as (
    select x.value->>'from' as from_ref, x.value->>'to' as to_ref, p.next_ref as before
      from jsonb_array_elements(p_moves) x
      left join public.public_code p
        on p.kind = 'route' and p.feed_key = p_feed_key and p.ref = x.value->>'from' and p.revoked_at is null
       and not exists (select 1 from public.public_code l
                        where l.kind = 'route' and l.feed_key = p_feed_key and l.ref = p.next_ref and l.gone_at is null)
     where private.is_ref_of(x.value->>'to', p_feed_key)
  ), codes as (
    select c.code, c.ref, c.next_ref, c.gone_at
      from public.public_code c
     where c.kind = 'route' and c.feed_key = p_feed_key and c.route_id is null and c.revoked_at is null
  ), found as (
    select distinct on (x.code) x.code, x.to_ref
      from (select c.code, c.ref, m.to_ref, 1 as rank from codes c join m on m.from_ref = c.ref
            union all
            select c.code, c.ref, m.to_ref, 2 from codes c join m on m.from_ref = c.next_ref where c.gone_at is not null
            union all
            select c.code, c.ref, m.to_ref, 3 from codes c join m on m.before = c.next_ref where c.gone_at is not null) x
     where x.to_ref <> x.ref
     order by x.code, x.rank
  ), done as (
    update public.public_code c set next_ref = f.to_ref
      from found f
     where c.code = f.code and c.next_ref is distinct from f.to_ref
    returning 1
  )
  select count(*)::integer from done
$$;

revoke execute on function private.forward_route_codes(text, jsonb) from public;

comment on function private.forward_route_codes(text, jsonb) is
  'Leads the codes of routes that left an imported feed to their next edition; called by the gtfs service before it publishes a build with a new file of the feed (server#498).';

-- As in 20270111100000_ref_publish.sql, plus: the code of a route that left
-- answers with the route's next edition, while that is in the feed.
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
    if v_row.gone_at is not null and v_row.next_ref is not null then
      select c.* into v_row
        from public.public_code c
       where c.kind = 'route' and c.feed_key = v_row.feed_key and c.ref = v_row.next_ref
         and c.revoked_at is null and c.gone_at is null;
    end if;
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
