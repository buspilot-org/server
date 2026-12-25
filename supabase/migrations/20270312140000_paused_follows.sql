-- Riders are told when a route they follow pauses (server#260).
--
-- An operator whose plan has no scheduled routes (server#182) gets no new
-- trips from its timetable: today's and tomorrow's, already created, still
-- run, then the live times and alerts stop. Riders who follow such a route
-- were not told. Decided 2026-12-25: a note in the app and one push, once the
-- last bus still shown live is over and at least 24 hours after the change,
-- so a short lapse alarms nobody; the push only between 07:00 and 21:00.
--
-- * private.route_pause: since when an operator's scheduled routes are
--   paused. Every change of a plan, an override or the switch
--   private.billing_setting.enforce_limits brings it up to date at once; the
--   job below also sees an override that ran out by date.
-- * subscription.live_paused_at: the follow is paused, and the app says so.
--   Set by the job, cleared in the transaction that lets the routes run
--   again. A state of the follow and not a follow_notice row: the follow
--   goes on, the note must go away by itself, and older apps read every
--   follow_notice as a follow that ended.
-- * subscription.pause_push_requested_at: the job asks the engine for the
--   push, in the daytime of the operator's time zone. The change log tells
--   the engine at once. The engine sends only a request that is at most 30
--   minutes old, so an engine that was down does not push at night.
-- * subscription.pause_told_at: the engine claimed the push. Kept when the
--   routes run again: if they pause again within 30 days, there is the note
--   but no second push. Also set, without a push, for a follow made while
--   its routes are paused: the rider has the app open and sees the note.
--
-- Nothing is stopped here: trips, routes, stops and follows stay as they are.
-- Self-hosted installations have no limits, so nothing ever pauses.
-- Plain Postgres and pg_cron only.

-- -----------------------------------------------------------------------------
-- State
-- -----------------------------------------------------------------------------

create table private.route_pause (
  operator_id uuid primary key references public.operator (id) on delete cascade,
  since timestamptz not null default now()
);

comment on table private.route_pause is
  'Operators whose scheduled routes are paused because their plan has none, and since when (server#260). Kept by private.sync_route_pauses().';

alter table public.subscription
  add column live_paused_at timestamptz,
  add column pause_push_requested_at timestamptz,
  add column pause_told_at timestamptz;

comment on column public.subscription.live_paused_at is
  'Live times and alerts of this follow are paused since the last bus still shown live (server#260); null: not paused. The rider app says so. Written only by the database.';
comment on column public.subscription.pause_push_requested_at is
  'The engine is to push the pause to this device now (server#260). Written only by the database and the engine.';
comment on column public.subscription.pause_told_at is
  'When the rider was last pushed a pause of this follow, or needed no push (server#260). Written only by the database and the engine.';

create index subscription_live_paused_idx on public.subscription (operator_id) where live_paused_at is not null;
create index subscription_pause_push_idx on public.subscription (pause_push_requested_at) where pause_push_requested_at is not null;

-- A client that inserts a follow cannot set these; it has no right to update
-- them (column grants of 20261211100000_stop_follows.sql).
create function private.subscription_pause_columns()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.live_paused_at := null;
  new.pause_push_requested_at := null;
  new.pause_told_at := null;
  return new;
end;
$$;

create trigger subscription_pause_columns before insert on public.subscription
  for each row execute function private.subscription_pause_columns();

-- -----------------------------------------------------------------------------
-- Which operators are paused
-- -----------------------------------------------------------------------------

-- Office operators whose plan has no scheduled routes now. The first
-- conditions only keep the full check away from everybody else.
create function private.operators_without_scheduled_routes()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select o.id
    from public.operator o
    join public.plan p on p.key = o.plan
   where exists (select 1 from private.billing_setting s where s.enforce_limits)
     and o.source <> 'import'
     and ((p.entitlements -> 'scheduled_routes') = 'false'::jsonb
          or exists (select 1 from public.operator_entitlement_override x
                      where x.operator_id = o.id and x.key = 'scheduled_routes' and x.value = 'false'::jsonb))
     and not private.entitlement_allows(o.id, 'scheduled_routes')
$$;

create function private.sync_route_pauses(p_now timestamptz default now())
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_paused uuid[] := array(select private.operators_without_scheduled_routes());
begin
  insert into private.route_pause (operator_id, since)
  select u.id, p_now from unnest(v_paused) as u (id)
  on conflict (operator_id) do nothing;

  delete from private.route_pause r where r.operator_id <> all (v_paused);

  -- The routes run again: the note goes away.
  update public.subscription s
     set live_paused_at = null, pause_push_requested_at = null
   where s.live_paused_at is not null
     and s.operator_id <> all (v_paused);
end;
$$;

comment on function private.sync_route_pauses(timestamptz) is
  'Brings private.route_pause in step with the plans, and takes the paused note off follows whose routes run again (server#260).';

-- After a change of plans. Never in the way of it: what fails here is done by
-- the job a few minutes later.
create function private.route_pauses_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.sync_route_pauses();
  return null;
exception when others then
  raise warning 'route pauses not brought up to date: % (%)', sqlerrm, sqlstate;
  return null;
end;
$$;

create trigger route_pause_operator after update on public.operator
  for each row when (old.plan is distinct from new.plan)
  execute function private.route_pauses_changed();
create trigger route_pause_plan after update on public.plan
  for each row when (old.entitlements is distinct from new.entitlements)
  execute function private.route_pauses_changed();
create trigger route_pause_override after insert or update or delete on public.operator_entitlement_override
  for each statement execute function private.route_pauses_changed();
create trigger route_pause_enforced after update on private.billing_setting
  for each row when (old.enforce_limits is distinct from new.enforce_limits)
  execute function private.route_pauses_changed();

-- -----------------------------------------------------------------------------
-- Which follows are paused
-- -----------------------------------------------------------------------------

-- The routes with a timetable that a follow of a stop gets its alerts from:
-- in use, stopping there, seen by the device, with a trip whose calendar is
-- not over. None for a follow of a live trip or a group (no timetable), or a
-- one-day follow whose day is over.
create function private.follow_timetable_routes(p_subscription_id uuid, p_today date)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select distinct r.id
    from public.subscription s
    join public.pattern_stop ps on ps.stop_id = s.stop_id
    join public.trip_pattern p on p.id = ps.pattern_id and p.archived_at is null
    join public.route r on r.id = p.route_id and r.active
    join public.trip t on t.pattern_id = p.id
    join public.service_calendar c on c.id = t.service_calendar_id
   where s.id = p_subscription_id
     and s.scope in ('stop', 'routes', 'trip')
     and (s.scope <> 'trip' or t.id = s.trip_id)
     and (s.scope <> 'routes' or exists (
           select 1 from public.subscription_route sr where sr.subscription_id = s.id and sr.route_id = r.id))
     and (s.on_date is null or s.on_date >= p_today)
     and (c.end_date is null or c.end_date >= p_today)
     and private.device_can_see_route(s.device_id, r.id)
$$;

-- A bus of one of these routes that the follower still sees live today or
-- tomorrow: running (not one left open for more than 12 hours), or planned
-- and not over, with an hour to spare for a late start. Also a single trip
-- along the route, which every plan can have, unless it is for a group.
create function private.follow_has_bus(p_subscription_id uuid, p_route_ids uuid[], p_timezone text, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.subscription s
      join public.trip_instance ti on ti.operator_id = s.operator_id
      left join public.trip_pattern p on p.id = ti.pattern_id
      left join public.trip t on t.id = ti.trip_id
     where s.id = p_subscription_id
       and ti.service_date between (p_now at time zone p_timezone)::date - 1 and (p_now at time zone p_timezone)::date + 1
       and coalesce(p.route_id, ti.route_id) = any (p_route_ids)
       and (s.scope <> 'trip' or ti.trip_id = s.trip_id)
       and (exists (select 1 from public.pattern_stop ps where ps.pattern_id = ti.pattern_id and ps.stop_id = s.stop_id)
            or exists (select 1 from public.trip_instance_stop tis where tis.trip_instance_id = ti.id and tis.stop_id = s.stop_id))
       and (ti.kind = 'scheduled'
            or not exists (select 1 from public.trip_instance_audience a where a.trip_instance_id = ti.id))
       and case ti.status
             when 'active' then coalesce(ti.started_at, ti.updated_at) > p_now - interval '12 hours'
             when 'planned' then
               case when t.id is not null then
                 (ti.service_date::timestamp + make_interval(secs => t.start_time + 3600 + coalesce(
                    (select max(ps.arrival_offset) from public.pattern_stop ps where ps.pattern_id = t.pattern_id), 0)))
                   at time zone p_timezone > p_now
               else ti.service_date >= (p_now at time zone p_timezone)::date
               end
             else false
           end)
$$;

-- The job. p_now: tests only.
create function private.tell_paused_follows(p_now timestamptz default now())
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  o record;
  v_today date;
begin
  perform private.sync_route_pauses(p_now);

  for o in
    select r.operator_id as id, op.timezone
      from private.route_pause r
      join public.operator op on op.id = r.operator_id
     where r.since <= p_now - interval '24 hours'
  loop
    begin
      v_today := (p_now at time zone o.timezone)::date;

      -- The timetable no longer has a bus for the follow: nothing is paused.
      update public.subscription s
         set live_paused_at = null, pause_push_requested_at = null
       where s.operator_id = o.id
         and s.live_paused_at is not null
         and not exists (select 1 from private.follow_timetable_routes(s.id, v_today));

      update public.subscription s
         set live_paused_at = p_now,
             pause_told_at = case when s.created_at > p_now - interval '10 minutes' then p_now else s.pause_told_at end
        from (
          select x.id, array(select private.follow_timetable_routes(x.id, v_today)) as route_ids
            from public.subscription x
           where x.operator_id = o.id
             and x.live_paused_at is null
             and x.stop_id is not null
             and x.scope in ('stop', 'routes', 'trip')
        ) f
       where s.id = f.id
         and s.live_paused_at is null
         and cardinality(f.route_ids) > 0
         and not private.follow_has_bus(s.id, f.route_ids, o.timezone, p_now);

      -- The push, in the daytime. Alerts the rider has paused stay quiet
      -- until they are on again. Without a push target there is nothing to
      -- ask for. Asked again when the engine did not take it.
      if extract(hour from p_now at time zone o.timezone) between 7 and 20 then
        update public.subscription s
           set pause_push_requested_at = p_now
          from public.device d
         where s.operator_id = o.id
           and d.id = s.device_id
           and d.push_token is not null and d.push_token <> ''
           and s.live_paused_at is not null
           and (s.pause_told_at is null or s.pause_told_at < s.live_paused_at - interval '30 days')
           and (s.pause_push_requested_at is null or s.pause_push_requested_at < p_now - interval '3 hours')
           and (s.muted_until is null or s.muted_until <= p_now);
      end if;
    exception when others then
      -- One operator never holds up the others.
      raise warning 'paused follows of operator % not told: % (%)', o.id, sqlerrm, sqlstate;
    end;
  end loop;
end;
$$;

comment on function private.tell_paused_follows(timestamptz) is
  'Every 5 minutes (pg_cron): marks the follows whose routes are paused (subscription.live_paused_at) once the last bus still shown live is over, 24 hours after the change at the earliest, and asks the engine for one push between 07:00 and 21:00 (server#260).';

-- For the engine: one push for all paused follows of a device with an
-- operator. Returns the claimed follows; only a caller that got some pushes.
create function private.claim_pause_push(p_device_id uuid, p_operator_id uuid)
returns integer
language sql
security definer
set search_path = ''
as $$
  with claimed as (
    update public.subscription s
       set pause_told_at = now(), pause_push_requested_at = null
     where s.device_id = p_device_id
       and s.operator_id = p_operator_id
       and s.live_paused_at is not null
       and s.pause_push_requested_at > now() - interval '30 minutes'
    returning 1
  )
  select count(*)::integer from claimed;
$$;

comment on function private.claim_pause_push(uuid, uuid) is
  'For the engine (server#260): claims the push about a device''s paused follows with an operator, once. 0: nothing to send (claimed already, too old, or the routes run again).';

revoke execute on function
  private.subscription_pause_columns(),
  private.operators_without_scheduled_routes(),
  private.sync_route_pauses(timestamptz),
  private.route_pauses_changed(),
  private.follow_timetable_routes(uuid, date),
  private.follow_has_bus(uuid, uuid[], text, timestamptz),
  private.tell_paused_follows(timestamptz),
  private.claim_pause_push(uuid, uuid)
  from public, anon, authenticated;
grant execute on function private.claim_pause_push(uuid, uuid) to service_role;

select cron.schedule('buspilot-tell-paused-follows', '*/5 * * * *', 'select private.tell_paused_follows()');
