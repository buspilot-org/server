-- A start check whose reply was lost, sent again with the shift
-- (20270306130000_attach_start_check.sql, server#470).
--
-- Fixture
--   operator A: owner OW, drivers D1, D2 (V1, V2)
--   V1, V2 (sign-in), two start checklists (C1, C2)
begin;
create extension if not exists pgtap with schema extensions;
select plan(38);

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b9300000-0000-4000-8000-0000000000a1', 'ow-asc@example.test', false, '{}'),
  ('b9300000-0000-4000-8000-0000000000d1', 'd1-asc@example.test', false, '{}'),
  ('b9300000-0000-4000-8000-0000000000d2', 'd2-asc@example.test', false, '{}'),
  ('b9300000-0000-4000-8000-000000000051', 'bus-asc@bus-screen.buspilot.invalid', false, '{}');
insert into public.operator (id, slug, name) values
  ('a9300000-0000-4000-8000-000000000001', 'attach-check-test', '{"en": "A"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a9300000-0000-4000-8000-000000000001', 'b9300000-0000-4000-8000-0000000000a1', 'owner'),
  ('a9300000-0000-4000-8000-000000000001', 'b9300000-0000-4000-8000-0000000000d1', 'driver'),
  ('a9300000-0000-4000-8000-000000000001', 'b9300000-0000-4000-8000-0000000000d2', 'driver');
insert into public.vehicle (id, operator_id, name, sign_in_required) values
  ('a9310000-0000-4000-8000-000000000001', 'a9300000-0000-4000-8000-000000000001', 'V1', true),
  ('a9310000-0000-4000-8000-000000000002', 'a9300000-0000-4000-8000-000000000001', 'V2', true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id)
select 'a9300000-0000-4000-8000-000000000001', u, v from (values
  ('b9300000-0000-4000-8000-0000000000d1'::uuid, 'a9310000-0000-4000-8000-000000000001'::uuid),
  ('b9300000-0000-4000-8000-0000000000d1', 'a9310000-0000-4000-8000-000000000002'),
  ('b9300000-0000-4000-8000-0000000000d2', 'a9310000-0000-4000-8000-000000000001'),
  ('b9300000-0000-4000-8000-0000000000d2', 'a9310000-0000-4000-8000-000000000002')) x(u, v);
insert into public.checklist (id, operator_id, name, moment) values
  ('a9320000-0000-4000-8000-000000000001', 'a9300000-0000-4000-8000-000000000001', '{"en": "C1"}', 'shift_start'),
  ('a9320000-0000-4000-8000-000000000002', 'a9300000-0000-4000-8000-000000000001', '{"en": "C2"}', 'shift_start'),
  ('a9320000-0000-4000-8000-000000000003', 'a9300000-0000-4000-8000-000000000001', '{"en": "C3, at the end"}', 'shift_end');
insert into public.checklist_item (id, operator_id, checklist_id, label, kind, required, expected, blocks_start) values
  ('a9330000-0000-4000-8000-000000000001', 'a9300000-0000-4000-8000-000000000001', 'a9320000-0000-4000-8000-000000000001',
   '{"en": "Fit to drive"}', 'yes_no', true, 'true', true);

create function pg_temp.as_user(p text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', 'b9300000-0000-4000-8000-0000000000' || p, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.v(n integer) returns uuid language sql as $$ select ('a9310000-0000-4000-8000-00000000000' || n)::uuid $$;
create function pg_temp.c(n integer) returns uuid language sql as $$ select ('a9320000-0000-4000-8000-00000000000' || n)::uuid $$;
create function pg_temp.s(n integer) returns uuid language sql as $$ select ('a9340000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.r(n integer) returns uuid language sql as $$ select ('a9350000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
-- A start sent later: shift n on vehicle v, five minutes ago by a phone's
-- clock that runs slow.
create function pg_temp.late(n integer, v integer, p text) returns jsonb language sql as $$
  select public.start_shift(pg_temp.v(v), 'PHONE-ASC-' || p || '-00000', null, false, pg_temp.s(n), now() - interval '5 minutes')
$$;
-- Run n of checklist c on vehicle v.
create function pg_temp.run(n integer, p_shift uuid default null, c integer default 1, v integer default 1, p_ok boolean default true)
returns jsonb language sql as $$
  select public.submit_checklist(pg_temp.c(c), pg_temp.v(v),
    case when c = 1 then jsonb_build_object('a9330000-0000-4000-8000-000000000001', p_ok) else '{}' end,
    p_shift, null, null, pg_temp.r(n), now() - interval '6 minutes')
$$;
create function pg_temp.shift_of(n integer) returns uuid language sql security definer as $$
  select shift_id from public.checklist_record where client_id = pg_temp.r(n)
$$;
create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated;
grant execute on all functions in schema pg_temp to authenticated;
set local role authenticated;

-- -----------------------------------------------------------------------------
-- The reply was lost, the phone's clock is slow
-- -----------------------------------------------------------------------------

select pg_temp.as_user('d1');
insert into t values ('first', pg_temp.run(1));
insert into t select 'before', to_jsonb(r) from public.checklist_record r where client_id = pg_temp.r(1);
insert into t values ('start', pg_temp.late(1, 1, 'D1'));
select is((select val ->> 'status' from t where key = 'start'), 'started', 'the start arrives later');
select ok((select val -> 'checklists' from t where key = 'start') @> to_jsonb(pg_temp.c(1)), 'the check looks later than the start: still asked for');
select is(pg_temp.shift_of(1), null, '… and without a shift');

insert into t select 'again', pg_temp.run(1, pg_temp.s(1), p_ok => false);
select is((select val from t where key = 'again'), (select val from t where key = 'first'), 'sent again with the shift: the first run''s result');
select is(pg_temp.shift_of(1), pg_temp.s(1), '… and the check belongs to the shift');
select is((select to_jsonb(r) - 'shift_id' from public.checklist_record r where client_id = pg_temp.r(1)),
  (select val - 'shift_id' from t where key = 'before'), 'nothing else in the record changed');
select is((select count(*) from public.checklist_record where user_id = 'b9300000-0000-4000-8000-0000000000d1'), 1::bigint, 'one record');
select is(pg_temp.run(1, pg_temp.s(1)), (select val from t where key = 'first'), 'sent once more: the same result');

-- A failed check is kept with its shift too; it stays failed.
insert into t values ('failed', pg_temp.run(2, null, p_ok => false));
select is((select val ->> 'blocking_failed' from t where key = 'failed'), 'true', 'fixture: a failed check');
select is(pg_temp.run(2, pg_temp.s(1)), (select val from t where key = 'failed'), 'a failed check is attached and stays failed');
select is(pg_temp.shift_of(2), pg_temp.s(1), '… to the shift');

-- The end arrived first.
insert into t values ('c2', pg_temp.run(3, null, 2));
select is(public.end_shift(pg_temp.s(1), now() - interval '1 minute') ->> 'status', 'ended', 'the shift ends');
select is(pg_temp.run(3, pg_temp.s(1), 2), (select val from t where key = 'c2'), 'a check of an ended shift is attached');
select is(pg_temp.shift_of(3), pg_temp.s(1), '… to that shift');

-- -----------------------------------------------------------------------------
-- Everything else stays refused, and changes nothing
-- -----------------------------------------------------------------------------

select lives_ok($$ select pg_temp.run(4) $$, 'fixture: D1''s check on V1 without a shift');
select is(pg_temp.late(2, 2, 'D1') ->> 'status', 'started', 'fixture: D1''s shift on V2');
select pg_temp.as_user('d2');
select is(pg_temp.late(3, 1, 'D2') ->> 'status', 'started', 'fixture: D2''s shift on V1');

select throws_ok($$ select pg_temp.run(4, pg_temp.s(3)) $$, '23505', 'checklist run ID already used', 'another person''s run, on their own shift');
select pg_temp.as_user('d1');
select throws_ok($$ select pg_temp.run(4, pg_temp.s(1), 2) $$, '23505', 'checklist run ID already used', 'another checklist');
select throws_ok($$ select pg_temp.run(4, pg_temp.s(2), 1, 2) $$, '23505', 'checklist run ID already used', 'another vehicle, with a shift there');
select throws_ok($$ select pg_temp.run(4, pg_temp.s(2)) $$, '23505', 'checklist run ID already used', 'a shift on another vehicle');
select throws_ok($$ select pg_temp.run(4, pg_temp.s(3)) $$, '23505', 'checklist run ID already used', 'another person''s shift');
select throws_ok($$ select pg_temp.run(4, pg_temp.s(99)) $$, '23505', 'checklist run ID already used', 'a shift that does not exist');
select is(pg_temp.shift_of(4), null, 'the check is still without a shift');

-- Already in a shift.
select is(pg_temp.late(4, 1, 'D1B') ->> 'status', 'started', 'fixture: D1''s next shift on V1');
select throws_ok($$ select pg_temp.run(1, pg_temp.s(4)) $$, '23505', 'checklist run ID already used', 'a check of another shift');
select is(pg_temp.shift_of(1), pg_temp.s(1), '… stays where it was');
select throws_ok($$ select pg_temp.run(1) $$, '23505', 'checklist run ID already used', 'nor is it taken off its shift');

-- An owner may record checks for others' shifts, but does not attach a run to them.
select pg_temp.as_user('a1');
select lives_ok($$ select pg_temp.run(5) $$, 'fixture: the owner''s check on V1');
select throws_ok($$ select pg_temp.run(5, pg_temp.s(4)) $$, '23505', 'checklist run ID already used', 'an owner''s run is not attached to a driver''s shift');

-- An old check does not count for a later shift (S4 started 5 minutes ago).
select pg_temp.as_user('d1');
select pg_temp.run(8, null, 2);
reset role;
update public.checklist_record set checked_at = now() - interval '81 minutes' where client_id = pg_temp.r(8);
set local role authenticated;
select throws_ok($$ select pg_temp.run(8, pg_temp.s(4), 2) $$, '23505', 'checklist run ID already used', 'a check from 76 minutes before the shift');
select is(pg_temp.shift_of(8), null, '… stays without a shift');
reset role;
update public.checklist_record set checked_at = now() - interval '79 minutes' where client_id = pg_temp.r(8);
set local role authenticated;
select lives_ok($$ select pg_temp.run(8, pg_temp.s(4), 2) $$, 'one from 74 minutes before it, as with a fast phone clock,');
select is(pg_temp.shift_of(8), pg_temp.s(4), '… is attached');

-- An end check that lost its shift (deleted) is not a start check.
reset role;
insert into public.checklist_record (operator_id, checklist_id, checklist_name, moment, vehicle_id, vehicle_name, user_id, answers, passed, blocking_failed, client_id)
values ('a9300000-0000-4000-8000-000000000001', pg_temp.c(3), '{"en": "C3"}', 'shift_end', pg_temp.v(1), 'V1',
        'b9300000-0000-4000-8000-0000000000d1', '[]', true, false, pg_temp.r(6));
set local role authenticated;
select pg_temp.as_user('d1');
select throws_ok($$ select pg_temp.run(6, pg_temp.s(4), 3) $$, '23505', 'checklist run ID already used', 'an end check is not attached');

-- -----------------------------------------------------------------------------
-- Bus screens
-- -----------------------------------------------------------------------------

reset role;
insert into t select 'screen', public.attach_bus_screen('b9300000-0000-4000-8000-000000000051', pg_temp.v(1), null);
set local role authenticated;
select pg_temp.as_user('51');
insert into t values ('bus', public.bus_submit_checklist('b9300000-0000-4000-8000-0000000000d1', pg_temp.c(2), '{}', null, null, pg_temp.r(7), now()));
select is(public.bus_start_shift('b9300000-0000-4000-8000-0000000000d1', null, false, pg_temp.s(5), now() - interval '5 minutes') ->> 'status',
  'started', 'a bus screen sends a start later');
select is(public.bus_submit_checklist('b9300000-0000-4000-8000-0000000000d1', pg_temp.c(2), '{}', pg_temp.s(5), null, pg_temp.r(7), now()),
  (select val from t where key = 'bus'), 'its check, sent again with the shift: the first run''s result');
select is(pg_temp.shift_of(7), pg_temp.s(5), '… and it belongs to the shift');

select * from finish();
rollback;
