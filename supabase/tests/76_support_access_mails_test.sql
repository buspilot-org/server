-- Emails to owners about support access (server#198,
-- 20270215100000_support_access_mails.sql): what is queued for whom, once
-- only, in order; claiming, retrying and cleaning up. The engine's part
-- (texts, SMTP): engine/test/unit/support-mail.test.ts and
-- engine/test/db/support-mail.test.ts.
begin;
create extension if not exists pgtap with schema extensions;
select plan(43);

-- Nothing else may be claimed below.
delete from private.support_mail;
update public.support_access set ended_at = granted_at where ended_at is null;
delete from private.support_mail;

-- Operator 1: owners a1 (with a name) and a2, editor a3, driver a4.
-- Operator 2: owner a5.
insert into public.operator (id, slug, name, timezone) values
  ('e1980000-0000-4000-8000-000000000001', 'mail-one', '{"ja": "北野", "en": "Kitano"}', 'Asia/Tokyo'),
  ('e1980000-0000-4000-8000-000000000002', 'mail-two', '{"en": "Two"}', 'Europe/Berlin');
insert into auth.users (id, email) values
  ('e1980000-0000-4000-8000-0000000000a1', 'a1@example.org'),
  ('e1980000-0000-4000-8000-0000000000a2', 'a2@example.org'),
  ('e1980000-0000-4000-8000-0000000000a3', 'a3@example.org'),
  ('e1980000-0000-4000-8000-0000000000a4', 'a4@example.org'),
  ('e1980000-0000-4000-8000-0000000000a5', 'a5@example.org');
insert into public.staff_role (operator_id, user_id, role) values
  ('e1980000-0000-4000-8000-000000000001', 'e1980000-0000-4000-8000-0000000000a1', 'owner'),
  ('e1980000-0000-4000-8000-000000000001', 'e1980000-0000-4000-8000-0000000000a2', 'owner'),
  ('e1980000-0000-4000-8000-000000000001', 'e1980000-0000-4000-8000-0000000000a3', 'editor'),
  ('e1980000-0000-4000-8000-000000000001', 'e1980000-0000-4000-8000-0000000000a4', 'driver'),
  ('e1980000-0000-4000-8000-000000000002', 'e1980000-0000-4000-8000-0000000000a5', 'owner');
insert into public.staff_profile (user_id, display_name) values ('e1980000-0000-4000-8000-0000000000a1', '山田 花子')
  on conflict (user_id) do update set display_name = excluded.display_name;

create function pg_temp.as_user(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub": "%s", "role": "authenticated"}', p_user), true)
$$;
-- "a1:started a2:started", sorted by kind and person.
create function pg_temp.queued(p_operator text default 'e1980000-0000-4000-8000-000000000001') returns text language sql as $$
  select coalesce(string_agg(right(m.user_id::text, 2) || ':' || m.kind, ' ' order by m.kind, m.user_id), '')
    from private.support_mail m join public.support_access a on a.id = m.access_id
   where a.operator_id = p_operator::uuid and m.state = 'queued'
$$;

-- =============================================================================
-- Who may reach it
-- =============================================================================

select ok(not has_table_privilege('authenticated', 'private.support_mail', 'select'), 'staff cannot read the outbox');
select ok(not has_table_privilege('anon', 'private.support_mail', 'select'), 'nor anon');
select ok(not has_function_privilege('authenticated', 'private.claim_support_mail()', 'execute'), 'staff cannot claim mails (addresses)');
select ok(not has_function_privilege('authenticated', 'private.finish_support_mail(bigint, text, interval)', 'execute'), 'nor finish them');
select ok(has_function_privilege('service_role', 'private.claim_support_mail()', 'execute'), 'the service role can');
select hasnt_column('private', 'support_mail', 'email', 'the outbox holds no addresses');

-- =============================================================================
-- Start, renewed, ended early
-- =============================================================================

select pg_temp.as_user('e1980000-0000-4000-8000-0000000000a1');
set local role authenticated;
select lives_ok($$ select public.grant_support_access('e1980000-0000-4000-8000-000000000001', 7) $$, 'an owner lets support in');
reset role;
select is(pg_temp.queued(), 'a1:started a2:started', 'started: every owner once, nobody else');
select is((select count(*) from private.claim_support_mail()), 1::bigint, 'one mail is claimed at a time');
select is((select count(*) from private.support_mail where state = 'sending' and attempts = 1), 1::bigint, 'and is marked as being sent');
delete from private.support_mail;

set local role authenticated;
select lives_ok($$ select public.grant_support_access('e1980000-0000-4000-8000-000000000001', 30) $$, 'granted again while open, longer');
reset role;
select is(pg_temp.queued(), 'a1:extended a2:extended', 'one "extended" each: no "ended", no "started"');
select is((select count(*) from public.support_access where operator_id = 'e1980000-0000-4000-8000-000000000001' and replaced), 1::bigint,
  'the first grant is marked as replaced');
delete from private.support_mail;

-- The earlier grants are pushed back in time: now() stands still in a test.
update public.support_access set granted_at = granted_at - interval '2 days', ended_at = ended_at - interval '1 day'
 where operator_id = 'e1980000-0000-4000-8000-000000000001';
set local role authenticated;
select lives_ok($$ select public.grant_support_access('e1980000-0000-4000-8000-000000000001', 7) $$, 'granted again, shorter');
reset role;
select is(pg_temp.queued(), 'a1:changed a2:changed', 'one "changed" each when it now ends earlier');
delete from private.support_mail;

set local role authenticated;
select pg_temp.as_user('e1980000-0000-4000-8000-0000000000a2');
select is((select public.end_support_access('e1980000-0000-4000-8000-000000000001')), 1, 'the other owner ends it');
select is((select public.end_support_access('e1980000-0000-4000-8000-000000000001')), 0, 'a second time ends nothing');
reset role;
select is(pg_temp.queued(), 'a1:ended a2:ended', 'ended: every owner once');
update public.support_access set ended_at = ended_at where operator_id = 'e1980000-0000-4000-8000-000000000001';
select is(pg_temp.queued(), 'a1:ended a2:ended', 'touching the row queues nothing more');
select private.queue_expired_support_mails();
select is(pg_temp.queued(), 'a1:ended a2:ended', 'a grant that ended early never "runs out"');

-- What the engine gets.
-- Both owners' emails are queued at the same moment, in no fixed order: here a1 comes first.
update private.support_mail set event_at = event_at - interval '1 second' where user_id = 'e1980000-0000-4000-8000-0000000000a1';
select results_eq(
  $$ select kind, email, operator_name ->> 'ja', timezone, actor, ended_at = now() from private.claim_support_mail() $$,
  $$ values ('ended', 'a1@example.org', '北野', 'Asia/Tokyo', 'a2@example.org', true) $$,
  'the claim has the address, the operator, its time zone and who did it (no name: their address)');
delete from private.support_mail;
set local role authenticated;
select pg_temp.as_user('e1980000-0000-4000-8000-0000000000a1');
select public.grant_support_access('e1980000-0000-4000-8000-000000000001', 7);
reset role;
select is((select actor from private.claim_support_mail()), '山田 花子', 'who let support in, by name');
delete from private.support_mail;

-- =============================================================================
-- Ran out
-- =============================================================================

update public.support_access set granted_at = now() - interval '7 days', valid_until = now() - interval '10 seconds'
 where operator_id = 'e1980000-0000-4000-8000-000000000001' and ended_at is null;
select private.queue_expired_support_mails();
select is(pg_temp.queued(), '', 'ran out seconds ago: a renewal may still be on its way');
update public.support_access set valid_until = now() - interval '1 minute'
 where operator_id = 'e1980000-0000-4000-8000-000000000001' and ended_at is null;
select private.queue_expired_support_mails();
select is(pg_temp.queued(), 'a1:expired a2:expired', 'ran out: every owner once');
select private.queue_expired_support_mails();
update private.support_mail set state = 'sent';
select private.queue_expired_support_mails();
select is((select count(*) from private.support_mail), 2::bigint, 'and never again, also after it was sent');

-- Ran out just now, not noticed yet, then granted again: both, in this order.
delete from private.support_mail;
update public.support_access set valid_until = now() - interval '1 second'
 where operator_id = 'e1980000-0000-4000-8000-000000000001' and ended_at is null;
update public.support_access set granted_at = granted_at - interval '2 days', ended_at = ended_at - interval '1 day'
 where operator_id = 'e1980000-0000-4000-8000-000000000001' and ended_at is not null;
set local role authenticated;
select public.grant_support_access('e1980000-0000-4000-8000-000000000001', 7);
reset role;
select is(pg_temp.queued(), 'a1:expired a2:expired a1:started a2:started', 'a new grant after one ran out: "expired" and "started"');
-- Both owners' emails are queued at the same moment, in no fixed order: here a1 comes first.
update private.support_mail set event_at = event_at - interval '1 second' where kind = 'expired' and user_id = 'e1980000-0000-4000-8000-0000000000a1';
select results_eq($$ select kind, email from private.claim_support_mail() $$, $$ values ('expired', 'a1@example.org') $$, 'the older mails go first');
select results_eq($$ select kind, email from private.claim_support_mail() $$, $$ values ('expired', 'a2@example.org') $$, 'to everyone');
select is((select count(*) from private.claim_support_mail()), 0::bigint, 'the later ones wait while the older are being sent');
select private.finish_support_mail(id, 'queued', interval '5 minutes') from private.support_mail where state = 'sending' and user_id = 'e1980000-0000-4000-8000-0000000000a1';
select private.finish_support_mail(id, 'sent') from private.support_mail where state = 'sending';
select results_eq($$ select kind, email from private.claim_support_mail() $$, $$ values ('started', 'a2@example.org') $$,
  'a person whose mail waits for a retry does not hold up another');
select is((select count(*) from private.claim_support_mail()), 0::bigint, 'but their own later mail waits');
update private.support_mail set not_before = now() where not_before is not null;
select results_eq($$ select kind, attempts, email from private.claim_support_mail() $$, $$ values ('expired', 2, 'a1@example.org') $$,
  'the retry is due: second attempt');

-- =============================================================================
-- Not again when the outcome is unknown; people who left; old mails
-- =============================================================================

update private.support_mail set claimed_at = now() - interval '1 hour' where state = 'sending';
select results_eq($$ select kind, email from private.claim_support_mail() $$, $$ values ('started', 'a1@example.org') $$,
  'a mail left in sending (engine died) is not sent again and holds up nothing');
select private.finish_support_mail(id, 'sent') from private.support_mail where state = 'sending';
select private.finish_support_mail(id, 'queued', interval '0') from private.support_mail;
select is((select count(*) from private.support_mail where state = 'queued'), 0::bigint, 'a finished mail cannot be queued again');

select set_config('request.jwt.claims', '', true);
delete from private.support_mail;
insert into public.support_access (operator_id, valid_until) values ('e1980000-0000-4000-8000-000000000002', now() + interval '7 days');
select is(pg_temp.queued('e1980000-0000-4000-8000-000000000002'), 'a5:started', 'a grant by direct SQL is told too');
select is((select count(*) from private.support_mail), 1::bigint, 'only to that operator''s owner');
insert into public.staff_role (operator_id, user_id, role) values
  ('e1980000-0000-4000-8000-000000000002', 'e1980000-0000-4000-8000-0000000000a3', 'owner');
update public.staff_role set role = 'editor' where user_id = 'e1980000-0000-4000-8000-0000000000a5';
select is((select count(*) from private.claim_support_mail()), 0::bigint, 'nothing is sent to a person who is no longer an owner');
update public.staff_role set role = 'owner' where user_id = 'e1980000-0000-4000-8000-0000000000a5';
update private.support_mail set event_at = now() - interval '4 days';
select is((select count(*) from private.claim_support_mail()), 0::bigint, 'nor a mail about something more than 3 days ago');
update private.support_mail set event_at = now();
select is((select actor from private.claim_support_mail()), null, 'no name when nobody is known');

update public.support_access set granted_at = now() - interval '30 days', valid_until = now() - interval '4 days'
 where operator_id = 'e1980000-0000-4000-8000-000000000002';
select private.queue_expired_support_mails('e1980000-0000-4000-8000-000000000002');
select is((select count(*) from private.support_mail where kind = 'expired'), 0::bigint, 'a grant that ran out more than 3 days ago is not told');

update private.support_mail set state = 'sent', event_at = now() - interval '6 days';
select private.purge_support_mails();
select is((select count(*) from private.support_mail), 1::bigint, 'finished mails are kept for a week');
update private.support_mail set event_at = now() - interval '8 days';
select private.purge_support_mails();
select is((select count(*) from private.support_mail), 0::bigint, 'then deleted');
select is((select count(*) from cron.job where jobname = 'buspilot-purge-support-mails'), 1::bigint, 'by a daily job');

select * from finish();
rollback;
