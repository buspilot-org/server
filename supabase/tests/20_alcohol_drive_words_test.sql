-- Alcohol check says "drive": the backfill of existing checklists
-- (20261206120000_alcohol_drive_words.sql, server#60).
--
-- Fixture (one alcohol check per operator and moment): B1 with the short
-- check and B2 with the full one, before and after the drive, whose items
-- still have the old built-in words; B3 with a help text an editor wrote.
begin;
create extension if not exists pgtap with schema extensions;
select plan(8);

insert into public.operator (id, slug, name) values
  ('a2000000-0000-4000-8000-000000000001', 'drive-words-short', '{"en": "B1"}'),
  ('a2000000-0000-4000-8000-000000000002', 'drive-words-full', '{"en": "B2"}'),
  ('a2000000-0000-4000-8000-000000000003', 'drive-words-own', '{"en": "B3"}');
insert into public.checklist (id, operator_id, name, moment, template, template_kind) values
  ('a2010000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000001', '{"en": "s1"}', 'shift_start', 'alcohol_check', 'short'),
  ('a2010000-0000-4000-8000-000000000002', 'a2000000-0000-4000-8000-000000000001', '{"en": "s2"}', 'shift_end', 'alcohol_check', 'short'),
  ('a2010000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000002', '{"en": "f1"}', 'shift_start', 'alcohol_check', 'full'),
  ('a2010000-0000-4000-8000-000000000004', 'a2000000-0000-4000-8000-000000000002', '{"en": "f2"}', 'shift_end', 'alcohol_check', 'full'),
  ('a2010000-0000-4000-8000-000000000005', 'a2000000-0000-4000-8000-000000000003', '{"en": "own"}', 'shift_end', 'alcohol_check', 'full');
insert into public.checklist_item (operator_id, checklist_id, position, key, label, help, kind, required) values
  ('a2000000-0000-4000-8000-000000000001', 'a2010000-0000-4000-8000-000000000001', 10, 'no_alcohol',
   '{"ja": "12時間以内にお酒を飲んでいません", "en": "I have not drunk alcohol in the last 12 hours"}', null, 'yes_no', true),
  ('a2000000-0000-4000-8000-000000000001', 'a2010000-0000-4000-8000-000000000001', 20, 'reading', '{"en": "Reading"}',
   '{"ja": "アルコール検知器がある場合だけ。0.00より大きいと乗務を開始できません", "en": "Only if you have an alcohol detector. Above 0.00, the shift cannot start"}', 'number', false),
  ('a2000000-0000-4000-8000-000000000001', 'a2010000-0000-4000-8000-000000000002', 10, 'no_alcohol',
   '{"ja": "乗務中にお酒を飲んでいません", "en": "I did not drink alcohol during this shift"}', null, 'yes_no', true),
  ('a2000000-0000-4000-8000-000000000001', 'a2010000-0000-4000-8000-000000000002', 20, 'reading', '{"en": "Reading"}',
   '{"ja": "アルコール検知器がある場合だけ。0.00より大きいと乗務を開始できません", "en": "Only if you have an alcohol detector. Above 0.00, the shift cannot start"}', 'number', false),
  ('a2000000-0000-4000-8000-000000000002', 'a2010000-0000-4000-8000-000000000003', 40, 'reading', '{"en": "Reading"}',
   '{"ja": "0.00より大きいと乗務を開始できません", "en": "Above 0.00, the shift cannot start"}', 'number', false),
  ('a2000000-0000-4000-8000-000000000002', 'a2010000-0000-4000-8000-000000000004', 40, 'reading', '{"en": "Reading"}',
   '{"ja": "0.00より大きいと乗務を開始できません", "en": "Above 0.00, the shift cannot start"}', 'number', false),
  ('a2000000-0000-4000-8000-000000000003', 'a2010000-0000-4000-8000-000000000005', 40, 'reading', '{"en": "Reading"}',
   '{"ja": "検知器の数字を入れてください", "en": "Our own help"}', 'number', false);

create function pg_temp.item(p_list text, p_key text) returns public.checklist_item language sql as $$
  select * from public.checklist_item
   where checklist_id = ('a2010000-0000-4000-8000-00000000000' || p_list)::uuid and key = p_key
$$;

select private.alcohol_drive_words_backfill();

select is((pg_temp.item('1', 'no_alcohol')).label ->> 'en', 'I have not drunk alcohol in the last 12 hours',
  'the question before the drive is not touched');
select is((pg_temp.item('1', 'reading')).help ->> 'en', 'Only if you have an alcohol detector. Above 0.00, the drive cannot start',
  'short, before the drive: "the drive cannot start"');
select is((pg_temp.item('1', 'reading')).help ->> 'ja', 'アルコール検知器がある場合だけ。0.00より大きいと乗務を開始できません',
  '… the Japanese stays');
select is((pg_temp.item('2', 'no_alcohol')).label,
  '{"ja": "この運行中、お酒を飲んでいません", "en": "I did not drink alcohol during this drive"}'::jsonb,
  'short, after the drive: "during this drive" / 「この運行中」');
select is((pg_temp.item('2', 'reading')).help,
  '{"ja": "アルコール検知器がある場合だけ。0.00より大きいときは、事務所に連絡してください", "en": "Only if you have an alcohol detector. Above 0.00, please contact the office"}'::jsonb,
  'short, after the drive: the reading help says to contact the office');
select is((pg_temp.item('3', 'reading')).help ->> 'en', 'Above 0.00, the drive cannot start', 'full, before the drive');
select is((pg_temp.item('4', 'reading')).help,
  '{"ja": "0.00より大きいときは、事務所に連絡してください", "en": "Above 0.00, please contact the office"}'::jsonb,
  'full, after the drive');
select is((pg_temp.item('5', 'reading')).help ->> 'en', 'Our own help', 'a help text an editor wrote is kept');

select * from finish();
rollback;
