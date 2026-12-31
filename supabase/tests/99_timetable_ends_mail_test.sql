-- Emails to owners 30 days before a timetable runs out (server#521,
-- 20270325100000_timetable_ends_mail.sql): which timetables, who is told,
-- once only, at which time of day; claiming, retrying and cleaning up. The
-- engine's part: engine/test/unit/timetable-end-mail.test.ts and
-- engine/test/db/timetable-end-mail.test.ts.
begin;
create extension if not exists pgtap with schema extensions;
select plan(54);

-- Nothing else may be told or claimed below.
delete from private.timetable_end_mail;
update public.operator set source = 'import' where source = 'office';

-- Trips in use cannot be archived; old data may still have some.
alter table public.trip_pattern disable trigger user;
-- Only the row that is left after a draft was applied matters here.
alter table public.timetable_draft disable trigger user;
-- An operator normally keeps an owner; one made by hand may have none yet.
alter table public.staff_role disable trigger user;

-- now() stands still in a test: a time zone where it is this hour.
create function pg_temp.zone(p_hour integer) returns text language sql stable as $$
  select 'Etc/GMT' || case when o > 0 then '-' || o when o < 0 then '+' || -o else '' end
    from (select (p_hour - extract(hour from now() at time zone 'UTC')::integer + 36) % 24 - 12 as o) x
$$;
create function pg_temp.op() returns uuid language sql immutable as $$ select 'e5210000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.today() returns date language sql stable as $$ select private.operator_today(pg_temp.op()) $$;
-- 'e521…00a1' and so on
create function pg_temp.id(p text) returns uuid language sql immutable as $$ select ('e5210000-0000-4000-8000-' || lpad(p, 12, '0'))::uuid $$;

insert into public.operator (id, slug, name, timezone) values (pg_temp.op(), 'ends-one', '{"ja": "北野", "en": "Kitano"}', pg_temp.zone(12));
insert into auth.users (id, email) values
  (pg_temp.id('a1'), 'a1@example.org'), (pg_temp.id('a2'), 'a2@example.org'), (pg_temp.id('a3'), 'a3@example.org'), (pg_temp.id('a4'), 'a4@example.org');
insert into public.staff_role (operator_id, user_id, role) values
  (pg_temp.op(), pg_temp.id('a1'), 'owner'), (pg_temp.op(), pg_temp.id('a2'), 'owner'), (pg_temp.op(), pg_temp.id('a3'), 'editor'), (pg_temp.op(), pg_temp.id('a4'), 'driver');
insert into public.route (id, operator_id, name, sort_order) values
  (pg_temp.id('b1'), pg_temp.op(), '{"ja": "北線", "en": "North"}', 1), (pg_temp.id('b2'), pg_temp.op(), '{"ja": "南線", "en": "South"}', 2);
insert into public.trip_pattern (id, operator_id, route_id, name) values
  (pg_temp.id('c1'), pg_temp.op(), pg_temp.id('b1'), 'n'), (pg_temp.id('c2'), pg_temp.op(), pg_temp.id('b2'), 's');
-- Changed yesterday or earlier unless a test says otherwise.
alter table public.service_calendar disable trigger set_updated_at;

-- A calendar with a trip on each pattern: days from today, weekdays (31: Monday to Friday, 96: the weekend).
create function pg_temp.calendar(p_id text, p_from integer, p_to integer, p_weekdays integer, variadic p_patterns text[]) returns void language sql as $$
  insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, updated_at)
  values (pg_temp.id(p_id), pg_temp.op(), p_id, p_weekdays, pg_temp.today() + p_from, pg_temp.today() + p_to, now() - interval '2 days');
  insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time)
  select pg_temp.op(), pg_temp.id(p), pg_temp.id(p_id), 28800 from unnest(p_patterns) p;
$$;
create function pg_temp.clear() returns void language sql as $$
  delete from public.trip where operator_id = pg_temp.op();
  delete from public.service_calendar where operator_id = pg_temp.op();
  delete from private.timetable_end_mail;
$$;
-- 'North +20 whole, South +20 some'
create function pg_temp.ends() returns text language sql as $$
  select coalesce(string_agg(format('%s %s +%s %s', r.name ->> 'en', right(e.calendar_id::text, 2), e.end_date - pg_temp.today(), case when e.whole then 'whole' else 'some' end), ', '
           order by r.sort_order, e.end_date, e.calendar_id), '')
    from private.timetable_ends(pg_temp.op()) e join public.route r on r.id = e.route_id
$$;
create function pg_temp.queued() returns text language sql as $$
  select coalesce(string_agg(right(user_id::text, 2), ' ' order by user_id), '') from private.timetable_end_mail where state = 'queued'
$$;
-- Sends what is due, as the engine does: who got one.
create function pg_temp.send() returns text language plpgsql as $$
declare v_mail record; v_to text[] := '{}';
begin
  perform private.queue_timetable_end_mails();
  loop
    select * into v_mail from private.claim_timetable_end_mail();
    exit when not found;
    perform private.finish_timetable_end_mail(v_mail.id, 'sent');
    v_to := v_to || split_part(v_mail.email, '@', 1);
  end loop;
  return array_to_string(array(select unnest(v_to) order by 1), ' ');
end $$;

-- =============================================================================
-- Who may reach it
-- =============================================================================

select ok(not has_table_privilege('authenticated', 'private.timetable_end_mail', 'select') and not has_table_privilege('anon', 'private.timetable_end_mail', 'select'), 'nobody reads the outbox');
select ok(not has_table_privilege('authenticated', 'private.timetable_end_told', 'select') and not has_table_privilege('anon', 'private.timetable_end_told', 'select'), 'nor what was told');
select is((select count(*) from unnest(array['timetable_ends(uuid)', 'timetable_end_mail_hours(text)', 'queue_timetable_end_mails()', 'claim_timetable_end_mail()', 'finish_timetable_end_mail(bigint, text, interval)', 'purge_timetable_end_mails()']) f
  cross join unnest(array['anon', 'authenticated']) r where has_function_privilege(r, 'private.' || f, 'execute')), 0::bigint, 'staff and riders cannot call the functions');
select is((select count(*) from unnest(array['queue_timetable_end_mails()', 'claim_timetable_end_mail()', 'finish_timetable_end_mail(bigint, text, interval)']) f
  where has_function_privilege('service_role', 'private.' || f, 'execute')), 3::bigint, 'the service role can');
select hasnt_column('private', 'timetable_end_mail', 'email', 'the outbox holds no addresses');

-- =============================================================================
-- Which timetables: as in Office (app/utils/timetableEnds.ts)
-- =============================================================================

select pg_temp.calendar('d1', -100, 31, 31, 'c1');
select is(pg_temp.ends(), '', 'not 31 days before');
select pg_temp.clear(), pg_temp.calendar('d1', -100, 30, 31, 'c1', 'c2');
select is(pg_temp.ends(), 'North d1 +30 whole, South d1 +30 whole', '30 days before, every route of the calendar');
select pg_temp.clear(), pg_temp.calendar('d1', -100, 0, 31, 'c1');
select is(pg_temp.ends(), 'North d1 +0 whole', 'on the last day still');
select pg_temp.clear(), pg_temp.calendar('d1', -100, -1, 31, 'c1');
select is(pg_temp.ends(), '', 'not after it');
select pg_temp.clear(), pg_temp.calendar('d1', -10, 19, 31, 'c1');
select is(pg_temp.ends(), '', '30 days long: for an event');
select pg_temp.clear(), pg_temp.calendar('d1', -11, 19, 31, 'c1');
select is(pg_temp.ends(), 'North d1 +19 whole', '31 days long: a timetable');

select pg_temp.clear(), pg_temp.calendar('d1', -100, 20, 31, 'c1', 'c2'), pg_temp.calendar('d2', 21, 200, 31, 'c1');
select is(pg_temp.ends(), 'South d1 +20 whole', 'not where the next timetable is set');
select pg_temp.clear(), pg_temp.calendar('d1', -100, 20, 31, 'c1'), pg_temp.calendar('d2', 21, 30, 31, 'c1');
select is(pg_temp.ends(), 'North d1 +20 some', 'some days for an event afterwards are not the next timetable');
select pg_temp.clear(), pg_temp.calendar('d1', -30, 20, 31, 'c1'), pg_temp.calendar('d2', -100, 200, 31, 'c1');
select is(pg_temp.ends(), '', 'not an extra timetable beside one that goes on');
select pg_temp.clear(), pg_temp.calendar('d1', -100, 20, 31, 'c1'), pg_temp.calendar('d2', -100, 200, 96, 'c1');
select is(pg_temp.ends(), 'North d1 +20 some', 'the weekend goes on: some trips');
select pg_temp.clear(), pg_temp.calendar('d1', -100, 20, 31, 'c1'), pg_temp.calendar('d2', -100, 25, 96, 'c1');
select is(pg_temp.ends(), 'North d1 +20 some, North d2 +25 whole', 'two ends: the later one is the end of all');

select pg_temp.clear(), pg_temp.calendar('d1', -100, 20, 31, 'c1');
update public.route set active = false where id = pg_temp.id('b1');
select is(pg_temp.ends(), '', 'not of a route that is switched off');
update public.route set active = true where id = pg_temp.id('b1');
update public.trip_pattern set archived_at = now() where id = pg_temp.id('c1');
select is(pg_temp.ends(), '', 'nor of archived trips');
update public.trip_pattern set archived_at = null, valid_until = pg_temp.today() + 20 where id = pg_temp.id('c1');
select is(pg_temp.ends(), '', 'nor of trips that were given a last day');
update public.trip_pattern set valid_until = null where id = pg_temp.id('c1');
update public.operator set source = 'import' where id = pg_temp.op();
select is(pg_temp.ends(), '', 'nor of a timetable that comes from a feed');
update public.operator set source = 'office' where id = pg_temp.op();
select is(pg_temp.ends(), 'North d1 +20 whole', 'back again');

-- A new timetable has ended it.
insert into public.timetable_draft (id, operator_id, status, applied_at, valid_from, valid_until, content, source, changes) values
  (pg_temp.id('f1'), pg_temp.op(), 'applied', now(), pg_temp.today() + 21, pg_temp.today() + 200, '{}', 'template',
   jsonb_build_object('calendar_changes', jsonb_build_array(jsonb_build_object('calendar_id', pg_temp.id('d1'), 'kind', 'ended'))));
select is(pg_temp.ends(), '', 'not what a new timetable has ended');
update public.timetable_draft set status = 'taken_back' where id = pg_temp.id('f1');
select is(pg_temp.ends(), 'North d1 +20 whole', 'again when that was taken back');
update public.timetable_draft set status = 'applied', valid_from = pg_temp.today() + 20 where id = pg_temp.id('f1');
select is(pg_temp.ends(), 'North d1 +20 whole', 'and when it was made longer since');
update public.timetable_draft set valid_from = pg_temp.today() + 21, changes = '{"calendar_changes": []}' where id = pg_temp.id('f1');
select is(pg_temp.ends(), 'North d1 +20 whole', 'and when that one changed other calendars');
delete from public.timetable_draft where id = pg_temp.id('f1');

-- =============================================================================
-- Who is told, and when
-- =============================================================================

select private.queue_timetable_end_mails();
select private.queue_timetable_end_mails();
select is(pg_temp.queued(), 'a1 a2', 'every owner once; no editor, no driver');
select is(pg_temp.send(), 'a1 a2', 'and it is sent');
select is(pg_temp.send(), '', 'only once');
select pg_temp.calendar('d2', -100, 28, 96, 'c2');
select is(pg_temp.send(), 'a1 a2', 'another one that ends: told too');
update public.service_calendar set end_date = pg_temp.today() + 25 where id = pg_temp.id('d1');
select private.queue_timetable_end_mails();
select pg_temp.calendar('d3', -100, 29, 3, 'c2');
select private.queue_timetable_end_mails();
select is(pg_temp.queued(), 'a1 a2', 'another last day: told again; no second email while the first still waits');
select is(pg_temp.send(), 'a1 a2', 'that one names the newer end as well');
select is(pg_temp.send(), '', 'so there is no other one for it');
update public.staff_role set role = 'owner' where user_id = pg_temp.id('a3');
select is(pg_temp.send(), 'a3', 'a new owner is told, the others not again');
update public.staff_role set role = 'editor' where user_id = pg_temp.id('a3');

select pg_temp.clear(), pg_temp.calendar('d1', -100, 20, 31, 'c1'), pg_temp.calendar('d2', -100, 20, 96, 'c1');
update public.service_calendar set updated_at = now() where id = pg_temp.id('d2');
select is(pg_temp.send(), '', 'not on the day somebody changed one of them');
update public.service_calendar set updated_at = now() - interval '1 day' where id = pg_temp.id('d2');
select is(pg_temp.send(), 'a1 a2', 'the next day, one email for both');
select is(pg_temp.send(), '', 'and no second one');

select pg_temp.clear(), pg_temp.calendar('d1', -100, 20, 31, 'c1');
update public.service_calendar set updated_at = now() - interval '1 day' where id = pg_temp.id('d1');
update public.operator set timezone = pg_temp.zone(7) where id = pg_temp.op();
update public.service_calendar set end_date = pg_temp.today() + 20 where id = pg_temp.id('d1');
select private.queue_timetable_end_mails();
select is(pg_temp.queued(), '', 'not before 8:00');
update public.operator set timezone = pg_temp.zone(20) where id = pg_temp.op();
select private.queue_timetable_end_mails();
select is(pg_temp.queued(), '', 'nor from 20:00');
update public.operator set timezone = pg_temp.zone(8) where id = pg_temp.op();
update public.staff_role set role = 'editor' where user_id in (pg_temp.id('a1'), pg_temp.id('a2'));
select private.queue_timetable_end_mails();
select is(pg_temp.queued(), '', 'nobody without an owner');
update public.staff_role set role = 'owner' where user_id in (pg_temp.id('a1'), pg_temp.id('a2'));
select private.queue_timetable_end_mails();
select is(pg_temp.queued(), 'a1 a2', 'from 8:00, once there is an owner');
update public.operator set timezone = pg_temp.zone(20) where id = pg_temp.op();
update public.service_calendar set end_date = pg_temp.today() + 20 where id = pg_temp.id('d1');
select is((select count(*) from private.claim_timetable_end_mail()), 0::bigint, 'one that still waits in the evening stays until the morning');

-- =============================================================================
-- Sending
-- =============================================================================

update public.operator set timezone = pg_temp.zone(12) where id = pg_temp.op();
select pg_temp.clear(), pg_temp.calendar('d1', -100, 20, 31, 'c1', 'c2'), pg_temp.calendar('d2', -100, 20, 96, 'c1'), pg_temp.calendar('d3', -100, 200, 96, 'c2');
select private.queue_timetable_end_mails();
-- Both owners' emails are queued at the same moment, in no fixed order: here a1 comes first.
update private.timetable_end_mail set event_at = event_at - interval '1 second' where user_id = pg_temp.id('a1');
update public.service_calendar set end_date = pg_temp.today() + 200 where id in (pg_temp.id('d1'), pg_temp.id('d2'));
select is((select count(*) from private.claim_timetable_end_mail()), 0::bigint, 'nothing to send once it was extended');
update public.service_calendar set end_date = pg_temp.today() + 20 where id in (pg_temp.id('d1'), pg_temp.id('d2'));
select results_eq($$ select attempts, email, operator_name ->> 'en', ends from private.claim_timetable_end_mail() $$,
  $$ select 1, 'a1@example.org', 'Kitano', jsonb_build_array(
       jsonb_build_object('route', '{"ja": "北線", "en": "North"}'::jsonb, 'last_day', pg_temp.today() + 20, 'whole', true),
       jsonb_build_object('route', '{"ja": "南線", "en": "South"}'::jsonb, 'last_day', pg_temp.today() + 20, 'whole', false)) $$,
  'the claim has all that the email says: a route once, also with two calendars');
select is((select email from private.claim_timetable_end_mail()), 'a2@example.org', 'then the next owner');
select is((select count(*) from private.claim_timetable_end_mail()), 0::bigint, 'each only once');
select pg_temp.calendar('d4', -100, 22, 3, 'c1');
select private.queue_timetable_end_mails();
select is(pg_temp.queued(), '', 'no other one while they are being sent');
delete from public.trip where service_calendar_id = pg_temp.id('d4');
select private.finish_timetable_end_mail(id, 'queued', interval '5 minutes') from private.timetable_end_mail;
select is((select count(*) from private.claim_timetable_end_mail()), 0::bigint, 'a retry waits');
update private.timetable_end_mail set not_before = now();
update public.staff_role set role = 'editor' where user_id = pg_temp.id('a1');
select results_eq($$ select email, attempts from private.claim_timetable_end_mail() $$, $$ values ('a2@example.org', 2) $$, 'nothing goes to a person who is no longer an owner');
select private.finish_timetable_end_mail(id, 'sent') from private.timetable_end_mail;
select is((select string_agg(state, ' ' order by state) from private.timetable_end_mail), 'queued sent', 'only what is being sent can be finished');
update public.staff_role set role = 'owner' where user_id = pg_temp.id('a1');
update private.timetable_end_mail set event_at = now() - interval '4 days' where state = 'queued';
select is((select count(*) from private.claim_timetable_end_mail()), 0::bigint, 'nor after three days');

-- The daily cleaning.
update private.timetable_end_mail set event_at = now() - interval '8 days' where state = 'queued';
update private.timetable_end_told set end_date = current_date - 3 where calendar_id = pg_temp.id('d2');
select private.purge_timetable_end_mails();
select is((select string_agg(state, ' ') from private.timetable_end_mail), 'sent', 'emails after 7 days');
select is((select string_agg(distinct right(calendar_id::text, 2), ' ') from private.timetable_end_told where calendar_id in (pg_temp.id('d1'), pg_temp.id('d2'))), 'd1', 'what was told once the day is over');
select is((select count(*) from cron.job where jobname = 'buspilot-purge-timetable-end-mails'), 1::bigint, 'every day');
delete from public.trip where operator_id = pg_temp.op();
select lives_ok($$ delete from public.service_calendar where operator_id = pg_temp.op() $$, 'a calendar that was told about can be deleted');

select * from finish();
rollback;
