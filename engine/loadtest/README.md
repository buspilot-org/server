# Load test

Seeds and a load generator for server#210: how many vehicles, riders and follows the engine, PostgREST and Postgres carry, and what breaks first. Step 1 of the plan in that issue: the tools, run on the local stack.

- `seed.ts` writes synthetic operators, routes, buses, trips and riders (anonymous users with a membership and stop follows) straight into the database.
- `run.ts` drives the seeded buses (positions every 10 s) and riders (as rider app 1.0.1: a catalog load at start, one topic stream, deltas on catalog changes, a poll every 30 s; with `--channels` as 1.0.3, whose stream riders also hold route channels on Centrifugo; new installs fetching the area files) and prints latency per endpoint, the database connections and, with `--engine-container`, the engine's memory.

**Local only.** Both tools refuse any database or URL that is not on this computer, unless its host is named with `--allow-host`, so a local env file that points at a hosted project is never picked up. They read no URL from the environment, check the hosts the database client will really connect to, and follow no redirects. Never point them at the hosted demo project or at real push services.

## Setup

1. **A separate local Supabase stack.** Copy the `supabase/` folder to a folder outside the repository, so the stack you develop with and its config stay untouched, and in the copy's `config.toml`:
   - give it its own `project_id` and ports (all `port` values), so it can run next to your usual stack;
   - set `signing_keys_path = "./signing_keys.json"` and put an ES256 private key (a JWK with a `kid`) in that file, for example with Node:

     ```bash
     node -e 'const c=require("crypto");const {privateKey}=c.generateKeyPairSync("ec",{namedCurve:"P-256"});console.log(JSON.stringify([{...privateKey.export({format:"jwk"}),kid:c.randomUUID(),alg:"ES256",use:"sig",key_ops:["sign","verify"],ext:true}]))' > supabase/signing_keys.json
     ```

     The stack then signs its tokens with this key, and the generator signs the riders' tokens with it too, so no sign-in and no sign-in rate limit is involved. Keep the file out of the repository.

   Start it (`npx supabase start` in the copy; studio, realtime, storage, edge functions and the mail viewer are not needed and can be left out with `-x`). The load test data lives in that stack only; remove the stack afterwards with `npx supabase stop --no-backup`.

2. **The engine with the production memory limit** (384 MB in `deploy/compose.yaml`), arrival alerts in dry run (nothing is sent), timetables from a folder:

   ```bash
   docker build -t buspilot-engine:loadtest .
   docker run -d --name lt-engine --memory 384m --memory-swap 384m -p 127.0.0.1:18080:8080 \
     -v /path/to/timetables-folder:/data:ro \
     -e DATABASE_URL=postgres://postgres:postgres@host.docker.internal:<db port>/postgres \
     -e SUPABASE_URL=http://host.docker.internal:<api port> \
     -e SUPABASE_JWT_ISSUER=http://127.0.0.1:<api port>/auth/v1 \
     -e ALERTS_DRY_RUN=1 -e TIMETABLES_SOURCE=fs -e TIMETABLES_DIR=/data \
     buspilot-engine:loadtest
   ```

   `SUPABASE_JWT_ISSUER` is the address the generator signs tokens for (`--supabase`); the container reaches the same stack through `host.docker.internal` (on Linux add `--add-host=host.docker.internal:host-gateway`). The timetable folder holds `timetables/manifest.json` and the files the gtfs service builds (see the engine README, "Timetable file"); without one, use `TIMETABLES_SOURCE=off` (no area files, no imported timetables).

   **With route channels** (`--channels`, server#312): run Centrifugo next to it with the deploy settings, on a network the engine shares, and give the engine the four `CENTRIFUGO_*` settings (random keys, the same two for both: a token secret of at least 32 characters, `openssl rand -hex 32`, and an API key of at least 16, `openssl rand -hex 24`):

   ```bash
   docker network create lt
   docker run -d --name lt-centrifugo --network lt --memory 256m --memory-swap 256m -p 127.0.0.1:18000:8000 -p 127.0.0.1:19000:9000 \
     -e GOMEMLIMIT=200MiB -e CENTRIFUGO_HTTP_API_KEY=<api key> -e CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY=<token secret> \
     -v "$PWD/../deploy/centrifugo/config.json:/centrifugo/config.json:ro" centrifugo/centrifugo:v6.10.6 centrifugo --config /centrifugo/config.json
   ```

   and add to the engine's `docker run`: `--network lt -e CENTRIFUGO_API_URL=http://lt-centrifugo:9000 -e CENTRIFUGO_API_KEY=<api key> -e CENTRIFUGO_TOKEN_SECRET=<token secret> -e CENTRIFUGO_CLIENT_URL=ws://127.0.0.1:18000/connection/websocket`. Port 19000 is for the metrics (`curl -s http://127.0.0.1:19000/metrics`).

3. **Seed** (run from `engine/`):

   ```bash
   node loadtest/seed.ts --db postgresql://postgres:postgres@127.0.0.1:<db port>/postgres \
     --vehicles 20 --riders 2000 --follows 5
   ```

   Running it again replaces the earlier load test data; `--remove` only removes it. Restart the engine after a new seed (or wait for its 5-minute reload).

4. **Run:**

   ```bash
   node loadtest/run.ts --db postgresql://postgres:postgres@127.0.0.1:<db port>/postgres \
     --supabase http://127.0.0.1:<api port> --engine http://127.0.0.1:18080 \
     --signing-keys /path/to/supabase-copy/supabase/signing_keys.json \
     --riders 400 --stream-share 0.25 --installs-per-minute 2 \
     --duration 900 --engine-container lt-engine --out report.json
   ```

   Add `--channels --centrifugo-container lt-centrifugo` for riders with route channels and Centrifugo's memory and CPU.

   It prints a table per endpoint every `--report-every` seconds and for the whole run, and writes everything to `--out`. Ctrl-C ends it early with the same report.

   At most `--max-requests` (default 256) requests are in flight at once; the streams are not counted. Without a limit, Node's fetch opens a new connection for each waiting request, and once the server slows down the client machine runs out of ports and every request fails on the client side. A request waits for a free place before its time starts; the status line shows how many wait and the longest wait since the last report (`client queue`). The buses' positions have 32 places of their own, so a long rider queue does not hold them back. Area file downloads for new installs are not limited. A long queue means the server does not keep up with the load asked for.

   Each bus starts its next trip within 12 minutes of the start (the engine starts a trip only within its first kilometre, inside the trip's window; a bus waits at the first stop before each trip), so measure after the first 12 minutes, or look at "active trips" in the reports. The buses' trips (yesterday to tomorrow) are read again every 30 minutes, so a run may go past midnight.

## Scale steps

From the plan in server#210. "Riders" are seeded devices, "open" the riders that run (`--riders`), the share with the app in front at the morning peak.

| Step | `seed.ts` | `run.ts` |
|---|---|---|
| S1, first year | `--vehicles 20 --riders 2000 --follows 5` | `--riders 400` |
| S2 | `--vehicles 100 --riders 10000 --follows 10` | `--riders 2000` |
| S3 | `--vehicles 500 --riders 50000 --follows 10` | `--riders 10000` |

A burst (10 % of the riders opening the app within a minute): `--riders <10 %> --ramp 60`. An engine restart under load: `docker restart lt-engine` during a run (stream reconnects, buses resending).

## What is simulated

| Client | Requests | Rate |
|---|---|---|
| Bus | `POST /v1/positions` (OsmAnd form, one fix per request; `429` waits for `Retry-After`) | every `--position-every` s (10) from 5 minutes before a trip to its last stop, at the first stop until the next departure; once a minute when no trip is near (before the first and after the last of the day) |
| Rider, start | the device row (upsert), then a full catalog load: `operator?select=id,source`, `GET /v1/live/catalog-versions`, `rpc/my_routes`, audience routes, memberships, follows, follow notices, public routes, then operators, calendars and posts, the service days (holidays and `rpc/service_days` per operator of its routes, at most every 6 h), and the trip list (trip instances of today and yesterday, live trips) | once, then when the catalog is 6 h old (20 min without a stream) |
| Rider, poll | `GET /v1/live/routes/:id` with `If-None-Match` for each route that is not streamed (with a live stream, only those beyond the 20 route topics, usually none; without one, every route). At most every 60 s, from PostgREST: the live trips of its operators while the stream is down, and the trip states of routes the engine did not answer (no answer or `5xx`) | every `--refresh` s (30) |
| Rider with a stream | `GET /v1/live/stream?topics=me,route:…,operator:…` (SSE, at most 20 routes). `route`/`trip` events need no request. An `operator` event with moved versions runs `rpc/catalog_changes` per part, then reads the changed rows by id (in chunks of 100), the operator or the calendars once when they changed, the follows when routes, patterns or trips changed, and the service days after calendar or holiday changes; a full load after a reset or more than 500 changed ids; a failed change list is retried after 1 and 2 min, then a full load. A `me` event re-reads the trip list, the follows, or everything (`access`); `gone` drops the topic (and reads the trips or everything). This catalog work runs one at a time, with later changes merged. Reconnects as `topic_feed.dart`: back-off 5 s doubling to 3 min, reset by data, ±20 % jitter; `end`: `token_expired` 1 s with a new token, `shutdown` the server's `retry:`, `not_found` none, others the back-off but at least 15 s; error answers: `429` the longer of `Retry-After` and the back-off, `404` none, others `Retry-After` or the back-off (`401` with a new token); a stream that closes without `end` the server's `retry:` after data, else the back-off; 45 s without a byte is a dead link; a new stream when the topics change | `--stream-share` of the riders (the others behave as the app with its stream down) |
| Rider with route channels (`--channels`) | as rider app 1.0.3 (rider-app#169): `GET /v1/live/centrifugo/token?routes=…` for the stream's routes (at most 20), one WebSocket to Centrifugo (protobuf, as the Dart client), a subscription per route with fossil deltas and recovery (the channel's last publication first). While the channels carry the routes, the stream has no `route:` topics and the poll leaves out routes whose channel delivered. Tokens again before they expire and after Centrifugo unsubscribes a channel (at most once a minute per route); `{"resubscribe": true}` moves to the new channel; a `404` turns the channels off for an hour; without a connection after 10 s the stream takes the routes back, retried with a back-off of 5 s doubling to 3 min. The WebSocket URL from the token answer must pass the same local-only check | the riders with a stream |
| New install | `GET /v1/public/areas`, then every area file | `--installs-per-minute` |

Not simulated yet: sign-in, the version policy read, map geometry, screens (the topics are the catalog's routes), tours, follow changes, follows of imported stops (by ref), public routes, Office writers (so catalog deltas and `me` changes are rare), pushes to a fake push service (all step 2 of the plan).

The synthetic network: each route is a ring of 12 stops, 600 m around a centre in the Kobe area, 11 minutes per trip and a trip every 12 minutes from about 05:00 to midnight, one bus per route, five routes per operator (`--routes-per-operator`). Each rider is a member of one operator and follows `--follows` of its stops.

## Reading the results

- **Per endpoint:** count, requests per second, failed (no answer, `5xx`, or `4xx` other than `404`), p50/p95/p99/max in ms, and the status counts. Times are to the response headers, except area files (to the end of the body) and `engine stream connect` (to the stream's first answer); `engine stream dropped` counts streams that broke while open. A `504` from the API gateway means PostgREST did not answer within its time limit.
- **Samples:** the engine's state (`/healthz`: open streams, positions processed, `live.centrifugo`), with `--channels` the riders' connections, subscriptions and publications received, active load test trips, database connections by application, and with `--engine-container` the container's memory against the limit and its CPU.
- **Slow queries:** enable `pg_stat_statements` in the stack (`create extension if not exists pg_stat_statements with schema extensions`), reset it before a run (`select extensions.pg_stat_statements_reset()`) and read the top `total_exec_time` afterwards.

The local stack is not the hosted one: PostgREST and Postgres share one computer with the generator, with local defaults (for example PostgREST's connection pool). A limit found here is a lead to check, and numbers for plans need the stack of step 4.
