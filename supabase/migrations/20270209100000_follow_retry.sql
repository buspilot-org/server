-- Follows that are safe to send twice (server#358): the rider app keeps a
-- follow made without signal and sends it when back online.
--
-- follow_stop and follow_stop_ref take two more optional parameters:
--   p_id        the follow's id, made by the app. The same id again from the
--               same device returns the follow that is there, unchanged.
--   p_replaces  the follow this one replaces: deleted in the same call, so
--               either both happen or neither.
-- Without them both work as before. Dropped and created again because the
-- parameters change; the bodies are otherwise those of
-- 20261221100100_audience_follows.sql and 20270109100000_ref_follows.sql.

drop function public.follow_stop_ref(text, public.follow_scope, text[], text, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean);
drop function public.follow_stop(uuid, public.follow_scope, uuid[], uuid, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean, uuid);

create function public.follow_stop(
  p_stop_id uuid,
  p_scope public.follow_scope default 'stop',
  p_route_ids uuid[] default null,
  p_trip_id uuid default null,
  p_schedule public.follow_schedule default 'service_days',
  p_weekdays smallint default null,
  p_on_date date default null,
  p_trigger public.alert_trigger default 'minutes',
  p_trigger_value integer default 5,
  p_notify_passed boolean default false,
  p_audience_id uuid default null,
  p_id uuid default null,
  p_replaces uuid default null
)
returns public.subscription
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_operator_id uuid;
  v_sub public.subscription;
begin
  -- Sent again after a lost answer: the follow is there already.
  select * into v_sub from public.subscription s where s.id = p_id and s.device_id = (select auth.uid());
  if found then
    return v_sub;
  end if;
  if p_scope = 'live_trip' then
    raise exception 'follow a live trip by inserting into subscription (trip_instance_id, stop_sequence)'
      using errcode = 'invalid_parameter_value';
  end if;
  if (p_scope = 'routes') <> (coalesce(cardinality(p_route_ids), 0) > 0) then
    raise exception 'route ids go with scope routes, and only with it' using errcode = 'invalid_parameter_value';
  end if;
  if (p_scope = 'audience') <> (p_audience_id is not null) then
    raise exception 'an audience id goes with scope audience, and only with it' using errcode = 'invalid_parameter_value';
  end if;
  if p_scope = 'audience' then
    v_operator_id := private.audience_follow_operator(p_audience_id, p_stop_id);
    if v_operator_id is null then
      raise exception 'not a member of the audience, or its trips do not stop there' using errcode = 'insufficient_privilege';
    end if;
  else
    select st.operator_id into v_operator_id from public.stop st where st.id = p_stop_id;
    if v_operator_id is null then
      raise exception 'stop not found' using errcode = 'no_data_found';
    end if;
  end if;

  insert into public.subscription (
    id, operator_id, device_id, scope, stop_id, trip_id, audience_id, schedule, weekdays, on_date, trigger, trigger_value,
    notify_passed
  ) values (
    coalesce(p_id, gen_random_uuid()), v_operator_id, (select auth.uid()), p_scope, p_stop_id, p_trip_id, p_audience_id, p_schedule, p_weekdays, p_on_date,
    p_trigger, p_trigger_value, p_notify_passed
  )
  on conflict (id) do nothing
  returning * into v_sub;
  if v_sub.id is null then
    -- The same call at the same moment, or another device's id.
    select * into v_sub from public.subscription s where s.id = p_id and s.device_id = (select auth.uid());
    if not found then
      raise exception 'follow id already in use' using errcode = 'unique_violation';
    end if;
    return v_sub;
  end if;

  if p_scope = 'routes' then
    insert into public.subscription_route (operator_id, subscription_id, route_id)
    select v_operator_id, v_sub.id, r from unnest(p_route_ids) as r group by r;
  end if;
  -- After the new one, so a stop followed by both stays a followed stop.
  delete from public.subscription s
   where s.id = p_replaces and s.id <> v_sub.id and s.device_id = (select auth.uid());
  return v_sub;
end;
$$;

comment on function public.follow_stop(uuid, public.follow_scope, uuid[], uuid, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean, uuid, uuid, uuid) is
  'Follow a stop (server#73): scope stop, routes (p_route_ids), trip (p_trip_id) or audience (p_audience_id, server#122), schedule and trigger. p_id: the follow''s id made by the app, safe to send again; p_replaces: the follow it replaces (server#358). Returns the subscription.';
revoke execute on function public.follow_stop(uuid, public.follow_scope, uuid[], uuid, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean, uuid, uuid, uuid)
  from public, anon;
grant execute on function public.follow_stop(uuid, public.follow_scope, uuid[], uuid, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean, uuid, uuid, uuid)
  to authenticated;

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
  p_notify_passed boolean default false,
  p_id uuid default null,
  p_replaces uuid default null
)
returns public.subscription
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_feed_key text := split_part(p_stop_ref, ':', 1);
  v_operator_id uuid := private.import_feed_operator(v_feed_key);
  v_stop uuid;
  v_trip uuid;
  v_routes uuid[];
  v_sub public.subscription;
begin
  -- Sent again after a lost answer: the follow is there already.
  select * into v_sub from public.subscription s where s.id = p_id and s.device_id = (select auth.uid());
  if found then
    return v_sub;
  end if;
  if p_scope not in ('stop', 'routes', 'trip') then
    raise exception 'imported stops are followed with scope stop, routes or trip' using errcode = 'invalid_parameter_value';
  end if;
  if v_operator_id is null or not private.is_ref_of(p_stop_ref, v_feed_key) then
    raise exception 'stop not found' using errcode = 'no_data_found';
  end if;

  if private.import_has_rows(v_operator_id) then
    v_stop := private.import_row('stop', p_stop_ref);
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
      v_stop, p_scope, v_routes, v_trip, p_schedule, p_weekdays, p_on_date, p_trigger, p_trigger_value, p_notify_passed, null,
      p_id, p_replaces
    );
  end if;

  -- By ref: the same rules as follow_stop.
  if not private.import_is_public(v_operator_id) then
    raise exception 'stop not found' using errcode = 'no_data_found';
  end if;
  if (p_scope = 'routes') <> (coalesce(cardinality(p_route_refs), 0) > 0) then
    raise exception 'route refs go with scope routes, and only with it' using errcode = 'invalid_parameter_value';
  end if;
  if (p_scope = 'trip') <> (p_trip_ref is not null) then
    raise exception 'a trip ref goes with scope trip, and only with it' using errcode = 'invalid_parameter_value';
  end if;
  if p_trip_ref is not null and not private.is_ref_of(p_trip_ref, v_feed_key) then
    raise exception 'trip not found' using errcode = 'no_data_found';
  end if;
  if exists (select 1 from unnest(p_route_refs) as r where not private.is_ref_of(r, v_feed_key)) then
    raise exception 'route not found' using errcode = 'no_data_found';
  end if;

  insert into public.subscription (
    id, operator_id, device_id, scope, feed_key, stop_ref, trip_ref, schedule, weekdays, on_date, trigger, trigger_value,
    notify_passed
  ) values (
    coalesce(p_id, gen_random_uuid()), v_operator_id, (select auth.uid()), p_scope, v_feed_key, p_stop_ref, p_trip_ref, p_schedule, p_weekdays, p_on_date,
    p_trigger, p_trigger_value, p_notify_passed
  )
  on conflict (id) do nothing
  returning * into v_sub;
  if v_sub.id is null then
    -- The same call at the same moment, or another device's id.
    select * into v_sub from public.subscription s where s.id = p_id and s.device_id = (select auth.uid());
    if not found then
      raise exception 'follow id already in use' using errcode = 'unique_violation';
    end if;
    return v_sub;
  end if;

  if p_scope = 'routes' then
    insert into public.subscription_route (operator_id, subscription_id, route_ref)
    select v_operator_id, v_sub.id, r from unnest(p_route_refs) as r group by r;
  end if;
  -- After the new one, so a stop followed by both stays a followed stop.
  delete from public.subscription s
   where s.id = p_replaces and s.id <> v_sub.id and s.device_id = (select auth.uid());
  return v_sub;
end;
$$;

comment on function public.follow_stop_ref(text, public.follow_scope, text[], text, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean, uuid, uuid) is
  'follow_stop for an imported stop, its routes and trip by ref (server#174). By row while the feed''s rows are in Postgres; afterwards by ref, checked against the timetable file by the engine. The same limits, p_id and p_replaces as follow_stop.';
revoke execute on function public.follow_stop_ref(text, public.follow_scope, text[], text, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean, uuid, uuid)
  from public, anon;
grant execute on function public.follow_stop_ref(text, public.follow_scope, text[], text, public.follow_schedule, smallint, date, public.alert_trigger, integer, boolean, uuid, uuid)
  to authenticated;
