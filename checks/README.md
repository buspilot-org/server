# Outside checks

A Cloudflare Worker (server#335) that runs on two crons, with no route and no workers.dev URL: the daily checks once a day at 11:00 JST, the engine check every five minutes. It runs each check that is switched on and emails the team when one fails. It logs only which checks ran and their outcome, never addresses. The checks are in `index.js`; `worker.js` is the Worker's entry and holds the engine check's state.

| Check | Switch | Emails when |
|---|---|---|
| gtfs daily run (server#333), daily | `CHECK_GTFS_DAILY` = `on` | no run of `gtfs-daily.yml` on `main` that started in the last `GTFS_DAILY_MAX_AGE_HOURS` (24) hours succeeded, or GitHub can't be asked |
| engine (server#24), every five minutes | `CHECK_ENGINE` = `on` | `ENGINE_URL/healthz` did not answer `200` with `"status": "ok"` within 10 seconds at `ENGINE_FAILURES_BEFORE_ALERT` (2) checks in a row; one more email when it answers again. Also when it started again after being killed or crashing, or its memory stays high (server#342) |

The daily run is due at 04:00 JST, so at 11:00 today's run started about 7 hours ago (more if GitHub started it late), and after a missed day the newest one started about 31 hours ago. Counting from the start keeps this the same however long a run takes; a run still going at 11:00 (late start plus up to 4 hours) is not a success yet and gives an email. Only runs whose import job succeeded count: GitHub may list a run whose job was skipped (workflow switched off) as a success. The timetable manifest can't show a missed run: when no feed changed, the run writes no new build.

The email repeats every day until a run succeeds. Switch the check on together with the workflow (`GTFS_DAILY_RUN`), and off with it.

### Engine

Docker marks an unhealthy engine but does not restart it (`restart: unless-stopped` in deploy/compose.yaml restarts a container only when it exits), so this check is how the team hears of it. `/healthz` answers `503` with `"status": "degraded"` while the database is unreachable or the caches are not loaded; that counts as a failure, like no answer within 10 seconds, any other status, or a body without `"ok"`. The email says which (the status code, the status and whether the database or the caches were the problem), never the body's counters.

Two failures in a row (about five minutes apart) send one email, so an outage shorter than one check interval (a restart, a deploy) sends none; one of up to about ten minutes may send none either. While the engine stays down there is no further email; when it answers `"ok"` again, one more email says so and how long it was down. A failed email is tried again at the next check. The state (failing since when, emailed or not) lives in one SQLite-backed Durable Object (`CheckState`, binding `STATE`), which the Workers Free plan includes and which needs no setup; it is written only when it changes. Any cron other than the two in `wrangler.jsonc` runs nothing and logs `unknown cron`: change `DAILY_CRON` or `ENGINE_CRON` in `index.js` together with the config.

**Restarts and memory** (server#342). A healthy answer carries `process`: when the engine started, how many of its processes ended uncleanly so far (`uncleanEnds`, engine/README.md, "How the last process ended"), and whether its memory is `high`. The check keeps the last count in its state.

- **The count went up** means the engine was killed or crashed, not stopped. That is usually a kill for running out of memory: Docker restarts it within seconds, too fast for the "not answering" email.
  - One email, at most one an hour, with the number of unclean ends since the last one. Ends held back in between are sent once the hour is over, even if the engine stays up.
  - Each end counts, also several between two checks, and also one followed by a clean restart before the check looked.
  - A stop by Docker (an update, `docker compose stop` or `up --force-recreate`, a host reboot) is clean, and so is a rollback by the updater. These send nothing.
  - Ends while the engine was reported down go into the "answers again" email instead.
- **`memory: "high"`** means the engine's heap or memory stayed above 80 % of its limit for three minutes (engine/README.md, "Memory watch"). One email, then nothing until it is `ok` again.

A host that loses power also ends the engine uncleanly, and that sends an email too. On the first answer, and when the count goes down (a new volume), the check only notes the count. An engine without `process` (older than server#342), or with fields that don't fit their format, gets only the up-and-down check. A failed email is tried again at the next check.

The check sees what a rider's phone sees, through Cloudflare and the tunnel: a failure can also be the tunnel or Cloudflare, not the engine. The email names the URL; look at the host next.

## Setup

Email goes through Cloudflare Email Service (the `send_email` binding):

1. Onboard the sending domain for Email Sending in the Cloudflare account, with its SPF and DKIM records.
2. On the Workers Free plan the binding sends only to **verified** destination addresses: verify the team's address under Email Routing → Destination addresses. The paid plan lifts this.
3. Deploy and set the secrets, from this folder:

   ```bash
   npx wrangler deploy
   npx wrangler secret put ALERT_FROM     # e.g. Buspilot checks <checks@your-domain>
   npx wrangler secret put ALERT_TO       # the team's verified address
   npx wrangler secret put GITHUB_TOKEN   # optional, see below
   ```

4. To switch a check on, set its variable in `wrangler.jsonc` to `on` and deploy again. The first deploy also creates the `CheckState` object (the `migrations` entry `v1`).

**GitHub's API** allows 60 requests an hour per address without a token, and Workers share addresses with other customers, so a request can fail with 403 (the check then emails "could not ask GitHub"). A fine-grained token with no permissions beyond public read access avoids that. Such tokens expire: then the check gets 401 and emails "could not ask GitHub" every day until it is replaced.

The Worker's logs (outcomes, a failed alert) are kept in the dashboard (Workers → buspilot-checks → Logs).

## Tests

```bash
npm test   # in checks/; no network, a stand-in for GitHub and the email binding
```

`npx wrangler dev --test-scheduled` runs it locally; there the binding only simulates sending (logged, not delivered). `curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"` runs the engine check, without `cron` the daily checks.
