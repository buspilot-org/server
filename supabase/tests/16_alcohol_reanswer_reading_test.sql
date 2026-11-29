-- Alcohol check: a mistaken short "no" is cleared by answering again; a
-- reading above 0.00 fails and blocks (20261202100000_alcohol_reanswer_reading.sql,
-- server#38).
--
-- Fixture
--   operator S: editor E, drivers D1, D2, D3; vehicle V1 (all three drive it)
begin;
create extension if not exists pgtap with schema extensions;
select plan(31);

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b1600000-0000-4000-8000-0000000000e1', 'editor-s16@example.test', false, '{}'),
  ('b1600000-0000-4000-8000-0000000000d1', 'd1-s16@example.test', false, '{}'),
  ('b1600000-0000-4000-8000-0000000000d2', 'd2-s16@example.test', false, '{}'),
  ('b1600000-0000-4000-8000-0000000000d3', 'd3-s16@example.test', false, '{}');
insert into public.operator (id, slug, name) values
  ('a1600000-0000-4000-8000-000000000001', 'reanswer-test', '{"en": "S"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a1600000-0000-4000-8000-000000000001', 'b1600000-0000-4000-8000-0000000000e1', 'editor'),
  ('a1600000-0000-4000-8000-000000000001', 'b1600000-0000-4000-8000-0000000000d1', 'driver'),
  ('a1600000-0000-4000-8000-000000000001', 'b1600000-0000-4000-8000-0000000000d2', 'driver'),
  ('a1600000-0000-4000-8000-000000000001', 'b1600000-0000-4000-8000-0000000000d3', 'driver');
insert into public.vehicle (id, operator_id, name, sign_in_required) values
  ('a1610000-0000-4000-8000-000000000001', 'a1600000-0000-4000-8000-000000000001', 'V1', true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('a1600000-0000-4000-8000-000000000001', 'b1600000-0000-4000-8000-0000000000d1', 'a1610000-0000-4000-8000-000000000001'),
  ('a1600000-0000-4000-8000-000000000001', 'b1600000-0000-4000-8000-0000000000d2', 'a1610000-0000-4000-8000-000000000001'),
  ('a1600000-0000-4000-8000-000000000001', 'b1600000-0000-4000-8000-0000000000d3', 'a1610000-0000-4000-8000-000000000001');

create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated;

create function pg_temp.list(p_moment public.checklist_moment) returns uuid language sql as $$
  select id from public.checklist
   where operator_id = 'a1600000-0000-4000-8000-000000000001' and template = 'alcohol_check' and moment = p_moment
$$;
create function pg_temp.item(p_key text) returns uuid language sql as $$
  select id from public.checklist_item where checklist_id = pg_temp.list('shift_start') and key = p_key
$$;
-- Short check: the "no alcohol" answer and an optional reading.
create function pg_temp.short(p_no_alcohol boolean, p_reading numeric default null) returns jsonb language sql as $$
  select public.submit_checklist(pg_temp.list('shift_start'), 'a1610000-0000-4000-8000-000000000001',
    jsonb_build_object(pg_temp.item('no_alcohol'), p_no_alcohol)
      || case when p_reading is null then '{}'::jsonb else jsonb_build_object(pg_temp.item('reading'), p_reading) end)
$$;
-- Full check: detected yes/no and an optional reading.
create function pg_temp.full(p_detected boolean, p_reading numeric default null) returns jsonb language sql as $$
  select public.submit_checklist(pg_temp.list('shift_start'), 'a1610000-0000-4000-8000-000000000001',
    jsonb_build_object(
      pg_temp.item('checked_by'), 'Manager Sato',
      pg_temp.item('method'), 'face_to_face',
      pg_temp.item('detector'), 'Model X',
      pg_temp.item('alcohol_detected'), p_detected)
      || case when p_reading is null then '{}'::jsonb else jsonb_build_object(pg_temp.item('reading'), p_reading) end)
$$;
create function pg_temp.start() returns text language sql as $$
  select public.start_shift('a1610000-0000-4000-8000-000000000001', 'PHONE-S16-' || replace(auth.uid()::text, '-', '')) ->> 'status'
$$;
grant execute on function pg_temp.list(public.checklist_moment), pg_temp.item(text), pg_temp.short(boolean, numeric),
  pg_temp.full(boolean, numeric), pg_temp.start() to authenticated;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select public.create_alcohol_check_template('a1600000-0000-4000-8000-000000000001', 'short', 12);

select is(
  (select expected::text || '/' || blocks_start::text || '/' || required::text from public.checklist_item where id = pg_temp.item('reading')),
  '{"max": 0}/true/false', 'short: the reading is optional, passes at 0.00 and blocks above'
);

-- -----------------------------------------------------------------------------
-- Short: a mistaken "no" is cleared by answering again
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
insert into t select 'no', pg_temp.short(false);
select is((select val ->> 'blocking_failed' from t where key = 'no'), 'true', '"No" blocks');
select is(pg_temp.start(), 'blocked', '… the shift does not start');
insert into t select 'yes', pg_temp.short(true);
select is((select val ->> 'passed' from t where key = 'yes'), 'true', 'answering again "yes" passes (no reading needed)');
select is(
  (select (cleared_by_record_id = (select (val ->> 'id')::uuid from t where key = 'yes'))::text
          || '/' || (confirmed_by = 'b1600000-0000-4000-8000-0000000000d1')::text
     from public.checklist_record where id = (select (val ->> 'id')::uuid from t where key = 'no')),
  'true/true', '… and clears the earlier "no", pointing to the new run'
);
select is(
  (select count(*)::int from public.checklist_record where user_id = 'b1600000-0000-4000-8000-0000000000d1'),
  2, 'both records stay'
);
insert into t select 's1', public.start_shift('a1610000-0000-4000-8000-000000000001', 'PHONE-S16-D1-00000');
select is((select val ->> 'status' from t where key = 's1'), 'started', 'the shift starts');
select lives_ok(
  format('select public.end_shift(%L)', (select val -> 'shift' ->> 'id' from t where key = 's1')),
  '… (ended again)'
);

-- -----------------------------------------------------------------------------
-- Reading above 0.00
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
insert into t select 'zero', pg_temp.short(true, 0.00);
select is((select val ->> 'passed' from t where key = 'zero'), 'true', 'short: a reading of 0.00 passes');
insert into t select 'pos', pg_temp.short(true, 0.05);
select is((select val ->> 'blocking_failed' from t where key = 'pos'), 'true', 'short: "yes" with a reading of 0.05 fails and blocks');
select is(
  (select val -> 'failed_items' ->> 0 from t where key = 'pos'), pg_temp.item('reading')::text, '… on the reading'
);
select lives_ok($$select pg_temp.short(true)$$, 'D2 answers again "yes" without a reading');
select is(pg_temp.start(), 'blocked', '… a reading above 0.00 is not cleared by answering again');
select is(
  (select confirmed_at from public.checklist_record where id = (select (val ->> 'id')::uuid from t where key = 'pos')),
  null, '… it waits for an owner or editor'
);

-- A "no" together with a reading above 0.00 is not cleared either, and a
-- failed run does not clear anything.
select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select lives_ok(format('select public.confirm_checklist_record(%L)', (select val ->> 'id' from t where key = 'pos')), 'the editor confirms D2''s reading');
select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
insert into t select 'nopos', pg_temp.short(false, 0.20);
insert into t select 'no2', pg_temp.short(false);
insert into t select 'pos2', pg_temp.short(true, 0.01);
select is(
  (select count(*)::int from public.checklist_record
    where id in ((select (val ->> 'id')::uuid from t where key = 'nopos'), (select (val ->> 'id')::uuid from t where key = 'no2'))
      and confirmed_at is null),
  2, 'a failed answer (reading above 0.00) clears nothing'
);
select lives_ok($$select pg_temp.short(true)$$, 'D2 answers "yes" again');
select is(
  (select string_agg(key || ':' || (confirmed_at is not null)::text, ',' order by key) from t
     join public.checklist_record r on r.id = (t.val ->> 'id')::uuid where key in ('nopos', 'no2')),
  'no2:true,nopos:false', '… clearing the plain "no" but not the "no" with a reading above 0.00'
);

-- After-driving: a short "no" never blocks the next start and is not cleared.
select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select pg_temp.short(true);
insert into t select 's2', public.start_shift('a1610000-0000-4000-8000-000000000001', 'PHONE-S16-D1-00000');
insert into t select 'endno', public.submit_checklist(pg_temp.list('shift_end'), 'a1610000-0000-4000-8000-000000000001',
  jsonb_build_object((select id from public.checklist_item where checklist_id = pg_temp.list('shift_end') and key = 'no_alcohol'), false),
  (select (val -> 'shift' ->> 'id')::uuid from t where key = 's2'));
select is(
  (select (val ->> 'blocking_failed') || '/' || (select (confirmed_at is null)::text from public.checklist_record where id = (t.val ->> 'id')::uuid) from t where key = 'endno'),
  'true/true', 'after driving: "no" is recorded as failed and waits for someone'
);
select lives_ok(
  format('select public.end_shift(%L)', (select val -> 'shift' ->> 'id' from t where key = 's2')),
  '… (shift ended)'
);

-- Answering again clears only your own "no".
select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000d3", "role": "authenticated"}', true);
insert into t select 'no3', pg_temp.short(false);
select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select lives_ok($$select pg_temp.short(true)$$, 'D1 passes again');
select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000d3", "role": "authenticated"}', true);
select is(pg_temp.start(), 'blocked', '… D3''s "no" still blocks D3');

-- -----------------------------------------------------------------------------
-- Full: the legal check keeps "someone else confirms"
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select public.create_alcohol_check_template('a1600000-0000-4000-8000-000000000001', 'full');
select is(
  (select expected::text || '/' || blocks_start::text || '/' || required::text from public.checklist_item where id = pg_temp.item('reading')),
  '{"max": 0}/true/false', 'full: the reading passes at 0.00 and blocks above'
);
select is(
  (select help ->> 'en' from public.checklist_item where id = pg_temp.item('reading')),
  'Above 0.00, the shift cannot start', '… and says so'
);

select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
insert into t select 'fpos', pg_temp.full(false, 0.10);
select is((select val ->> 'blocking_failed' from t where key = 'fpos'), 'true', 'full: "no alcohol detected" with a reading of 0.10 fails and blocks');
insert into t select 'fdet', pg_temp.full(true);
select is((select val ->> 'blocking_failed' from t where key = 'fdet'), 'true', 'full: "alcohol detected" blocks');
insert into t select 'fok', pg_temp.full(false, 0);
select is((pg_temp.full(false) ->> 'passed'), 'true', 'full: no reading is fine too');
select is((select val ->> 'passed' from t where key = 'fok'), 'true', 'full: a clean check passes');
select is(
  (select count(*)::int from public.checklist_record
    where id in ((select (val ->> 'id')::uuid from t where key = 'fpos'), (select (val ->> 'id')::uuid from t where key = 'fdet'))
      and confirmed_at is null and cleared_by_record_id is null),
  2, '… but does not clear the failed full checks'
);
select is(pg_temp.start(), 'blocked', '… the shift stays blocked until someone else confirms');
reset role;

-- -----------------------------------------------------------------------------
-- Other checklists keep "an unanswered blocking item fails"
-- -----------------------------------------------------------------------------

insert into public.checklist (id, operator_id, name, moment) values
  ('a1620000-0000-4000-8000-000000000001', 'a1600000-0000-4000-8000-000000000001', '{"en": "Lights"}', 'shift_start');
insert into public.checklist_item (id, operator_id, checklist_id, key, label, kind, required, expected, blocks_start) values
  ('a1630000-0000-4000-8000-000000000001', 'a1600000-0000-4000-8000-000000000001', 'a1620000-0000-4000-8000-000000000001',
   'reading', '{"en": "Lights OK"}', 'yes_no', false, 'true', true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1600000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(
  public.submit_checklist('a1620000-0000-4000-8000-000000000001', 'a1610000-0000-4000-8000-000000000001', '{}') ->> 'blocking_failed',
  'true', 'an unanswered blocking item of another checklist still fails (even with the key "reading")'
);
reset role;

select * from finish();
rollback;
