-- Latest app build, for a soft "a new version is available" notice
-- (server#151).
--
-- public.app_version_policy (server#149) now holds two levels per app and
-- platform:
--
-- * latest_build: the newest build live in the store. A build below it shows
--   a dismissible "a new version is available" notice and keeps working.
-- * min_build: the lowest build the server supports. A build below it shows
--   the blocking "please update" screen.
--
-- latest_build >= min_build always holds: a build the server no longer
-- supports is also out of date, and a release that raises min_build has to
-- be live in the store first, so latest_build is raised with it (or before).
-- Raise both in one statement when raising min_build.
--
-- Read and write access is unchanged: anon and authenticated read every
-- column, only the service role, a migration or the operator's SQL writes.
-- Raise latest_build by hand once a build is live in the store (README
-- "Minimum app build"); the upload script does not touch it.
--
-- New rows start at 0 (no notice). Existing rows start at their min_build,
-- so the check holds on a backend that already raised min_build.

alter table public.app_version_policy
  add column latest_build integer not null default 0;

update public.app_version_policy set latest_build = min_build;

alter table public.app_version_policy
  add constraint app_version_policy_latest_at_least_min check (latest_build >= min_build);

comment on column public.app_version_policy.latest_build is
  'Newest build live in the store (Android versionCode, iOS CFBundleVersion). Builds below it show a dismissible "new version available" notice; 0 shows none. Never below min_build.';

comment on table public.app_version_policy is
  'Newest store build and lowest supported build per app and platform (server#149, server#151). Readable by everyone, also before sign-in; written only by the service role, migrations or the operator''s SQL. Raise latest_build and min_build only once the new build is live in the store.';
