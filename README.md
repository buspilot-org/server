# Buspilot server

Server side of [Buspilot](https://buspilot.org), a bus tracking service for privately operated buses (schools, kindergartens, driving schools, hotel shuttles, sports clubs).

| Folder | Content |
|---|---|
| `supabase/` | Supabase project: `config.toml`, SQL migrations (schema, PostGIS, row-level security), seed data for a demo operator |
| `engine/` | Service that receives vehicle positions (OsmAnd protocol from the crew app), assigns positions to trips, tracks progress along the route, stop events, ETAs, arrival alerts by push, and the live API for the rider app and public pages (see [engine/README.md](engine/README.md)) |
| `gtfs/` | Service that imports open GTFS / GTFS-JP feeds from the GTFS data repository (gtfs-data.jp): daily check, our own copy of each file, guards and validators (see [gtfs/README.md](gtfs/README.md)) |
| `deploy/` | Docker Compose deployment of the engine with a Cloudflare tunnel, and of the gtfs service (see [deploy/README.md](deploy/README.md)) |

Positions come straight from the crew app (the [Traccar Client SDK](https://github.com/traccar/traccar-client-sdk), OsmAnd protocol) to the engine; the Traccar server is no longer in the path. The engine turns them into trip state; Supabase stores schedules, trip state, access and content, 48 hours of raw positions and one simplified track per trip that ran.

## Local development

Requirements: Node.js, and Docker or Podman.

```bash
npm install
npx supabase start
```

The Supabase CLI version is pinned in `package.json` (`npx supabase --version`). Local ports are 553xx (API `http://127.0.0.1:55321`, Studio `http://127.0.0.1:55323`, database port `55322`), so they don't clash with other local Supabase projects.

With Podman, point the CLI at the Podman socket first:

```bash
export DOCKER_HOST="unix://$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}')"
```

Useful commands:

```bash
npx supabase migration new <name>   # new empty migration in supabase/migrations/
npx supabase db reset               # recreate the local database from migrations + seed
npx supabase test db                # run database tests (pgTAP) in supabase/tests/
(cd supabase/functions/invite-staff && deno test)   # Edge Function unit tests (needs Deno 2)
npx supabase stop
```

## Database

Migrations in `supabase/migrations/` create the schema (Postgres + PostGIS), row-level security, a daily retention job (pg_cron) and the reference data for Japanese national holidays. Tests in `supabase/tests/` are pgTAP.

- **Identities** are Supabase Auth users: staff sign in with an email one-time code and get a role per operator in `staff_role` (`owner`, `editor`, `driver`); rider devices sign in anonymously and get a `device` row with the same ID.
- **Staff** are added by owners in Buspilot Office through the `invite-staff` Edge Function (`supabase/functions/invite-staff`): `POST /functions/v1/invite-staff` with `{ operator_id, email, role, display_name? }` and the owner's access token. An address with an account gets the role; a new address gets Supabase's invite email (`supabase/templates/invite.html`, Japanese and English, no link and no code: it says who added them and which app to open: drivers Buspilot Crew, office staff Buspilot Office at the site URL, then the email code). The answer is `{ "status": "added" }` in both cases, or `already_staff` (role unchanged). At most 10 people added per operator and 15 in the whole project per hour, new or existing accounts alike (`429 rate_limited`), because invitation emails share the project's hourly email limit (30) with sign-in codes. Answer times are rounded up to whole 3-second steps, so the invitation email does not show in the response time. One hint remains: when the project's Auth email limit is used up, only new addresses fail with 429. The function calls `add_staff_by_email()`, which only the service role may run.
- **Staff names** come in two kinds: the person's own name (`staff_profile`, one per person, set only by the person) and a name an operator gives (`staff_role.display_name`, set by that operator's owners at invitation or later; only that operator's staff and the person see it). `set_staff_display_name(p_user_id, p_display_name, p_operator_id)` sets one's own name (for oneself) or, for owners of `p_operator_id`, the name the operator gives (null or blank clears it; 1–60 characters). `list_staff(p_operator_id)` returns `user_id`, `role`, `display_name`, `email`, `is_me`, `signed_in`, `can_rename`, `added_at`: owners see everyone with emails, whether they have used the operator yet, and whether a name they give would show; editors see everyone's names but only their own email; drivers see only themselves. The shown name is the person's own once they have used the operator (`staff_role.seen_at`: Office calls `mark_operator_seen(p_operator_id)` when the person opens it; joining a shift or running a checklist counts too), before that the name the operator gave, so adding an address reveals neither whether it has an account nor the name used elsewhere. Owners change `role` and remove staff directly, but add staff only through `invite-staff`. The own profile is deleted with the person's last staff role.
- **Bus phones** (a phone that stays in one bus, no sign-in): `issue_vehicle_phone_id(p_vehicle_id, p_replace default false)` (owners and editors) returns the vehicle's `traccar_device_id` for the QR code in Office, creating a random `bpv-` + 32 hex ID if it has none. With `p_replace` it creates a new one and the old phone stops; a vehicle with another tracker's ID is refused unless `p_replace`. The engine is notified (`buspilot_shift`), so the change takes effect at once. Nobody but the service role writes the column directly.
- **Drivers** see the trips of their vehicles (`driver_vehicle`, set by owners and editors) and trips any vehicle may run; owners and editors see everything of their operator.
- **Riders** join an audience with an invite code: `select * from redeem_invite_code('XXXXX-XXXXX')` (RPC). Editors create codes with `create_invite_code(audience_id)` (only the hash is stored) and revoke them with `revoke_invite_code(id, revoke_memberships)` (one transaction). For a lost sheet, `reissue_invite_code(id)` returns a new code with the same label, expiry and max uses and revokes the old one; riders who already joined stay (revoked or expired codes are refused; a used-up code gets a fresh quota).
- **Route visibility** (`public`, `invited_map`, `invited_eta`) decides what a rider sees: arrival times only, or also the map (shape, stop locations, vehicle position). Stop locations are read through the `stop_location` view, not `stop.location`; arrival-time-only riders get the location of the stops they follow (a follow they may still see) for a mini map, at most the first two distinct stops per operator within 30 days, nothing else.
- **Staff views of trips** (`staff_trip_instance`, `staff_trip`): the vehicle of a trip and its progress along the route (`vehicle_id`, `progress_m`) are for staff. Staff read them through these views, which give exactly the rows the tables give staff and no rows to riders. The API roles (`anon`, `authenticated`) cannot select `trip_instance.progress_m`, `trip_instance.vehicle_id` or `trip.vehicle_id` at all, so a client that asks for them (also through `select *`) gets permission denied; arrival-time-only riders keep times, stop states, the time of the last progress (`progress_at`) and whether the bus is off route, but nothing that places the bus; map-level riders get the bus from `vehicle_state`. Office reads trips through the views or with explicit column lists. Select on these two tables is granted per column: a column added later is hidden from the API roles until a migration grants it (server#87).
- **Follows** (server#73, migration `20261211100000_stop_follows.sql`): a rider device follows a **stop** (`subscription`), so timetable changes, new trips and pattern variants keep the follow. What it follows (`scope`): `stop` (any trip of a route the device can see), `routes` (the chosen routes in `subscription_route`, one or more; the rider app's default is one), `trip` (one trip, `trip_id`, e.g. the 7:40 run) or `live_trip` (a planned stop of a live trip, below); no mix of routes and trips. When (`schedule`, like an alarm clock): `service_days` (every day the trip runs, the default), `weekdays` (bit mask, bit 0 = Monday … bit 6 = Sunday) or `once` (`on_date`, a service date; deleted by the retention job two days after). The trigger is unchanged (`trigger` `minutes` / `stops`, `trigger_value`, `notify_passed`, `muted_until`). A trip that serves the stop twice (a loop) alerts at each pass.
  - **API** (rider app): `select * from follow_stop(p_stop_id, p_scope default 'stop', p_route_ids default null, p_trip_id default null, p_schedule default 'service_days', p_weekdays default null, p_on_date default null, p_trigger default 'minutes', p_trigger_value default 5, p_notify_passed default false)` (RPC, caller's rights) creates a follow with its routes in one call and returns the `subscription` row; a follow of a live trip is still inserted directly into `subscription` (`operator_id`, `device_id`, `trip_instance_id`, `stop_sequence`; the scope and stop are filled in). Read follows from `subscription` (embed `subscription_route`), change `schedule`, `weekdays`, `on_date`, `trigger`, `trigger_value`, `notify_passed` and `muted_until` with an update, unfollow with a delete. What a follow targets (stop, scope, trip, live trip) cannot change: make a new follow. The unique key (`device_id`, `trip_instance_id`, `stop_sequence`) still allows the app's upsert of live follows. Routes can be added to or removed from `subscription_route`, but a `routes` follow keeps at least one (checked at commit).
  - **Access** (RLS): a device reads and writes only its own follows. `stop` and `routes`: the device sees the stop; each chosen route must be one it sees (membership or public) that stops there. `trip`: it sees the trip's route and the trip stops there. Staff cannot read follows or notices (device + stop would hint at where a family lives).
  - **When a follow can no longer apply**, it ends (or loses some routes) and the rider is told with a `follow_notice` row, which the engine also pushes once: the stop is deleted (`stop_removed`), the trip is deleted (`trip_removed`) or no longer stops there (`trip_skips_stop`), none of the chosen routes stops there (`routes_gone`) or only some (`route_removed`, kind `narrowed`: those routes are removed), a `stop` follow's stop is still served but by no route the device can see (`routes_gone` after a timetable change, `no_access` after an access change; a stop no route serves for a while keeps its follows), or the device can no longer see the routes, the trip's route (also when the trip moves to another route) or the live trip (`no_access`). Timetable edits are checked at commit, so an edit in several statements does not end follows on the way. Changes the rider makes themself (leaving an audience) leave no notice. The app reads its notices from `follow_notice` (`kind`, `reason`, `scope`, `stop_id`, `stop_name`, `trip_id`, `trip_start_time` and `trip_stop_time` (seconds after midnight of the service day: the trip's start and its first time at the stop, null if it no longer stops there), `route_ids` with `route_names` (same order; ended: the follow's routes, narrowed: the removed ones), `nearby_stop_id` and `nearby_stop_name` (ended because of the stop or the timetable: the nearest other stop within 400 m that a route the device sees serves, to offer following it), `created_at`), may set `read_at` or delete them; they are kept 30 days. Names and times are snapshots taken when the notice was written.
  - **Breaking change**: `subscription.pattern_id` is gone. The current rider app build cannot create follows of scheduled routes until rider-app#53; its live-trip follows keep working.
- **Editing a pattern's stops** (server#75, server#76, migration `20261212100000_save_pattern_stops.sql`): Office saves a pattern's name and whole stop list in one transaction with `select save_pattern_stops(p_pattern_id, p_route_id, p_name, p_stops, p_loaded_updated_at default null)` (RPC, caller's rights: owners and editors; returns the pattern id). `p_pattern_id` null creates a pattern on `p_route_id` (name required); for an existing pattern `p_route_id` is null or its own route and `p_name` null keeps the name. `p_stops` is the new list in order (at least two): `[{"stop_sequence": 3, "stop_id": "…", "arrival_offset": 0, "departure_offset": 60}, …]`, where `stop_sequence` is the number the row had when loaded (null for a stop added now). With `p_loaded_updated_at` (the pattern's `updated_at` as loaded), a save of a pattern that changed since is refused (`40001`). Rows get the numbers 1, 2, 3 … in list order; a kept row keeps `dist_along_shape` if its stop is unchanged; rows not listed are deleted. Errors: `22023` (bad list, a number listed twice or not on the pattern any more: reload), `P0002` (pattern, route or stop not found), `42501` (not an editor), `55006` (a trip of the pattern runs, below), `23514` (departure before arrival). Any error rolls the whole save back.
  - **While a trip of the pattern runs** (`active`), its stops cannot be removed, renumbered or replaced, and no stop can be added before its last one (`55006`, also for direct writes to `pattern_stop`); times can change and stops can be added after the last one. A running trip keeps the stops it started with. The check is best effort: a trip that starts while a save is under way (between the check and the commit) is not seen.
  - **Trips that have not started** (`planned`, today and the days already created ahead) follow the edit: at commit their stop events are rebuilt from `pattern_stop`, and their alert log and last confirmed stop are cleared. Running trips get stop events for added stops; completed and cancelled trips keep their history. The engine reloads its cache when it is notified of the change (`buspilot_live`).
  - **Follows** are on stops, so renumbering keeps them; a follow ends with a `follow_notice` only when its stop leaves the pattern (checked at commit, on the final list).
- **Archiving a pattern** (server#78, migration `20261213100000_archive_pattern.sql`): staff stop using a pattern without losing its history by setting `trip_pattern.archived_at` (plain update; owners and editors), and use it again by setting it back to null. Archiving is refused (`55006`) while a timetable trip uses the pattern (`pattern in use by timetable trips`; move the trips to another pattern, or delete them, which deletes their runs too) or a run of it is running or planned from two days ago on (`pattern has planned or running trips`; scheduled runs count only while their trip is still on the pattern). An archived pattern gets no new trips or runs (adding or moving a trip onto it, or a new planned or running run: `55000 pattern archived`), and the scheduler skips it. Its stops, runs, stop events and recordings stay. Riders do not see it (also in the engine's live API): the pattern, its stops and trips are staff-only, and a stop or route line seen only through archived patterns is hidden like one that no pattern uses. Follows treat it as stopping nowhere: at commit of the archive, the follows at its stops are reconciled as if the stops had left it (a route follow narrows with `route_removed`, or ends with `routes_gone` when no chosen route is left; a stop follow ends only when other routes stop there and the device can see none; a stop no route serves for a while keeps its follows). Using the pattern again does not bring back follows that ended.
- **Live trips** (`trip_instance.kind = 'live'`) can have planned stops with times (`trip_instance_stop`, e.g. a tour itinerary) and audiences chosen per trip (`trip_instance_audience`). Riders follow a stop of a live trip with a `subscription` that has `trip_instance_id` and `stop_sequence` (scope `live_trip`). Staff save a live trip with its planned stops and audiences in one transaction with `save_live_trip(p_trip_id, p_operator_id, p_title, p_vehicle_id, p_route_id, p_visible_until, p_service_date, p_stops, p_audiences)` (RPC, caller's rights: owners and editors, drivers of the trip's vehicle or of trips without a vehicle; `p_trip_id` null creates the trip; returns the saved trip, stops and audiences). It saves the whole form: on update, null `p_vehicle_id`, `p_route_id` or `p_visible_until` clears them, while null `p_service_date`, `p_stops` or `p_audiences` keeps what is saved. Planned stops are matched by `stop_sequence`: keep a stop's sequence to keep its followers. Subscriptions to live trips completed or cancelled over an hour ago, past `visible_until`, or never ended 7 days after their service date are deleted by the daily retention job.
- **Posts** have a `category` (`cancellation`, `delay`, `general`, `event`). General posts (no audience, no route) are for members only; posts on a route are for everyone who sees the route.
- **National holidays** (`national_holiday`, names in ja and en; the 2026–2027 rows also carry a German name from an applied migration, which clients ignore once they offer only ja and en) are readable by everyone. Calendars with `skip_national_holidays` do not run on them, unless an `added` exception says so; `service_days(from, to, operator_id)` returns the dates each visible calendar runs.
- **Rider app RPCs**: `my_routes()` returns only the routes of the device's operators, the public routes it added (`join_public_route`) and the routes it follows (chosen routes, a followed trip's route, the routes that stop at a stop it follows, a followed live trip's route; embeddable: `rpc/my_routes?select=*,trip_pattern(*)`), `delete_my_device()` deletes the device's anonymous auth user with its memberships and subscriptions.
- **Branding**: `operator.branding` takes `logo_url`, `cover_url` (https URLs), `color` and `text_color` (`RRGGBB` without `#`); other keys are rejected. Owners upload logo and cover to the public Storage bucket `operator-branding` under `<operator_id>/`, for example `<operator_id>/logo.png` (PNG, JPEG or WebP, at most 2 MiB).
- **Short codes** (server#70, migration `20261210100000_public_codes.sql`): the only public address of a public route or stop, `buspilot.org/r/<code>` and `buspilot.org/s/<code>` (no operator name in the path). Printed QR codes hold it and must work for years.
  - **Code** (`public_code`): 7 characters of lowercase Crockford base32 without `i l o u` (`0-9 a-h j k m n p-t v-z`), random (35 bits), unique across all operators and never reused: rows are never deleted and a code never changes (a trigger refuses both, also for the service role); a deleted route, stop or operator leaves a tombstone (`route_id` / `stop_id` / `operator_id` null). One active code per route and per stop.
  - **Created** by triggers when a route or stop becomes public: a route inserted or made public or active again (also through the operator's `default_visibility`) gets a code, and so does every stop it serves; a stop gets one when a public route starts serving it (`pattern_stop`, `trip_pattern.route_id`). The migration backfilled every route that was public then, with its stops. A stop inserted after its pattern stop (the foreign key is deferred) gets its code on insert. A printed sheet for a route or stop without a code creates one. Renames, slug changes, timetable changes and private spells keep the code.
  - **Resolving** (rider app, App Links): `select * from resolve_public_code(code)` (anyone, anon too; any letter case) returns `kind` (`route` / `stop`), `id`, `operator_id`, `code`, `route_ids` (for a route its own id, for a stop the active public routes serving it; add them with `join_public_route`). No row when the code is unknown or revoked, or the route is not public, inactive or deleted (a stop: no active public route serves it).
  - **Staff** read their operator's codes (`select code, kind, route_id, stop_id, revoked_at from public_code`); nobody can insert, choose or change one. **Revoking** (Office): `select revoke_public_code(code)` (editors) retires the code for good and returns the route's or stop's new code (null if it was deleted); printed sheets with the old code stop working. Unknown, other operators' and already revoked codes raise `P0002`.
- **Public links by slug** (server#65, migration `20261209100000_public_links.sql`), **deprecated as public addresses** (server#70): slugs are now internal, staff-facing names; `resolve_public_link` and the readable engine paths stay for now, but no client may need them. Earlier: printed QR codes pointed at `buspilot.org/r/<operator.slug>/<route.slug>` and `buspilot.org/s/<operator.slug>/<stop.slug>`.
  - **Slugs** (`route.slug`, `stop.slug`): required, unique per operator, lower case with hyphens, at most 63 characters. Generated once on insert when not given, from the English name, else the romaji name (`ja-Latn`), else another name with at least three Latin letters (full-width letters and accents folded); a name in kana or kanji, or with only a stray `1番` or `（A）`, gives an ID-based slug (`stop-3f9a1c`), which editors can replace with a readable one before printing. A taken slug gets a random 4-character suffix (`airport-line-k3f9`), not `-2`, which would hint that another (maybe private) route or stop of that name exists. Renaming, timetable, stop-order and vehicle changes never touch it. Editors change slugs directly (`update route set slug = …`).
  - **Slug history** (`route_slug_history`, `stop_slug_history`, `operator_slug_history`): a replaced slug is kept and keeps resolving to the same route or stop; no other route or stop of the operator can take it (error `23505`). Staff read it; editors may delete a row to free a slug on purpose (old printed codes then stop working). Deleted with the route or stop, after which the slug is free again within the operator. A deleted operator's slug stays reserved (`operator_id` null), so a new operator never receives its printed codes.
  - **Resolving**: `select * from resolve_public_link('route' | 'stop', operator_slug, slug)` (anyone, anon too) returns `kind, id, operator_id, operator_slug, slug, moved, route_ids` with the current slugs (`moved`: an earlier slug was used; redirect to the current link) and, for a stop, the active public routes serving it (through a trip pattern). No row when the route is not public, inactive or deleted (a stop: when no active public route serves it), the same as an unknown slug. It does not depend on the caller: a member of a private route cannot resolve its link either.
  - **Joining without a code** (rider app): `select * from join_public_route(route_id)` adds an active public route to the calling device (`public_route_member`) and returns `status` (`joined`, `already_joined`, `not_found`, `limit_reached`, `rate_limited`), `route_id`, `operator_id`. Public access only: no membership, so no general posts or other routes of the operator; the route then shows in `my_routes()`. At most 50 such routes per device, and no more once 30 of them were added within the last hour (leaving and joining again only rewrites the device's own rows); rows go when the route stops being public. The device leaves with `delete from public_route_member where route_id = …`.
  - **Printed sheets** (`print_sheet`, Office office#40): editors insert `operator_id`, `route_id` or `stop_id`, `label`; the 10-character `id` is generated, and `code` is set to the route's or stop's short code (created if it has none). The sheet links to `buspilot.org/r/<code>?src=<id>` (or `/s/<code>?src=<id>`); a sheet whose `code` has `revoked_at` set no longer works. The public page reports a scan to the engine (`POST /v1/public/scans`), which adds counts per sheet and local day to `print_sheet_scan` once a minute (staff read it). Counts only, nothing per visitor.
- **The engine** writes live state (trip progress, stop events, vehicle state every ~30 s, alerts, vehicle events) with the service role, and is notified of access changes on channel `buspilot_live` (statement triggers on memberships, audiences, staff, routes, stops and trips).
- **Rider retention** (server#99, migration `20261217100000_rider_retention.sql`): rider devices are removed 90 days after `device.last_seen_at` with their follows, memberships and notices. Opening the app and an alert FCM accepted (the engine, at most once a day per device) count as activity. About 7 days before removal the engine sends one warning push to devices with a push token and a follow or membership; `device.retention_warned_at` records it (engine only) and is cleared when the device is active again. See the engine README, "Rider retention".

`seed.sql` adds a fictional demo school in Kobe with one route (a loop that serves one stop twice), two trips, a vehicle with the fixed device ID `23273424` (too short for `/v1/positions`, which ignores IDs under 16 characters), and the invite code `DEMO-KOBE-2026`. To try the admin side locally, sign up a user in Studio and give it a role:

```sql
insert into public.staff_role (operator_id, user_id, role)
values ('d0000000-0000-4000-8000-000000000001', '<auth user id>', 'owner');
```

Staff sign in with a 6-digit code; locally the email lands in Mailpit (`http://127.0.0.1:55324`).

### National holidays

The Cabinet Office publishes next year's holidays every February in its [holiday CSV](https://www8.cao.go.jp/chosei/shukujitsu/syukujitsu.csv) (Shift_JIS). Generate a migration from it, review it and commit it:

```bash
npx supabase migration new national_holidays_2028
node supabase/scripts/national-holidays.mjs 2027 2028 > supabase/migrations/<new file>.sql
```

The script replaces the listed years and stops on a holiday name it has no English translation for (add it to `NAMES` in the script).

### Staff sign-in email

Supabase Auth sends two staff emails, both from our templates in Japanese and English: the invitation (`invite.html`, subject `バスパイロットへの招待 / Invitation to Buspilot`; it tells drivers to open Buspilot Crew and office staff to open Buspilot Office) and the sign-in code (`magic_link.html`). An invited person signs in like everyone else: the sign-in page sends the code email.

`supabase/templates/magic_link.html` puts the code (`{{ .Token }}`) into the sign-in email (subject `バスパイロット ログインコード / Buspilot sign-in code`; it says "Buspilot" only because the same accounts sign in to Buspilot Office and Buspilot Crew and the template cannot tell which one asked), in Japanese and English. `config.toml` uses it locally and on the hosted project. Keep it plain so spam filters don't take it for phishing: a heading before the code, how long the code is valid (60 minutes, `otp_expiry`), who sends it and why, inline styles only, one image (the logo lockup, served by buspilot-org/website at `https://buspilot.org/email/buspilot-lockup.png`, with alt text for clients that block images), no tracking and no links other than the site URLs as text. Supabase's SMTP mailer sends HTML only, without a plain-text part.

## Hosted project (demo)

| | |
|---|---|
| Project | `buspilot-demo`, ref `xamiinjzlreewnxrwvhx` |
| Plan, region | Free, Tokyo (`ap-northeast-1`), Postgres 17 |

**Deploys.** The Supabase GitHub integration deploys `main` (working directory `.`): merging a pull request applies its new migrations, deploys the Edge Functions declared in `config.toml` (`[functions.<name>]`; only changed ones are uploaded), and the db, api, auth and storage settings of `supabase/config.toml` with the `[remotes.demo]` overrides on top (for example site URL, redirect URLs, email frequency, pooler size, TOTP, no vector buckets, no seed). The site URL is the admin console, `https://office.buspilot.org`; there are no extra redirect URLs, because staff sign in with a code entered in the console, not a link. Emails sent from the dashboard (invite, reset) link to the site URL. `seed.sql` never runs on the hosted project. Before merging a change to `config.toml`, check what it would change (read-only):

```bash
npx supabase config diff --remote=xamiinjzlreewnxrwvhx
```

`config diff` compares the email template subject but not the body: after a deploy that changes `supabase/templates/`, check Authentication → Emails → Magic Link (the body must contain `{{ .Token }}`) and → Invite user (the Buspilot invitation, no "Accept the invite" link). Don't run `config push` or `db push` by hand; merging deploys, so run `npx supabase db reset` and `npx supabase test db` before merging (there is no CI).

**Set by hand in the dashboard** (not in `config.toml`, so the integration leaves them alone):

- custom SMTP through Cloudflare Email Sending (`smtp.mx.cloudflare.net:465`, user `api_token`, sender `noreply@mail.buspilot.org`); the token is only in the dashboard and the team password manager. Keep `[auth.email.smtp]` out of `config.toml`;
- the email rate limit (Authentication → Rate Limits, 30 emails per hour): the CLI only applies `email_sent` together with SMTP settings.

Anonymous sign-ins on, email confirmation off, sign-ups allowed and the 6-digit email OTP were also first set by hand; `config.toml` declares the same values.

**Sign-in for app review** (#64). Google Play's reviewers cannot receive the email code, so the demo project has one review account, `play-review@buspilot.org`, that signs in to Buspilot Crew with a password (the crew app's menu, "Sign in for app review"). Nobody else can sign in with a password: the custom access token hook `public.custom_access_token_hook` refuses tokens of a password sign-in, also on refresh, unless the user is in `private.review_account`. The review account in turn signs in only with its password (its email codes are refused, so whoever reads its mailbox cannot sign in as it). A review account is only ever a driver of one operator (triggers refuse any other role; the hook checks again). Migration: `20261208100000_app_review_sign_in.sql`.

The hook runs only where Supabase Auth is told to run it: `[auth.hook.custom_access_token]` in `config.toml` for the local stack and the projects in `[remotes]`, or on a self-hosted Auth server `GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED=true` and `GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI=pg-functions://postgres/public/custom_access_token_hook`. With the hook and no review accounts (production, self-hosted), password sign-in is off; without the hook, Supabase Auth allows it for any account that has set a password.

To set it up on the demo project (once, and again after rotating):

1. Dashboard → Authentication → Users → Add user → Create new user: `play-review@buspilot.org`, a long random password, "Auto Confirm User" on. The password goes only into the team password manager and Play Console (App content → App access); never into a repository.
2. Run `supabase/scripts/play-review-account.sql` in the dashboard's SQL editor (or `psql "$DEMO_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/scripts/play-review-account.sql`). It refuses to run where the demo operator (Kitano Demo International School) is missing, makes the account a driver there with "Bus 2" (it adds that bus, which needs sign-in, if it is missing) and lists it in `private.review_account`. It also gives Bus 2 a demo trip at any hour: a route "App review" (the stops of the Morning loop) with a trip every hour, every day, for two years from the day it runs. Riders never see that route (no audience, visibility `invited_eta`). Keep Bus 2 for app review only: a review trip is always due on it, so a live trip without a planned time doesn't start on it. And it makes sure the rider app's review code `DEMO-KOBE-2026` (the demo code from `seed.sql`) exists with no expiry, no use limit and no revocation. Safe to run again; run it again before the calendar ends (its last notice gives the date).

Mail to `play-review@buspilot.org` may only reach the team (or nobody): it cannot be used to sign in, but it would show who tries.

To rotate the password, delete the user in the dashboard (role and review entry go with it) and do both steps again. To switch the review sign-in off, delete the user; to remove the review trips, delete the route "App review", then the calendar "Every day (app review)". Where the password lives and the steps for Play Console: `internal`, `operations/app-review.md`. The reviewer can change the password from a signed-in session (Supabase Auth allows that for every user); if the password stops working, rotate it.

**Keep-alive.** Free projects are paused after about a week of low database activity. A pg_cron job (`buspilot-keep-alive`, every 6 hours) updates the one row of `private.heartbeat` so the demo stays up between uses (`20261129100000_keep_alive.sql`). Supabase does not define exactly what counts as activity: if the project still pauses after a week without use, add an external ping.

**RLS.** The hosted project has "enable RLS on new tables automatically" turned on; the local database does not. `supabase/tests/12_hosted_parity_test.sql` fails if a table in `public` has RLS off, so every migration enables it explicitly.

## Engine

The engine (`engine/`, TypeScript on Node.js 26 LTS) receives positions from the crew app (`/v1/positions`, OsmAnd protocol), matches them to the running trip and writes trip progress, stop events, ETAs and the vehicle state to Postgres. It also creates each day's trip instances from the calendars, sends arrival alerts through Firebase Cloud Messaging (set `FCM_SERVICE_ACCOUNT_FILE` to the Firebase service account key; without it, alerts are off), and serves live positions and ETAs to the rider app and the public pages (`/v1/live/…` with the Supabase access token, `/v1/public/…` for public routes; set `SUPABASE_URL`). Riders never get positions from Supabase or Traccar.

```bash
cd engine
npm install
cp .env.example .env   # set DATABASE_URL
npm run check          # lint, typecheck, unit and replay tests
npm run test:db        # integration test against the local database (after npx supabase db reset)
node --env-file=.env src/main.ts
```

Details, configuration and the position endpoint: [engine/README.md](engine/README.md). Deployment on a server (Docker Compose, Cloudflare tunnel): [deploy/README.md](deploy/README.md).

## gtfs service

The gtfs service (`gtfs/`, TypeScript on Node.js 26, its own process and image) imports open GTFS-JP feeds into read-only operators (server#46). It checks the GTFS data repository daily for the prefectures in `gtfs/sources.json`, keeps our copy of every new file in an S3-compatible bucket, guards and validates it (gtfs-jp-kit, MobilityData), and maps it into the schedule tables of one read-only operator per feed, keeping routes, stops and follows across timetable changes and switching to a next timetable on its start date.

```bash
cd gtfs
npm install
npm run check          # lint, typecheck, unit tests
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55322/postgres npm run test:db
```

Details and configuration: [gtfs/README.md](gtfs/README.md).

## Contributing

Every pull request gets at least one thorough self-review before merge; see the [Buspilot agent policy](https://github.com/buspilot-org/.github/blob/main/docs/agent-policy.md).

## License

[GNU Affero General Public License v3.0](LICENSE)
