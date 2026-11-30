-- Alcohol check: say "drive", like the crew app (vehicle-app#42).
--
-- The crew app says "Start the drive" / "End the drive" (運行を始める /
-- 運行を終える), but the short check's question after work said "during
-- this shift" (乗務中), and the reading's English help said "the shift
-- cannot start". Now:
--
-- - after work: "I did not drink alcohol during this drive" /
--   「この運行中、お酒を飲んでいません」;
-- - reading help before the drive (English only; the Japanese 乗務 stays,
--   as in the app's own messages): "… Above 0.00, the drive cannot start";
-- - reading help after the drive, which said the drive "cannot start"
--   although it is over: "… Above 0.00, please contact the office" /
--   「…0.00より大きいときは、事務所に連絡してください」.
--
-- Existing checklists get the new words too, but only where the text is
-- still the built-in one: a text an editor changed is kept.

-- Existing items: the built-in words only (a text an editor changed is
-- kept). A function, so 20_alcohol_drive_words_test.sql can check it on
-- items with the old words.
create function private.alcohol_drive_words_backfill()
returns void
language sql
security definer
set search_path = ''
as $$
update public.checklist_item i
   set label = '{"ja": "この運行中、お酒を飲んでいません", "en": "I did not drink alcohol during this drive"}'
  from public.checklist c
 where c.id = i.checklist_id
   and c.template = 'alcohol_check'
   and c.template_kind = 'short'
   and c.moment <> 'shift_start'
   and i.key = 'no_alcohol'
   and i.label = '{"ja": "乗務中にお酒を飲んでいません", "en": "I did not drink alcohol during this shift"}'::jsonb;

update public.checklist_item i
   set help = case
         when c.moment = 'shift_start' then jsonb_set(i.help, '{en}', to_jsonb(replace(i.help ->> 'en', 'the shift cannot start', 'the drive cannot start')))
         when i.help ->> 'en' like 'Only if%'
           then '{"ja": "アルコール検知器がある場合だけ。0.00より大きいときは、事務所に連絡してください", "en": "Only if you have an alcohol detector. Above 0.00, please contact the office"}'::jsonb
         else '{"ja": "0.00より大きいときは、事務所に連絡してください", "en": "Above 0.00, please contact the office"}'::jsonb
       end
  from public.checklist c
 where c.id = i.checklist_id
   and c.template = 'alcohol_check'
   and i.key = 'reading'
   and i.help in (
     '{"ja": "アルコール検知器がある場合だけ。0.00より大きいと乗務を開始できません", "en": "Only if you have an alcohol detector. Above 0.00, the shift cannot start"}'::jsonb,
     '{"ja": "0.00より大きいと乗務を開始できません", "en": "Above 0.00, the shift cannot start"}'::jsonb
   );
$$;

revoke all on function private.alcohol_drive_words_backfill() from public, anon, authenticated;

select private.alcohol_drive_words_backfill();

-- Items of each kind (latest: 20261202100000_alcohol_reanswer_reading.sql):
-- only the words above change (the reading help now depends on the moment).
create or replace function private.build_alcohol_check_items(
  p_operator_id uuid, p_checklist_id uuid, p_moment public.checklist_moment, p_kind text, p_hours integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.checklist_item i where i.checklist_id = p_checklist_id;

  if p_kind = 'short' then
    insert into public.checklist_item (operator_id, checklist_id, position, key, label, help, kind, required, expected, options, blocks_start, prefill) values
      (p_operator_id, p_checklist_id, 10, 'no_alcohol',
       case p_moment
         when 'shift_start' then private.alcohol_check_short_question(p_hours)
         else '{"ja": "この運行中、お酒を飲んでいません", "en": "I did not drink alcohol during this drive"}'::jsonb
       end,
       null, 'yes_no', true, 'true', null, true, null),
      (p_operator_id, p_checklist_id, 20, 'reading',
       '{"ja": "測定値（mg/L）", "en": "Reading (mg/L)"}',
       case p_moment
         when 'shift_start' then '{"ja": "アルコール検知器がある場合だけ。0.00より大きいと乗務を開始できません", "en": "Only if you have an alcohol detector. Above 0.00, the drive cannot start"}'::jsonb
         else '{"ja": "アルコール検知器がある場合だけ。0.00より大きいときは、事務所に連絡してください", "en": "Only if you have an alcohol detector. Above 0.00, please contact the office"}'::jsonb
       end,
       'number', false, '{"max": 0}', null, true, null);
  else
    insert into public.checklist_item (operator_id, checklist_id, position, key, label, help, kind, required, expected, options, blocks_start, prefill) values
      (p_operator_id, p_checklist_id, 10, 'checked_by',
       '{"ja": "確認者", "en": "Checked by"}', null, 'text', true, null, null, false, null),
      (p_operator_id, p_checklist_id, 20, 'method',
       '{"ja": "確認方法", "en": "Method"}', null, 'choice', true, null,
       '[{"value": "face_to_face", "label": {"ja": "対面", "en": "Face to face"}},
         {"value": "video", "label": {"ja": "ビデオ通話", "en": "Video call"}},
         {"value": "phone", "label": {"ja": "電話", "en": "Phone"}}]', false, 'last_answer'),
      (p_operator_id, p_checklist_id, 30, 'detector',
       '{"ja": "使用したアルコール検知器", "en": "Alcohol detector used"}', null, 'text', true, null, null, false, 'last_answer'),
      (p_operator_id, p_checklist_id, 40, 'reading',
       '{"ja": "測定値（mg/L）", "en": "Reading (mg/L)"}',
       case p_moment
         when 'shift_start' then '{"ja": "0.00より大きいと乗務を開始できません", "en": "Above 0.00, the drive cannot start"}'::jsonb
         else '{"ja": "0.00より大きいときは、事務所に連絡してください", "en": "Above 0.00, please contact the office"}'::jsonb
       end,
       'number', false, '{"max": 0}', null, true, null),
      (p_operator_id, p_checklist_id, 50, 'alcohol_detected',
       '{"ja": "酒気帯びの有無", "en": "Alcohol detected"}', null, 'yes_no', true, 'false', null, true, null),
      (p_operator_id, p_checklist_id, 60, 'instructions',
       '{"ja": "指示事項", "en": "Instructions given"}', null, 'text', false, null, null, false, null);
  end if;
end;
$$;
