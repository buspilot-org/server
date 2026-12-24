-- The last planned stops of a live trip in any order (server#120).
--
-- A club's bus comes back from an away game and drops children at two
-- stops; which one comes first is decided on the way. The engine follows
-- planned stops in order, so going to the last one first closed the other
-- as passed and ended the trip.
--
-- trip_instance_stop.any_order marks the last planned stops of a trip that
-- the bus serves in any order (engine/README.md, "Stops in any order"): the
-- engine takes whichever of them the bus comes to next and keeps the others
-- open. Staff set it when they plan the trip; the driver has nothing to do.
--
-- save_live_trip takes any_order per stop in p_stops:
--   - left out (a client that does not know it): a stop that stays keeps its
--     mark, a new one has none. If the marked stops are then no longer the
--     last ones, the marks before the last unmarked stop are removed (once
--     the bus has reached one of them, a new last stop is marked instead).
--   - given for at least one stop: the marked stops must be the last ones
--     and not include the first stop, else the save is refused (22023).
-- One marked stop alone means the same as none.
--
-- Once the bus has reached one of the marked stops, the marks stay: taking
-- them off would count the stops it left out so far as passed. For the same
-- reason a stop added or replaced then must be marked too.
--
-- Deploy order: an engine from before this migration ignores the column. An
-- engine that knows it needs the column: until the migration is applied, its
-- loads of trips fail and are tried again.

alter table public.trip_instance_stop
  add column any_order boolean not null default false;

comment on column public.trip_instance_stop.any_order is
  'One of the last planned stops, which the bus serves in any order (server#120). Only the marked stops at the end of the trip count, never its first stop.';

-- As in 20261126100300_trip_access.sql, plus the rule for any_order.
create or replace function private.trip_instance_stop_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind public.trip_instance_kind;
  v_pattern_id uuid;
begin
  if tg_op = 'UPDATE' and (
       new.trip_instance_id <> old.trip_instance_id
       or new.operator_id <> old.operator_id
       or new.stop_sequence <> old.stop_sequence
     ) then
    raise exception 'planned stops cannot move to another trip or position; delete and insert instead'
      using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and new.stop_id <> old.stop_id and exists (
       select 1 from public.stop_event se
        where se.trip_instance_id = old.trip_instance_id
          and se.stop_sequence = old.stop_sequence
          and se.state not in ('upcoming', 'approaching')
     ) then
    raise exception 'the bus has already reached or passed this stop; it cannot be replaced'
      using errcode = 'check_violation';
  end if;
  if not new.any_order and (tg_op = 'INSERT' or old.any_order) and exists (
       select 1
         from public.trip_instance_stop tis
         join public.stop_event se
           on se.trip_instance_id = tis.trip_instance_id and se.stop_sequence = tis.stop_sequence
        where tis.trip_instance_id = new.trip_instance_id
          and tis.any_order
          and se.state not in ('upcoming', 'approaching')
     ) then
    raise exception 'the bus has already reached one of the stops in any order; their order stays open'
      using errcode = 'check_violation';
  end if;
  select ti.kind, ti.pattern_id into v_kind, v_pattern_id
    from public.trip_instance ti where ti.id = new.trip_instance_id;
  if v_kind is distinct from 'live' or v_pattern_id is not null then
    raise exception 'planned stops are for live trips without a pattern' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

-- The engine's change log (20270201100000_engine_change_log.sql) lists the
-- columns it sends. A column list is changed by taking the table out and
-- adding it again; in one transaction, so no change is missed.
alter publication buspilot_engine drop table public.trip_instance_stop;
alter publication buspilot_engine add table public.trip_instance_stop (
    trip_instance_id, stop_sequence, stop_id, planned_arrival, planned_departure, any_order
  );

-- save_live_trip (20270214100000_live_trip_planned_start.sql). Edited in
-- place, so other changes to the function stay. Same arguments; every piece
-- of text replaced must be there exactly once.
do $migration$
declare
  v_def text := pg_get_functiondef('public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb, timestamptz, uuid, timestamptz)'::regprocedure);
  v_edit record;
begin
  for v_edit in
    select * from (values
      -- New stops.
      ('operator_id, trip_instance_id, stop_sequence, stop_id, planned_arrival, planned_departure
    )
    select v_operator_id, v_id, x.stop_sequence, x.stop_id, x.planned_arrival, x.planned_departure
      from jsonb_to_recordset(p_stops)
        as x(stop_id uuid, stop_sequence integer, planned_arrival timestamptz, planned_departure timestamptz)',
       'operator_id, trip_instance_id, stop_sequence, stop_id, planned_arrival, planned_departure, any_order
    )
    select v_operator_id, v_id, x.stop_sequence, x.stop_id, x.planned_arrival, x.planned_departure,
           coalesce(x.any_order,
             -- The bus has reached one of the stops in any order: a new last stop is one too.
             exists (
               select 1
                 from public.trip_instance_stop m
                 join public.stop_event se
                   on se.trip_instance_id = m.trip_instance_id and se.stop_sequence = m.stop_sequence
                where m.trip_instance_id = v_id and m.any_order
                  and se.state not in (''upcoming'', ''approaching''))
             and x.stop_sequence > (
               select max(u.stop_sequence) from public.trip_instance_stop u
                where u.trip_instance_id = v_id and not u.any_order),
             false)
      from jsonb_to_recordset(p_stops)
        as x(stop_id uuid, stop_sequence integer, planned_arrival timestamptz, planned_departure timestamptz, any_order boolean)'),
      -- Stops that stay.
      ('           planned_departure = x.planned_departure
      from jsonb_to_recordset(p_stops)
        as x(stop_id uuid, stop_sequence integer, planned_arrival timestamptz, planned_departure timestamptz)',
       '           planned_departure = x.planned_departure,
           any_order = coalesce(x.any_order, tis.any_order)
      from jsonb_to_recordset(p_stops)
        as x(stop_id uuid, stop_sequence integer, planned_arrival timestamptz, planned_departure timestamptz, any_order boolean)'),
      ('            or tis.planned_departure is distinct from x.planned_departure);
',
       '            or tis.planned_departure is distinct from x.planned_departure
            or tis.any_order <> coalesce(x.any_order, tis.any_order));

    -- Stops in any order (server#120) are the last ones, never the first.
    if exists (
      select 1
        from public.trip_instance_stop tis
       where tis.trip_instance_id = v_id
         and tis.any_order
         and tis.stop_sequence <= (
           select greatest(min(f.stop_sequence), max(f.stop_sequence) filter (where not f.any_order))
             from public.trip_instance_stop f
            where f.trip_instance_id = v_id
         )
    ) then
      if exists (select 1 from jsonb_to_recordset(p_stops) as x(any_order boolean) where x.any_order is not null) then
        raise exception ''only the last planned stops can be in any order, not the first stop''
          using errcode = ''invalid_parameter_value'';
      end if;
      -- A client that does not know any_order added or moved stops.
      update public.trip_instance_stop tis
         set any_order = false
       where tis.trip_instance_id = v_id
         and tis.any_order
         and tis.stop_sequence <= (
           select greatest(min(f.stop_sequence), max(f.stop_sequence) filter (where not f.any_order))
             from public.trip_instance_stop f
            where f.trip_instance_id = v_id
         );
    end if;
'),
      -- The end of the trip: in any order, the latest time of these stops.
      ('               (select coalesce(tis.planned_arrival, tis.planned_departure)
                  from public.trip_instance_stop tis',
       '               (select case
                         when tis.any_order then
                           (select max(coalesce(g.planned_arrival, g.planned_departure))
                              from public.trip_instance_stop g
                             where g.trip_instance_id = ti.id and g.any_order)
                         else coalesce(tis.planned_arrival, tis.planned_departure)
                       end
                  from public.trip_instance_stop tis'),
      -- What is returned.
      ('                 ''planned_departure'', tis.planned_departure
',
       '                 ''planned_departure'', tis.planned_departure,
                 ''any_order'', tis.any_order
')
    ) as e (old_text, new_text)
  loop
    if length(v_def) - length(replace(v_def, v_edit.old_text, '')) <> length(v_edit.old_text) then
      raise exception 'save_live_trip is not as expected: add any_order by hand (%)', v_edit.old_text;
    end if;
    v_def := replace(v_def, v_edit.old_text, v_edit.new_text);
  end loop;
  execute v_def;
end;
$migration$;

comment on function public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb, timestamptz, uuid, timestamptz) is
  'Creates or updates a live trip with its planned stops, audiences and earliest start in one transaction (caller''s rights: editors, drivers of the vehicle). p_stops: stop_id, stop_sequence, planned_arrival, planned_departure, any_order (the last stops, served in any order; left out keeps it). p_not_before: null keeps it, -infinity removes it. p_pattern_id: a new trip follows this pattern (then no planned stops; its route is the pattern''s). p_planned_start: only on a pattern, when the trip should start; null keeps it, -infinity removes it. Returns the saved trip, stops and audiences.';
