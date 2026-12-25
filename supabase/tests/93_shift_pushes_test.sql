-- Reminder and plan change pushes for the crew (server#467,
-- 20270307100000_shift_pushes.sql).
--
-- Operator X (Asia/Tokyo): owner O, drivers A, B. Operator Y: driver F.
-- T is noon in Tokyo two days from now; the engine's functions take the time.
begin;
create extension if not exists pgtap with schema extensions;
select plan(121);

create function pg_temp.u(p text) returns uuid language sql immutable as $$ select ('b9300000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.s(p text) returns uuid language sql immutable as $$ select ('b9310000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.x() returns uuid language sql immutable as $$ select 'a9300000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.y() returns uuid language sql immutable as $$ select 'a9300000-0000-4000-8000-000000000002'::uuid $$;
create function pg_temp.p(p text) returns uuid language sql immutable as $$ select ('c9300000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.bus(p int) returns uuid language sql immutable as $$ select ('d9300000-0000-4000-8000-00000000000' || p)::uuid $$;
-- Local time of X, p_days after today.
create function pg_temp.at(p_days int, p_time time) returns timestamptz language sql stable as $$
  select (((now() at time zone 'Asia/Tokyo')::date + p_days) + p_time) at time zone 'Asia/Tokyo' $$;
create function pg_temp.as_user(p text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(p), 'role', 'authenticated', 'session_id', pg_temp.s(p))::text, true);
  set local role authenticated;
end $$;
create function pg_temp.as_engine() returns void language plpgsql as $$
begin
  reset role;
  perform set_config('request.jwt.claims', '', true);
end $$;
-- What the engine sends at p_now: 'token:kind …'.
create function pg_temp.send(p_now timestamptz) returns text language plpgsql as $$
declare v text;
begin
  perform private.queue_crew_shift_pushes(p_now);
  select string_agg(c.token || ':' || c.kind, ' ' order by c.token, c.kind) into v from private.claim_crew_shift_pushes(200, p_now) c;
  return v;
end $$;
-- The last change was at p_last, the first at p_first.
create function pg_temp.changed(p_first timestamptz, p_last timestamptz) returns void language sql as $$
  update private.planned_shift_change set notify_first = p_first, notify_last = p_last where notify_last is not null $$;
create function pg_temp.plan(p text, p_user text, p_days int, p_from time, p_to time, p_bus int default 1) returns void language sql as $$
  insert into public.planned_shift (id, operator_id, service_date, user_id, vehicle_id, starts_at, ends_at)
  values (pg_temp.p(p), pg_temp.x(), (now() at time zone 'Asia/Tokyo')::date + p_days, pg_temp.u(p_user), pg_temp.bus(p_bus),
          pg_temp.at(p_days, p_from), pg_temp.at(p_days, p_to)) $$;
-- My shifts as the app reads them: 'kind id' or '- id'.
create function pg_temp.mine() returns text language sql as $$
  select string_agg(coalesce(e #>> '{change,kind}', '-') || ' ' || right(e ->> 'id', 2), ', ' order by e ->> 'starts_at', e ->> 'id')
    from jsonb_array_elements(public.my_planned_shifts(pg_temp.x())) e $$;
create function pg_temp.see() returns void language sql as $$
  select public.mark_plan_seen(pg_temp.x(), array(select (e #>> '{change,id}')::uuid from jsonb_array_elements(public.my_planned_shifts(pg_temp.x())) e
                                                   where e #>> '{change,id}' is not null)) $$;

insert into auth.users (id, email, is_anonymous)
select pg_temp.u(k), k || '-93@example.test', false from unnest(array['01', '0a', '0b', '0f']) k;
insert into auth.sessions (id, user_id, created_at, updated_at) select pg_temp.s(k), pg_temp.u(k), now(), now() from unnest(array['01', '0a', '0b', '0f']) k;
insert into public.operator (id, slug, name, timezone) values
  (pg_temp.x(), 'shift-push-x', '{"en": "X"}', 'Asia/Tokyo'), (pg_temp.y(), 'shift-push-y', '{"en": "Y"}', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values
  (pg_temp.x(), pg_temp.u('01'), 'owner'), (pg_temp.x(), pg_temp.u('0a'), 'driver'), (pg_temp.x(), pg_temp.u('0b'), 'driver'),
  (pg_temp.y(), pg_temp.u('0f'), 'driver');
insert into public.vehicle (id, operator_id, name) values (pg_temp.bus(1), pg_temp.x(), 'Bus 1'), (pg_temp.bus(2), pg_temp.x(), 'Bus 2');
insert into private.crew_push_token (session_id, user_id, operator_id, token, language) values
  (pg_temp.s('01'), pg_temp.u('01'), pg_temp.x(), 'tok-o', 'ja'), (pg_temp.s('0a'), pg_temp.u('0a'), pg_temp.x(), 'tok-a', 'ja'),
  (pg_temp.s('0b'), pg_temp.u('0b'), pg_temp.x(), 'tok-b', 'en');

-- ---------------------------------------------------------------- quiet hours
select is(private.quiet_hours_at('2026-12-25 23:00+09', 'Asia/Tokyo', '21:00', '06:00'),
  tstzrange('2026-12-25 21:00+09', '2026-12-26 06:00+09'), 'before midnight');
select is(private.quiet_hours_at('2026-12-26 05:59+09', 'Asia/Tokyo', '21:00', '06:00'),
  tstzrange('2026-12-25 21:00+09', '2026-12-26 06:00+09'), 'after midnight');
select is(private.quiet_hours_at('2026-12-26 06:00+09', 'Asia/Tokyo', '21:00', '06:00'), null, 'over at their end');
select is(private.quiet_hours_at('2026-12-26 01:00+09', 'Asia/Tokyo', '00:00', '05:00'),
  tstzrange('2026-12-26 00:00+09', '2026-12-26 05:00+09'), 'within one day');
select is(private.quiet_hours_at('2026-12-26 01:00+09', 'Asia/Tokyo', null, null), null, 'none');
select is(private.shift_reminder_at('2026-12-26 08:00+09', 60, 'Asia/Tokyo', '21:00', '06:00'), '2026-12-26 07:00+09'::timestamptz, 'an hour before');
select is(private.shift_reminder_at('2026-12-26 05:30+09', 60, 'Asia/Tokyo', '21:00', '06:00'), '2026-12-25 20:00+09'::timestamptz, 'an early one the evening before');
select is(private.shift_reminder_at('2026-12-26 05:30+09', 60, 'Asia/Tokyo', null, null), '2026-12-26 04:30+09'::timestamptz, '… not without quiet hours');

-- ---------------------------------------------------------------- settings
select is((select (crew_reminder_minutes, crew_quiet_from, crew_quiet_to)::text from public.operator where id = pg_temp.x()), '(60,21:00:00,06:00:00)', 'at first: 60 minutes, 21 to 6');
select throws_ok($$ update public.operator set crew_reminder_minutes = 45 where id = pg_temp.x() $$, '23514', null, 'only the offered times');
select throws_ok($$ update public.operator set crew_quiet_to = null where id = pg_temp.x() $$, '23514', null, 'both ends or none');
select throws_ok($$ update public.operator set crew_quiet_to = crew_quiet_from where id = pg_temp.x() $$, '23514', null, 'not all day');
select pg_temp.as_user('01');
select lives_ok($$ update public.operator set crew_quiet_from = null, crew_quiet_to = null, crew_reminder_minutes = null where id = pg_temp.x() $$, 'the owner switches both off');
select lives_ok($$ update public.operator set crew_quiet_from = '21:00', crew_quiet_to = '06:00', crew_reminder_minutes = 60 where id = pg_temp.x() $$, '… and on again');
select pg_temp.as_user('0a');
select is_empty($$ update public.operator set crew_reminder_minutes = 30 where id = pg_temp.x() returning id $$, 'a driver does not');

-- ---------------------------------------------------------------- a new shift
select pg_temp.as_user('01');
select pg_temp.plan('01', '0a', 2, '15:00', '20:00');
select pg_temp.plan('02', '01', 2, '15:00', '20:00', 2);
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '12:00'), pg_temp.at(1, '12:00'));
select is(pg_temp.send(pg_temp.at(1, '12:09')), null, 'waits for more changes');
select is(pg_temp.send(pg_temp.at(1, '12:10')), 'tok-a:plan', 'after ten minutes A is told; the owner planned their own shift and is not');
select is(pg_temp.send(pg_temp.at(1, '12:20')), null, 'once');
select pg_temp.as_user('0a');
select is(pg_temp.mine(), 'new 01', 'A sees it marked as new');
select is(public.my_planned_shifts(pg_temp.x()) #>> '{0,vehicle_name}', 'Bus 1', '… with its bus');
select throws_ok($$ select public.my_planned_shifts(pg_temp.y()) $$, '42501', null, 'not at another operator');
select throws_ok($$ select * from private.planned_shift_change $$, '42501', null, 'the table is not readable');
select pg_temp.as_user('0b');
select is(pg_temp.mine(), null, 'B sees nothing of it');
select pg_temp.as_engine();
create temporary table t_ids as select array_agg(change_id) as ids from private.planned_shift_change;
grant select on t_ids to authenticated;
select pg_temp.as_user('0b');
select public.mark_plan_seen(pg_temp.x(), (select ids from t_ids));
select pg_temp.as_user('0a');
select is(pg_temp.mine(), 'new 01', 'B cannot mark it seen for A');
select pg_temp.see();
select is(pg_temp.mine(), '- 01', 'seen: no mark any more');

-- ---------------------------------------------------------------- moved, undone, bus, note
select pg_temp.as_user('01');
update public.planned_shift set starts_at = pg_temp.at(2, '17:00') where id = pg_temp.p('01');
update public.planned_shift set starts_at = pg_temp.at(2, '15:00') where id = pg_temp.p('01');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '13:00'), pg_temp.at(1, '13:00'));
select is(pg_temp.send(pg_temp.at(1, '14:00')), null, 'moved and back before they heard of it: nothing to tell');
select is((select count(*) from private.planned_shift_change where notify_last is not null)::int, 0, '… and nothing left to push');
select pg_temp.as_user('01');
update public.planned_shift set starts_at = pg_temp.at(2, '16:00') where id = pg_temp.p('01');
select pg_temp.as_user('0a');
select is(public.my_planned_shifts(pg_temp.x()) #>> '{0,change,starts_at}', to_jsonb(pg_temp.at(2, '15:00')) #>> '{}', 'moved: the hours from before');
select pg_temp.as_user('01');
update public.planned_shift set starts_at = pg_temp.at(2, '15:00') where id = pg_temp.p('01');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '13:00'), pg_temp.at(1, '13:00'));
select is(pg_temp.send(pg_temp.at(1, '14:00')), 'tok-a:plan', 'moved back after they read it, though not marked as seen: news');
select pg_temp.as_user('0a');
select is(public.my_planned_shifts(pg_temp.x()) #>> '{0,change,starts_at}', to_jsonb(pg_temp.at(2, '16:00')) #>> '{}', '… and before it was as they read it');
select pg_temp.see();
select pg_temp.as_user('01');
update public.planned_shift set note = 'Bring the key' where id = pg_temp.p('01');
select pg_temp.as_engine();
select is((select count(*) from private.planned_shift_change where notify_last is not null)::int, 0, 'a note is no plan change');
select pg_temp.as_user('01');
update public.planned_shift set vehicle_id = pg_temp.bus(2) where id = pg_temp.p('01');
select pg_temp.as_engine();
-- Edited again and again: 30 minutes after the first change at the latest.
select pg_temp.changed(pg_temp.at(1, '14:00'), pg_temp.at(1, '14:25'));
select is(pg_temp.send(pg_temp.at(1, '14:29')), null, 'still being edited');
select is(pg_temp.send(pg_temp.at(1, '14:30')), 'tok-a:plan', 'another bus; at the latest 30 minutes after the first change');
select pg_temp.as_user('0a');
select is(public.my_planned_shifts(pg_temp.x()) #>> '{0,change,vehicle_name}', 'Bus 1', 'the bus from before');
select pg_temp.see();

-- ---------------------------------------------------------------- given to somebody else, soon
select pg_temp.as_user('01');
update public.planned_shift set user_id = pg_temp.u('0b') where id = pg_temp.p('01');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(2, '12:30'), pg_temp.at(2, '12:30'));
select is(pg_temp.send(pg_temp.at(2, '12:31')), null, 'a shift within three hours: two minutes');
select is(pg_temp.send(pg_temp.at(2, '12:32')), 'tok-a:plan tok-b:plan', 'both are told');
select pg_temp.as_user('0a');
select is(pg_temp.mine(), 'cancelled 01', 'for A it is cancelled');
select ok(public.my_planned_shifts(pg_temp.x())::text not like '%' || pg_temp.u('0b')::text || '%', '… and not said who has it');
select pg_temp.as_user('0b');
select is(pg_temp.mine(), 'new 01', 'for B it is new');
select pg_temp.see();
select pg_temp.as_user('0a');
select pg_temp.see();
select is(pg_temp.mine(), null, 'gone once seen');

-- ---------------------------------------------------------------- reminder
select pg_temp.as_engine();
select is(pg_temp.send(pg_temp.at(2, '13:59')), null, 'no reminder yet');
savepoint before_reminder;
update public.operator set crew_reminder_minutes = 90 where id = pg_temp.x();
select is(pg_temp.send(pg_temp.at(2, '13:59')), 'tok-b:reminder tok-o:reminder', 'the operator''s own time counts');
rollback to before_reminder;
update public.operator set crew_reminder_minutes = null where id = pg_temp.x();
select is(pg_temp.send(pg_temp.at(2, '14:30')), null, 'switched off by the operator');
rollback to before_reminder;
select pg_temp.as_user('0b');
select public.set_crew_push_kinds(pg_temp.x(), p_shift_reminder => false);
select is((select (shift_reminder, plan_changes)::text from public.crew_push_setting), '(f,t)', 'one kind off, the other as it was');
select throws_ok($$ select public.set_crew_push_kinds(pg_temp.y(), false, false) $$, '42501', null, 'only where they work');
select throws_ok($$ update public.crew_push_setting set plan_changes = false $$, '42501', null, 'only through the function');
select pg_temp.as_user('01');
select is_empty($$ select 1 from public.crew_push_setting $$, 'the office does not see it');
select pg_temp.as_engine();
select is(pg_temp.send(pg_temp.at(2, '14:00')), 'tok-o:reminder', 'switched off by B');
rollback to before_reminder;
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by, planned_shift_id) values
  ('e9300000-0000-4000-8000-000000000001', pg_temp.x(), pg_temp.bus(2), 'Bus 2', pg_temp.u('0b'), pg_temp.p('01'));
insert into public.shift_crew (operator_id, shift_id, user_id, role) values
  (pg_temp.x(), 'e9300000-0000-4000-8000-000000000001', pg_temp.u('0b'), 'driver');
select is(pg_temp.send(pg_temp.at(2, '14:00')), 'tok-o:reminder', 'B has started already');
rollback to before_reminder;
select private.queue_crew_shift_pushes(pg_temp.at(2, '14:00'));
update public.planned_shift set starts_at = pg_temp.at(2, '17:00') where id = pg_temp.p('01');
select is((select string_agg(token, ' ') from private.claim_crew_shift_pushes(200, pg_temp.at(2, '14:00'))), 'tok-o', 'moved before it was sent: not sent');
select is(pg_temp.send(pg_temp.at(2, '16:00')), 'tok-b:plan tok-b:reminder', 'at the new time instead');
rollback to before_reminder;
select is(pg_temp.send(pg_temp.at(2, '14:00')), 'tok-b:reminder tok-o:reminder', 'an hour before the shift');
select is(pg_temp.send(pg_temp.at(2, '14:01')), null, 'once');
select is((select count(*) from private.claim_crew_shift_pushes(200, pg_temp.at(2, '15:00')))::int, 0, 'nothing once it began');

-- ---------------------------------------------------------------- at night
select pg_temp.as_user('01');
select pg_temp.plan('03', '0a', 4, '05:30', '09:00');
select pg_temp.as_user('0a');
select pg_temp.see();
select pg_temp.as_engine();
select is(pg_temp.send(pg_temp.at(3, '19:59')), null, 'not yet');
select is(pg_temp.send(pg_temp.at(3, '20:00')), 'tok-a:reminder', 'the reminder for 5:30 comes at 20:00 the evening before');
savepoint night;
select pg_temp.as_user('01');
update public.planned_shift set starts_at = pg_temp.at(4, '07:59') where id = pg_temp.p('03');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(3, '22:00'), pg_temp.at(3, '22:00'));
select is(pg_temp.send(pg_temp.at(3, '22:10')), 'tok-a:plan', 'a change of an early shift comes in the night');
rollback to night;
select pg_temp.as_user('01');
select pg_temp.plan('04', '0a', 4, '08:00', '09:30');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(3, '22:00'), pg_temp.at(3, '22:00'));
select is(pg_temp.send(pg_temp.at(3, '22:10')), null, 'one that starts at 8:00 waits');
select is(pg_temp.send(pg_temp.at(4, '05:59')), null, '… all night');
select is(pg_temp.send(pg_temp.at(4, '06:00')), 'tok-a:plan', '… until six');
rollback to night;
delete from private.crew_shift_push;
select is(pg_temp.send(pg_temp.at(3, '21:00')), null, 'a late engine does not remind in the night');

-- ---------------------------------------------------------------- on a shift
select pg_temp.as_user('01');
update public.planned_shift set vehicle_id = pg_temp.bus(2) where id = pg_temp.p('03');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(3, '10:00'), pg_temp.at(3, '10:00'));
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by) values
  ('e9300000-0000-4000-8000-000000000002', pg_temp.x(), pg_temp.bus(1), 'Bus 1', pg_temp.u('0a'));
insert into public.shift_crew (operator_id, shift_id, user_id, role) values
  (pg_temp.x(), 'e9300000-0000-4000-8000-000000000002', pg_temp.u('0a'), 'driver');
select is(pg_temp.send(pg_temp.at(3, '10:30')), null, 'nothing during an open shift');
update public.shift set ended_at = now(), ended_how = 'by_hand' where id = 'e9300000-0000-4000-8000-000000000002';
select is(pg_temp.send(pg_temp.at(3, '10:31')), 'tok-a:plan', 'after it');
select private.finish_crew_shift_push(push_id, session_id, 'retry', interval '0') from private.crew_shift_push_delivery where result = 'pending';
savepoint retry;
select is((select string_agg(token || attempts, ' ') from private.claim_crew_shift_pushes(200, pg_temp.at(3, '10:32')) where kind = 'plan'), 'tok-a2', 'tried again');
rollback to retry;
select pg_temp.as_user('0a');
select pg_temp.see();
select pg_temp.as_engine();
select is((select count(*) from private.claim_crew_shift_pushes(200, pg_temp.at(3, '10:32')) where kind = 'plan')::int, 0, 'seen in the app meanwhile: not');

-- ---------------------------------------------------------------- how far ahead
select pg_temp.as_user('01');
select pg_temp.plan('05', '0a', 7, '10:00', '12:00');
select pg_temp.plan('06', '0a', 8, '10:00', '12:00');
select pg_temp.as_engine();
select is((select string_agg(right(planned_shift_id::text, 2), ' ') from private.planned_shift_change where notify_last is not null), '05', 'pushed up to 7 days ahead');
select pg_temp.as_user('0a');
select is(pg_temp.mine(), '- 03, new 05, new 06', 'marked in the app further ahead too');
select pg_temp.see();
-- Cancelled and planned again the same.
select pg_temp.as_user('01');
delete from public.planned_shift where id = pg_temp.p('05');
select pg_temp.plan('07', '0a', 7, '10:00', '12:00');
select pg_temp.as_user('0a');
select is(pg_temp.mine(), '- 03, - 07, - 06', 'the same shift again is no change');
select pg_temp.as_user('01');
delete from public.planned_shift where id = pg_temp.p('07');
select pg_temp.as_user('0a');
select is(pg_temp.mine(), '- 03, cancelled 05, - 06', 'cancelled for good: once, as it was');

-- ---------------------------------------------------------------- told, then changed again
savepoint main;
select pg_temp.as_engine();
delete from public.planned_shift;
delete from private.planned_shift_change;
delete from private.crew_shift_push;
select pg_temp.as_user('01');
select pg_temp.plan('31', '0a', 3, '10:00', '12:00');
select pg_temp.as_engine();
delete from private.planned_shift_change;
savepoint one_shift;

select pg_temp.as_user('01');
update public.planned_shift set starts_at = pg_temp.at(3, '09:00') where id = pg_temp.p('31');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '10:00'), pg_temp.at(1, '10:00'));
select is(pg_temp.send(pg_temp.at(1, '10:10')), 'tok-a:plan', 'moved');
select pg_temp.as_user('01');
update public.planned_shift set starts_at = pg_temp.at(3, '10:00') where id = pg_temp.p('31');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '11:00'), pg_temp.at(1, '11:00'));
select is(pg_temp.send(pg_temp.at(1, '11:10')), 'tok-a:plan', 'moved back after the push: another push');
select pg_temp.as_user('0a');
select is(public.my_planned_shifts(pg_temp.x()) #>> '{0,change,starts_at}', to_jsonb(pg_temp.at(3, '09:00')) #>> '{}', '… marked, with the hours they were told');
rollback to one_shift;

-- A new one, told and cancelled before they looked.
select pg_temp.as_user('01');
select pg_temp.plan('32', '0a', 4, '10:00', '12:00');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '10:00'), pg_temp.at(1, '10:00'));
select is(pg_temp.send(pg_temp.at(1, '10:10')), 'tok-a:plan', 'a new one');
select pg_temp.as_user('01');
delete from public.planned_shift where id = pg_temp.p('32');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '11:00'), pg_temp.at(1, '11:00'));
select is(pg_temp.send(pg_temp.at(1, '11:10')), 'tok-a:plan', 'cancelled after the push: told');
select pg_temp.as_user('0a');
select is(pg_temp.mine(), '- 31, cancelled 32', '… and listed as cancelled');
rollback to one_shift;

-- Cancelled and planned again the same, then cancelled for good.
select pg_temp.as_user('01');
delete from public.planned_shift where id = pg_temp.p('31');
select pg_temp.plan('33', '0a', 3, '10:00', '12:00');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '10:00'), pg_temp.at(1, '10:00'));
select is(pg_temp.send(pg_temp.at(1, '10:10')), null, 'planned again the same: nothing to tell');
select pg_temp.as_user('01');
delete from public.planned_shift where id = pg_temp.p('33');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '11:00'), pg_temp.at(1, '11:00'));
select is(pg_temp.send(pg_temp.at(1, '11:10')), 'tok-a:plan', 'then cancelled for good: told');
rollback to one_shift;

-- Told that it is cancelled, then planned again the same.
select pg_temp.as_user('01');
delete from public.planned_shift where id = pg_temp.p('31');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '10:00'), pg_temp.at(1, '10:00'));
select is(pg_temp.send(pg_temp.at(1, '10:10')), 'tok-a:plan', 'cancelled: told');
select pg_temp.as_user('01');
select pg_temp.plan('33', '0a', 3, '10:00', '12:00');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '11:00'), pg_temp.at(1, '11:00'));
select is(pg_temp.send(pg_temp.at(1, '11:10')), 'tok-a:plan', 'planned again after that: told');
select pg_temp.as_user('0a');
select is(pg_temp.mine(), 'new 33', '… and marked as new');
select pg_temp.as_user('01');
delete from public.planned_shift where id = pg_temp.p('33');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '12:00'), pg_temp.at(1, '12:00'));
select is(pg_temp.send(pg_temp.at(1, '12:10')), 'tok-a:plan', '… and cancelled once more: told');
select pg_temp.as_user('0a');
select is(pg_temp.mine(), 'cancelled 33', '… once in the list');
rollback to one_shift;

-- The same when they read it in the app instead, without marking it as seen.
select pg_temp.as_user('01');
delete from public.planned_shift where id = pg_temp.p('31');
select pg_temp.as_user('0a');
select is(pg_temp.mine(), 'cancelled 31', 'read as cancelled');
select pg_temp.as_user('01');
select pg_temp.plan('33', '0a', 3, '10:00', '12:00');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '11:00'), pg_temp.at(1, '11:00'));
select is(pg_temp.send(pg_temp.at(1, '11:10')), 'tok-a:plan', 'planned again after they read it: told');
select pg_temp.as_user('0a');
select is(pg_temp.mine(), 'new 33', '… and marked as new');
rollback to one_shift;

-- Cancelled just before its start: it has begun when the push is due.
select pg_temp.as_user('01');
delete from public.planned_shift where id = pg_temp.p('31');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(3, '09:59'), pg_temp.at(3, '09:59'));
select is(pg_temp.send(pg_temp.at(3, '10:01')), 'tok-a:plan', 'cancelled a minute before it: told');
rollback to one_shift;

-- The one they are driving is taken out of the plan.
select pg_temp.as_engine();
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by, planned_shift_id, started_at) values
  ('e9300000-0000-4000-8000-000000000006', pg_temp.x(), pg_temp.bus(1), 'Bus 1', pg_temp.u('0a'), pg_temp.p('31'), pg_temp.at(3, '09:55'));
insert into public.shift_crew (operator_id, shift_id, user_id, role) values
  (pg_temp.x(), 'e9300000-0000-4000-8000-000000000006', pg_temp.u('0a'), 'driver');
select pg_temp.as_user('01');
delete from public.planned_shift where id = pg_temp.p('31');
select pg_temp.as_engine();
update public.shift set ended_at = pg_temp.at(3, '11:00'), ended_how = 'by_hand' where id = 'e9300000-0000-4000-8000-000000000006';
select pg_temp.changed(pg_temp.at(3, '10:30'), pg_temp.at(3, '10:30'));
select is(pg_temp.send(pg_temp.at(3, '11:01')), null, 'a shift they drove is not reported as cancelled');
rollback to one_shift;

-- Nobody told, nothing told: without a phone the change stays as they saw it.
delete from private.crew_push_token where user_id = pg_temp.u('0a');
select pg_temp.as_user('01');
update public.planned_shift set starts_at = pg_temp.at(3, '09:00') where id = pg_temp.p('31');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '10:00'), pg_temp.at(1, '10:00'));
select private.queue_crew_shift_pushes(pg_temp.at(1, '10:10'));
select is((select count(*) from private.crew_shift_push)::int, 0, 'no phone, no push');
select pg_temp.as_user('01');
update public.planned_shift set starts_at = pg_temp.at(3, '10:00') where id = pg_temp.p('31');
select pg_temp.as_user('0a');
select is(pg_temp.mine(), '- 31', '… and no mark for hours they never heard of');
rollback to one_shift;

-- One person's trouble does not stop the others.
select pg_temp.as_engine();
create function pg_temp.fail() returns trigger language plpgsql as $$ begin raise exception 'no'; end $$;
create trigger fail before insert on private.crew_shift_push for each row when (new.user_id = 'b9300000-0000-4000-8000-00000000000a') execute function pg_temp.fail();
select pg_temp.as_user('01');
select pg_temp.plan('36', '0a', 4, '10:00', '12:00');
select pg_temp.plan('37', '0b', 4, '10:00', '12:00', 2);
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '10:00'), pg_temp.at(1, '10:00'));
select is(pg_temp.send(pg_temp.at(1, '10:10')), 'tok-b:plan', 'an error for one person leaves the others theirs');
rollback to one_shift;

-- Given away; who has it now starts it.
select pg_temp.as_user('01');
update public.planned_shift set user_id = pg_temp.u('0b') where id = pg_temp.p('31');
select pg_temp.as_engine();
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by, planned_shift_id) values
  ('e9300000-0000-4000-8000-000000000003', pg_temp.x(), pg_temp.bus(1), 'Bus 1', pg_temp.u('0b'), pg_temp.p('31'));
select pg_temp.as_user('0a');
select is(pg_temp.mine(), 'cancelled 31', 'still cancelled for A once B has started it');
select pg_temp.as_user('0b');
select is(pg_temp.mine(), '- 31', '… and no news for B');
rollback to one_shift;

-- ---------------------------------------------------------------- looked at again right before sending
select pg_temp.as_user('01');
update public.planned_shift set vehicle_id = pg_temp.bus(2) where id = pg_temp.p('31');
select pg_temp.as_engine();
select pg_temp.changed(pg_temp.at(1, '10:00'), pg_temp.at(1, '10:00'));
savepoint before_queue;
insert into public.crew_push_setting (operator_id, user_id, plan_changes) values (pg_temp.x(), pg_temp.u('0a'), false);
select is(pg_temp.send(pg_temp.at(1, '10:10')), null, 'plan changes switched off');
select is((select count(*) from private.crew_shift_push)::int, 0, '… so none is made');
rollback to before_queue;
select private.queue_crew_shift_pushes(pg_temp.at(1, '10:10'));
savepoint queued;
create function pg_temp.claimed(p_now timestamptz) returns text language sql as $$
  select string_agg(token || ':' || kind, ' ' order by token) from private.claim_crew_shift_pushes(200, p_now) $$;
select is(pg_temp.claimed(pg_temp.at(1, '10:11')), 'tok-a:plan', 'goes out');
rollback to queued;
create function pg_temp.claimed(p_now timestamptz) returns text language sql as $$
  select string_agg(token || ':' || kind, ' ' order by token) from private.claim_crew_shift_pushes(200, p_now) $$;
savepoint queued_2;
insert into public.crew_push_setting (operator_id, user_id, plan_changes) values (pg_temp.x(), pg_temp.u('0a'), false);
select is(pg_temp.claimed(pg_temp.at(1, '10:11')), null, 'not when switched off meanwhile');
rollback to queued_2;
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by) values
  ('e9300000-0000-4000-8000-000000000004', pg_temp.x(), pg_temp.bus(1), 'Bus 1', pg_temp.u('0a'));
insert into public.shift_crew (operator_id, shift_id, user_id, role) values
  (pg_temp.x(), 'e9300000-0000-4000-8000-000000000004', pg_temp.u('0a'), 'driver');
select is(pg_temp.claimed(pg_temp.at(1, '10:11')), null, 'not on a shift that began meanwhile');
rollback to queued_2;
delete from auth.sessions where id = pg_temp.s('0a');
select is(pg_temp.claimed(pg_temp.at(1, '10:11')), null, 'not to a sign-in that is over');
rollback to queued_2;
select is(pg_temp.claimed(pg_temp.at(1, '22:00')), null, 'not in the quiet hours');
select is(pg_temp.claimed(pg_temp.at(2, '06:00')), 'tok-a:plan', '… but after them');
rollback to queued_2;
-- Another sign-in after the first one got it; one from before gets it still.
select private.finish_crew_shift_push(c.push_id, c.session_id, 'sent') from private.claim_crew_shift_pushes(200, pg_temp.at(1, '10:11')) c;
insert into auth.sessions (id, user_id, created_at, updated_at) values
  (pg_temp.s('1a'), pg_temp.u('0a'), pg_temp.at(1, '10:20'), now()), (pg_temp.s('2a'), pg_temp.u('0a'), pg_temp.at(1, '09:00'), now());
insert into private.crew_push_token (session_id, user_id, operator_id, token) values
  (pg_temp.s('1a'), pg_temp.u('0a'), pg_temp.x(), 'tok-later'), (pg_temp.s('2a'), pg_temp.u('0a'), pg_temp.x(), 'tok-tablet');
select is(pg_temp.claimed(pg_temp.at(1, '10:30')), 'tok-tablet:plan', 'not once more to a later sign-in');
rollback to one_shift;

-- ---------------------------------------------------------------- reminder: late shift, late planning
-- The shift tomorrow at 5:30 is due at 20:00, but the person drives until 21:40.
select pg_temp.as_engine();
select pg_temp.plan('34', '0a', 2, '05:30', '09:00');
delete from private.planned_shift_change;
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by, started_at) values
  ('e9300000-0000-4000-8000-000000000005', pg_temp.x(), pg_temp.bus(1), 'Bus 1', pg_temp.u('0a'), now());
insert into public.shift_crew (operator_id, shift_id, user_id, role) values
  (pg_temp.x(), 'e9300000-0000-4000-8000-000000000005', pg_temp.u('0a'), 'driver');
select is(pg_temp.send(pg_temp.at(1, '21:39')), null, 'no reminder while driving');
update public.shift set ended_at = pg_temp.at(1, '21:40'), ended_how = 'by_hand' where id = 'e9300000-0000-4000-8000-000000000005';
savepoint ended;
select is(pg_temp.send(pg_temp.at(1, '21:41')), 'tok-a:reminder', 'right after the late shift, though quiet hours began');
rollback to ended;
select is(pg_temp.send(pg_temp.at(1, '22:11')), null, '… not half an hour later');
rollback to one_shift;

-- Quiet nearly all day: the reminder comes more than a day ahead.
update public.operator set crew_reminder_minutes = 120, crew_quiet_from = '09:30', crew_quiet_to = '08:30' where id = pg_temp.x();
select is(pg_temp.send(pg_temp.at(2, '08:30')), 'tok-a:reminder', 'long quiet hours');
rollback to one_shift;

update public.operator set crew_quiet_from = null, crew_quiet_to = null where id = pg_temp.x();
insert into public.planned_shift (id, operator_id, service_date, user_id, vehicle_id, starts_at, ends_at) values
  (pg_temp.p('35'), pg_temp.x(), (now() at time zone 'Asia/Tokyo')::date, pg_temp.u('0a'), pg_temp.bus(1), now() + interval '50 minutes', now() + interval '3 hours');
insert into private.planned_shift_change (planned_shift_id, user_id, operator_id, had, notify_first, notify_last) values (pg_temp.p('35'), pg_temp.u('0a'), pg_temp.x(), false, now(), now())
  on conflict (planned_shift_id, user_id) do update set notify_first = now(), notify_last = now();
select is(pg_temp.send(now()), null, 'planned after the reminder was due: the plan change says it');
savepoint undone;
delete from private.planned_shift_change;
select is(pg_temp.send(now()), null, '… nor when they planned it themselves or saw it in the app');
rollback to undone;
select is(pg_temp.send(now() + interval '2 minutes'), 'tok-a:plan', '… it does');
select is(pg_temp.send(now() + interval '3 minutes'), null, '… and no reminder on top');
rollback to undone;
-- Moved and moved back; another shift of theirs has news.
update private.planned_shift_change c set had = true, was_starts_at = ps.starts_at, was_ends_at = ps.ends_at, was_vehicle_id = ps.vehicle_id
  from public.planned_shift ps where ps.id = c.planned_shift_id and c.planned_shift_id = pg_temp.p('35');
select pg_temp.as_user('01');
update public.planned_shift set vehicle_id = pg_temp.bus(2) where id = pg_temp.p('31');
select pg_temp.as_engine();
select is(pg_temp.send(now() + interval '10 minutes'), 'tok-a:plan', 'moved and back: the push is about another shift …');
select is(pg_temp.send(now() + interval '11 minutes'), 'tok-a:reminder', '… so the reminder comes');
rollback to undone;
delete from private.planned_shift_change;
savepoint late_plan;
insert into public.crew_push_setting (operator_id, user_id, plan_changes) values (pg_temp.x(), pg_temp.u('0a'), false);
select is(pg_temp.send(now()), 'tok-a:reminder', '… unless those are switched off');
rollback to late_plan;
alter table public.planned_shift disable trigger planned_shift_start_set;
update public.planned_shift set start_set_at = now() - interval '1 day' where id = pg_temp.p('35');
alter table public.planned_shift enable trigger planned_shift_start_set;
update public.planned_shift set note = 'x', vehicle_id = pg_temp.bus(2) where id = pg_temp.p('35');
delete from private.planned_shift_change;
select is(pg_temp.send(now()), 'tok-a:reminder', 'another bus or note does not drop a due reminder');
rollback to main;

-- ---------------------------------------------------------------- the weekly plan
select pg_temp.as_engine();
delete from private.planned_shift_change;
select pg_temp.as_user('01');
select public.save_weekly_shift(pg_temp.x(), 127, 18000 * 2, 18000 * 2 + 3600, p_user_id => pg_temp.u('0b'), p_skip_national_holidays => false);
select pg_temp.as_engine();
select cmp_ok((select count(*) from private.planned_shift_change where user_id = pg_temp.u('0b') and notify_last is not null)::int, '>=', 7, 'many days at once …');
select pg_temp.changed(pg_temp.at(0, '10:00'), pg_temp.at(0, '10:00'));
select is(pg_temp.send(pg_temp.at(0, '12:00')), 'tok-b:plan', '… one push');
delete from public.planned_shift where user_id = pg_temp.u('0b') and service_date >= (now() at time zone 'Asia/Tokyo')::date + 12;
delete from private.planned_shift_change;
select private.fill_planned_shifts(pg_temp.x(), now());
select is((select string_agg((ps.service_date - (now() at time zone 'Asia/Tokyo')::date) || coalesce(' push' || c.notify_last, ''), ', ')
             from private.planned_shift_change c join public.planned_shift ps on ps.id = c.planned_shift_id), '12',
  'the day the job adds every night is no news; another one is, too far ahead for a push');

-- ---------------------------------------------------------------- a new target, leaving, clearing up
update private.crew_shift_push_delivery set result = 'invalid_token' where session_id = pg_temp.s('0b');
select pg_temp.as_user('0b');
select public.register_crew_push(pg_temp.x(), 'tok-b2', 'en');
select pg_temp.as_engine();
select is((select count(*) from private.crew_shift_push_delivery where session_id = pg_temp.s('0b'))::int, 0, 'a new target may take what the old one could not');
select lives_ok($$ delete from public.staff_role where operator_id = pg_temp.x() and user_id = pg_temp.u('0b') $$, 'somebody with planned shifts leaves');
select is((select count(*) from private.planned_shift_change where user_id = pg_temp.u('0b')) + (select count(*) from private.crew_shift_push where user_id = pg_temp.u('0b')), 0::bigint, '… and nothing of theirs stays');
insert into private.planned_shift_change (planned_shift_id, user_id, operator_id, had, was_starts_at, was_ends_at, changed_at) values
  (pg_temp.p('21'), pg_temp.u('0a'), pg_temp.x(), true, now() - interval '3 days', now() - interval '2 days', now() - interval '3 days'),
  (pg_temp.p('22'), pg_temp.u('0a'), pg_temp.x(), true, now() + interval '3 days', now() + interval '4 days', now() - interval '3 days');
insert into private.planned_shift_change (planned_shift_id, user_id, operator_id, had, told_had, told_starts_at, told_ends_at, changed_at) values
  (pg_temp.p('23'), pg_temp.u('0a'), pg_temp.x(), false, true, now() + interval '3 days', now() + interval '4 days', now() - interval '3 days');
select private.purge_crew_messages();
select is((select string_agg(right(planned_shift_id::text, 2), ' ' order by planned_shift_id) from private.planned_shift_change), '22 23', 'the purge deletes changes of shifts that are over');
select lives_ok($$ delete from public.operator where id = pg_temp.x() $$, 'an operator with planned shifts is deleted');

select * from finish();
rollback;
