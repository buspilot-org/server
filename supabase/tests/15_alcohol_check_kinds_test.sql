-- Alcohol check kinds (20261201120000_alcohol_check_kinds.sql, server#36):
-- short self-declaration and full legal record per operator, rebuilding the
-- checklists, the record's kind, and prefill.
--
-- Fixture
--   operator S: owner OW, editor E, drivers D1 and D2, vehicle V1
--   operator O: owner DO
begin;
create extension if not exists pgtap with schema extensions;
select plan(47);

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b1500000-0000-4000-8000-0000000000a1', 'owner-s15@example.test', false, '{}'),
  ('b1500000-0000-4000-8000-0000000000e1', 'editor-s15@example.test', false, '{}'),
  ('b1500000-0000-4000-8000-0000000000d1', 'd1-s15@example.test', false, '{"display_name": "Tanaka"}'),
  ('b1500000-0000-4000-8000-0000000000d2', 'd2-s15@example.test', false, '{}'),
  ('b1500000-0000-4000-8000-0000000000d9', 'do-s15@example.test', false, '{}');
insert into public.operator (id, slug, name) values
  ('a1500000-0000-4000-8000-000000000001', 'alcohol-test', '{"en": "S"}'),
  ('a1500000-0000-4000-8000-000000000002', 'alcohol-test-other', '{"en": "O"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000a1', 'owner'),
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000e1', 'editor'),
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000d1', 'driver'),
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000d2', 'driver'),
  ('a1500000-0000-4000-8000-000000000002', 'b1500000-0000-4000-8000-0000000000d9', 'owner');
insert into public.vehicle (id, operator_id, name, sign_in_required) values
  ('a1510000-0000-4000-8000-000000000001', 'a1500000-0000-4000-8000-000000000001', 'V1', true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('a1500000-0000-4000-8000-000000000001', 'b1500000-0000-4000-8000-0000000000d1', 'a1510000-0000-4000-8000-000000000001');

create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated;

create function pg_temp.list(p_moment public.checklist_moment) returns uuid language sql as $$
  select id from public.checklist
   where operator_id = 'a1500000-0000-4000-8000-000000000001' and template = 'alcohol_check' and moment = p_moment
$$;
create function pg_temp.item(p_moment public.checklist_moment, p_key text) returns uuid language sql as $$
  select id from public.checklist_item where checklist_id = pg_temp.list(p_moment) and key = p_key
$$;
create function pg_temp.keys(p_moment public.checklist_moment) returns text language sql as $$
  select string_agg(key, ',' order by position) from public.checklist_item where checklist_id = pg_temp.list(p_moment)
$$;
grant execute on function pg_temp.list(public.checklist_moment), pg_temp.item(public.checklist_moment, text),
  pg_temp.keys(public.checklist_moment) to authenticated;

-- -----------------------------------------------------------------------------
-- Setting
-- -----------------------------------------------------------------------------

select is(
  (select alcohol_check_kind || '/' || alcohol_check_hours from public.operator where id = 'a1500000-0000-4000-8000-000000000001'),
  'full/12', 'operators keep the full record by default, 12 hours'
);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select throws_ok(
  $$update public.operator set alcohol_check_kind = 'short' where id = 'a1500000-0000-4000-8000-000000000001'$$,
  '42501', null, 'not even an owner sets the kind directly (the checklists follow it)'
);
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select throws_ok(
  $$select public.create_alcohol_check_template('a1500000-0000-4000-8000-000000000001', 'short', 8)$$,
  '42501', null, 'a driver cannot choose the alcohol check'
);
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select throws_ok(
  $$select public.create_alcohol_check_template('a1500000-0000-4000-8000-000000000001', 'medium', 8)$$,
  '22023', null, 'the kind is short or full'
);
select throws_ok(
  $$select public.create_alcohol_check_template('a1500000-0000-4000-8000-000000000001', 'short', 0)$$,
  '22023', null, 'hours are 1 to 48'
);
select throws_ok(
  $$select public.create_alcohol_check_template('a1500000-0000-4000-8000-000000000002', 'short', 8)$$,
  '42501', null, 'an editor cannot set another operator''s check'
);

-- -----------------------------------------------------------------------------
-- Short
-- -----------------------------------------------------------------------------

select is(
  cardinality(public.create_alcohol_check_template('a1500000-0000-4000-8000-000000000001', 'short', 8)),
  2, 'the editor chooses the short check: two checklists'
);
select is(
  (select alcohol_check_kind || '/' || alcohol_check_hours from public.operator where id = 'a1500000-0000-4000-8000-000000000001'),
  'short/8', '… saved on the operator'
);
select is(
  (select template_kind || '/' || (name ->> 'en') from public.checklist where id = pg_temp.list('shift_start')),
  'short/Alcohol self-check before driving', '… of the short kind'
);
select is(pg_temp.keys('shift_start'), 'no_alcohol,reading', '… with one question and an optional reading');
insert into t select 'same', to_jsonb(pg_temp.item('shift_start', 'no_alcohol'));
select is(
  cardinality(public.create_alcohol_check_template('a1500000-0000-4000-8000-000000000001', 'short', 8)),
  0, 'the same setting again creates nothing'
);
select is(
  pg_temp.item('shift_start', 'no_alcohol')::text, (select val #>> '{}' from t where key = 'same'),
  '… and rebuilds nothing'
);
select is(
  (select label ->> 'en' from public.checklist_item where id = pg_temp.item('shift_start', 'no_alcohol')),
  'I have not drunk alcohol in the last 8 hours', '… naming the hours'
);
select is(
  (select label ->> 'ja' from public.checklist_item where id = pg_temp.item('shift_start', 'no_alcohol')),
  '8時間以内にお酒を飲んでいません', '… in Japanese too'
);
select is(
  (select label ->> 'en' from public.checklist_item where id = pg_temp.item('shift_end', 'no_alcohol')),
  'I did not drink alcohol during this drive', 'after work: during the drive, the word the crew app uses'
);
select is(
  (select label ->> 'ja' from public.checklist_item where id = pg_temp.item('shift_end', 'no_alcohol')),
  'この運行中、お酒を飲んでいません', '… 運行, as in the crew app'
);
select is(
  (select help ->> 'en' from public.checklist_item where id = pg_temp.item('shift_start', 'reading')),
  'Only if you have an alcohol detector. Above 0.00, the drive cannot start', 'the reading help says drive too'
);
select is(
  (select help ->> 'en' from public.checklist_item where id = pg_temp.item('shift_end', 'reading')),
  'Only if you have an alcohol detector. Above 0.00, please contact the office', 'after work, the reading help says what to do, not "cannot start"'
);
select is(
  (select help ->> 'ja' from public.checklist_item where id = pg_temp.item('shift_end', 'reading')),
  'アルコール検知器がある場合だけ。0.00より大きいときは、事務所に連絡してください', '… in Japanese too'
);
-- The backfill of existing checklists is checked in
-- 20_alcohol_drive_words_test.sql.
select is(
  (select required::text || '/' || blocks_start::text from public.checklist_item where id = pg_temp.item('shift_start', 'reading')),
  'false/true', 'the reading is optional (it blocks only above 0.00: 16_alcohol_reanswer_reading_test.sql)'
);

select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
insert into t select 'no', public.submit_checklist(pg_temp.list('shift_start'), 'a1510000-0000-4000-8000-000000000001',
  jsonb_build_object(pg_temp.item('shift_start', 'no_alcohol'), false));
select is((select val ->> 'blocking_failed' from t where key = 'no'), 'true', '"No" fails the check and blocks');
select is(
  (public.start_shift('a1510000-0000-4000-8000-000000000001', 'PHONE-D1-S15-00000') ->> 'status'),
  'blocked', '… the shift does not start'
);
insert into t select 'yes', public.submit_checklist(pg_temp.list('shift_start'), 'a1510000-0000-4000-8000-000000000001',
  jsonb_build_object(pg_temp.item('shift_start', 'no_alcohol'), true));
select is((select val ->> 'passed' from t where key = 'yes'), 'true', '"Yes" without a reading passes');
select is(
  (select template || '/' || template_kind from public.checklist_record where id = (select (val ->> 'id')::uuid from t where key = 'yes')),
  'alcohol_check/short', 'the record keeps the kind (and is kept one year like every alcohol check)'
);

-- -----------------------------------------------------------------------------
-- Changing hours and kind
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
insert into t select 'start_list', to_jsonb(pg_temp.list('shift_start'));
insert into t select 'end_item', to_jsonb(pg_temp.item('shift_end', 'no_alcohol'));
insert into t select 'start_item', to_jsonb(pg_temp.item('shift_start', 'no_alcohol'));
select is(
  cardinality(public.create_alcohol_check_template('a1500000-0000-4000-8000-000000000001', null, 12)),
  0, 'changing the hours creates nothing'
);
select is(
  (select label ->> 'en' from public.checklist_item where id = pg_temp.item('shift_start', 'no_alcohol')),
  'I have not drunk alcohol in the last 12 hours', '… and updates the question'
);
select is(pg_temp.list('shift_start')::text, (select val #>> '{}' from t where key = 'start_list'), '… on the same checklist');
select is(
  pg_temp.item('shift_start', 'no_alcohol')::text, (select val #>> '{}' from t where key = 'start_item'),
  '… keeping the item ID (a driver may have the check open)'
);
select is(
  pg_temp.item('shift_end', 'no_alcohol')::text, (select val #>> '{}' from t where key = 'end_item'),
  '… leaving the after-work question (no hours) as it was'
);

update public.checklist set name = '{"ja": "帰庫時チェック", "en": "Back at the depot"}', active = false
 where id = pg_temp.list('shift_end');
select is(
  cardinality(public.create_alcohol_check_template('a1500000-0000-4000-8000-000000000001', 'full')),
  0, 'switching to the full record creates nothing'
);
select is(pg_temp.keys('shift_start'), 'checked_by,method,detector,reading,alcohol_detected,instructions', '… and rebuilds the questions');
select is(
  (select template_kind || '/' || (name ->> 'en') from public.checklist where id = pg_temp.list('shift_start')),
  'full/Alcohol check before driving', '… with the full name'
);
select is(
  (select (name ->> 'en') || '/' || active::text from public.checklist where id = pg_temp.list('shift_end')),
  'Back at the depot/false', 'a name the editor chose and the active switch stay'
);
select is(
  (select alcohol_check_kind || '/' || alcohol_check_hours from public.operator where id = 'a1500000-0000-4000-8000-000000000001'),
  'full/12', 'the operator keeps the hours for later'
);
select is(
  (select answers -> 0 ->> 'key' from public.checklist_record where id = (select (val ->> 'id')::uuid from t where key = 'yes')),
  'no_alcohol', 'old records keep their own questions'
);
select is(
  (select string_agg(key, ',' order by position) from public.checklist_item where checklist_id = pg_temp.list('shift_start') and prefill = 'last_answer'),
  'method,detector', 'the method and the detector are prefilled'
);

-- -----------------------------------------------------------------------------
-- Prefill
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(public.checklist_prefill(pg_temp.list('shift_start')), '{}'::jsonb, 'nothing to prefill before the first full check');
select lives_ok(
  $$select public.submit_checklist(pg_temp.list('shift_start'), 'a1510000-0000-4000-8000-000000000001', jsonb_build_object(
      pg_temp.item('shift_start', 'checked_by'), 'Manager Sato',
      pg_temp.item('shift_start', 'method'), 'video',
      pg_temp.item('shift_start', 'detector'), 'Model X',
      pg_temp.item('shift_start', 'alcohol_detected'), false))$$,
  'D1 does the full check'
);
select is(
  public.checklist_prefill(pg_temp.list('shift_end')),
  jsonb_build_object(pg_temp.item('shift_end', 'method'), 'video', pg_temp.item('shift_end', 'detector'), 'Model X'),
  'the after-work check prefills the method and the detector from the morning'
);
select is(
  (select template_kind from public.checklist_record where user_id = 'b1500000-0000-4000-8000-0000000000d1' order by checked_at desc limit 1),
  'full', 'the full record is stored as full'
);
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select is(public.checklist_prefill(pg_temp.list('shift_start')), '{}'::jsonb, 'another driver gets only their own answers');
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d9", "role": "authenticated"}', true);
select throws_ok(
  $$select public.checklist_prefill(pg_temp.list('shift_start'))$$,
  '42501', null, 'staff of another operator get nothing'
);
reset role;

-- A choice that is no longer an option is not prefilled.
update public.checklist_item
   set options = '[{"value": "face_to_face", "label": {"ja": "対面", "en": "Face to face"}}]'
 where id = pg_temp.item('shift_end', 'method');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1500000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(
  public.checklist_prefill(pg_temp.list('shift_end')),
  jsonb_build_object(pg_temp.item('shift_end', 'detector'), 'Model X'),
  'a removed option is not prefilled'
);
reset role;

-- The service role (onboarding, no user) may set it; an unknown operator is refused.
select set_config('request.jwt.claims', '', true);
select lives_ok(
  $$select public.create_alcohol_check_template('a1500000-0000-4000-8000-000000000002', 'short', 10)$$,
  'the service role sets up another operator'
);
select throws_ok(
  $$select public.create_alcohol_check_template('a15fffff-0000-4000-8000-000000000009')$$,
  '22023', null, 'an unknown operator'
);

-- -----------------------------------------------------------------------------
-- Constraints
-- -----------------------------------------------------------------------------

select throws_ok(
  $$insert into public.checklist (operator_id, name, moment, template_kind)
    values ('a1500000-0000-4000-8000-000000000001', '{"en": "X"}', 'shift_end', 'short')$$,
  '23514', null, 'only the alcohol check has a kind'
);
select throws_ok(
  format($$insert into public.checklist_item (operator_id, checklist_id, label, kind, prefill)
    values ('a1500000-0000-4000-8000-000000000001', %L, '{"en": "X"}', 'text', 'last_answer')$$, pg_temp.list('shift_end')),
  '23514', null, 'a prefilled item needs a key'
);

select * from finish();
rollback;
