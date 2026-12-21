# buspilot-engine

Turns raw vehicle positions into what riders care about: which trip is running, where the bus is along the route, which stops it has served, when it will arrive, and who gets an arrival alert. Supabase only stores the results.

TypeScript on Node.js 26 (LTS), run directly with Node's type stripping (no build step). [Hono](https://hono.dev) for HTTP, [postgres.js](https://github.com/porsager/postgres) for a direct database connection.

## Running

```bash
npm install
cp .env.example .env      # set DATABASE_URL
node --env-file=.env src/main.ts
```

Docker:

```bash
docker build -t buspilot-engine .
docker run --env-file .env -p 8080:8080 buspilot-engine
```

On a server: [deploy/README.md](../deploy/README.md) (Docker Compose with a Cloudflare tunnel).

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | – | Direct Postgres connection, or Supavisor in session mode; **not** transaction mode (port 6543), where `LISTEN` silently receives nothing. A role that bypasses RLS (as the service role does). The engine sets its session time zone to UTC (like Supabase), which the live API's access rules rely on (`current_date`). Local: `postgres://postgres:postgres@127.0.0.1:55322/postgres` |
| `POSITIONS_RATE_PER_DEVICE`, `POSITIONS_BURST_PER_DEVICE` | `5`, `300` | [Positions](#positions-osmand): requests per second per device ID, sustained and at once (a phone draining its offline queue); more answer `429` |
| `POSITIONS_RATE_PER_IP`, `POSITIONS_BURST_PER_IP` | `50`, `1000` | The same per client IP, only with `LIVE_CLIENT_IP_HEADER` (several phones can share a carrier NAT or depot Wi-Fi) |
| `POSITIONS_MAX_AGE_HOURS` | `48` | Older fixes are dropped (beyond `recent_position`'s 48 hours) |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | |
| `CACHE_RELOAD_SECONDS` | `300` | Safety-net reload of vehicles, shapes, patterns and trip instances (office operators only: [Imported timetables](#imported-timetables-and-database-egress)); while the [change log](#change-log) is live, the timer only checks whether a reload is due (`CACHE_FALLBACK_RELOAD_SECONDS`, or the UTC date changed) |
| `CACHE_FALLBACK_RELOAD_SECONDS` | `21600` | While the change log is live: the vehicle-tracking cache is read whole only this often (and on start, every reconnect, a timetable change and the date change) |
| `TIMETABLES_SOURCE` | `off` | Where imported timetables come from ([Timetable file](#timetable-file)): `s3` (the gtfs service's bucket), `fs` (a folder, development) or `off` (imported operators get no timetable alerts, and the live API finds none of their stops and trips: `404`) |
| `TIMETABLES_S3_ENDPOINT`, `TIMETABLES_S3_BUCKET`, `TIMETABLES_S3_ACCESS_KEY_ID`, `TIMETABLES_S3_SECRET_ACCESS_KEY`, `TIMETABLES_S3_REGION` | –, –, –, –, `auto` | For `s3`: a token that can only **read** that bucket |
| `TIMETABLES_DIR` | – | For `fs`: the folder with `timetables/manifest.json` |
| `TIMETABLES_DATA_DIR` | system temp folder (the image: `/var/lib/buspilot/timetables`) | Where the current file is kept across restarts (Compose: a volume). Outside the image set a folder that outlasts a reboot, or the file is downloaded again after each one |
| `TIMETABLES_SYNC_SECONDS` | `300` | How often the manifest is checked |
| `SHIFT_RELOAD_SECONDS` | `300` | Safety-net reload of open shifts (which phone tracks for which vehicle); shift, crew, planned end and vehicle changes arrive by LISTEN (server#249). While LISTEN is not set up, or after a failed shift reload, it is tried again after 30 s |
| `SCHEDULER_INTERVAL_SECONDS` | `3600` | Creates trip instances for today and tomorrow (idempotent) |
| `TICK_SECONDS` | `30` | Completes active trips whose window has closed; clears stored coordinates once a vehicle's windows have closed |
| `LOG_LEVEL` | `info` | JSON lines on stdout |
| `FCM_SERVICE_ACCOUNT_FILE` | – | Path to the Firebase service account key (JSON) for push. Without it (or `FCM_SERVICE_ACCOUNT_JSON`), alerts and news pushes are off (`ALERTS_DRY_RUN=1` logs alerts instead) |
| `FCM_SERVICE_ACCOUNT_JSON` | – | The same key as JSON in the variable (e.g. from a secret store); set one of the two |
| `FCM_PROJECT_ID` | key's `project_id` | Firebase project (`buspilot-84a51`) |
| `FCM_TARGET` | `fid` | What `device.push_token` holds: `fid` (Firebase Installation ID, as the rider app registers it) or `token` (legacy registration token) |
| `ALERTS_DRY_RUN` | `0` | `1`: arrival alerts are claimed and logged, **not sent**, with or without FCM; news pushes and retention warnings are off. See [Dry run](#dry-run-without-push-server15). Off by default, also without FCM |
| `ALERT_DELAY_MINUTES` | `10` | "Running late" alert threshold; `0` turns it off |
| `SUBSCRIPTION_RELOAD_SECONDS` | `60` | Reload of subscriptions, push targets and access while the [change log](#change-log) is down or off; while it is live, changes reload them within seconds (server#243) and the timer only checks whether `SUBSCRIPTION_FALLBACK_RELOAD_SECONDS` has passed |
| `SUBSCRIPTION_FALLBACK_RELOAD_SECONDS` | `1800` | While the change log is live: subscriptions are read whole only this often, as a safety net |
| `SUPABASE_URL` | – | Project URL (local: `http://127.0.0.1:55321`). The live API reads the signing keys from `<SUPABASE_URL>/auth/v1/.well-known/jwks.json` to verify members' access tokens. Without it, `/v1/live/…` answers `503`; the public endpoints work |
| `SUPABASE_JWT_ISSUER` | `<SUPABASE_URL>/auth/v1` | Expected `iss` of access tokens, if the engine reaches Supabase under another URL than the apps do |
| `ENGINE_REPLICATION` | `1` | Follow the database's change log ([Change log](#change-log), server#283); `0` turns it off |
| `REPLICATION_DATABASE_URL` | – | The change log's connection: the `buspilot_engine_replication` role, a **direct** connection (replication does not pass Supabase's poolers), `sslmode=verify-full` (with `sslrootcert=<CA file>` for a private CA) unless the host is the local machine. Without it, or if it is refused, the change log is off and the engine logs why |
| `REPLICATION_PUBLICATION` | `buspilot_engine` | The publication the change log follows |
| `LIVE_RELOAD_SECONDS` | `60` | Safety-net reload of the live API's access and follows (changes come in sooner through `LISTEN buspilot_live`, per table or trip instance). While the change log is live, these parts are left to it |
| `LIVE_SLOW_RELOAD_SECONDS` | `900` | Safety-net reload of the live API's schedule, trips and catalog versions while LISTEN works (their rows and trip status changes are notified; tracked trips' progress comes from the engine); they are most of the rows it reads (server#239) |
| `LIVE_ROUTE_WINDOW_MINUTES` | `60` | Route views (`/v1/live/routes/:id`, `route:` topics, public routes) list every trip of the day, but give the stops only for trips around now: running ones, planned ones starting within this time or with the bus at the first stop, and those that ended or were cancelled within it (server#298). The other trips come without `stops`; the apps have them from the catalog. Whether a trip is in the window is checked when its route's view is built again (on a change of its route or trips, or the periodic reload), so on a route without a running bus it may change a few minutes late. |
| `LIVE_MAX_AGE_SECONDS` | `300` | If access data could not be reloaded for this long, member endpoints answer `503` (fail closed: a revoked membership must not keep working); public endpoints stay up |
| `LIVE_STREAMS_MAX`, `LIVE_STREAMS_PER_USER` | `2000`, `10` | Open Server-Sent Event streams in all and per user; more answer `429`. Backstops well above normal use, every refusal is logged (server#294) |
| `LIVE_STREAMS_WARN_PER_USER` | `4` | A user who opens a stream while they already have this many is logged, not refused (normal use: one per app or visible page); must be below `LIVE_STREAMS_PER_USER` |
| `LIVE_CLIENT_IP_HEADER` | – | Header with the client IP set by the proxy in front of the engine, e.g. `CF-Connecting-IP` behind Cloudflare. Only set it if every request comes through that proxy (otherwise clients can forge it). Enables the per-IP stream limit and the per-IP position limit |
| `LIVE_STREAMS_PER_IP` | `200` | Open streams per client IP (only with `LIVE_CLIENT_IP_HEADER`). Anonymous accounts cost nothing, so the per-user limit alone does not keep one client from taking every slot. High on purpose: many phones share one address behind a mobile carrier's NAT |
| `LIVE_HEARTBEAT_SECONDS` | `20` | Comment line on open streams |
| `CENTRIFUGO_API_URL`, `CENTRIFUGO_API_KEY`, `CENTRIFUGO_TOKEN_SECRET`, `CENTRIFUGO_CLIENT_URL` | – | Route channels on Centrifugo ([Route channels](#route-channels-on-centrifugo), server#312): its HTTP server API (reachable only from the engine; `http://centrifugo:9000` in the deploy setup), the server API key (at least 16 characters), the HMAC key of client tokens (at least 32 characters, the same as Centrifugo's `client.token.hmac_secret_key`), and the WebSocket URL clients connect to (`ws://` or `wss://`). All four or none; none: off, route views only on the engine's own streams |
| `CENTRIFUGO_TOKEN_TTL_SECONDS` | `600` | Lifetime of Centrifugo connection and subscription tokens (60 to 3600). Also how long a client that subscribes again on purpose can keep a channel after losing access |
| `RECENT_POSITION_INTERVAL_SECONDS` | `10` | `recent_position` keeps a fix at most this often per vehicle, at once when the phase or the trip changes or the fix reached a stop; `0` keeps every fix (server#246) |
| `VEHICLE_STATE_INTERVAL_SECONDS` | `30` | `vehicle_state` (admin console) is written at most this often per vehicle inside a trip window; off duty at most every 5 minutes (last seen only) |
| `TRIP_WINDOW_BEFORE_MINUTES`, `TRIP_WINDOW_AFTER_MINUTES` | `15`, `30` | Trip window: a trip may start from this long before its start and is closed this long after its end. The window is also the [privacy window](#privacy-windows) |
| `AT_START_STOP_RADIUS_METERS` | `75` | Before departure, inside the window, the bus counts as "at the first stop" within this straight-line distance of it ([Privacy windows](#privacy-windows)) |

Matching thresholds (distances, windows, speeds) are in `src/config.ts` (`defaultThresholds`) with a comment for each; they are global for now.

### Firebase service account

1. Firebase console → project `buspilot-84a51` → Project settings → Service accounts → *Generate new private key*. The account needs only the *Firebase Cloud Messaging API Admin* role (`roles/firebasecloudmessaging.admin`); the generated Admin SDK account has more than that, so a dedicated service account with just this role is better.
2. Put the JSON file on the engine host only, readable by the engine alone (`chmod 600`), outside the repository, and set `FCM_SERVICE_ACCOUNT_FILE` to its path (Docker: mount it read-only, e.g. `-v /etc/buspilot/fcm.json:/run/secrets/fcm.json:ro` and `FCM_SERVICE_ACCOUNT_FILE=/run/secrets/fcm.json`). Never commit it; `.gitignore` blocks the usual file names.
3. The engine signs its own OAuth token requests with the key (scope `firebase.messaging`), so no Google SDK is needed. Rotate by creating a new key, swapping the file, restarting, then deleting the old key.

## API

| | |
|---|---|
| `POST /v1/positions` (also `GET`) | Positions from the crew app and other OsmAnd senders, see [Positions](#positions-osmand). `200 {"result":"ok"}` taken or dropped on purpose (the same answer for unknown devices), `400` no device ID, `429` rate limit (`Retry-After`), `503` not ready or the database write failed (the phone resends) |
| `GET /healthz` | `200 {"status": "ok", …}` or `503 {"status": "degraded", …}` with database reachability, stale trips and counters about Buspilot vehicles (nothing about other devices that send to `/v1/positions`), alert counters (`alerts`: `mode` `push` or `dry_run`, sent, dry run, failed, expired, push tokens cleared; `null` when push is off and no dry run) and the live API (`live`: loaded, fresh, age of the access and follows data in seconds, LISTEN active, members enabled, last reload, reload failures, open streams, streams opened and refused by limit since the start), and the area files (`areas`: loaded, catalogue, areas, downloads, failures, last switch; `null` without `TIMETABLES_SOURCE`) |
| `GET /v1/public/areas`, `GET /v1/public/areas/:id/:version.json` | Area files for the rider app's offline search, see [Area files](#area-files) |
| `GET /v1/live/…`, `GET /v1/public/…` | Live API for the rider app and public pages, see [Live API](#live-api) |
| `GET /v1/staff/vehicles/:id/check`, `GET /v1/staff/operators/:id/status` | System check for the crew app and Office, see [System check](#system-check) |

## Positions (OsmAnd)

Phones send their positions straight to the engine (server#41, internal concept `positions.md`, decided 2026-11-30). This is the engine's only position input: the earlier Traccar JSON forwarding was removed (server#53). Code: `src/osmand.ts`, `src/http/positions.ts`.

**Address.** `https://<engine>/v1/positions` (production: `https://engine.buspilot.org/v1/positions`, through the Cloudflare tunnel, HTTPS only). In the crew app this is the tracking server URL (`traccarUrl` in the setup QR code).

**Request.** What the Traccar Client SDK sends (checked against `traccar-client-sdk` v1.1.4, `HttpUploader.kt`): `POST`, `application/x-www-form-urlencoded`, fields `id` (device ID), `lat`, `lon` (left out without a fix), `timestamp` (fix time, Unix seconds), `speed` (knots), `bearing` (degrees), `accuracy` (m), `altitude`, `batt`, `charge`, `alarm`. The engine uses `id`, `lat`, `lon`, `timestamp`, `speed`, `bearing` and `accuracy`; the rest is ignored. Other OsmAnd senders work too: fields in the query string (`GET` or `POST`), `deviceid` for `id`, `heading` for `bearing`, millisecond or ISO 8601 timestamps, `valid=false`.

**How the SDK sends** (crew app: `buffer: true`). Every position goes into a queue on the phone and is uploaded one at a time, oldest first, until the engine answers `2xx`; any other answer is retried with backoff, forever. Hence:

- Positions buffered offline arrive late, **in order**, and are processed like live ones (stop events at their fix times). A fix older than `POSITIONS_MAX_AGE_HOURS` (48 h) is dropped.
- A lost answer makes the phone resend the same position: **deduplicated by fix time** per vehicle (a fix not newer than the last one processed is a duplicate; also after a restart, from `recent_position`). The SDK's heartbeat repeats the last fix with its time, which is a duplicate too.
- Everything the engine will never take is answered `200`, so a phone's queue never gets stuck: unknown devices, positions before the shift started, no usable fix, too old. Only a write that failed (database) answers `503`, so the phone keeps the position and resends it.
- **No backfill from a server is needed** after an engine restart or outage: the positions wait on the phones.

**Who may send** ([Shifts](#shifts)): the phone of an open shift that tracks (`shift.tracking_device_id`; crew-app IDs are `bpv-` + 32 hex characters, random per phone), or a vehicle's fixed device ID (column `vehicle.traccar_device_id`, name kept from the Traccar days, with `sign_in_required = false`: a dedicated phone, or an installed tracker later). Any other ID gets the same `200 {"result":"ok"}` as an accepted position, so IDs cannot be probed, and nothing about it is stored or logged, not even the ID.

**Security.**

- HTTPS only: the engine is reached through the Cloudflare tunnel; no port is published.
- The device ID travels in the form body, not the URL, so it is in no proxy or tunnel access log.
- A shift phone's random ID (128 bits) is in effect its credential. **IDs shorter than 16 characters are treated as unknown on this route** (shift phone IDs are at least 16 anyway): a short fixed device ID (`vehicle.traccar_device_id`, e.g. `buspilot-emu-1` or an IMEI) can be guessed, so such a device cannot send at all (the engine logs a warning with the number of such vehicles on every reload). Give dedicated phones the crew app's `bpv-` + 32 hex format: Office does this with the bus phone QR code (`public.issue_vehicle_phone_id`). The SDK can send extra headers (`Authorization`), so a per-device token is possible later; not done yet.
- Rate limits (token buckets in memory): per device ID (`POSITIONS_RATE_PER_DEVICE`, 5/s, burst 300) and per client IP (`POSITIONS_RATE_PER_IP`, 50/s, burst 1000; only with `LIVE_CLIENT_IP_HEADER`). Above the limit: `429` with `Retry-After`, and the phone resends later.

**Logs:** never coordinates; device IDs and outcomes only at `LOG_LEVEL=debug` and only for known devices.

## How a position is processed

1. **Accept or drop**: the device's vehicle is the vehicle of its open shift, else a vehicle without sign-in whose own device it is ("Shifts"). Any other device is dropped and counted, nothing else (answered `200`); a shift phone's position fixed before the shift started is dropped and counted (`outside_shift`). Positions of one vehicle are processed one at a time, in order.
2. **Deduplicate**: a fix time not newer than the last one; also after a restart: the newest of `recent_position`, `vehicle_state.recorded_at` and the active trip's `progress_at`. Invalid fixes and fixes far in the future are dropped.
3. **Trip assigner**: the vehicle's active trip instance, or a planned one whose window is open (scheduled start − 15 min … scheduled end + 30 min) for this vehicle: `trip_instance.vehicle_id` if staff set one for the day, else the trip's default `trip.vehicle_id`, else any vehicle of the operator. A trip starts when the bus moves in route direction on the first kilometre of the route (two fixes, at least 30 m, currently moving). A bus parked at the first stop does not start a trip (holidays); once it pulls away, the first stop counts as arrived (at the time the bus was first seen standing there inside the trip window). If several trips could start, the one whose schedule fits the position best wins. **No trip → no stop events.** A cancellation, a driver start or a vehicle change made in the database is picked up at the next cache reload (every `CACHE_RELOAD_SECONDS`, 5 minutes by default). So is a new trip: a live trip saved only a few minutes before the bus leaves may not be loaded while the bus stands at the first stop, and then its first stop ends as `passed` instead of `arrived` (server#57). Live trips go first and follow their own rules ([Live trips](#live-trips)).
4. **Route matcher**: shapes are projected once to metres (a local plane per operator; distances scaled to the PostGIS geodesic length). Each fix is matched only inside a window from progress − 30 m to + 1.5 km (more after a gap); progress only increases. Where the route passes the same place twice:
   - passes are told apart geometrically: two points of the route belong to the same pass only if the route between them is no longer than the way through the fix (plus 10 m), so the two sides of a tight turn are two passes;
   - above 10 km/h the GPS course must fit the direction of the route. A course the bus's own movement clearly contradicts (more than 90° off its direction from the newest fix at least 10 m back and at most 15 s before) is wrong, and the movement is the direction instead: some phones and the Android emulator report about 0° whatever the direction ([server#57](https://github.com/buspilot-org/server/issues/57)). A course of exactly 0° (also `bearing=0` or `360` in the request) counts as unknown: it is what devices without a bearing send, and with fixes more than 15 s apart there is no movement to check it against ([server#16](https://github.com/buspilot-org/server/issues/16));
   - the match nearest ahead of the progress wins (near-ties: the schedule); a match continuing a pending confirmation wins instead if it is at least as close to the fix;
   - a fix is accepted at once only if the bus can have driven there since the previous fix (50 m + 80 km/h × the time) and no earlier pass of the route is within 100 m of it (looking back to 130 m behind the progress);
   - otherwise it needs three fixes that continue each other, at least two with the bus moving along the new section (by GPS course, or by its movement since the previous fix), together 20 m forward. A standing bus confirms nothing, however long it stands or however its GPS jitters. Once confirmed, the held fixes are replayed into the stop state machine, so a stop dwell during the hold still counts as arrived. Only fixes on the route are held: a fix rejected outright (more than 50 m from the route, or driving against it) is not replayed.

   - a match up to 130 m behind the progress on the current pass (GPS a little behind, or a bus reversing) is on route but never advances the progress, and it beats a later pass that is not closer;
   - at the end of the route there is less line left than the 20 m advance, and a hold there is confirmed when the bus leaves the route (a final stop right after a turn), or, where the route turns back within 100 m of itself shortly before its end (a sharp turn before the last stop, as on a loop ending on the street it started on), by at least three held fixes, the latest within 30 m of the end of the route, if the bus got there along the route (no jump) and either no earlier pass of the route is within 50 m of that fix (the held fixes may then all be standing: its last moving fix may have been accepted before the end became ambiguous), or a held fix was moving and the fix is nearer the end than any earlier pass (a short turnaround across the street). A bus parked at its last stop moves no further, so it could never confirm otherwise (server#230).

   More than 100 m from the route for more than 60 s → off route: progress kept, ETAs held, three fixes on the route to come back. Between 50 m and 100 m from the route the engine holds (neither on route nor off route).
5. **Stop state machine**: `arrived` within 30 m of the stop along the route and below 5 km/h (the nearest stop only); `departed` when the bus is beyond the stop + 20 m; `passed` beyond the stop + 50 m without having arrived. Arriving at a stop closes all earlier stops. The final stop is departed when the bus is 50 m away from it for two fixes. States only move forward; when all stops are final, the trip is completed. A trip of a bus that needs a sign-in is also completed at the next tick once it has reached its final stop and its drive has ended there (no shift that was open when it reached the final stop is still open; a new drive started right after does not keep it open), because the phone no longer shares and the bus is never seen leaving (server#235). `approaching` is per subscriber and left to the alert dispatcher.
6. **ETA v1**: scheduled arrival + current delay (delay at the current progress, interpolated between stops), never earlier than the remaining distance at 60 km/h. While the bus stands at a stop, waiting until the scheduled departure is no delay, and an early bus does not make ETAs early. Written when an ETA moves by 30 s or more.
7. **Privacy window**: the vehicle's phase for this position ([Privacy windows](#privacy-windows)): on a trip, after a trip until its window closes, before a due trip (at its first stop or not), or off duty. Only on and after a trip are coordinates kept; otherwise the position is dropped here, after it served deduplication and trip start detection, and only the phase, the first stop or the time the vehicle was last seen remain.
8. **Persist** the kept position (`recent_position`, on and after a trip only, at most every 10 s per vehicle: [Recent positions and the trip track archive](#recent-positions-and-the-trip-track-archive)), trip progress, stop events, ETAs and the vehicle state in one transaction. The vehicle state (for the admin console) only every 30 s per vehicle (off duty every 5 minutes), and at once when the phase or its trip changes, the bus goes off route or comes back, after more than 2 minutes without a position, and with every stop event; riders get positions from the live API, not from Supabase. A position that changes nothing else is not written at all. Writes are idempotent and forward-only, so a retried position or a replay changes nothing. The in-memory state is only updated after the write succeeded; a failed write answers `503` and the phone resends the position.
9. **Alerts** (below) are evaluated on the written state, in the background: they never delay or fail a position.
10. **Live API** (below): the state just written, the position (on a trip only) and "at the first stop" are published to open streams.

On start (and every few minutes) the engine loads vehicles, shapes, patterns and the scheduled and live trip instances around today. A change to a pattern, its stops, its shape (server#264), a trip, a route or a stop (notification `buspilot_live`, e.g. an Office save) reloads them within seconds, so a trip that starts after an edit of its pattern runs on the new stops; trips that have not started have no stop events of their own (a missing row reads as upcoming; a trip gets one per stop when it starts, server#246) and any they had (ETAs, a released run) are reset by the database, and running trips keep their stops (`20261212100000_save_pattern_stops.sql`). A restarted engine continues active trips from the database, with each vehicle's last fix (time and place) from `recent_position`; the positions it missed while down are still queued on the phones, which resend them in order.

A periodic tick (every `TICK_SECONDS`) completes active trips whose window has closed, clears the stored coordinates of vehicles whose windows all closed without a new position, and ends "at the first stop" once its last fix is older than 2 minutes.

## Shifts

A phone belongs to nobody in particular: a person signs in on any phone and starts a **shift** on a vehicle (internal concept `drivers-vehicles-shifts.md`, server#27). Positions stay tied to the vehicle; the person is only on the shift (`shift_crew`).

**Which vehicle a position belongs to** (`src/core/shifts.ts`):

1. The device is the tracking phone of an open shift (`shift.tracking_device_id`, `ended_at` null): the shift's vehicle. A position fixed before the shift started is dropped (buffered positions from before check-in).
2. Else the device is the own device (`traccar_device_id`) of a vehicle with `sign_in_required = false`: an installed tracker or dedicated phone.
3. Else the position is dropped and counted (`positionsUnknownDevice`). A vehicle that requires sign-in ignores its old device ID outside a shift: no tracking outside shifts.

An open shift wins over a vehicle's own device ID. The database allows one open shift per vehicle and one open shift per tracking phone. A shift phone's ID is generated by the vehicle app (16–64 characters), is bound to the operator of its first shift (`tracking_device`) and can never be used by another operator, and a vehicle's own tracker ID is refused as a shift phone (`public.start_shift`). The migration set `sign_in_required = false` on every vehicle that already had a `traccar_device_id`, so existing phones keep working until the vehicle app has sign-in. **Onboarding an installed tracker later:** set `traccar_device_id` *and* `sign_in_required = false`; otherwise its positions are ignored outside shifts (the engine logs a warning with the number of such vehicles on every reload).

**Reloads.** Open shifts are reloaded on every change (LISTEN `buspilot_shift`: triggers on `shift`, `shift_crew`, `planned_shift.ends_at`, and the `vehicle` columns below, server#249) and, as a safety net, every `SHIFT_RELOAD_SECONDS`, so a phone tracks as soon as its shift starts and stops when it ends. A shift on an active vehicle the engine has not loaded yet (created after the last snapshot) triggers a full reload. Every shift reload also compares the active vehicles' `traccar_device_id` and `sign_in_required` with the snapshot and reloads it when one changed, or when an active vehicle was added or removed (created, activated or deactivated); if that reload fails, the shifts loaded still take effect. A change of a vehicle's `active`, `traccar_device_id`, `sign_in_required` or `operator_id` sends `buspilot_shift` (a bus phone connected or replaced by QR code in Office, server#50, Office's sign-in switch, manual edits), so a new phone tracks and a replaced one stops at once. Snapshot reloads run one at a time; one asked for while another runs runs again after it, so an older snapshot never overwrites a newer one.

**Ending a trip early** (server#237, migration `20270119100000_end_trip_early.sql`). `public.end_trip_early(trip_instance, reason)` lets the crew end a trip from the crew app: the bus won't start, a breakdown, an accident, a road closed (`reason`: `breakdown`, `accident`, `road_closed`, `other`, or none). Allowed for the crew (driver or assistant, not left) of the open shift of the trip's vehicle (today's `trip_instance.vehicle_id`, else the trip's usual `trip.vehicle_id`), for its running trip or one not started of today's service day (yesterday's past midnight), and for owners and editors for any trip; through this function a trip any vehicle may run is not the crew's to cancel (staff can still change `trip_instance.status` directly under the older "staff update trips" policy). Only the function writes `ended_by` and `end_reason` (a trigger refuses other writes from the API roles). A trip without stop events (a live trip with no planned stops) cannot tell it reached its end: ending it is stored as cancelled. A trip not started is cancelled ("won't run", `status` `cancelled`); a running trip ends here (stored as `cancelled`, `status` `ended`); a running trip at its final stop is completed (`completed`); an ended one is left (`already_ended`). It records `ended_by`, `ended_at` and `end_reason` (staff read them through `staff_trip_instance`, riders never). "Not served" is no new state: the stops of a cancelled trip not in a final state were not served. The function, and any update that cancels a trip (Office), send `buspilot_trip_ended`; the engine reloads at once (not at the next `CACHE_RELOAD_SECONDS`), so the bus is free for its next trip and riders following stops not yet served get the `cancelled` alert within seconds. For a trip that ran, its text says the trip (a scheduled one by its start time) ended early and the bus won't come to the stop, not that it is cancelled.

**Wrong bus** (vehicle-app#43, migration `20261207100000_wrong_bus.sql`). `public.vehicle_trips_today(operator)` tells any staff member which active vehicles have trips left today, by the trip assigner's rule above (today's `trip_instance.vehicle_id`, else the trip's usual `trip.vehicle_id`; trips with neither are only counted), with the caller's planned shift; the crew app asks before the checks when they point to another bus. `public.change_shift_vehicle(shift, vehicle, device, takeover)` moves an open shift to another vehicle without ending it ("Change bus"): same shift ID, crew and phone, the takeover question for a bus in another shift, the alcohol check of the drive still counts, every other shift-start checklist is per bus (asked unless the driver has a run of it on the new bus); each change is logged in `public.shift_vehicle_change`. The `shift` update sends `buspilot_shift`, so the phone's positions go to the new vehicle from the next shift reload. Positions the phone buffered before the change but sends after it go to the new vehicle (it stood next to the old one). The shift-start alcohol check is the person's: `start_shift` accepts the caller's passing run of the last hour on any vehicle, also one linked to a drive they ended themself, unless a failed run came after it (`private.shift_start_record`), so a driver who ends the drive and starts again on another bus within the hour is not asked again.

**Automatic end** (`ended_how = 'automatic'`, checked every tick). Never while the vehicle runs a trip. Otherwise when:

- no trip is left that day (a planned trip with this vehicle or with no vehicle set, on today's service date, whose window has not closed) and the vehicle sent no position for `operator.shift_idle_end_minutes` (default 120), counted from the shift start at the earliest (a phone may go quiet while parked between runs);
- its last trip that day ended more than `operator.shift_end_margin_minutes` (default 30) ago and no trip is left that day;
- the planned shift's end passed more than the margin ago and no trip is left that day;
- it has been open for 16 hours (a forgotten shift on a phone that keeps sending).

Shifts on inactive vehicles route no positions but still end this way. The crew leave at the same time; the decision is queued with the vehicle's positions, so a trip that starts meanwhile keeps the shift open. Privacy windows still apply during a shift: a shift allows a phone to send, not the engine to store its position.

## System check

"Can riders see this bus?" before a drive (server#31): the crew app's check screen (vehicle-app#18) and Office's status view (office#22) ask the engine, which knows what no table holds: the position a phone sent seconds ago, the trip it will match, and whether riders can see that trip. Code: `src/core/check.ts`, `src/http/staff.ts`.

**Endpoints** (Supabase access token of a staff account in `Authorization: Bearer …`; anonymous rider accounts get `404`; `SUPABASE_URL` must be set, else `503`; `Cache-Control: no-store`; 2 requests per second per user, burst 30, else `429`; CORS open, no cookies):

| | Who | |
|---|---|---|
| `GET /v1/staff/vehicles/:vehicleId/check` | Owners and editors of the vehicle's operator, the crew of its open shift (not left), drivers set for the vehicle (`driver_vehicle`) | One vehicle, for the crew app |
| `GET /v1/staff/operators/:operatorId/status` | Owners and editors | Every active vehicle of the operator, for Office |

Unknown IDs and IDs the caller may not check both answer `404`. Who may ask is read from the database and kept for 30 s per user and vehicle (or operator), unless the engine reloads its shifts (a change of a shift, its crew or a vehicle, LISTEN `buspilot_shift`) or the live API its access data (staff roles, drivers' vehicles) first; a revoked role takes effect at that reload, within seconds. `service.database` is checked at most every 30 s, for all callers together. The rest comes from memory (server#249: the crew app asks every 15 s per bus).

**Response** (`v: 1`). **Status codes only**: the apps turn them into words, the engine never sends text for people (route names and live trip titles are operator data, as entered).

```jsonc
{
  "v": 1,
  "generatedAt": "2026-12-01T22:31:05.000Z",
  "service": {                 // Buspilot itself
    "status": "ok",            // ok | degraded (any of the following not as shown)
    "positions": "ok",         // ok | not_ready (vehicles and trips not loaded yet)
    "database": "ok",          // ok | unreachable
    "riderData": "fresh",      // fresh | stale | not_loaded (the live API's access data)
    "push": "available"        // available | off (no FCM service account: no arrival alerts) | dry_run (ALERTS_DRY_RUN: logged, not sent)
  },
  "shift": { "id": "…" },      // the vehicle's open shift, or null (check endpoint only)
  "vehicle": {
    "id": "…",
    "followed": true,          // false: inactive, or not loaded yet (then nothing else)
    "position": {
      "status": "received",    // received (arrived and fixed within 120 s) | old | none (nothing since the engine started)
      "receivedAt": "…", "fixAt": "…", "ageS": 3, "fixAgeS": 4,
      "from": "this_shift"     // this_shift | other_shift | fixed_device | null
    },
    "trip": {
      "status": "due",         // running | due (window open) | later (today) | none
      "reason": null,          // with none: no_trip_today | no_trip_left_today | other_vehicles
      "forVehicle": "own",     // own (set for this vehicle, or running on it) | any (any vehicle of the operator may run it)
      "tripInstanceId": "…", "kind": "scheduled", "routeId": "…", "patternId": "…",
      "routeName": { "ja": "…", "en": "…" }, "routeShortName": "A", "title": null,
      "startsAt": "…", "endsAt": "…", "startedAt": null
    },
    "riders": {
      "status": "visible",     // visible | not_visible | no_trip | unknown (rider data not loaded or stale)
      "reason": null,          // with not_visible: route_inactive | trip_hidden | no_audience | no_members
      "public": false, "audiences": 1, "members": 24, "followers": 9
    }
  }
}
```

The status endpoint answers `{ v, generatedAt, service, vehicles: [ vehicle + "shiftId" ] }`.

- **Position**: the last position the engine received for the vehicle from the phone of its open shift or its fixed device ID, with the time it arrived. `received` needs both a recent arrival and a recent fix: a phone without a new GPS fix resends its last one, which reaches Buspilot but shows riders nothing new. Memory only, so `none` after an engine restart until the next position. A crew app's "test position" shows as `received` with `from: this_shift` within seconds; a bus phone that stays in the vehicle (fixed device ID) as `fixed_device`. Positions the engine drops (unknown devices, before the shift started) never count.
- **Trip**: as the engine assigns trips ([How a position is processed](#how-a-position-is-processed), step 3): the running trip, else a due one, whatever its service day (the vehicle's own live trips, then scheduled trips set for it, then trips any vehicle may run, earliest first), else the next one today (operator's local date) whose window has not opened, else `none` with the reason. An untimed live trip is not named while a timed live trip of the vehicle is due (the engine starts the timed one). Known limits: a trip the database refused to this vehicle since the last reload still shows as due, and an untimed live trip is named even while the engine would start a due scheduled trip first (assigner rule 3).
- **Who may check a vehicle** is wider than trip RLS on purpose: the crew of its open shift (also an assistant, or a driver not set for the vehicle) need the check for the vehicle they are on, so they see its trip's route name and time.
- **Riders**: the trip is `visible` when its route is public, or an audience with access to it (the active route's audiences, or a live trip's own) has at least one member device. Counts only, no identities: `members` = devices with an active membership in those audiences, `followers` = devices that follow the trip: its live trip, its trip (scope trip), or a stop its route serves (scope stop, or routes including its route).
- **Saved with the shift**: the crew app saves what its check showed with `public.record_shift_check(shift_id, result)` (migration `20261205100000_system_check.sql`, table `shift_check`, one row per shift, status codes only); Office reads it next to this endpoint.

**Background shift check** (server#33): `public.tracking_shift_open(device_id)` (same migration) tells the crew app's background service, which has only the publishable key, whether its phone's shift is still open; when it is not, the app stops sending. `true` only while an open shift tracks with that ID; nothing else is revealed.

## Privacy windows

A vehicle's position is stored and shown **only inside a trip window** (decided 2026-11-29, [server#17](https://github.com/buspilot-org/server/issues/17)). This matters most when a driver tracks with their own phone and forgets to stop after service. The trip windows that decide when a trip may run are the privacy windows:

- **Scheduled trips**: scheduled start − 15 min … scheduled end + 30 min (`TRIP_WINDOW_BEFORE_MINUTES`, `TRIP_WINDOW_AFTER_MINUTES`).
- **Live trips** (a school excursion is a live trip with a start and a destination time): from the first planned time − 15 min (without one, from when it was saved) to the last planned time + 30 min (without one, the end of its service day; a live trip on a pattern, once started, its start + the pattern's running time + 30 min), and **never after `visible_until`**.

Per position, the engine works out the vehicle's phase. `vehicle_state.phase` stores it (migration `20261129200000_privacy_windows.sql`); the database refuses coordinates in any other phase than `on_trip` and `after_trip`, whatever writes the row.

| Phase | When | `vehicle_state` | Live API (riders and staff) |
|---|---|---|---|
| `off_duty` | No window of the vehicle is open | `recorded_at` (last seen, at most every 5 min) and `last_trip_ended_at`; no location, speed, heading or accuracy; no trip | nothing |
| `before_start` | A trip the vehicle may start is due (window open, not started), the bus is not at its first stop | no location; `trip_instance_id` = that trip when it is the vehicle's own (not for a trip any vehicle may run) | the trip as planned |
| `at_start_stop` | As `before_start`, but within `AT_START_STOP_RADIUS_METERS` (75 m, straight line) of the trip's first stop | `trip_instance_id` and `at_stop_id` (the first stop), no location | `atStartStop: { sequence, since }` on the trip (every access level: the stop identifies the place, no coordinates), `atStartStop: true` on that stop's arrival |
| `on_trip` | The vehicle runs the trip | location, speed, heading, accuracy as before; `trip_instance_id` | as before: the position at map level only, while active, on route and fresh |
| `after_trip` | A trip the vehicle ran (completed or cancelled), until 30 min (`TRIP_WINDOW_AFTER_MINUTES`) after it actually ended, and never after its window closes (scheduled end + 30 min, `visible_until`) | location as before; `trip_instance_id` = that trip | nothing (the trip is over) |

- `at_start_stop` wins over `after_trip`: on back-to-back trips (a loop's last stop is the next trip's first stop) the bus waiting for the next trip shows as at its first stop, and the previous trip's coordinates are no longer stored.
- The radius is a bit more than the 50 m within which a parked bus counts as standing at the first stop for the trip start, as buses wait in a bay or lay-by near the pole. Leaving takes 25 m more (GPS jitter at the edge does not flip the state or reset `since`). The first stop is the pattern's first stop or a live trip's first planned stop; a position-only live trip has none.
- Live trips with planned times or with none start when their window opens (staff planned them for this vehicle, [Live trips](#live-trips)), so they are `on_trip` from then on; `at_start_stop` applies to trips that start on movement (scheduled trips, live trips on a pattern).
- Several trips due: the vehicle's own live trips first, then scheduled trips set for it, then trips any vehicle may run, earliest first. Several vehicles at the first stop of a trip any vehicle may run: the live API shows the latest.
- A trip the database does not give this vehicle for the phase (another vehicle runs it, staff moved or cancelled it) is not linked, and the row is written `off_duty` instead.
- When the trip's and after-trip windows close without a new position (the phone stopped sending, or the trip ended), the next tick clears the coordinates (`off_duty`, `recorded_at` unchanged), also while another trip of the vehicle (or one any vehicle may run) is due: a due trip gives no right to coordinates. Rows without coordinates (`before_start`, `at_start_stop`) are set to `off_duty` once no window is open at all. After a restart the engine reads the phase from `vehicle_state`, so this also happens for a window that closed while it was down. Rows of vehicles the engine does not load (inactive, no device ID) are not touched; the migration cleared every row not on an active trip.
- Positions outside every window are still deduplicated and used to detect a trip start (in memory only); the engine does not store or log them, and the live API forgets a vehicle's last fix once it is off its trip. Positions inside the windows are kept 48 hours in `recent_position` and as one line per trip in `trip_track` ([below](#recent-positions-and-the-trip-track-archive)).

**Deploying the migration.** `phase` is required and the database refuses coordinates outside `on_trip` and `after_trip`, so an engine without this change fails every `vehicle_state` write once the migration is applied (positions answer `503` and the sender retries), and this engine needs the migration (its snapshot reads `phase`). Stop the engine, apply the migration (merging deploys it to the hosted project), then start this engine; the senders resend the positions they queued meanwhile.

**Office** (admin console, buspilot-org/office#18): read `phase` instead of inferring from `trip_instance_id`. Outside `on_trip` and `after_trip`, `location` is `null`; show "off duty · last trip ended HH:MM" from `last_trip_ended_at` (operator time zone) and "last seen" from `recorded_at`, and "at <stop>" from `at_stop_id` (`at_start_stop`).

## Recent positions and the trip track archive

Migration `20261203110000_positions.sql` (server#41). With no Traccar server in the path, the engine keeps its own, small and short position history:

| What | Table | Written | Kept | Who reads it |
|---|---|---|---|---|
| Recent positions | `recent_position` (vehicle, fix time, shift, device ID, phase, trip, point, speed, heading, accuracy) | By the engine, in `on_trip` or `after_trip`, at most every `RECENT_POSITION_INTERVAL_SECONDS` (10 s) per vehicle and at every stop, in the position's transaction, only with the trip linked as for `vehicle_state` | **48 hours** (hourly pg_cron job `buspilot-purge-positions`, so at most 49 h) | The engine only (RLS on, no policies, no grants): restarts and the archive |
| Trip track archive | `trip_track`, one row per trip that ran | By a trigger when a trip goes from `active` to `completed` (engine: last stop or window closed; staff) or `cancelled` | `operator.trip_track_retention_days` (default 180, 30–1830, server#246) after the trip's end, same job | Owners and editors: the operator's tracks; drivers: tracks of shifts they were on; riders: nothing |

- A `trip_track` row: the trip (and copies of its kind, service date, route, pattern, title, so the row outlives the trip instance), status, the vehicle and its name, the shift open on the vehicle when the trip ran (the person is only on the shift log), start and end, the stop times (`stops`: sequence, stop ID, state, arrived / departed / passed at), and `track`: the vehicle's kept positions from the trip's start to its end as a PostGIS `LineStringM` (M = fix time in Unix seconds), simplified with Douglas-Peucker at 8 m (8 m along latitude, about 6.5 m along longitude in Japan). A bus standing still collapses to few points (a trip that only stood still keeps its first and last); the stop times are in `stops`. Fewer than two positions: `track` is null. The shift is the one whose phone sent most of the trip's positions (else the shift open on the vehicle then).
- The trigger runs in the transaction that completes the trip; the engine writes the completing fix before the trip row, so it is part of the line. An error while archiving never blocks ending the trip (a warning, no track).
- **Late positions**: when the window closes while a phone is offline, the tick completes the trip and its track is built from what is there. The phone's queue arrives later, in order, and is kept in `recent_position` (`after_trip`). The hourly job builds every track again whose trip ended in the last 49 hours and got positions after it was built (`built_at`), with the window and vehicle of the first build (staff changing the trip later does not move it); a track that fails is skipped with a warning, so the deletes still run. Known limit: a position whose transaction started before the job and committed after it is not added. `private.archive_trip_track(trip_instance_id)` can also be run by the service role (it replaces the row; only while the positions are still in `recent_position`).
- Nothing about a person is in `recent_position` or `trip_track` beyond the shift reference.


One-off trips that staff or a driver save with `save_live_trip()` (`trip_instance.kind = 'live'`): an away game, a tour. Code: `src/core/assigner.ts` (window, precedence), `src/core/itinerary.ts` (planned stops), `src/core/engine.ts`.

**How a live trip is followed** depends on what it has:

| The live trip has | Followed by | Stop events | Alerts |
|---|---|---|---|
| a pattern (`pattern_id`) | the shape, as a scheduled trip: route matcher, stop state machine, ETA v1 (steps 4–6 above) | created by the engine when the trip starts (one per pattern stop) | subscribers of the pattern's stops |
| planned stops (`trip_instance_stop`), no pattern | the planned stops in order (below) | created with the planned stops (database trigger) | followers of its planned stops (`subscription.trip_instance_id`, scope `live_trip`) |
| neither | position only (live map, `vehicle_state` linked to the trip) | none | none |

**Which vehicle, when, and precedence over scheduled trips.**

- A live trip is followed only with a vehicle (`trip_instance.vehicle_id`). One saved for "any vehicle" waits until staff choose one.
- Window: from the first planned stop's time − 15 min, or (no time there) from when it was saved, not before its service day; to the last planned stop's time + 30 min, or (no time there) the end of its service day + 30 min; a live trip on a pattern, once started, until its start + the pattern's running time + 30 min. Times of stops in between do not set the window. **Never before `not_before`**, staff's earliest start (`save_live_trip(p_not_before)`, server#121): with planned times the window opens at the later of the two. Never after `visible_until`: riders no longer see the trip then, so the engine completes it and sends nothing more.
- Start: a live trip on a pattern starts like a scheduled trip (moving in route direction on the first kilometre). One with planned stops or neither starts with the first position in its window (staff planned it for this vehicle; its stops can only be reached in order anyway). The engine sets `status = 'active'`; `started_by` stays `driver`.
- Precedence on one vehicle: (1) a running trip keeps its vehicle until it ends (last stop, window closed, cancelled or completed by staff), whatever its kind: nothing pre-empts it; (2) a vehicle without a running trip starts a due live trip before any scheduled trip; (3) except that a live trip **without a planned time at its first stop yields to scheduled trips** (this includes every live trip on a pattern, which has no planned times): it does not start while a scheduled trip of the same vehicle is due (window open, not started; the instance's vehicle for the day, or the trip's default vehicle; trips any vehicle may run, and trips the database refused to this vehicle, do not count), and starts once none is: after that trip has ended, or its window has closed without it starting (decided 2026-11-26). Back-to-back scheduled trips (or ones the bus never drives) can hold it back all day; give a live trip saved ahead a planned time at its first stop; (4) so while a live trip runs, no scheduled trip starts on its vehicle, and a scheduled trip that was not started in its window stays `planned`; (5) except that a **running** live trip without a planned time at its first stop that **has reached no stop yet** (position-only trips included) is taken over when the bus **actually starts** a due scheduled trip of its vehicle (as in rule 3), detected as any scheduled start is: on the first kilometre of the route, moving in route direction. Being due by the window alone is not enough, so a bus far away on an away game is never taken over and the scheduled trip stays `planned` (decided 2026-11-26). The scheduled trip starts with the same position (a due timed live trip of the vehicle waits until it has ended); the engine puts the live trip back to `planned` (its vehicle kept; no progress, no ETAs, `started_at` cleared; migration `20261128100000_live_trip_release.sql` allows `progress_m` to go back to 0 for exactly this change), sends no alerts for it, and it starts again by rule 3 once no scheduled trip is due. A live trip that has reached a stop keeps its vehicle (rule 1); a timed live trip is never taken over. Example: saved at 06:00 for the afternoon, started by a 06:30 position at the depot, still running while the bus waits at the depot after 07:15 (the 07:30 school run's window), released when the bus pulls away on the school route, started again after the school run. `vehicle_state` and the live API follow the switch (the live trip shows as planned, the position is linked to the school run). Alerts are exactly once per subscription, trip, **run**, stop and kind (server#9): the release starts a new run (`trip_instance.run`, counted by the database each time a live trip is released: active back to planned with no progress, not started, no stop reached; a value written, or a status change by hand that keeps the progress, does not count; migration `20261230100000_alert_delivery_run.sql`), so the real run gets its own approaching (or "at your stop") alert even if one was sent during the early start, and an engine restart or resent positions during either run send nothing twice. A retry of an alert of the released run is dropped once the trip is a new run. A run the database counted elsewhere (another engine) is taken from the database at the next reload, also while the trip runs in memory. Scheduled trips have one run (their alerts are also keyed by trip and service date). When the release is refused because staff cancelled or moved the live trip meanwhile, the scheduled trip keeps its start streak and starts with the next position. After a takeover write that failed (it may have committed), the following positions send the same release and start at once, without waiting for the start to be detected again, until a write succeeds or the next reload. The release is written first in the position's transaction and only while the trip runs on this vehicle with no stop reached; a retried position finds it already released (idempotent); a release the database refuses (staff cancelled or moved the trip, or it reached a stop) writes no scheduled start with it, and a cancelled or moved trip is taken over from the database at once; a reload whose snapshot was read before the release committed does not undo it, and after a write that failed (it may have committed) the next reload takes the database's row. Known limit: if the database has a stop reached that memory does not know of, one position per reload interval tries the release again (refused, nothing written but where the vehicle is).
- Staff can edit the planned stops while the trip runs: at the next cache reload, stops already reached keep their state, new ones are followed, removed ones are dropped (the database refuses removing a stop the bus has reached), a stop moved to another place starts again. A stop inserted before the one the bus has reached is closed (`passed`) with the next arrival or departure.
- **Two live trips on one vehicle** (server#121, decided 2026-12-03), e.g. a club's away game: the outbound with planned times, the return without. (6) A live trip without a planned time at its first stop also yields to a due live trip of the vehicle that has one (as to scheduled trips in rule 3), and while it has reached no stop it is taken over at once when one becomes due (as in rule 5, but without waiting for a start: a timed live trip starts with the first position in its window). If a scheduled trip of the vehicle is due too and the bus is on the first part of its route (a start streak), the scheduled trip takes over once the bus starts it, as before; otherwise the timed live trip does. (7) Staff give the return an earliest start (`not_before`, e.g. 12:00; `save_live_trip` refuses one after the trip's end: its last planned time, or the end of its service day, or its `visible_until`), because rule 6 cannot help before the outbound is due: a return saved the day before may start from midnight, and a bus standing at the club ground at 06:30 (its last stop, where the children board) arrives there by the skip rule, holds the bus until it leaves at 07:00 and is then completed; the outbound starts only after it, and no return runs in the afternoon. With an earliest start: the outbound keeps the bus while it is parked at the away ground (its last stop stays arrived until the bus leaves), and the return starts when the bus drives off, its first stop `passed`, the others arrived and alerted as usual (`test/replay/live-trips.test.ts`, "two live trips on one bus"). A running trip's window always includes its start, so no later change of its window (earliest start, first planned time, service date) ends it as "window closed". An earliest start set on a live trip without a first planned time that is already running: if it has reached no stop, the next position after the reload sends it back to `planned` (the same release as in rule 5) and it starts again then; if it has reached a stop, it runs on. Known limit: a timed live trip that becomes due while an untimed one has already reached a stop waits (rule 1), all day if need be.
- Staff take the vehicle off a running live trip ("any vehicle"): the trip is released at the next reload and the vehicle is free; the trip stays `active` without a vehicle until staff cancel it (the engine cannot write a trip without its vehicle).
- Cancelled by staff: as for scheduled trips (taken over at the next reload, `cancelled` alerts below).

**Planned stops without a shape: order, not circles.** The trial app's 500 m geofence circles fired false and double alerts on loops, because the bus entered the circle of a later stop first. Here:

- Only the **next stop** (the first one after the last stop reached) can be arrived at or passed by being near it: within 75 m (`itineraryArrivedRadiusM`); arrived below 5 km/h. Being near any other stop does nothing, except for the skip rule. On a tour that starts and ends at the hotel, the hotel at the end is not arrived at in the morning.
- **Passed**: the bus came near the next stop without stopping (also between two fixes far apart) and then left it (farther than 150 m for 3 fixes), or came nearer to the stop after it (stops close together). `passed_at` is the last time it was near the stop (not before the departure from the stop before), so `passed` alerts and "N stops before" triggers come in time. A drive-by no fix came near is passed once the bus, moving, is beyond it on its way from the stop before and comes near the stop after it; a later stop's circle entered on the way *to* the next stop does not count.
- **Skip** (a GPS gap, a stop the bus never came near): a later stop is arrived at only after the bus has stood near it for 3 min (`itinerarySkipDwellS`, arrived since it started standing there): with a planned time, any later stop, but not earlier than 1 h before that time (`itinerarySkipEarlyS`); without one, at most 2 places after the next stop (`itinerarySkipStops`). The stops between are passed. No skip while the bus stands at the stop it is at, and none to a stop at the same place as the last stop reached: a red light next to a later stop, waiting at the hotel in the morning, or a return to the hotel hours before the planned return, does not skip the plan.
- **Departed only by leaving**: farther than 150 m (`itineraryLeaveM`) from the stop for 3 fixes in a row (`itineraryLeaveFixes`), or arriving at a later stop. Never by time: a long planned stay (10:30–12:00) stays `arrived` however long the bus stands there, with GPS jitter, and later stops are neither passed nor departed early. If the bus drops the group and parks elsewhere, the stop is departed when it leaves; plan the pick-up as its own stop. A pick-up planned at the drop-off place (within 75 m) is arrived at once its planned time has come while the bus stands there (without a planned time: it is passed when the bus leaves).
- **Progress** (`progress_m`): straight-line distance along the planned stops: up to the last stop reached, plus the position projected onto the leg to the next open stop. Only grows. Such a trip is never off route.
- **ETA**: from the bus now, or while it stands at a stop, from that stop at its planned departure (not before now; a long planned stay is not a delay). Travel to each stop: the planned time between the two stops (planned arrival − the previous stop's planned departure), for the first leg in proportion to the straight-line distance still to go; without planned times, straight-line distance × 1.3 at 30 km/h (`itineraryDetourFactor`, `itinerarySpeedKmh`). Never sooner than the straight-line distance at 60 km/h, and before the first stop is reached never before a stop's planned arrival (the window opens 15 min before the first stop's time). The bus leaves each later stop at its planned departure, or at once without one.
- The last stop is departed by leaving it like the others; then the trip is completed. Otherwise the window closes it.
- Planned stops are projected in the operator's plane, which is built from its shapes only (an operator without shapes: from its planned stops), so a far away game does not change how scheduled trips are matched.
- Known limits: which stop the bus came near without stopping is kept in memory only, so after an engine restart right after driving past a stop, that stop is closed by the next arrival, skip or drive-by instead of when the bus left it. If staff replace the stop at a sequence while the bus reaches the old one, the event can land on the new stop until the next reload (seconds, by notification).

## Arrival alerts

Rules from arrival-alerts.md ("Decisions (2026-11-26)"); code in `src/alerts/`.

**Who.** A follow (`subscription`, server#73) is anchored on a **stop**, so new timetables, extra trips and pattern variants do not break it. Its scope says what it follows (`src/alerts/follows.ts`):

| `scope` | Applies to | Access (loaded only if the device may see it) |
|---|---|---|
| `stop` | every trip that stops there, of a route the device can see (scheduled trips and live trips with a route) | the routes the device can see; none: not loaded |
| `routes` | trips of the chosen routes (`subscription_route`, one or more) that stop there | the chosen routes it can still see; none: not loaded |
| `trip` | that one trip (`trip_id`) at the stop | the trip's route |
| `live_trip` | one planned stop (`trip_instance_id`, `stop_sequence`) of one live trip | the trip: its route, or a membership in one of its audiences (`private.device_can_see_trip_instance`) |
| `audience` | every live trip of the audience (`audience_id`; the trip's own audiences, `trip_instance_audience`) at the stop, at each pass (server#122) | an active membership in the audience; the audience's live trips that are running or from yesterday (operator's day) on, until `visible_until`, are loaded with the follow (`liveTripIds`), so a newly saved trip counts from the next reload |

"Can see a route" is `private.route_access` for riders: the route is active, and it is public or the device has a membership (not revoked) in an audience that includes it. The **schedule** is checked against the trip instance's service date: `service_days` (every day the trip runs), `weekdays` (bit 0 = Monday … bit 6 = Sunday) or `once` (`on_date`). Only devices with a push target are loaded. Live trips: nothing once `visible_until` has passed. Reloaded a few seconds after a change of what they depend on (server#243): through the [change log](#change-log) a follow or its routes, a membership, an audience's routes, a live trip's audiences, a followed live trip's planned stops; and after a timetable change (route visibility, route and stop names) or a catalog-version load (an Office operator's visibility or time zone; versions are also loaded every `LIVE_SLOW_RELOAD_SECONDS`, so in practice the follows are read at least that often). A device that follows anything (push target or language set or cleared) counts within 5 minutes: its row also changes on every app start, and only its id is in the change log. A burst of changes costs one read; a failed read is tried again after 5 s, 15 s, then every minute; a read that started earlier but ends later than another is dropped. New follow notices are pushed when the change log brings them. While the change log is down or off, every `SUBSCRIPTION_RELOAD_SECONDS` (a new follow, a revoked membership or a new push token counts within a minute); while it is live, also every `SUBSCRIPTION_FALLBACK_RELOAD_SECONDS` as a safety net. Known delays up to that safety net: a followed live trip's route or kind changed, an audience trip's `visible_until` moved later after it had passed, an imported operator's visibility or time zone. `muted_until` in the future: nothing is sent (and nothing is used up: an alert still due after the mute ends is sent then).

**When.** After every processed position, for each pass of the trip at a followed stop whose follow applies (and the planned stop of a followed live trip), on the state just written (`src/alerts/due.ts`), at most one alert per follow, pass and position:

| Subscribed stop | Alert |
|---|---|
| `upcoming`, "N minutes before": ETA − now ≤ N minutes (inclusive) | **approaching** |
| `upcoming`, "N stops before": the stop N places earlier in the trip (pattern or planned stops) is departed or passed (fewer than N stops before it: the first stop; assumption, the open point in arrival-alerts.md) | **approaching** |
| `upcoming`, not yet approaching, ETA ≥ scheduled arrival + `ALERT_DELAY_MINUTES` (live trips: the planned arrival; none on a pattern, which has no times of its own) | **delayed** (once per trip and subscription) |
| `arrived` (the approaching alert was missed: data gap, late subscription) | **arrived** "the bus is at your stop", stored with kind `approaching`, so it goes out only if no approaching alert did |
| `passed` (drove past) or `departed` (stopped, then left; not at the trip's last stop, where the bus ends), `notify_passed` on, less than 10 min ago and after the subscription was made | **passed**: "passed without stopping" or "has left" (server#26) |
| `departed` or `passed` without `notify_passed`; `departed` at the trip's last stop | nothing, ever |
| any, trip instance cancelled by staff or ended early by the crew (seen at once through the [change log](#change-log), or `buspilot_trip_ended` and the next cache reload while it is down), trip starting within 24 h, stop not yet served (a trip that never started: scheduled or planned in the future; a live trip without planned times: until the end of its day) | **cancelled** |

- **Passed is checked before triggers**: the stop states are final before triggers are looked at, so stops passed in one update (after a GPS gap or a confirmed jump) never get an approaching alert.
- **Held** while the position is stale (fix older than 2 min when processed) or the bus is off route: nothing is due. The next fresh position on the route evaluates again, so a held alert goes out if it is still due, or becomes *arrived* / *passed* / nothing by the rules above.
- **Loops**: a trip that serves the followed stop twice alerts at **each pass** (each pass is its own `stop_sequence`, so each is claimed once). The rider chooses nothing extra; loops are rare. A cancelled trip gives one `cancelled` alert per follow (the first pass not yet served).
- No active trip, no alerts (excursions, trips not started).
- **The trip's first stop** (a loop's first pass; its last pass stays an arrival) counts to the **departure** and says 出発 (server#123, `concept/stop-lifecycle.md` in `internal`): "N minutes before" uses the later of the ETA and the scheduled (or planned) departure, `delayed` compares with the departure, and the texts are 「バスはあと約5分で<stop>を出発します。」 / "The bus leaves <stop> in about 5 min.", "at your stop" 「バスが<stop>に来ています。08:05発です。」 / "The bus is at <stop>. It leaves at 08:05." (「まもなく出発します。」 / "It leaves soon." once that time is past). A bus waiting there early gets "at your stop" only at the rider's lead time before the departure (N minutes; "N stops before": 5 min), not when it arrives. Only where the plan has a departure: a live trip on a pattern has no times, so its first stop keeps the arrival wording. A scheduled trip starts only when the bus pulls away from its first stop, so until then its first stop is alerted from the plan (server#133): at the rider's lead time before the planned departure, the dispatcher (every 30 s, with the timetable alerts) sends "at your stop" when a bus waits there ("at the first stop", [Privacy windows](#privacy-windows)), else 「予定では5分後（08:05）に<stop>を出発します。」 / "The bus is planned to leave <stop> in 5 min (08:05)." (`approaching`, `source` `plan`, `eta` the planned departure). A bus that comes after the lead time, with nothing sent yet, gets "at your stop" when it comes. Both are claimed as `approaching`: one per follow, trip and pass, so nothing more follows when the bus comes or the trip starts, and the trip's later alerts ("has left") are unchanged. Not sent once the trip has started (the bus left), is cancelled or the planned departure has passed. Live trips with planned stops that stay planned get the same; those already started get the alerts above. The engine sees a bus at the first stop only once the trip's window is open (15 min before the start): a rider with a longer lead gets the plan text, and as that claims the alert, no "at your stop" follows when the bus is seen later. Also because of that claim, a trip that then runs late gets no `delayed` for its first stop.

**Exactly once.** Each due alert is claimed with `INSERT … ON CONFLICT DO NOTHING` into `alert_delivery` (unique subscription + trip instance + run + stop_sequence + kind, `result = 'pending'`); only the process that inserted the row sends. The run is the trip instance's `run` the alert was worked out for (0 unless a live trip was released and started again, [Live trips](#live-trips) rule 5, server#9). This holds across positions, resent positions, restarts and several engine processes. If the engine dies between the claim and the send, that alert is lost rather than sent twice. A claim that fails (database down) is tried again with the next position. The engine also remembers its claims in memory, so the database sees one insert per alert, not one per position.

**Sending** (FCM HTTP v1, `src/alerts/fcm.ts`), at most 8 requests at a time, in the background:

| FCM answer | Then | `alert_delivery.result` |
|---|---|---|
| 200 | `sent_at` set | `sent` |
| 429, 5xx, timeout, network, OAuth failure (also 401, with a new access token) | retried after 2 s, 10 s and 30 s (or `Retry-After`, at most 60 s) | `sent`, `expired` or `failed: <code>` |
| `UNREGISTERED`, or `INVALID_ARGUMENT` with a field violation on `message.fid` / `message.token` | `device.push_token` cleared (only if it still holds that target); the device's alerts not yet attempted are skipped | `invalid_token` |
| other 4xx: `SENDER_ID_MISMATCH` (wrong project or key), `PERMISSION_DENIED`, a malformed message | not retried, token kept, logged as an error: these hit every send, so they must not wipe every device's token | `failed: <code>` |

Before each attempt (also after waiting for a send slot or a retry) the alert is checked again: the follow still exists, still applies to the trip (scope, routes it may see, schedule), and is not muted (taken from the last reload, with its current push target), and, for approaching / arrived / delayed, the trip is still active and the bus has not left the stop. An approaching alert whose bus has arrived meanwhile goes out as *arrived*; otherwise it is dropped (`expired`).

Known limits: an alert is at most once, not at least once (the engine stopping between claim and send, or after the 10 s shutdown grace, leaves it `pending`); after a restart, a `delayed` alert can follow an approaching alert sent before the restart (the engine only remembers its own claims); a subscription reload that started before an invalid token was cleared can bring that token back for one more attempt.

Logs carry the alert ID, trip instance, kind and FCM error code; never push targets, access tokens or positions. A dry run also logs the subscription, the stop sequence and the alert's title and text ([Dry run](#dry-run-without-push-server15)); a follow notice in a dry run its title and text.

### Dry run without push (server#15)

To test alerts without sending push (no FCM service account, the iOS simulator), start the engine with `ALERTS_DRY_RUN=1`. The dispatcher then works as usual (follows, due alerts, claims in `alert_delivery`, the checks before each attempt, the text), but logs each alert instead of sending it:

```
INFO alert dry run, not sent {"alertId":"…","tripInstanceId":"…","kind":"approaching","subscriptionId":"…","stopSequence":4,"title":"…","body":"…"}
```

- Each alert is claimed once, as with push, and stored with result `dry_run` and no `sent_at`; follow notices are claimed (`pushed_at`) and logged (`follow notice dry run, not sent`).
- Follows of devices without a push target are included (their target is empty), so a rider app that cannot register for push still gets "its" alerts in the log. Follow notices are not: they stay with devices that have a push target, as without a dry run, so those of other devices are not used up.
- It is obvious that nothing is sent: a warning at start (`ALERTS_DRY_RUN: … NOT SENT`), `alerts.mode: "dry_run"` and the `dryRun` count in `/healthz` (`sent` stays 0), and `push: "dry_run"` in the system check (Office shows push as not working).
- News pushes and retention warnings are off in a dry run (they would be used up the same way).
- Never set it on an engine that shares its database with an engine that sends real alerts: a dry-run engine uses up the alerts it claims, and riders get none for them. For the same reason it is off by default, also without FCM.

### Timetable alerts for routes without realtime (server#94)

Imported operators (open GTFS-JP feeds, server#46) have no buses in Buspilot and no trip instances (server#93). A follow of one of their stops still gets "the bus comes in 5 minutes", worked out from the timetable and **always labelled as from the timetable, never as live** (decided 2026-12-02; `src/alerts/timetable.ts`):

- **From the timetable file** ([Timetable file](#timetable-file), server#173). The dispatcher holds only the patterns, trips and calendars that pass a followed stop, read from the file when the followed stops change (subscription reload) or a new file arrives. Every 30 s it works out which followed passes are due; it reads nothing from the database until it claims an alert. Rows are matched by their Postgres ids (`pg_id` in the file) until follows use stable ids (server#174).
- **Service days** as `private.calendar_runs_on`: added dates, then validity, weekdays, removed dates and (if the calendar skips them; imports never do, their files list holidays) national holidays. A trip is at the stop at its start plus the pattern's arrival offset, on its service date (a 25:10 trip belongs to the day before). A loop alerts at each pass.
- **Follow rules** as for live alerts: scope (`stop`, `routes`, `trip`; `live_trip` and `audience` have no timetable), routes the device can see, schedule (service days, weekdays, once), muted.
- **When.** The alert counts to the scheduled arrival, but at the trip's first stop (a loop's first pass) to the scheduled **departure** (server#123). "N minutes before": N minutes before that time. "N stops before": when the trip is due to leave the stop N places earlier (the first stop if fewer); at the trip's first stop, 5 min before it leaves. Never later than 1 min before that time (timetables often give neighbouring stops the same minute). Due until that time, so an engine that was down at the trigger still sends while it helps.
- **Only "approaching".** Without a bus the engine cannot know whether it came, passed, is late or was cancelled: no arrived, passed, delayed or cancelled alerts.
- **Exactly once** per follow, trip, service date, pass and kind: `alert_delivery` rows of timetable alerts have no `trip_instance_id`, but `trip_id` and `service_date` (migration `20261218100000_timetable_alerts.sql`). The database also sets `trip_id` and `service_date` on live alerts of a trip instance that runs a timetable trip, and both keys are unique, so a pass is alerted once whichever way.
- **Live takes over.** A trip with a trip instance on that date (GTFS-RT matching it, server#47) gets live alerts only; a pass alerted from the timetable before that is not alerted again live.
- **Before each attempt** the pass is checked against the timetable as now loaded (same trip, pattern, stop and time, still running that day), the follow as now loaded, and the arrival (first stop: the departure) still ahead; otherwise `expired`.
- **Message**: `data.source` is `timetable`, `eta` is `""` and `scheduled_arrival` holds the scheduled arrival, `trip_instance_id` is `""` and `trip_id` the timetable trip; title "<route> (timetable)" / 「<route>（時刻表）」, text "By the timetable, the bus is due at <stop> in 5 min (08:05)." / 「時刻表では5分後（08:05）に<stop>に着く予定です。」; at the trip's first stop "By the timetable, the bus leaves <stop> in 5 min (08:05)." / 「時刻表では5分後（08:05）に<stop>を出発する予定です。」, with the departure in `scheduled_departure`. Tag (and `apns-collapse-id`): `<trip_id>:<service_date>:<stop_sequence>`; thread: `<trip_id>:<service_date>`.
- **Cost.** Per follow and evaluation: each trip at the stop on four service dates (the day before yesterday to tomorrow), times as plain arithmetic from each date's start; about 0.3 ms for a stop with 3,000 trips. Only the followed stops' patterns are in memory.
- **Known limits.** Imports never skip national holidays (their files list them), so the file has none. Without a timetable file (`TIMETABLES_SOURCE=off`, or none of this schema synced yet) imported operators get no timetable alerts, and the live API answers `404` for their operators, routes, stops, trips and short codes.
- `GET /healthz` alert metrics: `timetableOperators` (imported timetables the engine has) and `timetableAlertsClaimed`.

### Push message format

One FCM HTTP v1 message per alert, addressed with `message.fid` (`FCM_TARGET=token`: `message.token`):

```json
{
  "message": {
    "fid": "<device.push_token>",
    "data": {
      "v": "1", "type": "stop_alert", "kind": "approaching",
      "alert_id": "<alert_delivery.id>", "subscription_id": "…", "scope": "stop",
      "operator_id": "…", "route_id": "…", "pattern_id": "…", "stop_id": "…", "stop_sequence": "4",
      "trip_instance_id": "…", "trip_id": "…", "trip_kind": "scheduled", "service_date": "2026-11-24", "trip_start": "2026-11-23T22:30:00.000Z",
      "eta": "2026-11-23T22:39:10.000Z", "delay_s": "", "source": "live", "scheduled_arrival": "", "scheduled_departure": "",
      "feed_key": "", "stop_ref": "", "trip_ref": "", "route_ref": ""
    },
    "notification": { "title": "A Morning route A", "body": "The bus arrives at Motomachi in about 5 min." },
    "android": { "priority": "HIGH", "ttl": "1800s", "notification": { "channel_id": "arrival_alerts", "tag": "<trip_instance_id>:4", "sound": "default" } },
    "apns": { "headers": { "apns-priority": "10", "apns-expiration": "…", "apns-collapse-id": "<trip_instance_id>:4" }, "payload": { "aps": { "thread-id": "<trip_instance_id>", "sound": "default" } } }
  }
}
```

- Live trips: `trip_kind` is `live`, the title is `trip_instance.title` in the device's language (not the route name), and `cancelled` says "This trip is cancelled." `pattern_id` and `route_id` are `""` when the trip has none; `trip_instance_id` always identifies the trip. `trip_start` is the first planned time (or when the trip may start).
- `source`: `live` (from a bus), `plan` (the first stop of a trip not started yet, no bus there: `eta` is the planned departure, server#133) or `timetable` (routes without realtime, see "Timetable alerts" above: `eta` is `""`, the scheduled arrival is in `scheduled_arrival`, `trip_instance_id` is `""`). An app must never show a `timetable` alert as live. `trip_id` is the timetable trip (`""` for live trips).
- `scheduled_departure`: at the trip's first stop (server#123), the scheduled (or planned) departure there, live and timetable; else `""`. At the first stop `eta` is when the bus leaves (the later of its ETA and the departure).
- `kind`: `approaching`, `arrived`, `passed` (with `notify_passed`: drove past, or stopped and left, server#26), `delayed`, `cancelled`. `eta` (ISO 8601, UTC) for approaching and delayed when known, else `""`; `delay_s` for delayed. All `data` values are strings (FCM requires it). **No positions**: only IDs, times and names the rider already follows.
- `notification` is localised from `device.language`: `ja` or `en` (base subtag; other languages, German included, get English; no language gets Japanese), with the route and stop names from the database in that language. This deviates from rider-app.md ("text built on the phone"): with a ready text, Android shows the notification while the app is in the background or killed without any app code. `data` still has everything to build a different text.
- `route_id` and `pattern_id` are the trip's (a follow of a stop can alert for several routes); `stop_sequence` is the pass; `scope` is the follow's scope.
- One notification per trip and pass on the phone (`tag`, `apns-collapse-id`): "at your stop" replaces "arrives in 5 min"; the second pass of a loop is a new notification. TTL: until the alert is useless (approaching / arrived / delayed 30 min, passed 10 min, cancelled until the scheduled time at the stop).
- Channels: `arrival_alerts` (approaching, arrived, passed) and `trip_changes` (delayed, cancelled).
- Refs (server#174): for an imported operator (timetable alerts), `feed_key`, `stop_ref` (the followed stop), `trip_ref` and `route_ref` (the alerted trip and its route) name them by stable ref, `<feed key>:<GTFS id>`. `""` for Office operators. An operator has one feed (the importer makes one per feed); the refs of an operator given a second feed by hand could carry different keys. The ids stay for older apps. Imported rows leave Postgres in server#175; from then on only the refs name them.

### Follow notices

When a follow can no longer apply, the database ends it (or removes some of its routes) and writes a `follow_notice` row (migration `20261211100000_stop_follows.sql`): the stop was deleted (`stop_removed`), the followed trip was deleted (`trip_removed`) or no longer stops there (`trip_skips_stop`), none of the chosen routes stops there any more (`routes_gone`) or only some (`route_removed`, kind `narrowed`), a `stop` follow's stop is served only by routes the device cannot see (`routes_gone`, or `no_access` after an access change), or the device can no longer see the routes, the trip's route or the live trip (`no_access`). Changes the rider makes themself leave no notice. On each subscription reload the engine pushes notices of the last day that were not pushed (or read) yet, each once (it claims them by setting `pushed_at`, also across processes; no retries, the app shows the notice anyway):

```json
{
  "data": {
    "v": "1", "type": "follow_notice", "notice_id": "<follow_notice.id>", "kind": "ended", "reason": "stop_removed",
    "scope": "stop", "operator_id": "…", "subscription_id": "…", "stop_id": "…", "trip_id": "", "trip_instance_id": "", "route_ids": "<id>,<id>", "nearby_stop_id": "",
    "feed_key": "", "stop_ref": "", "trip_ref": "", "route_refs": "", "nearby_stop_ref": ""
  },
  "notification": { "title": "About a stop you follow", "body": "You no longer get alerts for Sannomiya. This stop was removed. Open the app to see more." },
  "android": { "priority": "HIGH", "ttl": "86400s", "notification": { "channel_id": "trip_changes", "tag": "follow:<subscription_id>", "sound": "default" } }
}
```

`route_ids` are the follow's routes (ended) or the removed routes (narrowed). The stop's name is in the text when the database knew it.

For an imported operator, `feed_key`, `stop_ref`, `trip_ref`, `route_refs` (in the order of `route_ids`) and `nearby_stop_ref` are the refs the database wrote with the notice (server#174), also of a stop, trip or route that is gone. `""` for Office operators and notices written before the refs existed. `route_refs` is `""` too when it would push the message past FCM's 4 KB limit (a stop with many routes): read them from the `follow_notice` row.

### Rider retention (server#99)

The daily purge removes a rider device, its follows, memberships and notices 90 days after `device.last_seen_at` (migration `20261123111634_retention.sql`). Two things keep riders who rely on alerts from losing them (migration `20261217100000_rider_retention.sql`):

- **Delivered alerts count as activity.** When FCM accepts an alert for a device, the engine notes the device and refreshes `last_seen_at` once a minute in one batch (`private.touch_devices_on_alert`). Each device is written at most once a day: the engine sends a device at most once a day, and the database leaves devices seen in the last 24 hours alone. A device that still gets alerts is never removed. Follow notices and the warning below do not count.
- **One warning before removal.** Every hour the engine asks `private.retention_warnings_due` for devices last seen more than 83 days ago (about 7 days before removal) that have a push token and at least one follow or active membership, were not warned in this period, and for which it is daytime (09:00–19:59) in the time zone of an operator they follow or belong to (Asia/Tokyo if none or not a valid zone), and the day to open the app by has not passed. It builds the message, claims the device (`device.retention_warned_at`, also across processes), then sends one push. A send that may work later releases the claim for the next run; an invalid target clears the push token. At shutdown the engine claims no more warnings and lets the send in progress finish. The mark is cleared when the device is active again (the app touches `last_seen_at`, or an alert is delivered), so a later period can warn again. Riders cannot set or clear the mark.

```json
{
  "data": { "v": "1", "type": "retention_warning", "removal_at": "2026-12-09T18:17:00.000Z" },
  "notification": { "title": "Keep your Buspilot settings", "body": "You have not opened Buspilot for a while. Your followed stops, joined routes and other settings will be removed on 10 December. To keep them, open Buspilot by 9 December." },
  "android": { "priority": "NORMAL", "ttl": "86400s", "notification": { "channel_id": "trip_changes", "tag": "retention", "sound": "default" } }
}
```

`removal_at` is when the purge run that removes the device starts (daily 18:17 UTC = 03:17 JST; 90 days ending up to 10 minutes after the run time count for that run, so the date is never later than the real one); the text names that day and asks the rider to open the app by the day before. Opening the app is all it takes.

### News pushes (server#136)

A post saved in Office with "send notification" (`post.send_push`) is pushed once, when it goes live (migration `20261224100000_news_push.sql`, code `src/alerts/news.ts`). Every 30 s the engine:

1. **Takes the posts due** (`private.claim_post_pushes`): `send_push` on, `published_at` reached within the last 6 hours, not expired, not taken before. Taking a post inserts its `post_push` row (one per post, so a second engine or a restart takes it no more) and queues one `post_delivery` row per recipient, in one transaction.
2. **Recipients** are the devices whose rider app lists the post (`private.device_lists_post`): the RLS policy "published posts" evaluated for the device (audience post: members of the audience, and of the route if set; route post: whoever can see the route; general post: members of the operator) and the app's news query (posts of operators it is a member of, and of its own routes as `public.my_routes` lists them: routes added from a link, routes of its follows). Only devices with a push target. pgTAP `38_news_push_test.sql` checks the function against RLS and the app's query, as each device.
3. **Sends the queued deliveries** (`private.post_deliveries_due`: the post is still due, the device still lists it and has a push target, and `not_before` has passed). Each row moves from `queued` to `pending` right before its first attempt, so it is sent once across engines and restarts; a retry after a network error can repeat it (FCM may have taken the first attempt). Retried after 2 s, 10 s and 30 s; a send that may still work later (network, FCM unavailable or 5xx, OAuth) is then queued again with `not_before` 5 minutes ahead, while the post is due. Only errors that will not go away are final: `sent`, `expired`, `invalid_token` (the push token is cleared), `failed: <code>` (the first per code and run is logged, the rest counted in the run's summary line). At shutdown the engine starts no more sends, cuts waiting retries short and queues them again for the next engine. Queued rows whose post is no longer due (switch off, expired, too old) or whose device no longer lists it or lost its push target are marked `expired` when posts are taken, so they are not looked at again. News has its own 4 send slots, so a post to many phones never delays arrival alerts.

- **Once per post, ever.** Editing a post (text, times, audience, the switch) sends nothing again, and devices that can see it only later get no push for it. A post with the switch off when it went live is pushed if the switch is turned on within the 6 hours.
- **Not for old news.** Posts already published when the migration ran are marked as taken (`post_push.recipients` null). A post published more than 6 hours ago (backdated, or the engine was down longer) is not pushed.
- News pushes do not count as rider activity (the 90-day purge): the operator sends them, the rider does nothing.
- The app's category filter (hidden categories in the news list) is stored on the phone only, so every category is pushed; `data.category` lets the app skip its in-app banner.
- Office can read `post_push` (staff of the operator): whether and to how many phones a post was pushed. Riders and staff read no `post_delivery` rows; they are purged after 30 days by the daily purge (`private.purge_expired_data`), `post_push` stays with its post.

```json
{
  "data": {
    "v": "1", "type": "post", "post_id": "<post.id>", "operator_id": "…", "route_id": "",
    "category": "cancellation", "published_at": "2026-12-03T00:00:00.000Z"
  },
  "notification": { "title": "<post title>", "body": "<start of the post, one line, at most 120 characters…>" },
  "android": { "priority": "NORMAL", "ttl": "86400s", "notification": { "channel_id": "news", "tag": "post:<post.id>", "sound": "default" } },
  "apns": { "headers": { "apns-priority": "5", "apns-expiration": "…", "apns-collapse-id": "post:<post.id>" }, "payload": { "aps": { "thread-id": "news:<operator_id>", "sound": "default" } } }
}
```

Title and body are the post's own text in the device's language (`ja` or `en` as for alerts; a post without that language: English, else Japanese), both in the same language; the title at most 100 characters, the body its start on one line. `route_id` is `""` for a post without a route. Android priority `HIGH` for `cancellation` and `delay`, else `NORMAL`. TTL: until the post expires, at most a day.

**What the rider app must do** (follow-ups for buspilot-org/rider-app):

1. Create the Android notification channels `arrival_alerts`, `trip_changes` and `news` at start (localised names), so users can tune them in system settings; without them Android puts the notifications in the default channel from `com.google.firebase.messaging.default_notification_channel_id`.
2. Tap → open the route at that stop: handle `FirebaseMessaging.onMessageOpenedApp` and `getInitialMessage()` (app started from the notification) with `data.route_id`, `data.stop_id`, `data.stop_sequence` and `data.trip_instance_id`.
3. In the foreground FCM shows nothing: handle `onMessage` (in-app banner or `flutter_local_notifications` with the same tag).
4. Keep `device.push_token` and `device.language` current (language changes in the app, a new FID after reinstall or `register()`), and register again after the engine cleared an invalid target (the token is `null` in the device row).
5. Ignore unknown `kind` values and `v` other than `1` (later additions).
6. iOS later: APNs key in Firebase, `apns` block is already sent.
7. Follows (server#73, rider-app#53): create follows with `rpc/follow_stop` (see the server README), list them from `subscription` (with `subscription_route`), and show `follow_notice` rows (read `kind`, `reason`, `stop_name`, `route_ids`; set `read_at`, or delete them). Handle `data.type = follow_notice` pushes: open the notice.
8. Retention (server#99, rider-app#69): a `data.type = retention_warning` push needs no handling beyond opening the app (starting the app touches `device.last_seen_at`, which keeps everything); ignoring the type is fine.
9. News (server#136): create the Android channel `news` ("News" / 「お知らせ」); on a `data.type = post` push, open the news list (all operators) scrolled to `data.post_id`. App versions without this show the notification in the background (Android: default channel) and ignore the tap's data.

## Live API

Live positions and ETAs for the rider app and the public web pages, served by the engine from memory (engine.md, "Live API"): no Supabase Realtime connection and no database read per viewer, and not Traccar (no trips, no visibility rules, and its share links expose position history). Code in `src/live/` and `src/http/live.ts`.

### Endpoints

| Endpoint | Who | Returns |
|---|---|---|
| `GET /v1/live/routes/:routeId` | Members | The route with today's trips (operator time zone) and active ones: status and times of each; stops with state and ETA for trips around now (`LIVE_ROUTE_WINDOW_MINUTES`); the bus position where allowed. `?part=live`: only the trips around now; `?part=day`: every trip without stops (see [Route view parts](#route-view-parts)) |
| `GET /v1/live/routes/:routeId/stream` | Members | The same as Server-Sent Events while the route or map screen is open (`?part=live` too) |
| `GET /v1/live/trips/:tripInstanceId` | Members | One of today's, an active or a future trip, e.g. a live trip without a route (a tour) for its audiences; older trips answer `404` (no history) |
| `GET /v1/live/trips/:tripInstanceId/stream` | Members | The same as Server-Sent Events |
| `GET /v1/live/trips/:tripInstanceId/shape` | Members | The line of an Office trip's pattern, `{tripInstanceId, patternId, coordinates: [[lon, lat], …]}`, for viewers who see the pattern's route on a map (as the database's shape rule); cached 10 min with an ETag. `404` for imported trips, live trips without a pattern and patterns without a shape or skipped by the engine; `503` before the engine's first load (server#263) |
| `GET /v1/live/stops/:stopId` | Members | Today's arrivals at a stop (home cards): the latest served visits and what comes next, at most 50 |
| `GET /v1/live/catalog-versions?operators=<id>,<id>` | Members | The catalog versions of up to 100 Office operators the viewer may see, see [Catalog versions](#catalog-versions) |
| `GET /v1/live/centrifugo/token?routes=<id>,<id>` | Members | Tokens for up to 50 routes' channels on Centrifugo (`404` when it is off), see [Route channels](#route-channels-on-centrifugo) |
| `GET /v1/live/stream?topics=<topic>,<topic>` | Members | One Server-Sent Events stream per app: routes, trips, operators' catalog versions, change counters for an operator's staff, an open shift's state and the viewer's own access (`me`), see [Topic stream](#topic-stream) |
| `GET /v1/public/routes/c/:code` | Anyone | A `public` route by its short code (`buspilot.org/r/<code>`), see [Short codes](#short-codes-public-addresses) |
| `GET /v1/public/stops/c/:code` | Anyone | A stop of `public` routes by its short code (`buspilot.org/s/<code>`); only arrivals of public routes |
| `GET /v1/public/routes/:operatorSlug/:routeSlug` | Anyone | **Deprecated** (server#70): a `public` route by slugs; an earlier slug answers `301` to the current path. No client may need it |
| `GET /v1/public/stops/:operatorSlug/:stopSlug` | Anyone | **Deprecated** (server#70): a stop of `public` routes by slugs; an earlier slug answers `301`. No client may need it |
| `GET /v1/public/shapes/routes/:route` | Anyone | The shapes of a `public` imported route, from the timetable file (server#174), see [Refs and shapes](#refs-and-shapes-of-imported-routes) |
| `POST /v1/public/scans` | Anyone | Counts a scan of a printed sheet: body `{"src": "<sheet id>"}`; always `204` (also before the live data has loaded), see [Printed sheets](#printed-sheets-scan-counts) |

**Members** send the Supabase access token of the signed-in session (anonymous rider device or staff) as `Authorization: Bearer <access_token>`. The engine verifies it with the project's signing keys (JWKS, cached; ES256/RS256/EdDSA, not the legacy HS256 secret) and needs `role = authenticated`. Refresh the session as `supabase_flutter` does and send the current token; an expired one answers `401`. Never put the token in the URL.

**Who sees what** is decided exactly as the database's row-level security decides it (`private.route_access`, `private.trip_instance_access`, `private.stop_access`, `public.stop_location`; a parity test checks this against Postgres):

- A route a user may not see, an unknown ID and a malformed ID all answer `404` (never `403`), so a private route's existence is not revealed. Public endpoints only know `public`, active routes.
- **Arrival-time-only** viewers (`access: "eta"`) get stop states and ETAs, never the bus position, and stop locations only for the first two stops they follow per operator (the mini map), like `stop_location`. Trip and stop views carry those locations; **route views do not** (server#311): they never read the viewer's follows, so everyone with the same audiences gets the same route view. The `me` topic of the [topic stream](#topic-stream) sends the followed stops' locations (`followedStops`).
- **Map** viewers (`access: "map"`: public routes, `invited_map` with `can_see_map`, a live trip's audience with map, staff) get the bus position only while the trip is active, the bus is on route and its position is fresh (less than 2 minutes old), and stop locations.
- Before departure, inside the trip window, a planned trip says that the bus is at its first stop (`atStartStop`), to every viewer of the trip, without coordinates ([Privacy windows](#privacy-windows)).
- Live trips are visible to their audiences (`trip_instance_audience`) and, if they have a route, to the route's audiences; after `visible_until` to nobody.
- Membership, audience, staff, schedule and trip changes apply within about two seconds: the database notifies the engine on channel `buspilot_live` with the table name, and the engine reloads only that part (at most every 2 s). A trip instance change (a start, an end, a claim, a vehicle change, a live trip's planned stops) names the instance (`trip_instance:<id>`, migration `20270120100000_live_trip_instance_ids.sql`, server#241): the engine reloads only those instances with their stop events and planned stops, and tells streams of their routes and trips. An insert or delete that touches more than 100 instances in one statement (the scheduler creating a day's trips, the retention purge) and a truncate send the table name instead; updates are sent per row without a limit. More than 200 instances waiting for one reload, a table name and a LISTEN (re)connect reload all trips. A change of an Office operator's catalog version (`catalog_version`, server#253) reloads only the versions part. As a safety net, access and subscriptions are reloaded every `LIVE_RELOAD_SECONDS` (subscriptions, which decide which followed stops get a mini-map location, only then, as they change often), schedule, trips and catalog versions every `LIVE_SLOW_RELOAD_SECONDS` (each time while LISTEN is not set up). Members get 503 when access or subscriptions could not be loaded for `LIVE_MAX_AGE_SECONDS`, or schedule or trips for `LIVE_MAX_AGE_SECONDS` plus `LIVE_SLOW_RELOAD_SECONDS` (catalog versions only affect their own endpoint and operator topics). Planned trips have no blank stop events (server#246); a missing one reads as upcoming (server#239). The engine writes ETAs as upserts, so a planned trip's ETAs create its rows. Stop events of completed and cancelled trips are deleted 30 days after the trip ended (daily pg_cron job `buspilot-purge-finished-stop-events`); the trip track keeps the stop times. Stop events are loaded only for trips the live views can show: active ones and those of the operator's today or later; finished trips of earlier days stay in the trips part for the access rules, without their events (server#241). The trips part is selected as a union of one index scan per reason (around today, active, planned from yesterday on, ended within a day, followed), not one condition that scans all of `trip_instance` (migration `20270129210000_trip_instance_ended_at_index.sql`). An open stream whose viewer loses access ends with `not_found`; on a [topic stream](#topic-stream) only that topic ends (`gone`).
- If the engine cannot reload access data for `LIVE_MAX_AGE_SECONDS` (database unreachable), member endpoints answer `503` and open streams end with `unavailable`; public endpoints keep working. The live API loads on its own after start: until then (or if its snapshot fails, e.g. before the migration is applied) it answers `503` while positions, trips and alerts work as usual.
- A live trip reached only through its own audiences, on a pattern of a route the viewer cannot see, comes with `"stop": null` for every stop (as RLS hides that pattern's stops), and the stop endpoint does not list it.
- A stop the viewer may not see as a row under RLS (e.g. a live trip's own audience on a pattern of a route they are not a member of) comes as `"stop": null`: its times and state, but no name, ID or location.
- Never history: only the current state, today's stop times, and the latest position.

### Response (format `v: 1`)

```jsonc
{
  "v": 1,
  "generatedAt": "2026-11-27T22:34:10.000Z",
  "operator": { "id": "…", "slug": "demo-kobe", "name": { "ja": "北野デモ国際学校", "en": "…" } },
  "route": { "id": "…", "slug": "morning-a", "name": { "ja": "朝便A", "en": "Morning route A" }, "shortName": "A", "color": "1E6FD9", "textColor": "FFFFFF" },
  "access": "eta",                        // "eta" or "map": what this viewer may see on the route
  "trips": [{
    "id": "…", "kind": "scheduled",       // or "live"
    "status": "active",                   // planned | active | completed | cancelled
    "serviceDate": "2026-11-28", "routeId": "…", "access": "eta",
    "headsign": { "ja": "学校", "en": "School" },   // live trips: their title
    "scheduledStart": "2026-11-27T22:30:00.000Z", "scheduledEnd": "2026-11-27T22:55:00.000Z",
    "startedAt": "2026-11-27T22:31:05.000Z", "endedAt": null,
    "tracked": true,      // the engine follows this trip; false: planned times and stored states only (live trips for now)
    "stale": false,       // active, but no position for more than 2 min: ETAs uncertain ("position unknown since lastSeenAt")
    "lastSeenAt": "2026-11-27T22:34:05.000Z",
    "offRoute": false,    // active and off route: ETAs held, no position
    "delayS": 120,        // ETA − scheduled arrival at the next stop
    "vehicle": null,      // map level only: { "lon", "lat", "heading", "speedKmh", "accuracyM", "recordedAt" }
    "atStartStop": null,  // planned trips: { "sequence": 1, "since": "…" } while the bus waits at the first stop (no coordinates)
    "stops": [{
      "sequence": 2,
      "stop": { "id": "…", "slug": "kitano-zaka", "name": { "ja": "北野坂", "en": "Kitano-zaka" }, "location": null },  // [lon, lat] where allowed
      "state": "upcoming",                // upcoming | approaching | arrived | departed | passed
      "scheduledArrival": "2026-11-27T22:35:00.000Z", "scheduledDeparture": "2026-11-27T22:35:30.000Z",
      "eta": "2026-11-27T22:37:00.000Z",  // only while the bus has not reached the stop and the trip is active
      "arrivedAt": null, "departedAt": null, "passedAt": null
    }]
  }]
}
```

`/v1/live/trips/:id` returns `{ v, generatedAt, operator, route, trip }` (`route` is `null` when the viewer may not see the route, e.g. a tour's audience). Stop endpoints return `{ v, generatedAt, operator, stop, routes, arrivals }`; each arrival has the trip ID, kind, trip status, route ID, headsign, `sequence` (a loop visits a stop twice), state, scheduled and expected times, `tracked`, `stale`, `offRoute`, `delayS` and `atStartStop` (the bus waits at this first stop of a planned trip). Translatable texts are objects keyed by language, as in the database. Ignore fields you do not know; a breaking change raises `v`.

<a id="change-log"></a>**Change log** (server#283, migration `20270201100000_engine_change_log.sql`). With `REPLICATION_DATABASE_URL` set, the engine follows the publication `buspilot_engine` by logical replication (pgoutput) on a connection of its own, as the role `buspilot_engine_replication`, which has no table grants. The publication holds only the tables and columns the engine needs (column lists; no names, push tokens, email addresses or check answers, not who ended a trip). `device` and `follow_notice` are published with their id only (migration `20270202100000_engine_change_log_alerts.sql`, server#243): which device changed and that a notice was written; an update is sent even when only other columns changed, so the push token stays out of the stream. The slot is temporary: a stopped engine makes Postgres keep no backlog, and every (re)connect starts with one read of the access, trips and follows parts, then applies the stream (changes that arrive during the read are applied after it). While the change log is live, the live API's access and trips are applied row by row, a changed follow reads that device's follows again, and the notifications and safety-net reloads of these parts are skipped; the directory is updated per change, not built again (only its access groups, or the changed trip instances). An audience trip's planned stops or audiences read the whole follows part again (debounced), as does a 15-minute timer (an audience trip's `visible_until` passes without a row changing); instances that leave the trips part by time alone are dropped every 5 minutes, and the part is read again when the date changes. The engine updates a heartbeat row every 30 s; without one for 90 s (or after a stream error) the change log counts as down: the replicated parts are reloaded at once and follow notifications and reloads again until it is live. When the heartbeat returns after a stall, the change log reads the parts again before it counts as live. A reload of a replicated part that overlapped a change-log apply keeps the change log's rows (they may be newer than the read). Stop events are kept, as in the read, only for active trips and those of the operator's today or later. The vehicle-tracking cache follows it too (`core/replica.ts`): `trip_instance` and `stop_event` rows are applied to the cached rows and merged per instance as a reload would (the last image per instance in a batch, so a status changed and restored within one batch acts on nothing); a new instance, one whose trip or route changed, or a live trip whose planned stops changed is read by id. Cancellations send their alerts on the change, a vehicle change takes effect at once. While the change log is live, the 5-minute cache reload, the reload on `buspilot_trip_ended` and the reload after trip instance creation are skipped; refused starts and releases are still tried again every `CACHE_RELOAD_SECONDS`, and the cache is read whole every `CACHE_FALLBACK_RELOAD_SECONDS`, when the date changes, after a timetable change, and on every reconnect. A live trip with planned stops of an operator without shapes reloads the cache (its plane is placed around the planned stops as loaded). Logs hold table names and counts, never row contents. `SIGUSR1` compares the replicated parts with a fresh read and logs the counts (`change log consistency`). Setup: [deploy/README.md](../deploy/README.md#change-log).

**Startup: each part loaded once** (server#324). The listeners that reload on (re)connect (trip ends, `buspilot_live`) connect before anything is loaded, so their first connect reloads nothing: the loads that follow read every change before it. With the change log, its first sync loads the alert follows, then the trip cache and the live API's access, trips and follows; the live API then reads only the schedule and the catalog versions. If the change log does not start, or its first sync fails or takes more than 2 minutes, the follows, the trip cache and every live part are loaded directly, as without it. Before, each listener's first connect and the change log's sync loaded the same parts again: at S3 size (server#210) the trip cache was loaded three times, and the engine needed more than 900 MB of heap to start (2.7 GB peak RSS); now it starts with 800 MB, close to its heap at rest, and a 1.5 GB peak RSS.

**Imported timetables** (open GTFS-JP feeds, server#46): the `operator` of an imported operator carries `attribution` (from its timetable file, which the gtfs service writes): `publisherName`, `publisherUrl`, `feedName`, `feedPageUrl`, `licenceId`, `licenceUrl`, `asOf` (when the publisher last updated the timetable), `timetableStartsOn`, `timetableEndsOn`, and `provider` (`name`, `url`, `licenceId`: the GTFS data repository, whose metadata is CC BY 4.0). Apps and pages must show it with the routes and stops, e.g. 「時刻表: 明石市（CC BY 4.0）、2026年10月4日時点。GTFSデータリポジトリより」. Show `asOf` as a date in the operator's time zone (`Asia/Tokyo` for imports), not by cutting the UTC string. Office operators have no `attribution`. Changes reach the engine at its regular reload (`LIVE_RELOAD_SECONDS`, 60 s by default), as a new version of the operator's timetable ([Imported timetables and database egress](#imported-timetables-and-database-egress)).

### Polling, caching and streams

- **Members' polling** (home cards, route screen without map): `Cache-Control: private, max-age=5`, `Vary: Authorization`, an `ETag` that ignores `generatedAt` (send `If-None-Match`: `304` while nothing changed). Every 10–30 s while visible is plenty.
- **Public pages** poll every ~10 s while visible (pause in background tabs). Responses are `Cache-Control: public, max-age=5, s-maxage=5` for Cloudflare, so thousands of visitors cost a few engine computations per minute; `404` is cached for 30 s. CORS is open (`*`, no cookies). Public pages need no Supabase call for live data; timetable, stops and shapes come from Supabase (anon key, RLS) and can be cached longer.
- **Streams** (`…/stream`, members, while the map or route screen is open; close them when it is not): `text/event-stream`, first `retry: 5000`, then an `event: route` (or `trip`) with the same JSON as polling, again whenever it changes (at most once a second, only real changes), and `: ping` every 20 s. Route streams send the whole view only first and when the route part changes (operator, route, access). Otherwise they send only the trips whose JSON changed, with `"partial": true`, and the ids of trips that left the view in `"removed"` (server#224): a busy route's view is hundreds of KB, so resending it to every stream on every bus position filled the engine's memory. Clients merge the trips by `id` into what they have, and may drop the trips listed in `removed` (the rider app keeps them until its next refresh). The trip stream always sends the whole trip. Streams of the same route or trip whose viewers see the same view share one build and its hashes (server#250, `src/live/shared-views.ts`): riders without memberships share one view key, members of the same audiences share one, staff, drivers and bus screens have their own. Route views never depend on follows (server#311); for trip views an audience follow or a followed stop's location gives the viewer a key of their own. A shared view is dropped with the change that wakes its streams and used for at most a second. A stream ends with `event: end` and `data: {"reason": …}`:
  - `token_expired`: at the access token's expiry; reconnect with the refreshed token;
  - `not_found`: access lost or the route is gone; stop streaming;
  - `trip_ended` (trip streams): the trip is over and no longer today's; stop streaming;
  - `unavailable`: the engine cannot read the database for too long; reconnect later (with backoff);
  - `shutdown`: the engine restarts; reconnect after the `retry` delay.

  At most 10 streams per user, 200 per client IP (behind a configured proxy) and 2000 in all (`429` with `Retry-After`, the heartbeat interval). These are backstops against a client stuck in a reconnect loop, set well above normal use (server#294): every refusal is logged, and so are the users who opened a stream while they had 4 or more open (`LIVE_STREAMS_WARN_PER_USER`) and a total above 80 %, as one warning `live stream limits` a minute at most with counts only (no user ids or IPs); `/healthz` shows `live.streamsOpened` (slots taken, including requests that then answered `404` or `503`) and `live.streamsRefused` (per user, per IP, in all) since the start; a [topic stream](#topic-stream) counts as one, whatever its topics. A stream the client closed is often noticed only when the next write fails (behind a proxy, at the next `: ping`): a user at their limit first gets their open streams pinged, and the new stream waits up to 1.5 s for one that turns out closed to free its slot (server#292), so a reload or a switch between pages does not answer `429`. Requests in that time share the one probe (one ping per stream); at most `LIVE_STREAMS_PER_USER` (10) wait, more get `429` at once. A client that does not read for 30 s is disconnected. EventSource in browsers cannot send headers: web clients use `fetch` streaming (or poll). The rider app (`http` package or `dio` with a streamed response) sends the header.
- `503` with `Retry-After` while the engine starts (or `SUPABASE_URL` is not set, for member endpoints).

Example (rider app, Dart, simplified):

```dart
final token = Supabase.instance.client.auth.currentSession!.accessToken;
final res = await http.get(
  Uri.parse('$engineUrl/v1/live/routes/$routeId'),
  headers: {'Authorization': 'Bearer $token'},
);
if (res.statusCode == 404) { /* not (or no longer) visible */ }
final route = jsonDecode(res.body) as Map<String, dynamic>;
```

Public page (Nuxt, server or browser):

```ts
const route = await $fetch(`${engineUrl}/v1/public/routes/c/${code}`);
```

### Catalog versions

An app loads an operator's catalog (routes, stops, timetable, posts) from Supabase once and keeps it. To learn when to load it again without reloading it on a timer, it asks the engine for the operator's **catalog versions** (server#253, migration `20270121100000_catalog_versions.sql`): three counters per Office operator that the database raises by trigger whenever what riders see of that part changes.

| Counter | Raised by changes of |
|---|---|
| `places` | the operator's rider-facing columns (name, slug, time zone, languages, branding, default visibility, source), its links (`operator_link`), routes (also visibility, active, sort order) and stops (also locations) |
| `timetable` | `trip_pattern`, `pattern_stop`, `trip` (not its default vehicle), `service_calendar`, `calendar_exception`, `shape`; `national_holiday` for every operator with a calendar that skips national holidays |
| `posts` | published posts: publishing, editing, unpublishing or deleting one (not drafts, not the push flag); a post's publish or expiry time passing (timed posts, below) |

Not counted: imported operators (their catalog is in the timetable files), staff-only data (slug histories, staff settings of the operator), an update that changes no counted column, and a statement that changes no row.

**Timed posts** (server#256, migration `20270123100000_catalog_timed_posts.sql`): a post published for a later time, or one whose `expires_at` passes, changes what riders see without a write. A database job (`buspilot-catalog-timed-posts`, every minute) raises `posts` of the operator once for all its posts whose `published_at` or `expires_at` passed since the last run and logs them as changed ([Delta reads](#delta-reads)), so apps learn about them within about a minute, as about an edit, without timers of their own. A post that a write already counted at or after its time (published "now", or edited after its time) is not counted again. Times that passed while the job did not run are caught up at its next run, at most 7 days back (the change log's retention). Apps may still compare `expires_at` to hide a post that expires while they are offline or between two checks.

**Access is not counted here.** Which routes, stops and posts a member gets also depends on `membership`, `audience` and `audience_route`. Those are per device, not per operator catalog: the `me` topic of the [topic stream](#topic-stream) reports them. A client that only polls this endpoint must keep a slow reload of what depends on access (e.g. `rpc/my_routes`, posts) besides the versions.

The counters move on every counted change of the operator, also on one the viewer cannot see (an invite-only route, a post for another audience). A viewer learns only that and when something changed, never what.

```jsonc
// GET /v1/live/catalog-versions?operators=<id>,<id>
{
  "v": 1,
  "generatedAt": "2026-12-10T01:00:00.000Z",
  "operators": {
    "<operator id>": { "timetable": 12, "places": 3, "posts": 40 }   // keys: lower-case ids; all 0 before the first counted change
  }
}
```

- **Who:** an operator is listed only if the viewer may see it (`private.can_see_operator`: staff, an operator with an active public route, or an active membership). An unknown operator, an imported one and one the viewer may not see are all simply left out, so the answer does not tell them apart. `400` for a missing list, more than 100 ids or something that is not an id. The one exception to "as RLS": a support agent with open support access may read the operator in the database but gets no versions here (the engine does not load support access): the safe direction.
- **Caching:** like members' polling: `Cache-Control: private, max-age=5`, `Vary: Authorization`, an `ETag` that ignores `generatedAt`; send `If-None-Match` and get `304` while nothing changed.
- **How apps use it:** keep the versions the catalog was loaded at, per operator. When the app comes to the foreground (and every few minutes while it is open), ask for the versions of its operators with `If-None-Match`. On `304` nothing changed. On `200`, fetch from Supabase only what changed in the part whose counter moved ([Delta reads](#delta-reads)); when the delta answers `reset`, reload the part (`posts` → the posts, `timetable` → patterns, trips and calendars, `places` → operator, routes and stops; `rpc/my_routes` returns routes with their patterns and stops, so reload it when either `places` or `timetable` moved); then store the new versions. An operator that disappears from the answer is no longer visible (or was deleted): drop it. The counters only ever grow, but compare them for inequality, not order. While the app has the [topic stream](#topic-stream) open, the versions come as `operator` events on it, and this endpoint is the check when the app returns to the foreground (or the stream is unavailable).
- **Freshness:** a change reaches the engine within about two seconds (notification `catalog_version`); a lost notification at most `LIVE_SLOW_RELOAD_SECONDS` later. The versions are loaded in a query of their own and never make the rest of the live API unavailable: if they cannot be loaded (or are older than `LIVE_MAX_AGE_SECONDS` plus `LIVE_SLOW_RELOAD_SECONDS`), only this endpoint answers `503` with `Retry-After`.

### Delta reads

A moved counter says that a part changed, not what. To fetch only the rows that changed, the app asks Supabase, not the engine (server#253, migration `20270122100000_catalog_changes.sql`): the same triggers that raise the counters log each changed row with the counter after its statement (`catalog_change`, kept 7 days).

```jsonc
// supabase.rpc('catalog_changes', { p_operator, p_part: 'timetable', p_since: 40 })
{
  "version": 42, "reset": false,
  "holidays": false,                                    // national holidays changed: fetch them and service_days again
  "changed": { "trip": ["<id>"], "pattern_stop": ["<pattern id>"] },
  "deleted": { "trip": ["<id>"] }
}
// or, when the log cannot tell:
{ "version": 42, "reset": true }
```

- **Rows:** each id appears once, in its latest state since `p_since` (a row inserted and then deleted is only in `deleted`). Tables per part: `places`: `operator`, `operator_link`, `route`, `stop`; `timetable`: `trip_pattern`, `pattern_stop`, `trip`, `service_calendar`, `calendar_exception`, `shape` (and the `holidays` flag, not a table key: national holidays changed; it counts as one row towards the cap); `posts`: `post` (published ones; a post made a draft is listed as changed). `pattern_stop` lists pattern ids: fetch all stops of that pattern and replace them.
- **`reset`:** `p_since` null, negative or ahead of the counter; a version after `p_since` that is not in the log (older than 7 days, from before the migration, a counter raised by hand after a bulk migration, or from before an imported operator was claimed for Office: claiming raises every part once without a log row, as the operator's imported writes were not logged); more than 2,000 rows (or 20,000 log entries) since then. The app reloads the part and stores `version`. Call it with `p_since` null to read the current version without a delta, e.g. right before a full load. `0` is a normal version ("never changed"): an operator created in Office has its whole history in the log.
- **Who:** signed-in users (anon may not call it). It answers for an Office operator the caller may see (`private.can_see_operator`, as the counters); `null` for a hidden, an unknown or an imported operator alike. An unknown part is an error (`22023`).
- **Visibility:** the ids are not filtered by what the caller may read: an app must also learn about rows it can no longer see (a route made invite-only, a post made a draft). They are random ids, never content. Fetch the changed ids through the usual reads (RLS); **an id that does not come back is gone for this viewer: drop it**, as for `deleted`. A post published for a later time is listed when it is saved (and not returned until then) and again when its time comes; an expired one is listed when `expires_at` passes and is then not returned: drop it ([Timed posts](#catalog-versions), within about a minute). So an app does not need to ask again for posts that did not come back.

**How an app uses it:**

1. Hold, per operator and part, the version its copy of that part matches. For a full load, read the version first (`p_since` null, or the counters from the topic stream), then load: a change in between comes again in the next delta, which is harmless.
2. When a counter moves (an `operator` event on the [topic stream](#topic-stream)) or the app comes back to the foreground and [`catalog-versions`](#catalog-versions) shows a moved counter, call `catalog_changes(operator, part, held version)` for that part.
3. On `reset`, reload the part as before. Otherwise fetch the changed ids by table (`trip?id=in.(…)`, `pattern_stop?pattern_id=in.(…)`, and so on; in chunks of about 100 ids to keep URLs short, or reload the part when there are many), merge them, drop the deleted ones and those not returned, and store `version`.
4. Access changes (`me`) are separate: they change which rows the viewer may read, not the rows. Reload what depends on access as described there.

Cost (measured locally, server#253): a delta with one changed row is about 130 bytes; each further id about 40 bytes (2,000 ids: 80 KB, the cap), compared with reloading the part (the whole timetable of an operator, tens to hundreds of KB). The call reads at most 20,000 index entries, a few milliseconds. The log costs about 130 bytes per changed row (with its index) for 7 days; logging adds about 5 ms to a statement that changes 4,000 rows (about 4 % of it), and about 6 % to a whole-table update of 50,000 trips (1.75 s to 1.85 s).

### Route view parts

A route view (server#298) lists every trip of the day with its status and times, and the stops only for the trips around now. That first view is the largest part of what route screens receive, so it comes in two parts as well (server#311, a step towards route channels, server#306):

- `?part=live` (`GET /v1/live/routes/:id`, its stream, and the [topic stream](#topic-stream) for all its `route:` topics): `"part": "live"`, the route and only the trips around now (`LIVE_ROUTE_WINDOW_MINUTES`), each with its stops. Streams send it as without the part: first the whole live part, then changed trips with `"partial": true`; a trip that leaves the window is in `removed`.
- `?part=day` (`GET /v1/live/routes/:id` only): `"part": "day"`, the route and every trip of the day by start, each with only `id`, `kind`, `status`, `serviceDate`, `routeId`, `access`, `headsign`, `scheduledStart`, `scheduledEnd`, `startedAt`, `endedAt` and `tracked`. No stops, position, ETAs or delay: they are in the live part for the trips around now. It changes only when a trip's status does, so it is kept 30 s (`Cache-Control: private, max-age=30`) and answers `304` to its `ETag`.
- No `part` (or `part=all`): the whole view, as before. The public endpoints (`/v1/public/…`) have no parts.
- Anything else (an unknown part, `part` twice, `day` on a stream) answers `400`.

As for stops in the whole view, whether a trip is around now is checked when the route's view is built again (a change of the route or its trips, or the periodic reload), so a planned trip may join the live part a few minutes late on a quiet route. An app joins the two by trip `id`: the day list for "today's trips" and the next bus, the live part for what is running now. Reload the day list when a trip enters or leaves the live part, or when its `status` there differs from the day list.

### Route channels on Centrifugo

With `CENTRIFUGO_*` set (server#312, decisions in server#306), the live part of route views also goes out on [Centrifugo](https://centrifugal.dev) channels, so many riders on one route cost the engine one view and one publication. The route streams and the topic stream stay as they are: they are the fallback for older apps and while Centrifugo cannot be reached.

- **Channels:** one per route and route view key, `route:<route id>_<hash>` (an imported route's ref is hashed too). Route views depend on the viewer's audiences only (server#311), so riders with the same audiences share a channel. Staff, bus screens and drivers get a channel of their own. The hash is salted per engine process, so channel names change with every engine restart (a deploy): no client keeps a channel the new engine does not know. At its first answer from Centrifugo, the engine publishes `{"v": 1, "resubscribe": true}` (no data) once on every `route:` channel of the earlier process that still has subscribers; clients then ask for new tokens.
- **Tokens:** `GET /v1/live/centrifugo/token?routes=<id or ref>,…` (1 to 50, `400` otherwise) answers `{url, connection, expiresAt, routes: {<as asked>: {channel, token}}}`: the WebSocket URL, a connection token and one subscription token per route the viewer may see now (others are left out, like unknown ones). Tokens are HS256 JWTs (`sub` = the user, `channel`, `exp`) valid for `CENTRIFUGO_TOKEN_TTL_SECONDS`. Clients ask again before `expiresAt` (the Dart and JavaScript clients' `getToken`), and when the server unsubscribes them: their access or audiences changed, so their channel may have too.
- **Publications:** the live part (`routeView(…, 'live')`, as `?part=live` answers it), at most once a second, only for channels that have token holders, only when the route or everything changed and the view did too (without `generatedAt`), or when an unchanged view was last published 5 minutes ago (so Centrifugo's cached copy never runs out on a quiet route). Each is sent with `delta: true`: Centrifugo sends subscribers fossil deltas and keeps the last publication. Clients subscribe with recovery, so they get that last publication first; the day list comes from `?part=day`.
- **Revocation:** the engine remembers who got a token for which channel until it expires. When a channel's route changes, after every reload, and at least every 30 seconds, it checks each holder again with the same access index as everywhere else: the route must still be visible to them and their key must still lead to this channel. Anyone who lost access is unsubscribed through the server API first, in a batch of its own; publications go out only after that, and not on a channel whose unsubscribe failed (tried again a second later). So access ends within a few seconds of the change, as on the streams. A token stays valid until it expires, though: a client that subscribes again with it on purpose gets the channel's last publication and later ones, a little late, until it is unsubscribed again (before every publication on the channel and at every 30-second check); the token's expiry ends it.
- **Restarts:** Centrifugo keeps channels in memory. The engine checks its node id every 5 seconds; when it changes, or Centrifugo answers again after it could not be reached, every channel is published again at once. A failed publication or unsubscribe is sent again on the next round.
- **Fails closed:** while access data is not fresh (`LIVE_MAX_AGE_SECONDS`), no tokens are issued and nothing is published.
- **Centrifugo's settings** ([deploy/centrifugo/config.json](../deploy/centrifugo/config.json), server#313; [deploy/README.md](../deploy/README.md#centrifugo-service)): the `route` namespace with `history_size: 1`, `history_ttl` longer than 5 minutes (`900s`), `force_recovery: true`, `force_recovery_mode: "cache"` and `allowed_delta_types: ["fossil"]`; `client.token.hmac_secret_key` = `CENTRIFUGO_TOKEN_SECRET`; `http_api.key` = `CENTRIFUGO_API_KEY`. Centrifugo never calls the engine.
- `/healthz` shows `live.centrifugo`: channels, token holders, whether Centrifugo is reachable, and counters (publications, bytes, unsubscribes, revocations, republications, channels of an earlier engine told to resubscribe, errors). A lasting refusal is logged at most once a minute.

### Topic stream

One Server-Sent Events connection per app (server#253, part of server#251) instead of one stream per route: the app subscribes to the routes and trips it shows, its operators and its own device. Live state comes as data (the same events as the route and trip streams), catalog changes as small notices after which the app reloads just that part.

`GET /v1/live/stream?topics=me,operator:<id>,staff:<id>,shift:<id>,route:<id>,trip:<id>` (members, `Authorization: Bearer …` as above):

| Topic | Events | Visible when |
|---|---|---|
| `route:<route id or ref>` | `route`: the same JSON as `/v1/live/routes/:id/stream` (first the whole view, then changed trips with `"partial": true` and `removed`) | `private.route_access` ≥ 1, as the route stream |
| `trip:<trip instance id>` | `trip`: the same JSON as `/v1/live/trips/:id/stream` (always the whole trip) | as the trip stream |
| `operator:<operator id>` | `operator`: `{"topic", "v": 1, "versions": {"timetable", "places", "posts"}}`, the [catalog versions](#catalog-versions), when a counter moves | an Office operator the viewer may see (`private.can_see_operator`) |
| `me` | `me`: `{"topic": "me", "v": 1, "access": "<hash>", "trips": "<hash>", "follows": "<hash>", "followedStops": [{"id", "ref"?, "location": [lon, lat]}], "changed": ["access" \| "trips" \| "follows"]}` when the viewer's own access, audience trips or follows, or a followed stop's location change | always (only the viewer's own data) |
| `staff:<operator id>` | `staff`: `{"topic", "v": 1, "trips": n, "positions": n, "shifts": n}`, counters of changes to the operator's trip instances, its vehicles' positions and its open shifts, sent when one moves (server#286) | the operator's owners and editors (`staff_role`); an Office operator |
| `shift:<shift id>` | `shift`: `{"topic", "v": 1, "state": "<hash>"}`, a short hash of the open shift's bus, phone, crew and planned end, sent when it changes (server#286) | its crew (who are staff), its bus's screen, the operator's owners and editors, while the shift is open |

Every event's JSON has `topic`, the topic's canonical name: as sent, with uuids in lower case.

- **The list:** comma-separated, no spaces, URL-encoded as one query parameter (`encodeURIComponent` of the whole list; a ref, already encoded once, gets its `%` encoded again). At most 100 topics, of which at most 20 route and trip topics together (each is a whole view to build on every reload; operators and `me` are tiny). Duplicates count once, but a route named by its uuid and by its ref is two topics with the same events: name each route once. A missing or empty list, an empty entry, too many topics, an unknown kind (`vehicle:…`) or a malformed id answer `400`: a client bug. The list is fixed for the connection: **to change it, open a new stream with the new list, then close the old one** (both count against the limit for that moment). A connection carries few topics and opening one is cheap, so the engine has no subscribe and unsubscribe messages.
- **On connect:** `retry: 5000`, then a first message for every visible topic (route, trip, operator once versions are loaded, `me`), so the app needs no extra `GET`. A topic the viewer may not see, or an unknown one, gets `event: gone` with `{"topic", "reason": "not_found"}` in the first messages: an unknown and a hidden route, trip or operator answer alike (and an imported operator, which has no versions, like an unknown one). If no topic is visible at all, the answer is `404`, not a stream, as for the single streams.
- **Access is checked on every reload, per topic.** A topic the viewer loses gets one `event: gone` (`not_found`, or `trip_ended` for a trip that is over and no longer today's) and is dropped; the connection stays for the other topics. Topics that become visible again need a new stream. When the last topic is gone the stream ends with `event: end` (`not_found`); `me` is never gone. `end` reasons are those of the single streams (`token_expired`, `unavailable`, `shutdown`).
- **`operator`:** sent when the counters change (within about two seconds of a counted change, see [Catalog versions](#catalog-versions)). While the versions are not loaded or too old (a database without the migration, a failing load), nothing is sent for operator topics and they stay subscribed; the rest of the stream works. Counters are a timing signal only, as on the endpoint.
- **`me`:** three short hashes (16 characters) of what decides the viewer's own data, compared, never decoded. `access`: the viewer's staff roles, driver vehicles, active memberships and the level of each route of their audiences (so a route made inactive or map-level counts). `trips`: the trips of their audiences (`trip_instance_audience`, e.g. a new tour for their group, with or without map). `follows`: the follows the engine holds, which are only the follows of audiences and those of devices with followed stops that give stop locations (`LiveSnapshot.subscriptions`). Other follows are not in the engine, and their changes are never reported here: the app makes its own follows, and the ones it does not make (a stop or route deleted by staff, removing a follow by cascade) come from catalog changes, so reload the follows when `places` or `timetable` moves. `changed` (not in the first message) names what moved. Membership, audience, trip audience and staff changes are notified (about two seconds); follows are not notified and reach the engine with the safety net (`LIVE_RELOAD_SECONDS`). Operator-wide changes that every viewer sees alike (a route made public, a new stop) are catalog changes: they move the operator's `places` counter, not `me`. `followedStops` (server#311) lists the stops whose location the viewer sees because they follow them (`private.follows_stop`: the first two logged followed stops per operator, while the follow applies), with that location, sorted by id; an empty list when none. Route views no longer carry these locations, so an app that shows followed stops on a route map takes them from here. A `me` event is also sent when only this list changes (a followed stop moved), with `changed` empty: an empty `changed` means only `followedStops` moved. Like the hashes, the list is computed on reloads of a part, not on a trip instance's change, so a stop whose location only a live trip showed may stay in it until the next reload (at most `LIVE_RELOAD_SECONDS`). The viewer's id is part of the hashed input, so two viewers with the same access get different hashes; the hashes are stable across engine restarts, so an app may keep them and compare after reconnecting. `me` is computed only on reloads of a part (not on a trip instance's change), and only for viewers with an open stream.
- **`staff`** (server#286): for Office. Three counters, never data. `positions` moves when one of the operator's vehicles sends a position the engine processes on a trip (with the progress and ETAs it gives) or leaves its trip, or waits at or leaves a first stop; `trips` when a trip instance, its stop events or planned stops change otherwise (a start, an end, a cancellation, an edit, a change the change log or a notification brings), and on any reload of the live directory (every operator's); `shifts` when its open shifts change (one starts or ends, moves to another bus or phone, its crew or planned end changes; planned shifts that are not open yet do not count). Until server#284, the engine's own progress writes also come back through the change log and move `trips` while buses run. The counters go up while the engine runs and start at 0 again after a restart, so **re-read everything when the stream (re)connects**, then re-read only the part whose counter moved, from the database under its own access rules. Positions move about every 10 s per running bus, and trips often: debounce. Not an owner or editor (drivers and bus screens included), or an imported or unknown operator: `gone` (`not_found`), like an unknown operator.
- **`shift`** (server#286): for Crew. A short hash of the shift's bus, tracking phone, crew and planned end (salted per engine process, so it changes after a restart too): when it changes, read the shift again. While the engine does not hold the shift open (it reads a new shift within seconds of the notification, and after a restart), or it is not the viewer's, nothing is sent for the topic, so unknown and forbidden look alike; once sent, `gone` (`not_found`) when the shift is no longer open, or the viewer left its crew or lost their staff role: read the shift to see which.
- **Limits and lifetime:** one slot of the stream limits (10 per user, 200 per IP, 2000 in all), whatever the number of topics; the slot is taken before any view is built, so a client at its limit gets `429` without costing the builds (after up to 1.5 s, while its own streams are pinged, see above); `: ping` every 20 s; at most one batch of messages a second (changes of several topics in that second go out together); the same `end` reasons and slow-client rule as the single streams.

**How an app uses it:**

1. When the app comes to the foreground, open one stream with its operators, the routes and trips on screen (or followed), and `me`. The first `operator` events carry the current counters, so a returning app needs no separate `GET /v1/live/catalog-versions`.
2. On `route` and `trip`, merge as with the single streams. On `operator`, fetch the changes of the part whose counter differs from what the app holds ([Delta reads](#delta-reads)), or reload that part on `reset`. On `me`, keep `followedStops` for the maps of routes; with `access` changed, reload what depends on access (`rpc/my_routes`, posts, the operators the app shows); with `trips` changed, reload the list of tours (live trips) for the device's groups; with `follows` changed, reload the device's follows. Store the hashes and counters.
3. On `gone`, drop that topic from what the app shows live (reload the catalog if it was an operator or route: access was lost or it was deleted).
4. When the screen's routes or trips change, open a new stream with the new list, then close the old one.
5. On `end` or a broken connection, reconnect with backoff (`token_expired`: at once with a refreshed token; `unavailable` and errors: 5 s, doubling to a few minutes; `not_found`: only with a new list). A `429` means the user's other streams are all still open: close one first, or wait for `Retry-After`.
6. Close the stream when the app goes to the background (FCM stays for alerts); the timers remain only as rare safety nets.

Cost (estimate, not measured): an idle stream sends `: ping` every 20 s, 8 bytes, about 1.4 KB an hour of payload (on the order of 15–20 KB an hour on the wire with chunk, TLS and TCP overhead), the same as one route stream today, but once per app instead of once per open route. An `operator` event is about 140 bytes, `me` about 140, `gone` about 100; route and trip events are those of the single streams plus about 55 bytes for `topic`. Nothing is read from the database for a stream: everything comes from the engine's memory.

### Short codes (public addresses)

The only public address of a public route or stop is its short code (server#70, migration `20261210100000_public_codes.sql`): `buspilot.org/r/<code>` and `buspilot.org/s/<code>`, with no operator name in the path. A code is 7 characters of lowercase Crockford base32 without `i l o u` (`0-9 a-h j k m n p-t v-z`, e.g. `k7qp2xz`), random, unique across all operators and never reused. Each public route and each stop a public route serves has one; it stays through renames, slug changes and timetable changes, and while a route is private for a while. Staff read the codes (`public_code`); nobody chooses or changes one, editors can only revoke one and get a new one (the database README has the details).

`GET /v1/public/routes/c/<code>` and `GET /v1/public/stops/c/<code>` answer the same `RouteView` / `StopView` JSON as the readable paths, with the same caching (`200`: `public, max-age=5, s-maxage=5` and an `ETag`; `404`: `public, max-age=30, s-maxage=30`). The code is matched in lower case. There are no redirects: a code never moves. `404` when the code is malformed, unknown or revoked, is the other kind's (a route code under `/stops/c/`), or its route is not public, inactive or deleted (a stop: no active public route serves it). The `404` body names the operator (below) when the code was issued (also a revoked one or one of a deleted route or stop) and the operator still has an active public route; a code that was never issued answers plain `{"error": "not found"}`.

The rider app resolves a code with the Supabase RPC `resolve_public_code(code)` (anon key; the database README).

### Refs and shapes of imported routes

**Refs.** Where a path takes a route or stop id (`/v1/live/routes/:routeId`, its stream, `/v1/live/stops/:stopId`, `/v1/public/shapes/routes/:route`), an imported route or stop may be named by its ref instead (server#174): `<feed key>:<GTFS id>`, as `ref` in the views, the area files and `subscription.stop_ref`. Send it as one path segment, encoded once more (`encodeURIComponent(ref)`, so its `%` become `%25`). Only the canonical ref names a row; anything else answers `404` like an unknown id. A stream resolves the ref once, when it opens. Trips are still by trip instance id.

**Shapes.** The area files have no shapes, so the rider app draws joined and followed imported routes from `GET /v1/public/shapes/routes/:route` (id or ref):

```json
{ "routeId": "…", "ref": "<feed key>:R1", "shapes": [{ "ref": "<feed key>:SH1", "directions": [0], "coordinates": [[135.2, 34.7], [135.21, 34.71]] }] }
```

One entry per shape the route's patterns use, with the `direction_id`s of those patterns (empty when the feed gives none) and `[lon, lat]` points (6 decimals). `200`: `public, max-age=60, s-maxage=60` and an `ETag`: shapes change only with a new build (daily), and a route hidden since is no longer served within a minute. The engine keeps the decoded shapes of the last 200 routes asked for. `404` (`public, max-age=30`) for an unknown, hidden or Office route: Office routes' shapes are not in the timetable file.

### Stable links (slug history, deprecated)

The readable `/v1/public/routes/:operatorSlug/:routeSlug` and `/v1/public/stops/:operatorSlug/:stopSlug` are deprecated: no public link points to them and no client may need them; slugs are internal, staff-facing names (Office). They stay for now. An operator slug `c` would be shadowed by the code paths. Printed QR codes must keep working when staff change a slug, so the engine also loads the slug history (`route_slug_history`, `stop_slug_history`, `operator_slug_history`). A request with an earlier operator, route or stop slug answers `301 Moved Permanently` with `Location: /v1/public/routes/<current operator slug>/<current route slug>` (or `/stops/…`) and `Cache-Control: public, max-age=30, s-maxage=30`. `fetch` follows it; the body then has the current slugs in `operator.slug` and `route.slug` (or `stop.slug`), and the web page redirects its own URL (`buspilot.org/r/…`) the same way. The redirect is only sent while the route (or one of the stop's routes) is public: otherwise an earlier slug answers `404` like any unknown one, so an old link does not reveal the current slug of a route made private (a redirect cached at the edge just before the change lives at most 30 s). A deleted route or stop takes its history with it (`404`); a deleted operator's slug stays reserved and answers `404`.

**Not shown any more.** A `404` names the operator when it still has an active public route (anyone may see it then, as `private.can_see_operator` decides): `{"error": "not found", "operator": {"id", "slug", "name"}}`, for an issued short code of that operator (above), and on the deprecated paths for any route or stop slug of that operator (current or earlier operator slug), unknown ones included, so the answer does not tell whether the route or stop exists. The page then says calmly that this service is not shown here any more and links the operator (contact details from Supabase, `operator` and `operator_link`, anon key). An operator without a public route (a school) is never named: plain `{"error": "not found"}`.

### Printed sheets (scan counts)

A sheet printed in Office (`print_sheet`) links to `buspilot.org/r/<code>?src=<sheet id>` (or `/s/<code>…`; `print_sheet.code` is the code it was printed with). The public page posts the scan once per page load (not when polling):

```ts
navigator.sendBeacon(`${engineUrl}/v1/public/scans`, JSON.stringify({ src }));
// or: fetch(`${engineUrl}/v1/public/scans`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ src }) })
```

The answer is always `204` with `Cache-Control: no-store` (unknown sheets, malformed bodies, bodies over 1 KiB, scans over the limit and scans before the live data has loaded are ignored silently), so it reveals nothing. The engine counts per sheet and local day (the operator's time zone) in memory and adds the counts to `print_sheet_scan` once a minute and at shutdown (kept and retried if the database is unreachable). Limits: 60 scans at once and one every 2 s per sheet, and, when `LIVE_CLIENT_IP_HEADER` is set, 10 at once and one every 10 s per client IP. Sheet IDs are printed in public, so counts are only trustworthy with `LIVE_CLIENT_IP_HEADER` set (behind Cloudflare); without it one client can add up to the per-sheet limit, or use it up so real scans go uncounted. If a write commits but its answer is lost, those scans are counted again (acceptable for aggregates). Nothing per visitor is stored; the per-IP limiter keeps a token count per IP in memory only until it is full again (minutes).

## Demo drive (simulated buses)

`tools/demo-drive.ts` drives the buses of the demo operators made by [`supabase/scripts/demo-operators.sql`](../supabase/scripts/demo-operators.sql) (やまぶき自動車学校 and ホテルあさぎ神戸, #81), so a demo shows moving buses, ETAs and alerts without a real bus. It reads today's and tomorrow's scheduled trip instances (not cancelled ones) with their shapes and stop times from the database, and every 5 seconds sends each bus's position to the engine like the crew app does (`POST /v1/positions`, the bus's fixed device ID). The engine does the rest, exactly as for a real bus.

```bash
DATABASE_URL=… ENGINE_URL=http://127.0.0.1:8080 node tools/demo-drive.ts
```

- **Read only** in the database; its only writes go through the engine. A read-only role is enough.
- **Only demo buses:** operators with `plan = 'demo'` and the slugs in `DEMO_OPERATORS` (default `yamabuki-driving-school,hotel-asagi-kobe`), buses that need no sign-in and have a fixed device ID (the script gives each one a random ID).
- **Real clock.** Each trip runs 0–3 minutes late (fixed per trip), standing a minute at each station as the timetable says. A trip already more than about 1 km under way when the drive starts is not started by the engine (it starts a trip only near its beginning); the next departure is. Between trips a bus waits at its next first stop and reports once a minute.
- **Only for demo data:** `DEMO_OPERATORS` could also name the seed's `demo-kobe` (its Bus 1 needs no sign-in); leave it at the default unless that is what you want. The tool sends with whatever device ID a demo bus has in Office.
- Office changes count: a cancelled trip is not driven; trip rows and pattern stops are read again every 30 minutes (`DEMO_RELOAD_SECONDS`, default 1800), each shape only once and again when it changed (server#247). `DEMO_INTERVAL_SECONDS` sets the sending interval (default 5). Stop it with Ctrl-C.

### Crew-app demo

`tools/crew-demo.ts` (server#226) shows the other side: a bus driven with the crew app. ホテルあさぎ神戸 has a third bus, シャトル3, that needs sign-in (so demo-drive leaves it alone) and has no trips of its own. The tool gives it one trip of the Sannomiya shuttle a few minutes ahead and moves an Android emulator's GPS along it; the crew app on the emulator, in a shift on シャトル3, shows the road screen and sends the positions, and riders follow the bus in the rider app.

```bash
DATABASE_URL=… node tools/crew-demo.ts                       # trip in about 3 minutes, then drive the emulator
DATABASE_URL=… node tools/crew-demo.ts --in 10 --serial emulator-5558
DATABASE_URL=… node tools/crew-demo.ts --dry-run             # only print the trip
```

1. Run it; it prints when the trip leaves.
2. In the crew app (signed in with an owner or editor account of ホテルあさぎ神戸, or a driver of シャトル3; see the header of `supabase/scripts/demo-operators.sql`), start a shift on シャトル3. The emulator stands at the hotel stop until the start, then drives the loop (about 10 minutes) on the real clock.

- **Writes** one trip and its instance for today (fixed IDs by start time, on a calendar that runs on no day, so the scheduler never adds more), and deletes earlier crew-demo trips that never started (deleted, not cancelled: a cancellation would push an alert to riders following the route). It refuses on a database without the demo data. Needs a login that may write those tables.
- **Lead time:** the default start is at least 3 minutes ahead (`--in` changes it), time to sign in and start the shift. The engine hears of the new trip at once (change log, else LISTEN); if both are down, its 5-minute reload (`CACHE_RELOAD_SECONDS`) catches up, so allow more.
- `adb` from `PATH` or `ADB`; `--serial` when more than one emulator runs (it stops at once if adb can't reach one). Each fix carries the speed: at speed 0 the crew app's tracker takes the bus for standing and pauses (server#231). It also pauses after standing 5 minutes, so keep `--in` short enough for the bus not to wait at the hotel that long. `--no-gps` only writes the trip.

## Load test

[`loadtest/`](loadtest/README.md) (server#210): seeds synthetic operators, buses and riders into a separate local stack and drives them against the engine and PostgREST, with latency per endpoint, the engine's memory against its limit and the database connections. Local only: it refuses any other host unless one is named on the command line.

## Area files

The rider app searches and plans trips on the phone over the timetable of a whole area (a prefecture) that it downloads (server#95, rider-app#68). The gtfs service builds these files with each timetable build (server#173) and the engine serves them: the catalogue `GET /v1/public/areas` (5 minutes, ETag) and one file per area `GET /v1/public/areas/<id>/<version>.json` (gzip, immutable; the current version answers, and a replaced one for 11 minutes). Anyone may fetch them; nothing in a request depends on the rider. Format, rules, attribution and measured sizes: [docs/area-files.md](../docs/area-files.md). Code: `src/timetables/areas.ts`, `src/http/areas.ts`; the build in `../gtfs/src/areas/`.

- **Contents:** imported open data only (operators with `source = 'import'` whose feed has an attribution and a prefecture), their active public routes with trips, and the stops, patterns, calendars and trips of those routes. Office operators' public routes are not included yet (they wait for a "listed in search" decision).
- **Loading:** with the [timetable file](#timetable-file): the manifest names the build's area files; every `TIMETABLES_SYNC_SECONDS` the engine downloads those it doesn't have yet (size and sha256 checked), keeps them in `TIMETABLES_DATA_DIR/areas/` and switches to the new catalogue. Only the catalogue is held in memory; files are read from disk per request. A replaced file answers for 11 minutes, then it is deleted. On start the last catalogue of the data folder is served at once; without one the endpoints answer `503` until the first sync. Without `TIMETABLES_SOURCE` the engine has no area files and the routes don't exist (`404`): set it wherever riders use search. A request never reads the database.
- **Egress:** none from the database; the area files are downloaded from the bucket once per new version (about 400 KB per area).
- **Edge caching:** Cloudflare caches JSON only with a cache rule; a rule "eligible for cache, respect origin headers" on `/v1/public/areas*` lets the edge answer most downloads (optional).

## Timetable file

Imported timetables come from the gtfs service as one read-only SQLite file (server#172/#173; format in `gtfs/README.md`, "Timetable files"):

- Every `TIMETABLES_SYNC_SECONDS` the engine reads `timetables/manifest.json`. When it names another build, the engine downloads it, checks its size and sha256 against the manifest, its schema version (`PRAGMA user_version`, now 4) and `quick_check`, keeps it in `TIMETABLES_DATA_DIR` and opens it read-only; the old file is closed and removed. A build that fails a check is not used; the current one stays and the failure is logged.
- On start the engine opens the last good file of `TIMETABLES_DATA_DIR` at once and syncs in the background, so a restart doesn't wait for the bucket. Without a file it runs on and logs it.
- **Timetable alerts** (above) read the followed stops' timetables from it.
- **Live API:** imported operators come from the file, not from Postgres (`src/timetables/directory.ts`). Their operators and routes are read once per file and added to the live directory; stops, patterns, pattern stops, trips, short codes (also revoked ones and tombstones) and earlier slugs are looked up per request, one indexed query each, by Postgres id, slug or code. Postgres decides which operators exist: only those it has as imported now (their ids are read with every reload), so an operator deleted or claimed since the file was built is gone at the next reload; a claimed one (now `source = 'office'`) is answered from Postgres only. Without a file, imported operators don't exist for the live API (`404`) and imported stops have no access. Feeds that are excluded, gone or without a feed key are not in the file, so their operators answer `404` too.
- **Postgres changes reach the live API with the next build.** What can change in Postgres without a new feed version (operator and route slugs, names, visibility, active flags, short codes and their revocation, slug history) is written into the file at each build. The gtfs service builds at the end of each run, which is daily, so such a change can take up to a day (or run `apply`). Meanwhile a revoked code still resolves, and after an operator's slug change the old slug still answers as current and the new one only after the build. While a feed's file fails to build, no new build is made, so these changes wait for every operator until it is fixed. After a new version of a feed is applied, Postgres and the file differ until the next build is synced (within `TIMETABLES_SYNC_SECONDS`): new stops answer `404` meanwhile, removed ones are still shown. The file has no archived patterns: imports delete patterns, they don't archive them.
- **Area files** for the rider app's search are named in the same manifest and synced with it ([Area files](#area-files)), also while the build itself is kept (for example one of another schema).

### Deploying a new file schema

The engine reads one schema version (`PRAGMA user_version`) and the gtfs service writes one. When a change raises it (now 4, server#173), deploy the **gtfs service first** and let it build once (its daily run, or `node src/main.ts apply …`), then the engine. Meanwhile the older engine keeps its file of the old schema and logs "timetable build of another schema"; a replaced build is deleted from the bucket after 3 days, so deploy the engine within that time. An engine deployed before a build of its schema exists, or rolled back after one, has no file: imported operators answer `404` and get no timetable alerts until a build of its schema exists. Roll back in reverse order (engine, then gtfs service, which then builds the old schema again).

## Imported timetables and database egress

Imported timetables (operators with `operator.source = 'import'`, written by the gtfs service, server#46) are large: the 55 Hyogo and Toyama feeds alone were about 24 MB per full load, and timer reloads would read them about 17 GB a day. So the engine reads none of them from Postgres (server#173):

- The live API and timetable alerts take imported operators from the [timetable file](#timetable-file), downloaded from the bucket once per build.
- The vehicle-tracking cache (`CACHE_RELOAD_SECONDS`) and the live API's schedule load Office operators only (`operator.source = 'office'`), on every reload and change notification. Imported operators have no vehicles or trip instances (server#167).
- A change notification sent by an import's writes reloads only the Office operators.

## Tests

```bash
npm run check     # eslint, tsc, unit and replay tests (no database needed)
npm run test:db   # integration test against the local Supabase database
```

- `test/unit/`: projection, matcher, stop state machine (with the examples from the design), ETA and service times, HTTP API (healthz, 404).
- `test/unit/positions.test.ts`: the OsmAnd endpoint: the SDK's form, other senders, no usable fix; the rate limiter; accept, deduplicate, late positions, query string, unknown devices (same answer, nothing stored or logged), too old, 400, 429 per device and per IP, 503 and resend, the former Traccar route gone (`404`).
- `test/replay/osmand.test.ts`: whole trips through `POST /v1/positions`: the same stop events as before, `recent_position` only on and after the trip and in order, a queue sent late after going offline, a resent position (also after a restart, from `recent_position`), a shift phone (positions before the shift dropped, kept ones carry the shift).
- `test/db/pg.test.ts` also checks `recent_position` and the `trip_track` row the database archived when the seed's loop completed; pgTAP `17_positions_test.sql`: the tables, the archive trigger (line, M values, simplification, stop times, shift, cancelled trips, trips that never ran), RLS and retention.
- `test/unit/live-scans.test.ts`: sheet scan counting per sheet and local day, unknown sheets, limits, retry after a failed save; `test/db/public-links.test.ts`: generated slugs and the slug history in the live snapshot, scan counts adding up in `print_sheet_scan`; pgTAP `23_public_links_test.sql`: slugs, history, `resolve_public_link`, `join_public_route`, printed sheets and RLS; `test/db/public-links.test.ts` and pgTAP `24_public_codes_test.sql`: short codes created when a route or stop becomes public, kept through renames and private spells, `resolve_public_code`, revoking, sheets with codes, tombstones.
- `test/unit/`: also the alert due logic (every rule above), push texts, the FCM sender (OAuth JWT, error mapping) and dispatcher retries; `test/unit/follows.test.ts`: follows per trip (each scope, each schedule, a loop with one target per pass, a skipped stop, a new timetable with other sequences, the re-check before sending).
- `test/unit/news.test.ts`, `test/db/news.test.ts`, pgTAP `38_news_push_test.sql`: news pushes (server#136): the message (language, shortening, TTL), sent once across runs, two engines and a restart, retries, invalid targets, expiry, shutdown; in the database: recipients as the app lists the post (checked against RLS as each device), taken once, not again after edits, old and scheduled posts, the queue, RLS and retention.
- `test/unit/timetable-file.test.ts`: the timetable file sync (switch, a build failing size, sha256, schema or key checks, restart from the last good file) and the alert timetables of followed stops.
- `test/unit/live-imported.test.ts`: imported operators in the live directory and access rules from the timetable file (operators and routes, stops, trips and patterns, links and earlier slugs, short codes with revoked ones and tombstones, visibility, a claimed operator, no file); `test/db/live-office-only.test.ts`: the live snapshot has Office operators only, a claimed operator's rows, tombstones of a deleted operator.
- `test/unit/timetable.test.ts`, `test/replay/timetable-alerts.test.ts`, `test/db/timetable-alerts.test.ts`, pgTAP `32_timetable_alerts_test.sql`: timetable alerts (server#94): service days (weekdays, added and removed dates, holidays), triggers (minutes, stops, the first stop, stops sharing a minute), schedule, scope, routes and mute, loops, a trip after midnight, sent once across evaluations, reloads, a restart and two engines, a timetable change before the send, a trip with a trip instance left to live alerts, the followed stop's trips and calendars from a timetable file written by the gtfs service's writer, and the delivery keys in the database (live alerts not repeating a timetable alert and the other way round, a deleted trip).
- `test/replay/alerts.test.ts`: alerts on replayed trips: minutes and stops before, mute, passed without stopping, a GPS gap (stop passed meanwhile; three stops passed in one update), missed approaching → "at your stop", stale positions, off route held and released, the German School loop, a stop served twice (alerted at each pass), follows by scope (stop, routes, trip) and schedule (service days, weekdays, once), follow notices pushed once, restart and retried positions, a failed claim, the next day, delayed, cancelled, send retries, invalid tokens.
- `test/replay/` (scenarios): synthetic tracks with a fake clock and an in-memory store: the German School loop (passing near stop N+2 before N+1, also standing with GPS pulled onto the later pass), a stop served twice on a loop (with and without `dist_along_shape`), a skipped stop, excursions outside any trip, a bus parked at the first stop, GPS jumps, detours off the route, a tracker reporting every minute, two trips of the same pattern back to back, two vehicles on a trip any vehicle may run, cancellation and vehicle reassignment in the database, an engine restart mid-trip, a failed database write, and ETAs.
- `test/unit/live-*.test.ts`: access token verification (JWKS, rotation, outage, rejected algorithms and claims), the access rules case by case, and the serialisation (scheduled times, delay, positions only from the linked trip, followed-stop locations, the stop window).
- `test/replay/live-api.test.ts`: the live API over HTTP on replayed trips: arrival-time and map members, stale and off route, the trip end, public routes and stops, by short code (200 like by slug; 404 for private, inactive, revoked, deleted, other-kind and unknown codes, naming the operator only for issued codes), earlier slugs (301, and 404 once the route is no longer public), scans of printed sheets, 401/404, a revoked membership, a failed reload, failing closed after `LIVE_MAX_AGE_SECONDS`, per-table reloads, starting while the live snapshot fails, a loop's stop visited twice, a live trip with planned stops; Server-Sent Events (updates, heartbeat, per-user, per-IP and total limits, access lost, shutdown, token expiry, early abort); the `vehicle_state` throttle. `test/unit/live-streams.test.ts`: clients that stop reading are dropped.
- `test/replay/privacy-windows.test.ts`: privacy windows phase by phase, with `vehicle_state` and live API responses (eta and map members): before the window, inside it before the start (near the first stop and not), on the trip, after the end, after the window; off-duty throttle; a tick clearing coordinates (also after a restart, and for a phone that stopped sending mid-trip); "at the first stop" ending when the bus leaves or goes stale; the radius; a trip any vehicle may run; a live trip with start and destination times (nothing after `visible_until`), one ended at its destination, one on a pattern. `test/db/privacy-windows.test.ts`: the same writes through PgStore (the first stop resolved, refused links written off duty, the tick's clear); pgTAP `13_privacy_windows_test.sql`: the database refuses coordinates outside a trip.
- `test/replay/first-stop-alerts.test.ts`: a scheduled trip's first stop before departure (server#133): a bus waiting early (told at the lead time), no bus at the lead time (the plan, then nothing more when it comes), a bus that comes after the lead time, "N stops before" and longer leads, mute, after the departure, a restart, a cancelled trip. A live trip with planned stops that is still planned.
- `test/db/live-parity.test.ts`: for the seed and a fixture operator (all visibilities, live trips with audiences and planned stops or on a pattern, members, staff, drivers, a revoked membership, followed and released stops), every viewer's route, trip and stop level and stop location equals what RLS returns for the same user, and trip views name a pattern's stops exactly when RLS shows that pattern's stops.
- `test/unit/itinerary.test.ts`, `test/unit/assigner.test.ts`: live trips along planned stops (a tour that starts and ends at the hotel, a later stop's circle entered first, a red light next to it, a revisit before its planned time, a long planned stay with GPS jitter, driving past a stop, skips, progress, ETAs), trip windows and precedence.
- `test/replay/live-trips.test.ts`: live trips through the engine and the dispatcher: on a pattern (auto start, stop events created, ETAs from the actual start, stop followers alerted with the trip title), precedence against a scheduled trip on the same vehicle (a timed live trip and a scheduled trip due at once, an untimed live trip yielding: the scheduled trip runs first, waiting through the window of a trip the bus never drives, not held back by a trip any vehicle may run; takeover of an early-started untimed live trip (06:00 saved, 06:30 depot fix, 07:30 school run: released, `vehicle_state` unlinked, restarted after the run, the real run alerted once more (server#9), also across an engine restart; position only; a trip that reached a stop or a timed one is not taken over); a running trip not pre-empted, no scheduled start during a live trip, other vehicles), a timed trip's window, planned-stop follows (approaching, stops before, delayed, exactly once across a restart), planned stops edited while running, cancellation, `visible_until`, position only.
- `test/db/live-trips-part.test.ts` (server#241): the trips part as a union selects exactly what its conditions OR'd select, uses the indexes, and loads stop events only of active trips and of the operator's today or later.
- `test/replay/live-api.test.ts`, "trip instance changes by id", `test/db/live-instance-ids.test.ts`, pgTAP `55_live_trip_instance_ids_test.sql` (server#241): payloads of trip instance and planned stop changes (once per instance and transaction, none for progress or statements without rows, the table above 100 instances), single instances loaded exactly as the whole trips part has them, merged and dropped, a burst in one load, the whole part for table payloads, malformed ids, too many ids and a reconnect, a failed load retried.
- `test/replay/centrifugo.test.ts` (server#312): route channels on Centrifugo against a fake server API: the token endpoint (`404` when off, `400` cases, signed tokens for visible routes only, 10 minutes), shared channels per audiences, the live part published once with `delta` and again only on a change, revocation before any publication (a membership removed, an audience left, a route made private; unsubscribes in a batch of their own, a failed one holding back that channel's publication; unsubscribed again while the old token is valid, also at the periodic check), restarts and unreachable periods (everything published again), an earlier engine's channels told to resubscribe once, an unchanged view published again after 5 minutes, nothing while access data is stale, refused commands sent again, holders ending with their tokens; `test/unit/config.test.ts`: the `CENTRIFUGO_*` settings.
- `test/replay/live-topics.test.ts`, `test/unit/live-topics.test.ts` (server#253): the topic stream: the topic list (`400` cases, canonical names, at most 100, at most 20 route and trip topics), refs with an encoded GTFS id and a route by uuid and ref (`test/unit/live-imported-by-ref.test.ts`), the first snapshot per topic (route view equal to the single endpoint's), route and trip events while a bus drives, operator events on a versions change only, `me` on the viewer's own access and follows only, access lost mid-stream (`gone`, the stream stays; `end` when no topic is left), hidden and unknown operators alike (`gone`, `404`), operator topics while the versions are missing, one slot per stream taken before any build (`429` without building, slot freed on `404`), a topic whose build throws (skipped, the others sent), `trip_ended`, `me` not computed on trip instance reloads, different hashes for equal access, no listeners left behind, stale data (`unavailable`); `AccessIndex.viewerKeys`.
- `test/replay/live-versions.test.ts`, `test/unit/live-versions.test.ts`, `test/db/catalog-versions.test.ts`, pgTAP `56_catalog_versions_test.sql` (server#253): catalog versions: which writes raise which counter (once per operator and statement, nothing for statements without rows, `updated_at` touches, staff settings, drafts or imported operators; an editor's write; a deleted operator), no client access to the table, the `catalog_version` notification and the `versions` part (loaded on their own, no stream woken, a failing load answers `503` on that endpoint only), national holidays, the endpoint (access as `private.can_see_operator`, also in `test/db/live-parity.test.ts`; hidden and unknown operators answer alike; `304`; `400`).
- pgTAP `57_catalog_changes_test.sql` (server#253): delta reads: which rows the triggers log (once per row and statement, pattern stops by pattern, deletes marked, nothing for no-op updates, drafts or imported operators, one row per operator for national holidays), `catalog_changes()` (the latest state per row, parts kept apart, `reset` for null, negative, ahead, older than the log, a counter raised by hand, more than 2,000 rows; pruning), who may call it (staff, members, anyone signed in for an operator with a public route; strangers, revoked members, unknown and imported operators get `null` alike; anon refused), a deleted operator's log, a claimed operator.
- pgTAP `58_catalog_timed_posts_test.sql` (server#256): timed posts: the job raises `posts` once per operator and run and logs each post whose `published_at` or `expires_at` passed (published and expired in one window: one row), `catalog_changes()` lists them without `reset`; a run with nothing due writes nothing (no counter, log or state write, not even a row lock); late and skipped runs catch up, at most 7 days back; drafts, imported operators and posts a write already counted at or after their time (inserted published, a draft published for a passed time, edited after its time) are left out; the window's edges (a time equal to the last run's end is left to it, one equal to now is counted); a missing state row; the purge of the job's run log (only this job's, and the change log is purged even when that fails).
- pgTAP `59_publish_post_now_test.sql` (server#261): "publish now" with the database's time: owners' and editors' `publish_post_now()` sets `published_at` of a draft or scheduled post to `now()` and returns the post; a published post comes back unchanged; drivers, editors of another operator, unknown posts (`P0002`) and anon (`42501`) get nothing; an expiry already passed fails (`23514`); counted once, logged at its `published_at`, not counted again by the timed-post job; the engine takes it for its push like a post inserted published.
- `test/db/live-trips.test.ts`: live trips and their planned stops loaded from the database, planned-stop subscriptions with access through the trip's audiences, an alert claimed once, a live trip on the seed's pattern run end to end, and the release of an early-started live trip (refused once it reached a stop).
- `test/db/`: the seed's loop against the real database: trip instance creation, projection compared with PostGIS, a full trip with a restart, idempotent writes; follows with access as RLS decides it (scope stop and routes; the loop stop resolved to one target per pass), exactly-once claims with two engines on two connections at the same time, and a follow notice pushed once by two engines. pgTAP `25_stop_follows_test.sql`: follows by scope, schedule checks, access per chosen route, staff reading nothing, a new timetable keeping every follow, a skipped stop, routes removed (narrowed, then ended), a stop and a trip deleted, access lost, no notice for the rider's own change, notices read and marked by the rider, retention.

## Not yet

Shifts: shifts without a person for vehicles without sign-in (the engine does not create them), staff notifications when a shift-start check blocks the start, using a planned shift's trips (instead of all the vehicle's trips that day) for the automatic end.


Ending a live trip from the admin console or driver app (only cancel exists; the engine completes it at the last stop or when its window closes), alerts to staff, departure reminders, per-operator alert thresholds, the vehicle events endpoint, Realtime broadcast, the Supabase outage journal, driver overrides (`trip_start` / `trip_end`), national holidays in calendars (`skip_national_holidays`), per-operator thresholds.
