-- Minimum supported app build, readable before sign-in (server#149).
--
-- Some server changes break old app builds (turning on the sign-in CAPTCHA
-- did: builds without a site key could no longer sign in and showed a server
-- error). With this table the operator tells builds below a minimum to update
-- before such a change goes live.
--
-- The contract the rider and Crew apps build against:
--
-- * One row per (app, platform). min_build is compared with the app's build
--   number (Android versionCode, iOS CFBundleVersion: the +N in
--   pubspec.yaml). A build below it shows the app's "please update" screen.
-- * The apps read it before they sign in, so anon and authenticated may
--   select. A failed read (offline, server error, no row) never blocks.
-- * Nothing the apps send can change it: only the service role, a migration
--   or SQL by the operator of the service. Raise it only once the new build
--   is live in the store (README "Minimum app build").
-- * note is for staff of the service and never shown in the apps, but
--   anyone with the anon key can read it: write nothing private there.
--
-- Seeded with min_build = 0 for every pair: nobody is blocked. A self-hosted
-- backend sets its own values.

create table public.app_version_policy (
  app text not null check (app in ('rider', 'crew')),
  platform text not null check (platform in ('android', 'ios')),
  min_build integer not null check (min_build >= 0),
  note text constraint app_version_policy_note_size check (char_length(note) <= 2000),
  primary key (app, platform)
);

comment on table public.app_version_policy is
  'Lowest app build each app and platform supports (server#149). Readable by everyone, also before sign-in; written only by the service role, migrations or the operator''s SQL. Raise min_build only once the new build is live in the store.';
comment on column public.app_version_policy.min_build is
  'Builds below this number (Android versionCode, iOS CFBundleVersion) must update. 0 blocks nobody.';
comment on column public.app_version_policy.note is
  'For staff of the service (why the minimum was raised); never shown in the apps, but readable with the anon key.';

alter table public.app_version_policy enable row level security;

-- Everyone reads; the apps never write (default privileges already take
-- writes from anon, this takes them from authenticated too).
revoke insert, update, delete on public.app_version_policy from anon, authenticated;
grant select on public.app_version_policy to anon, authenticated;

create policy "everyone reads the app version policy" on public.app_version_policy
  for select to anon, authenticated
  using (true);

insert into public.app_version_policy (app, platform, min_build) values
  ('rider', 'android', 0),
  ('rider', 'ios', 0),
  ('crew', 'android', 0),
  ('crew', 'ios', 0);
