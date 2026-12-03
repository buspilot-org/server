-- News posts as push notifications (server#136,
-- 20261224100000_news_push.sql): who gets a post (the same posts the rider
-- app lists, checked against RLS and the app's query as each device), taken
-- once, never again after an edit, not when old, scheduled posts when they
-- go live, the queue, RLS and retention.
-- Uses the demo operator from seed.sql (route 101 for audience 601 only).
begin;
create extension if not exists pgtap with schema extensions;
select plan(36);

-- Route 102: public, with a pattern through stop 203. Audience 602: no routes.
insert into public.route (id, operator_id, slug, name, short_name, visibility) values
  ('d0000000-0000-4000-8000-000000000102', 'd0000000-0000-4000-8000-000000000001', 'news-public', '{"en": "Public B"}', 'B', 'public');
insert into public.trip_pattern (id, operator_id, route_id, shape_id, name, direction) values
  ('d0000000-0000-4000-8000-000000000302', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000102',
   'd0000000-0000-4000-8000-000000000401', 'Public B', 0);
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000302', 1, 'd0000000-0000-4000-8000-000000000203', 0, 0);
-- Route 103: public but inactive. Operator 0ff: another operator.
insert into public.route (id, operator_id, slug, name, short_name, visibility, active) values
  ('d0000000-0000-4000-8000-000000000103', 'd0000000-0000-4000-8000-000000000001', 'news-inactive', '{"en": "Inactive C"}', 'C', 'public', false);
insert into public.operator (id, slug, name) values ('d0000000-0000-4000-8000-0000000000ff', 'news-other', '{"en": "Other"}');
insert into public.audience (id, operator_id, name) values
  ('d0000000-0000-4000-8000-000000000602', 'd0000000-0000-4000-8000-000000000001', '{"en": "Staff families"}');

-- Rider devices:
--   a: member of 601, push target, ja
--   b: member of 601, no push target
--   c: added public route 102 from a link (and 103 before it went inactive)
--   d: no membership, nothing of route 102
--   e: revoked membership of 601
--   f: follows stop 203 (scope stop: routes 101 and 102 stop there; sees 102)
--   g: member of 602
insert into auth.users (id, is_anonymous)
select ('f9c00000-0000-4000-8000-00000000000' || x)::uuid, true
  from unnest(array['a', 'b', 'c', 'd', 'e', 'f']) x;
insert into auth.users (id, is_anonymous) values ('f9c00000-0000-4000-8000-000000000007', true);
insert into public.device (id, push_token, language) values
  ('f9c00000-0000-4000-8000-00000000000a', 'fid-a', 'ja'),
  ('f9c00000-0000-4000-8000-00000000000b', null, 'ja'),
  ('f9c00000-0000-4000-8000-00000000000c', 'fid-c', 'en'),
  ('f9c00000-0000-4000-8000-00000000000d', 'fid-d', 'en'),
  ('f9c00000-0000-4000-8000-00000000000e', 'fid-e', 'en'),
  ('f9c00000-0000-4000-8000-00000000000f', 'fid-f', 'en'),
  ('f9c00000-0000-4000-8000-000000000007', 'fid-g', 'en');
insert into public.membership (operator_id, device_id, audience_id, revoked_at) values
  ('d0000000-0000-4000-8000-000000000001', 'f9c00000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-000000000601', null),
  ('d0000000-0000-4000-8000-000000000001', 'f9c00000-0000-4000-8000-00000000000b', 'd0000000-0000-4000-8000-000000000601', null),
  ('d0000000-0000-4000-8000-000000000001', 'f9c00000-0000-4000-8000-00000000000e', 'd0000000-0000-4000-8000-000000000601', now() - interval '1 day'),
  ('d0000000-0000-4000-8000-000000000001', 'f9c00000-0000-4000-8000-000000000007', 'd0000000-0000-4000-8000-000000000602', null);
insert into public.public_route_member (device_id, operator_id, route_id) values
  ('f9c00000-0000-4000-8000-00000000000c', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000102'),
  ('f9c00000-0000-4000-8000-00000000000c', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000103');
insert into public.subscription (operator_id, device_id, stop_id) values
  ('d0000000-0000-4000-8000-000000000001', 'f9c00000-0000-4000-8000-00000000000f', 'd0000000-0000-4000-8000-000000000203');

-- Posts, published a minute ago unless said otherwise (send_push on unless said):
--   e1 general      e2 route 101       e3 audience 601     e4 audience 602
--   e5 route 102    e6 switch off      e7 published 7 h ago
--   e8 expired      e9 scheduled in an hour                ea draft
--   eb route 103 (inactive)            ec general post of another operator
insert into public.post (id, operator_id, title, body, audience_id, route_id, published_at, expires_at, send_push) values
  ('d0000000-0000-4000-8000-0000000000e1', 'd0000000-0000-4000-8000-000000000001', '{"en": "General"}', '{"en": "x"}', null, null, now() - interval '1 minute', null, true),
  ('d0000000-0000-4000-8000-0000000000e2', 'd0000000-0000-4000-8000-000000000001', '{"en": "Route A"}', '{"en": "x"}', null, 'd0000000-0000-4000-8000-000000000101', now() - interval '1 minute', null, true),
  ('d0000000-0000-4000-8000-0000000000e3', 'd0000000-0000-4000-8000-000000000001', '{"en": "Parents"}', '{"en": "x"}', 'd0000000-0000-4000-8000-000000000601', null, now() - interval '1 minute', null, true),
  ('d0000000-0000-4000-8000-0000000000e4', 'd0000000-0000-4000-8000-000000000001', '{"en": "Families"}', '{"en": "x"}', 'd0000000-0000-4000-8000-000000000602', null, now() - interval '1 minute', null, true),
  ('d0000000-0000-4000-8000-0000000000e5', 'd0000000-0000-4000-8000-000000000001', '{"en": "Route B"}', '{"en": "x"}', null, 'd0000000-0000-4000-8000-000000000102', now() - interval '1 minute', null, true),
  ('d0000000-0000-4000-8000-0000000000e6', 'd0000000-0000-4000-8000-000000000001', '{"en": "Quiet"}', '{"en": "x"}', null, null, now() - interval '1 minute', null, false),
  ('d0000000-0000-4000-8000-0000000000e7', 'd0000000-0000-4000-8000-000000000001', '{"en": "Old"}', '{"en": "x"}', null, null, now() - interval '7 hours', null, true),
  ('d0000000-0000-4000-8000-0000000000e8', 'd0000000-0000-4000-8000-000000000001', '{"en": "Expired"}', '{"en": "x"}', null, null, now() - interval '1 hour', now() - interval '1 minute', true),
  ('d0000000-0000-4000-8000-0000000000e9', 'd0000000-0000-4000-8000-000000000001', '{"en": "Later"}', '{"en": "x"}', null, null, now() + interval '1 hour', null, true),
  ('d0000000-0000-4000-8000-0000000000ea', 'd0000000-0000-4000-8000-000000000001', '{"en": "Draft"}', '{"en": "x"}', null, null, null, null, true),
  ('d0000000-0000-4000-8000-0000000000eb', 'd0000000-0000-4000-8000-000000000001', '{"en": "Route C"}', '{"en": "x"}', null, 'd0000000-0000-4000-8000-000000000103', now() - interval '1 minute', null, true),
  ('d0000000-0000-4000-8000-0000000000ec', 'd0000000-0000-4000-8000-0000000000ff', '{"en": "Elsewhere"}', '{"en": "x"}', null, null, now() - interval '1 minute', null, true);

create temporary table t_dev (k text, id uuid);
insert into t_dev select x, ('f9c00000-0000-4000-8000-00000000000' || x)::uuid from unnest(array['a', 'b', 'c', 'd', 'e', 'f']) x;
insert into t_dev values ('g', 'f9c00000-0000-4000-8000-000000000007');
create temporary table t_lists (k text, post text);
grant select on t_dev to authenticated;
grant insert, select on t_lists to authenticated;

-- =============================================================================
-- The rule matches what the app lists (RLS and the app's news query), as
-- each device
-- =============================================================================
do $$
declare
  v record;
begin
  for v in select * from t_dev loop
    perform set_config('request.jwt.claims', json_build_object('sub', v.id, 'role', 'authenticated', 'is_anonymous', true)::text, true);
    set local role authenticated;
    insert into t_lists
    select v.k, right(p.id::text, 2)
      from public.post p
     where p.title->>'en' is not null and right(p.id::text, 2) ~ '^e[1-9a-c]$'
       and (p.operator_id in (select m.operator_id from public.membership m where m.device_id = v.id and m.revoked_at is null)
            or p.route_id in (select r.id from public.my_routes() r));
    reset role;
  end loop;
end $$;

select is(
  (select string_agg(k || ':' || post, ' ' order by k, post) from t_lists),
  'a:e1 a:e2 a:e3 a:e5 a:e6 a:e7 b:e1 b:e2 b:e3 b:e5 b:e6 b:e7 c:e5 f:e5 g:e1 g:e4 g:e5 g:e6 g:e7',
  'as each device, the app lists: members their operator''s posts, the route and audience posts they may see; a link or a follow the public route''s posts; nothing of an inactive route or another operator');
select is(
  (select string_agg(d.k || ':' || right(p.id::text, 2), ' ' order by d.k, right(p.id::text, 2))
     from t_dev d
     cross join public.post p
    where right(p.id::text, 2) ~ '^e[1-9a-c]$'
      and private.device_lists_post(d.id, p.id)),
  (select string_agg(k || ':' || post, ' ' order by k, post) from t_lists),
  'device_lists_post gives the same for every device and post');
select ok(not private.device_lists_post('f9c00000-0000-4000-8000-00000000000a', gen_random_uuid()), 'an unknown post: false');

-- =============================================================================
-- Taking posts
-- =============================================================================
create temporary table t_claim as select * from private.claim_post_pushes();
select is(
  (select string_agg(right(post_id::text, 2) || '=' || recipients, ' ' order by post_id) from t_claim),
  'e1=2 e2=1 e3=1 e4=1 e5=4 eb=0 ec=0',
  'taken: due posts with send_push, with their recipients (devices with a push target)');
select is(
  (select string_agg(d.k || ':' || right(pd.post_id::text, 2), ' ' order by d.k, pd.post_id)
     from public.post_delivery pd join t_dev d on d.id = pd.device_id),
  'a:e1 a:e2 a:e3 a:e5 c:e5 f:e5 g:e1 g:e4 g:e5',
  'one queued delivery per device that lists the post and has a push target');
select ok((select bool_and(result = 'queued' and sent_at is null) from public.post_delivery), 'all queued');
select is((select recipients from public.post_push where post_id = 'd0000000-0000-4000-8000-0000000000e1'), 2, 'post_push records the count');
select ok(not exists (select 1 from public.post_push where post_id in (
  'd0000000-0000-4000-8000-0000000000e6', 'd0000000-0000-4000-8000-0000000000e7', 'd0000000-0000-4000-8000-0000000000e8',
  'd0000000-0000-4000-8000-0000000000e9', 'd0000000-0000-4000-8000-0000000000ea')),
  'not taken: switch off, published 7 hours ago, expired, scheduled, draft');

select is((select count(*)::int from private.claim_post_pushes()), 0, 'taken once: a second run takes nothing');

update public.post
   set title = '{"en": "General (edited)"}', published_at = now(), audience_id = null
 where id = 'd0000000-0000-4000-8000-0000000000e1';
update public.post set audience_id = null where id = 'd0000000-0000-4000-8000-0000000000e4';
select is((select count(*)::int from private.claim_post_pushes()), 0, 'edited posts (text, time, audience) are not taken again');
select is((select count(*)::int from public.post_delivery where post_id = 'd0000000-0000-4000-8000-0000000000e4'), 1,
  'nobody new is queued for an edited post');

update public.post set send_push = true where id = 'd0000000-0000-4000-8000-0000000000e6';
select is((select string_agg(right(post_id::text, 2), ' ') from private.claim_post_pushes()), 'e6',
  'the switch turned on soon after publishing: taken now');
update public.post set published_at = now() - interval '1 second' where id = 'd0000000-0000-4000-8000-0000000000e9';
select is((select string_agg(right(post_id::text, 2) || '=' || recipients, ' ') from private.claim_post_pushes()), 'e9=2',
  'a scheduled post is taken when it goes live');
update public.post set send_push = true, published_at = now() - interval '2 hours' where id = 'd0000000-0000-4000-8000-0000000000ea';
select is((select count(*)::int from private.claim_post_pushes(interval '1 hour')), 0, 'p_max_age: older posts are not taken');
update public.post set send_push = false where id = 'd0000000-0000-4000-8000-0000000000ea';

-- =============================================================================
-- Queue
-- =============================================================================
create temporary table t_due as select * from private.post_deliveries_due(500);
select is((select count(*)::int from t_due), 13, 'every queued delivery is due');
select is(
  (select title->>'en' || '|' || category || '|' || push_token || '|' || language from t_due
    where post_id = 'd0000000-0000-4000-8000-0000000000e1' and device_id = 'f9c00000-0000-4000-8000-00000000000a'),
  'General (edited)|general|fid-a|ja',
  'with the post as it is now and the device''s target and language');
select is((select count(*)::int from private.post_deliveries_due(3)), 3, 'p_limit');

update public.post_delivery set result = 'pending'
 where post_id = 'd0000000-0000-4000-8000-0000000000e5' and device_id = 'f9c00000-0000-4000-8000-00000000000c';
update public.device set push_token = null where id = 'f9c00000-0000-4000-8000-00000000000f';
update public.membership set revoked_at = now() where device_id = 'f9c00000-0000-4000-8000-000000000007';
update public.post set expires_at = now() where id = 'd0000000-0000-4000-8000-0000000000e2';
update public.post set send_push = false where id = 'd0000000-0000-4000-8000-0000000000e3';
select is(
  (select string_agg(d.k || ':' || right(x.post_id::text, 2), ' ' order by d.k, x.post_id)
     from private.post_deliveries_due(500) x join t_dev d on d.id = x.device_id),
  'a:e1 a:e5 a:e6 a:e9',
  'not due: pending, no push target any more, membership revoked, post expired, switch turned off');
select is((select count(*)::int from private.claim_post_pushes()), 0, 'nothing new to take');
select is(
  (select string_agg(d.k || ':' || right(pd.post_id::text, 2) || '=' || pd.result, ' ' order by d.k, pd.post_id)
     from public.post_delivery pd join t_dev d on d.id = pd.device_id),
  'a:e1=queued a:e2=expired a:e3=expired a:e5=queued a:e6=queued a:e9=queued c:e5=pending f:e5=expired '
  'g:e1=expired g:e4=expired g:e5=expired g:e6=expired g:e9=expired',
  'taking also marks queued rows that are no longer due as expired, once');

update public.post_delivery set not_before = now() + interval '5 minutes'
 where post_id = 'd0000000-0000-4000-8000-0000000000e1' and device_id = 'f9c00000-0000-4000-8000-00000000000a';
select is((select string_agg(right(post_id::text, 2), ' ' order by post_id) from private.post_deliveries_due(500)), 'e5 e6 e9',
  'queued again after a failure that may work later: not before not_before');
update public.post_delivery set not_before = now() - interval '1 second'
 where post_id = 'd0000000-0000-4000-8000-0000000000e1' and device_id = 'f9c00000-0000-4000-8000-00000000000a';
select is((select count(*)::int from private.post_deliveries_due(500)), 4, 'due again once not_before passed');

-- =============================================================================
-- Deleting
-- =============================================================================
delete from public.post where id = 'd0000000-0000-4000-8000-0000000000e9';
select ok(not exists (select 1 from public.post_delivery where post_id = 'd0000000-0000-4000-8000-0000000000e9')
          and not exists (select 1 from public.post_push where post_id = 'd0000000-0000-4000-8000-0000000000e9'),
  'a deleted post takes its pushes with it');
delete from auth.users where id = 'f9c00000-0000-4000-8000-00000000000a';
select ok(not exists (select 1 from public.post_delivery where device_id = 'f9c00000-0000-4000-8000-00000000000a'),
  'a deleted device takes its deliveries with it');

-- =============================================================================
-- RLS and grants
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9c00000-0000-4000-8000-00000000000c", "role": "authenticated", "is_anonymous": true}', true);
select is((select count(*)::int from public.post_delivery), 0, 'riders read no deliveries, not even their own');
select is((select count(*)::int from public.post_push), 0, 'riders read no post pushes');
select throws_ok($$ insert into public.post_push (post_id) values ('d0000000-0000-4000-8000-0000000000e7') $$, '42501', null,
  'riders cannot mark a post as pushed');
select throws_ok($$ select private.claim_post_pushes() $$, '42501', null, 'riders cannot take posts');
select throws_ok($$ select * from private.post_deliveries_due() $$, '42501', null, 'riders cannot list deliveries');
reset role;

insert into auth.users (id, email) values ('f9c00000-0000-4000-8000-0000000000aa', 'news-editor@example.com');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'f9c00000-0000-4000-8000-0000000000aa', 'editor');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9c00000-0000-4000-8000-0000000000aa", "role": "authenticated"}', true);
select is((select recipients from public.post_push where post_id = 'd0000000-0000-4000-8000-0000000000e5'), 4,
  'staff see whether and to how many phones a post was pushed');
select is((select count(*)::int from public.post_delivery), 0, 'staff read no deliveries (who got what)');
delete from public.post_push;
select is((select count(*)::int from public.post_push where post_id = 'd0000000-0000-4000-8000-0000000000e5'), 1,
  'staff cannot clear the mark to push again');
reset role;

-- =============================================================================
-- Retention
-- =============================================================================
update public.post_delivery set created_at = now() - interval '31 days'
 where post_id = 'd0000000-0000-4000-8000-0000000000e5' and device_id = 'f9c00000-0000-4000-8000-00000000000c';
select is(private.purge_post_deliveries(), 1, 'deliveries older than 30 days are purged');
select ok(exists (select 1 from public.post_push where post_id = 'd0000000-0000-4000-8000-0000000000e5'),
  'the post stays marked as pushed');
update public.post_delivery set created_at = now() - interval '31 days'
 where post_id = 'd0000000-0000-4000-8000-0000000000e4' and device_id = 'f9c00000-0000-4000-8000-000000000007';
select lives_ok('select private.purge_expired_data()', 'the daily purge runs');
select ok(not exists (select 1 from public.post_delivery where post_id = 'd0000000-0000-4000-8000-0000000000e4'),
  'the daily purge (purge_expired_data) purges them');

select * from finish();
rollback;
