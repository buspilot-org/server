# Load test

Seeds and a load generator for server#210: how many vehicles, riders and follows the engine, PostgREST and Postgres carry, and what breaks first. Step 1 of the plan in that issue: the tools, run on the local stack.

- `seed.ts` writes synthetic operators, routes, buses, trips and riders (anonymous users with a membership and stop follows) straight into the database.
- `run.ts` drives the seeded buses (positions every 10 s) and riders (the rider app's home refresh every 30 s, live streams for a share of them, new installs fetching the area files) and prints latency per endpoint, the database connections and, with `--engine-container`, the engine's memory.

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
| Rider, home screen | 8 PostgREST requests at once (operators, `rpc/my_routes`, audience routes, calendars, memberships, follows, public routes, follow notices), then posts, then trip instances of today and yesterday and live trips, then `GET /v1/live/routes/:id` per route with `If-None-Match` | every `--refresh` s (30) |
| | holidays and `rpc/service_days` per operator | at the start, then every 6 hours |
| Rider with a stream | `GET /v1/live/routes/:id/stream` (SSE) on one of its routes (spread over the routes); after it ends 5 s, after `401` 1 s with a new token, after failures 5–60 s, after `503` at least 15 s | `--stream-share` of the riders |
| New install | `GET /v1/public/areas`, then every area file | `--installs-per-minute` |

Not simulated yet: sign-in and the device row at a first start, map geometry, follow changes, follows of imported stops (by ref), public routes, Office writers, pushes to a fake push service (all step 2 of the plan).

The synthetic network: each route is a ring of 12 stops, 600 m around a centre in the Kobe area, 11 minutes per trip and a trip every 12 minutes from about 05:00 to midnight, one bus per route, five routes per operator (`--routes-per-operator`). Each rider is a member of one operator and follows `--follows` of its stops.

## Reading the results

- **Per endpoint:** count, requests per second, failed (no answer, `5xx`, or `4xx` other than `404`), p50/p95/p99/max in ms, and the status counts. Times are to the response headers, except area files (to the end of the body) and `engine stream connect` (to the stream's first answer); `engine stream dropped` counts streams that broke while open. A `504` from the API gateway means PostgREST did not answer within its time limit.
- **Samples:** the engine's state (`/healthz`: open streams, positions processed), active load test trips, database connections by application, and with `--engine-container` the container's memory against the limit and its CPU.
- **Slow queries:** enable `pg_stat_statements` in the stack (`create extension if not exists pg_stat_statements with schema extensions`), reset it before a run (`select extensions.pg_stat_statements_reset()`) and read the top `total_exec_time` afterwards.

The local stack is not the hosted one: PostgREST and Postgres share one computer with the generator, with local defaults (for example PostgREST's connection pool). A limit found here is a lead to check, and numbers for plans need the stack of step 4.
