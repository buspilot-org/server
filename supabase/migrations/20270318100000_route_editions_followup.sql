-- Corrections to moving riders to a route's next edition (20270317100000):
--
-- * A follow whose next edition another follow of the same device at the same
--   stop already has goes, without a notice, so a bus is not announced twice
--   (server#505).
-- * An added route that can't be moved no longer holds back the others of its
--   feed; it is counted, and the gtfs service tries again (server#506).

-- p_moves, a JSON array, per follow by ref of the feed:
--   id                       the follow (skipped if it is gone meanwhile)
--   add_routes, drop_routes  refs, for a follow of chosen routes; the last
--                            route is never dropped
--   from_trip, to_trip       refs, for a follow of one departure
--   covered_by               refs of routes or trips: the follow goes, if
--                            another one of its device, of the same scope at
--                            the same stop, has one of them, and it has no
--                            route but drop_routes, or still from_trip
-- p_joined, a JSON array, per joined route of the feed:
--   route_ref, add_routes, drop
-- failed: follows and joined routes that could not be moved and stay as they
-- were.
create or replace function private.move_ref_follows(p_feed_key text, p_moves jsonb, p_joined jsonb default '[]')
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

      if v_move ? 'covered_by' then
        v_add := array(select jsonb_array_elements_text(v_move->'covered_by'));
        v_drop := array(select jsonb_array_elements_text(coalesce(v_move->'drop_routes', '[]')));
        delete from public.subscription s
         where s.id = v_sub.id
           and s.trip_ref is not distinct from v_move->>'from_trip'
           and not exists (select 1 from public.subscription_route k
                            where k.subscription_id = s.id and k.route_ref <> all(v_drop))
           and exists (select 1 from public.subscription o
                        where o.device_id = v_sub.device_id and o.id <> v_sub.id and o.scope = v_sub.scope
                          and o.feed_key = p_feed_key and o.stop_ref = v_sub.stop_ref
                          and (o.trip_ref = any(v_add)
                               or exists (select 1 from public.subscription_route sr
                                           where sr.subscription_id = o.id and sr.route_ref = any(v_add))));
        get diagnostics v_n = row_count;
        if v_n = 0 then
          -- The rider changed one of them meanwhile: planned again with the next check.
          raise exception 'no other follow of the device has the next edition, or this one has more';
        end if;
        v_moved := v_moved + 1;
      elsif v_sub.scope = 'trip' then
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
    begin
      v_add := array(select jsonb_array_elements_text(coalesce(v_move->'add_routes', '[]')));
      insert into public.public_route_member (device_id, operator_id, feed_key, route_ref, joined_at)
      select m.device_id, m.operator_id, m.feed_key, r, m.joined_at
        from public.public_route_member m cross join unnest(v_add) r
       where m.feed_key = p_feed_key and m.route_id is null and m.route_ref = v_move->>'route_ref'
      on conflict do nothing;
      get diagnostics v_n = row_count;
      if (v_move->>'drop')::boolean and cardinality(v_add) > 0 then
        delete from public.public_route_member m
         where m.feed_key = p_feed_key and m.route_id is null and m.route_ref = v_move->>'route_ref';
      end if;
      v_joined := v_joined + v_n;
    exception when others then
      raise warning 'joined route % not moved to the next edition: %', v_move->>'route_ref', sqlerrm;
      v_failed := v_failed + 1;
    end;
  end loop;
  return query select v_moved, v_joined, v_failed;
end;
$$;
