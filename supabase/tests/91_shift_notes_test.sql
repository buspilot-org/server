-- Notes from the crew to the office (server#427, 20270304150000_shift_notes.sql).
--
-- Operator X: owner O; driver A and assistant B on shift S (B left it); driver
-- C on none. Support agent Z with access to X.
begin;
create extension if not exists pgtap with schema extensions;
select plan(23);

create function pg_temp.u(p text) returns uuid language sql immutable as $$ select ('b9300000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.i(p text) returns uuid language sql immutable as $$ select ('a9300000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.as_user(p text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(p), 'role', 'authenticated')::text, true);
  set local role authenticated;
end $$;

insert into auth.users (id, email, is_anonymous) select pg_temp.u(k), k || '-93@example.test', false from unnest(array['01', '0a', '0b', '0c', '05']) k;
insert into public.operator (id, slug, name) values (pg_temp.i('01'), 'notes-x', '{"en": "X"}');
insert into public.staff_role (operator_id, user_id, role) values
  (pg_temp.i('01'), pg_temp.u('01'), 'owner'), (pg_temp.i('01'), pg_temp.u('0a'), 'driver'),
  (pg_temp.i('01'), pg_temp.u('0b'), 'driver'), (pg_temp.i('01'), pg_temp.u('0c'), 'driver');
insert into private.support_agent (user_id) values (pg_temp.u('05'));
insert into public.support_access (operator_id, granted_by, valid_until) values (pg_temp.i('01'), pg_temp.u('01'), now() + interval '1 day');
insert into public.vehicle (id, operator_id, name, sign_in_required) values (pg_temp.i('11'), pg_temp.i('01'), 'B1', true);
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by, started_at) values
  (pg_temp.i('91'), pg_temp.i('01'), pg_temp.i('11'), 'B1', pg_temp.u('0a'), now() - interval '2 hours');
insert into public.shift_crew (operator_id, shift_id, user_id, role, joined_at, left_at, joined_by_code) values
  (pg_temp.i('01'), pg_temp.i('91'), pg_temp.u('0a'), 'driver', now() - interval '2 hours', null, false),
  (pg_temp.i('01'), pg_temp.i('91'), pg_temp.u('0b'), 'assistant', now() - interval '2 hours', now() - interval '1 hour', true);

select pg_temp.as_user('0a');
select is(public.add_shift_note(pg_temp.i('a1'), pg_temp.i('91'), ' A child was picked up at school ', now() - interval '30 minutes') ->> 'status', 'saved', 'the driver writes a note');
select is((select body || '|' || (written_at = now() - interval '30 minutes') from public.shift_note), 'A child was picked up at school|true', 'trimmed, with the time it was written');
select is(public.add_shift_note(pg_temp.i('a1'), pg_temp.i('91'), 'again') ->> 'status', 'already_saved', 'sent again: saved once');
select public.add_shift_note(pg_temp.i('a2'), pg_temp.i('91'), 'clock wrong', now() + interval '1 day');
select is((select written_at from public.shift_note where id = pg_temp.i('a2')), now(), 'never in the future');
select public.add_shift_note(pg_temp.i('a3'), pg_temp.i('91'), 'clock wrong', now() - interval '1 year');
select is((select written_at from public.shift_note where id = pg_temp.i('a3')), now() - interval '2 hours', 'nor before the shift');
select throws_ok($$ select public.add_shift_note(pg_temp.i('a4'), pg_temp.i('91'), ' ') $$, '22023', null, 'not empty');
select throws_ok($$ select public.add_shift_note(pg_temp.i('a4'), pg_temp.i('91'), repeat('x', 1001)) $$, '22023', null, 'at most 1000 characters');
select throws_ok($$ insert into public.shift_note (id, operator_id, shift_id, user_id, body, written_at)
  values (gen_random_uuid(), pg_temp.i('01'), pg_temp.i('91'), pg_temp.u('0a'), 'x', now()) $$, '42501', null, 'only through the function');

select pg_temp.as_user('0b');
select is(public.add_shift_note(pg_temp.i('b1'), pg_temp.i('91'), 'from the assistant') ->> 'status', 'saved', 'someone who left the shift can still send theirs');
select throws_ok($$ select public.add_shift_note(pg_temp.i('a1'), pg_temp.i('91'), 'x') $$, '23505', null, 'another person''s id is refused');
select is((select count(*) from public.shift_note)::int, 4, 'the shift''s crew reads its notes');
select is_empty($$ delete from public.shift_note where id = pg_temp.i('a1') returning id $$, 'but deletes only their own');
select isnt_empty($$ delete from public.shift_note where id = pg_temp.i('b1') returning id $$, '… which they can');
select public.add_shift_note(pg_temp.i('b1'), pg_temp.i('91'), 'from the assistant');
select is((select count(*) from public.shift_note where id = pg_temp.i('b1'))::int, 0, 'sent again by the phone, a deleted note does not come back');

select pg_temp.as_user('0c');
select is((select count(*) from public.shift_note)::int, 0, 'another driver reads none');
select throws_ok($$ select public.add_shift_note(gen_random_uuid(), pg_temp.i('91'), 'x') $$, '42501', null, '… and writes none');
select pg_temp.as_user('05');
select is((select count(*) from public.shift_note)::int, 0, 'support access reads none');
select pg_temp.as_user('01');
select is((select count(*) from public.shift_note)::int, 3, 'the owner reads them');
select isnt_empty($$ delete from public.shift_note where id = pg_temp.i('a2') returning id $$, 'the owner deletes one');

-- Leaving the operator ends reading.
reset role;
delete from public.staff_role where user_id = pg_temp.u('0a');
select pg_temp.as_user('0a');
select is((select count(*) from public.shift_note)::int, 0, 'someone who left the operator reads none');

reset role;
insert into public.staff_role (operator_id, user_id, role) values (pg_temp.i('01'), pg_temp.u('0a'), 'driver');
update public.shift set started_at = now() - interval '9 days', ended_at = now() - interval '8 days', ended_how = 'by_hand' where id = pg_temp.i('91');
select pg_temp.as_user('0a');
select throws_ok($$ select public.add_shift_note(gen_random_uuid(), pg_temp.i('91'), 'late') $$, '22023', null, 'not more than 7 days after the shift');
reset role;
select is((select count(*) from public.shift_note)::int, 2, 'kept with the shift');
update public.shift set started_at = now() - interval '400 days', ended_at = now() - interval '399 days' where id = pg_temp.i('91');
select private.purge_shift_log();
select is((select count(*) from public.shift_note)::int, 0, 'deleted with it after the shift log''s time');

select * from finish();
rollback;
