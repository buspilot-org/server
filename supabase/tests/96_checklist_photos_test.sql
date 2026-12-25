-- Photos in checklist answers, the chosen option's label and save_checklist
-- (20270313100000_checklist_photos.sql, server#32).
--
-- Fixture
--   operator A: owner OW, editor ED, drivers D1, D2, bus screen BU of V1
--   operator B: owner OB
--   support account SU, let in at A
--   C1 (shift start): a required photo, a choice, a yes/no
--   the alcohol check of A
begin;
create extension if not exists pgtap with schema extensions;
select plan(80);

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b9600000-0000-4000-8000-0000000000a1', 'ow-cp@example.test', false, '{}'),
  ('b9600000-0000-4000-8000-0000000000e1', 'ed-cp@example.test', false, '{}'),
  ('b9600000-0000-4000-8000-0000000000d1', 'd1-cp@example.test', false, '{}'),
  ('b9600000-0000-4000-8000-0000000000d2', 'd2-cp@example.test', false, '{}'),
  ('b9600000-0000-4000-8000-0000000000b1', 'ob-cp@example.test', false, '{}'),
  ('b9600000-0000-4000-8000-0000000000c1', 'su-cp@example.test', false, '{}'),
  ('b9600000-0000-4000-8000-000000000051', 'bus-cp@bus-screen.buspilot.invalid', false, '{}');
insert into public.operator (id, slug, name) values
  ('a9600000-0000-4000-8000-000000000001', 'photos-test', '{"en": "A"}'),
  ('a9600000-0000-4000-8000-000000000002', 'photos-test-b', '{"en": "B"}');
insert into private.bus_account (user_id) values ('b9600000-0000-4000-8000-000000000051');
insert into public.staff_role (operator_id, user_id, role) values
  ('a9600000-0000-4000-8000-000000000001', 'b9600000-0000-4000-8000-0000000000a1', 'owner'),
  ('a9600000-0000-4000-8000-000000000001', 'b9600000-0000-4000-8000-0000000000e1', 'editor'),
  ('a9600000-0000-4000-8000-000000000001', 'b9600000-0000-4000-8000-0000000000d1', 'driver'),
  ('a9600000-0000-4000-8000-000000000001', 'b9600000-0000-4000-8000-0000000000d2', 'driver'),
  ('a9600000-0000-4000-8000-000000000001', 'b9600000-0000-4000-8000-000000000051', 'driver'),
  ('a9600000-0000-4000-8000-000000000002', 'b9600000-0000-4000-8000-0000000000b1', 'owner');
insert into private.support_agent (user_id) values ('b9600000-0000-4000-8000-0000000000c1');
insert into public.support_access (operator_id, granted_by, valid_until) values
  ('a9600000-0000-4000-8000-000000000001', 'b9600000-0000-4000-8000-0000000000a1', now() + interval '7 days');
insert into public.vehicle (id, operator_id, name, sign_in_required) values
  ('a9610000-0000-4000-8000-000000000001', 'a9600000-0000-4000-8000-000000000001', 'V1', true),
  ('a9610000-0000-4000-8000-000000000002', 'a9600000-0000-4000-8000-000000000001', 'V2', true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('a9600000-0000-4000-8000-000000000001', 'b9600000-0000-4000-8000-0000000000d1', 'a9610000-0000-4000-8000-000000000001');
insert into public.bus_screen (user_id, operator_id, vehicle_id, device_id) values
  ('b9600000-0000-4000-8000-000000000051', 'a9600000-0000-4000-8000-000000000001', 'a9610000-0000-4000-8000-000000000001',
   'bps-96000000000000000000000000000001');
insert into public.checklist (id, operator_id, name, moment) values
  ('a9620000-0000-4000-8000-000000000001', 'a9600000-0000-4000-8000-000000000001', '{"en": "C1"}', 'shift_start');
insert into public.checklist_item (id, operator_id, checklist_id, position, label, kind, required, expected, options) values
  ('a9630000-0000-4000-8000-000000000001', 'a9600000-0000-4000-8000-000000000001', 'a9620000-0000-4000-8000-000000000001', 10,
   '{"en": "The bus from the front"}', 'photo', true, null, null),
  ('a9630000-0000-4000-8000-000000000002', 'a9600000-0000-4000-8000-000000000001', 'a9620000-0000-4000-8000-000000000001', 20,
   '{"en": "Fuel"}', 'choice', true, null, '[{"value": "o1", "label": {"en": "Full"}}, {"value": "o2", "label": {"en": "Half"}}]'),
  ('a9630000-0000-4000-8000-000000000003', 'a9600000-0000-4000-8000-000000000001', 'a9620000-0000-4000-8000-000000000001', 30,
   '{"en": "Tyres"}', 'yes_no', false, null, null);

create function pg_temp.as_user(p text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', 'b9600000-0000-4000-8000-0000000000' || p, 'role', 'authenticated')::text, true);
  -- bus_submit_checklist leaves this one set for the transaction.
  select set_config('request.jwt.claim.sub', 'b9600000-0000-4000-8000-0000000000' || p, true);
$$;
create function pg_temp.r(n integer) returns uuid language sql as $$ select ('a9650000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.p(n integer) returns text language sql as $$ select 'a9660000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0') $$;
-- Run n of C1 with this answer to the photo question.
create function pg_temp.run(n integer, p_photos jsonb) returns jsonb language sql as $$
  select public.submit_checklist('a9620000-0000-4000-8000-000000000001', 'a9610000-0000-4000-8000-000000000001',
    jsonb_build_object('a9630000-0000-4000-8000-000000000001', p_photos, 'a9630000-0000-4000-8000-000000000002', 'o2'),
    null, null, null, pg_temp.r(n))
$$;
create function pg_temp.rec(n integer) returns uuid language sql security definer as $$
  select id from public.checklist_record where client_id = pg_temp.r(n)
$$;
create function pg_temp.answer(n integer, i integer) returns jsonb language sql security definer as $$
  select answers -> i from public.checklist_record where client_id = pg_temp.r(n)
$$;
create function pg_temp.upload(p text) returns void language sql as $$
  insert into storage.objects (bucket_id, name) values ('checklist-photos', p)
$$;
create function pg_temp.states(n integer) returns text language sql as $$
  select string_agg(state, ',' order by path) from public.checklist_photos(pg_temp.rec(n))
$$;
grant execute on all functions in schema pg_temp to authenticated, service_role;

select results_eq(
  $$ select public, file_size_limit, allowed_mime_types from storage.buckets where id = 'checklist-photos' $$,
  $$ values (false, 1048576::bigint, array['image/jpeg']) $$,
  'the bucket is private, 1 MiB, JPEG only');

set local role authenticated;

-- -----------------------------------------------------------------------------
-- The answer
-- -----------------------------------------------------------------------------

select pg_temp.as_user('d1');
select is(pg_temp.run(1, jsonb_build_array(pg_temp.p(1), pg_temp.p(2))) -> 'passed', 'true', 'a check with two photos goes through before the files');
select is(pg_temp.answer(1, 0) -> 'value', jsonb_build_array(pg_temp.p(1), pg_temp.p(2)), 'the answer lists the photos');
select is(pg_temp.answer(1, 1) -> 'value_label', '{"en": "Half"}', 'the label of the chosen option is in the answer');
select is(pg_temp.answer(1, 1) -> 'value', '"o2"', 'next to its value');
select ok(not pg_temp.answer(1, 0) ? 'value_label' and not pg_temp.answer(1, 2) ? 'value_label', 'other answers have no such label');
select is(pg_temp.run(1, jsonb_build_array(pg_temp.p(1), pg_temp.p(2))) ->> 'id', pg_temp.rec(1)::text, 'sent again: the same record');
select is(pg_temp.states(1), 'waiting,waiting', 'and the photos are listed once');

select is(pg_temp.run(2, '[]') -> 'passed', 'true', 'a required photo can be left out');
select is(pg_temp.answer(2, 0) -> 'value', '[]', 'the record says there is none');
select is(pg_temp.run(3, 'null') -> 'passed', 'true', 'also without an answer');
select is(pg_temp.answer(3, 0) -> 'value', '[]', 'which reads the same');

select throws_ok($$ select pg_temp.run(4, jsonb_build_array(pg_temp.p(11), pg_temp.p(12), pg_temp.p(13), pg_temp.p(14))) $$, '22023', null, 'four photos are too many');
select throws_ok($$ select pg_temp.run(4, jsonb_build_array(pg_temp.p(11), pg_temp.p(11))) $$, '22023', null, 'the same photo twice');
select throws_ok($$ select pg_temp.run(4, '["../x"]') $$, '22023', null, 'not an ID');
select throws_ok($$ select pg_temp.run(4, '"x"') $$, '22023', null, 'not a list');
select throws_ok($$ select pg_temp.run(4, '[1]') $$, '22023', null, 'not text');
select is(pg_temp.rec(4), null, 'none of them left a record');
select is(pg_temp.run(6, jsonb_build_array(pg_temp.p(1), pg_temp.p(31))) -> 'passed', 'true', 'the ID of another check''s photo does not hold up a check');
select is(pg_temp.answer(6, 0) -> 'value', jsonb_build_array(pg_temp.p(31)), 'it is left out');
select is((select count(*) from public.checklist_photos(pg_temp.rec(1))), 2::bigint, 'and stays with the first');
reset role;
insert into public.checklist_item (id, operator_id, checklist_id, position, label, kind, required) values
  ('a9630000-0000-4000-8000-000000000019', 'a9600000-0000-4000-8000-000000000001', 'a9620000-0000-4000-8000-000000000001', 90, '{"en": "More"}', 'photo', false);
set local role authenticated;
select is(public.submit_checklist('a9620000-0000-4000-8000-000000000001', 'a9610000-0000-4000-8000-000000000001',
  jsonb_build_object('a9630000-0000-4000-8000-000000000001', jsonb_build_array(pg_temp.p(32)), 'a9630000-0000-4000-8000-000000000019',
    jsonb_build_array(pg_temp.p(32), pg_temp.p(33)), 'a9630000-0000-4000-8000-000000000002', 'o2'), null, null, null, pg_temp.r(7)) -> 'passed',
  'true', 'one photo in two questions');
select is((select string_agg(path, ',' order by path) from public.checklist_photos(pg_temp.rec(7))), pg_temp.p(32) || '.jpg,' || pg_temp.p(33) || '.jpg', 'counts for the first');
reset role;
delete from public.checklist_record where client_id in (pg_temp.r(6), pg_temp.r(7));
delete from public.checklist_item where id = 'a9630000-0000-4000-8000-000000000019';
set local role authenticated;

-- -----------------------------------------------------------------------------
-- Sending the files
-- -----------------------------------------------------------------------------

select lives_ok($$ select pg_temp.upload(pg_temp.p(1) || '.jpg') $$, 'the person adds the file');
select is(pg_temp.states(1), 'here,waiting', 'one is here');
select throws_ok($$ select pg_temp.upload(pg_temp.p(1) || '.jpg') $$, '23505', null, 'not twice');
select throws_ok($$ select pg_temp.upload(pg_temp.p(50) || '.jpg') $$, '42501', null, 'not a photo no check announced');
select throws_ok($$ select pg_temp.upload(pg_temp.p(2) || '.png') $$, '42501', null, 'not under another name');
select throws_ok($$ select pg_temp.upload('x/' || pg_temp.p(2) || '.jpg') $$, '42501', null, 'nor in a folder');
select set_config('storage.allow_delete_query', 'true', true);
select is_empty($$ update storage.objects set metadata = '{}' where bucket_id = 'checklist-photos' returning 1 $$, 'nobody replaces a file');
select is_empty($$ delete from storage.objects where bucket_id = 'checklist-photos' returning 1 $$, 'or deletes it');
select pg_temp.as_user('d2');
select throws_ok($$ select pg_temp.upload(pg_temp.p(2) || '.jpg') $$, '42501', null, 'another driver cannot add it');
select pg_temp.as_user('a1');
select throws_ok($$ select pg_temp.upload(pg_temp.p(2) || '.jpg') $$, '42501', null, 'nor the owner');
select pg_temp.as_user('51');
select throws_ok($$ select pg_temp.upload(pg_temp.p(2) || '.jpg') $$, '42501', null, 'nor the bus screen, for a check on a phone');

-- A check answered on the bus screen: the screen adds the photo.
select lives_ok($$ select public.bus_submit_checklist('b9600000-0000-4000-8000-0000000000d1', 'a9620000-0000-4000-8000-000000000001',
  jsonb_build_object('a9630000-0000-4000-8000-000000000001', jsonb_build_array(pg_temp.p(21)), 'a9630000-0000-4000-8000-000000000002', 'o1'),
  null, null, pg_temp.r(5)) $$, 'a check with a photo on the bus screen');
select lives_ok($$ select pg_temp.upload(pg_temp.p(21) || '.jpg') $$, 'the bus screen adds the photo');
select throws_ok($$ select * from public.checklist_photos(pg_temp.rec(5)) $$, '42501', null, 'but does not see it again');
select is((select count(*) from storage.objects where bucket_id = 'checklist-photos'), 0::bigint, 'nor its file');

-- -----------------------------------------------------------------------------
-- Who sees them
-- -----------------------------------------------------------------------------

select pg_temp.as_user('d1');
select is((select count(*) from storage.objects where bucket_id = 'checklist-photos'), 2::bigint, 'the person sees their files');
select pg_temp.as_user('a1');
select is((select count(*) from storage.objects where bucket_id = 'checklist-photos'), 2::bigint, 'the owner too');
select pg_temp.as_user('e1');
select is(pg_temp.states(1), 'here,waiting', 'an editor sees what is here');
select is((select count(*) from storage.objects where bucket_id = 'checklist-photos'), 2::bigint, 'and the files');
select pg_temp.as_user('d2');
select is((select count(*) from storage.objects where bucket_id = 'checklist-photos'), 0::bigint, 'another driver sees no files');
select throws_ok($$ select * from public.checklist_photos(pg_temp.rec(1)) $$, '42501', null, 'nor the list');
select pg_temp.as_user('b1');
select is((select count(*) from storage.objects where bucket_id = 'checklist-photos'), 0::bigint, 'another operator sees nothing');
select pg_temp.as_user('c1');
select isnt((select count(*) from public.checklist_record where id = pg_temp.rec(1)), 0::bigint, 'support, let in, sees the check');
select is((select count(*) from storage.objects where bucket_id = 'checklist-photos'), 0::bigint, 'but not its photos');
select throws_ok($$ select * from public.checklist_photos(pg_temp.rec(1)) $$, '42501', null, 'nor the list of them');
select throws_ok($$ select public.checklist_photos_to_delete() $$, '42501', null, 'only the function reads what to delete');
-- A rider's anonymous session has the same database role as staff.
select set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated', 'is_anonymous', true)::text, true);
select is((select count(*) from storage.objects where bucket_id = 'checklist-photos'), 0::bigint, 'a rider sees nothing');
select throws_ok($$ select * from public.checklist_photos(pg_temp.rec(1)) $$, '42501', null, 'nor the list');
reset role;
delete from public.staff_role where user_id = 'b9600000-0000-4000-8000-0000000000d1';
set local role authenticated;
select pg_temp.as_user('d1');
select is((select count(*) from storage.objects where bucket_id = 'checklist-photos'), 0::bigint, 'who left sees their photos no more');
select throws_ok($$ select pg_temp.upload(pg_temp.p(2) || '.jpg') $$, '42501', null, 'and adds none');
reset role;
insert into public.staff_role (operator_id, user_id, role) values ('a9600000-0000-4000-8000-000000000001', 'b9600000-0000-4000-8000-0000000000d1', 'driver');
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);
select is((select count(*) from storage.objects where bucket_id = 'checklist-photos'), 0::bigint, 'visitors see nothing');
reset role;

-- -----------------------------------------------------------------------------
-- Time
-- -----------------------------------------------------------------------------

update private.checklist_photo set created_at = now() - interval '7 days 1 minute' where id = pg_temp.p(2)::uuid;
set local role authenticated;
select pg_temp.as_user('d1');
select throws_ok($$ select pg_temp.upload(pg_temp.p(2) || '.jpg') $$, '42501', null, 'after 7 days a photo is not taken any more');
select is(pg_temp.states(1), 'here,missing', 'and the list says so');
reset role;

select is_empty($$ select public.checklist_photos_to_delete() $$, 'no file to delete yet');
update public.checklist_record set checked_at = now() - interval '89 days' where client_id = pg_temp.r(1);
select private.purge_checklist_photos();
select is((select count(*) from private.checklist_photo), 3::bigint, 'kept for 90 days');
update public.checklist_record set checked_at = now() - interval '91 days' where client_id = pg_temp.r(1);
update public.checklist_record set checked_at = now() - interval '91 days', template = 'alcohol_check' where client_id = pg_temp.r(5);
select private.purge_checklist_photos();
select is((select array_agg(id::text) from private.checklist_photo), array[pg_temp.p(21)], 'then gone, but not from an alcohol check');
set local role service_role;
select results_eq($$ select public.checklist_photos_to_delete() $$, $$ select pg_temp.p(1) || '.jpg' $$, 'its file is to be deleted');
reset role;
select is(pg_temp.answer(1, 0) -> 'value', jsonb_build_array(pg_temp.p(1), pg_temp.p(2)), 'the record still says there were photos');
-- Its file is still there: nobody gets it by naming its ID in a new check.
set local role authenticated;
select pg_temp.as_user('d2');
select is(pg_temp.run(8, jsonb_build_array(pg_temp.p(1))) -> 'passed', 'true', 'a check that names a deleted photo');
select is(pg_temp.answer(8, 0) -> 'value', '[]', 'does not get it');
select is((select count(*) from storage.objects where bucket_id = 'checklist-photos'), 0::bigint, 'nor its file');
reset role;
delete from public.checklist_record where client_id = pg_temp.r(5);
select is((select count(*) from public.checklist_photos_to_delete()), 2::bigint, 'a deleted record takes its photos along');

-- -----------------------------------------------------------------------------
-- save_checklist
-- -----------------------------------------------------------------------------

create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated;
create function pg_temp.save(p_updated_at text, p_items jsonb, p_vehicles uuid[] default '{}', p_name text default 'New', p_id integer default 9)
returns jsonb language sql as $$
  select public.save_checklist('a9600000-0000-4000-8000-000000000001', ('a9620000-0000-4000-8000-00000000000' || p_id)::uuid,
    p_updated_at::timestamptz, jsonb_build_object('en', p_name), 'shift_end', true, p_items, p_vehicles)
$$;
create function pg_temp.q(n integer, p_label text default 'Q') returns jsonb language sql as $$
  select jsonb_build_object('id', 'a9630000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'), 'key', null, 'label', jsonb_build_object('en', p_label || n),
    'help', null, 'kind', 'yes_no', 'required', true, 'expected', true, 'options', null, 'blocks_start', false)
$$;
grant execute on all functions in schema pg_temp to authenticated;
set local role authenticated;
select pg_temp.as_user('d1');
select throws_ok($$ select pg_temp.save(null, '[]') $$, '42501', null, 'a driver saves no checklist');
select pg_temp.as_user('e1');
insert into t select 'new', pg_temp.save(null, jsonb_build_array(pg_temp.q(91), pg_temp.q(92)), array['a9610000-0000-4000-8000-000000000001'::uuid]);
select results_eq(
  $$ select label ->> 'en', position, expected from public.checklist_item where checklist_id = 'a9620000-0000-4000-8000-000000000009' order by position $$,
  $$ values ('Q91', 10, 'true'::jsonb), ('Q92', 20, 'true'::jsonb) $$, 'a new checklist with its questions in order');
select is(pg_temp.save(null, jsonb_build_array(pg_temp.q(91), pg_temp.q(92)), array['a9610000-0000-4000-8000-000000000001'::uuid]),
  (select val from t), 'sent again after a lost reply: the same answer');
select throws_ok($$ select pg_temp.save(null, jsonb_build_array(pg_temp.q(91))) $$, 'BP409', null, 'a new checklist never replaces another');
select throws_ok($$ select pg_temp.save(now()::text, jsonb_build_array(pg_temp.q(91), pg_temp.q(91))) $$, '22023', null, 'the same question twice');
reset role;
-- now() stands still in a test: someone else's save, a moment later.
alter table public.checklist disable trigger user;
update public.checklist set updated_at = now() + interval '1 second' where id = 'a9620000-0000-4000-8000-000000000009';
alter table public.checklist enable trigger user;
set local role authenticated;
select throws_ok($$ select pg_temp.save((select val ->> 'updated_at' from t), jsonb_build_array(pg_temp.q(91))) $$, 'BP409', null, 'changed by someone else meanwhile');
select throws_ok($$ select pg_temp.save(now()::text, jsonb_build_array(pg_temp.q(91)), '{}', 'X', 8) $$, 'BP409', null, 'or deleted');
select lives_ok($$ select pg_temp.save((now() + interval '1 second')::text, jsonb_build_array(pg_temp.q(92, 'R'), pg_temp.q(93)),
  array['a9610000-0000-4000-8000-000000000002'::uuid]) $$, 'with what was read last it is saved');
select results_eq(
  $$ select label ->> 'en' from public.checklist_item where checklist_id = 'a9620000-0000-4000-8000-000000000009' order by position $$,
  $$ values ('R92'), ('Q93') $$, 'questions changed, removed and added');
select results_eq(
  $$ select vehicle_id from public.checklist_vehicle where checklist_id = 'a9620000-0000-4000-8000-000000000009' $$,
  $$ values ('a9610000-0000-4000-8000-000000000002'::uuid) $$, 'and its vehicles');
select throws_ok($$ select pg_temp.save(now()::text, jsonb_build_array(pg_temp.q(3))) $$, '22023', null, 'a question of another checklist is refused');
select is((select count(*) from public.checklist_item where checklist_id = 'a9620000-0000-4000-8000-000000000009'), 2::bigint, 'and nothing changed');
select lives_ok($$ select pg_temp.save(now()::text, jsonb_build_array(pg_temp.q(92) || '{"key": "a"}', pg_temp.q(93) || '{"key": "b"}')) $$, 'questions with keys');
select lives_ok($$ select pg_temp.save(now()::text, jsonb_build_array(pg_temp.q(92) || '{"key": "b"}', pg_temp.q(93) || '{"key": "a"}')) $$, 'that swap them');
select pg_temp.as_user('b1');
select throws_ok($$ select pg_temp.save(null, '[]') $$, '42501', null, 'not for another operator');

select * from finish();
rollback;
