# Outside checks

A Cloudflare Worker (server#335) that runs once a day at 09:00 JST on a cron, with no route and no workers.dev URL. It runs each check that is switched on and emails the team when one fails. It logs only which checks ran and their outcome, never addresses.

| Check | Switch | Emails when |
|---|---|---|
| gtfs daily run (server#333) | `CHECK_GTFS_DAILY` = `on` | GitHub's newest successful run of `gtfs-daily.yml` on `main` ended more than `GTFS_DAILY_MAX_AGE_HOURS` (26) hours ago, there is none, or GitHub can't be asked |

The daily run starts at 04:00 JST and stops after at most 4 hours, so a run that succeeded today is at most about 5 hours old at 09:00; a missed day makes it about 29. The timetable manifest can't show a missed run: when no feed changed, the run writes no new build.

The email repeats every day until a run succeeds. Switch the check on together with the workflow (`GTFS_DAILY_RUN`), and off with it.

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

4. To switch a check on, set its variable in `wrangler.jsonc` to `on` and deploy again.

**GitHub's API** allows 60 requests an hour per address without a token, and Workers share addresses with other customers, so a request can fail with 403 (the check then emails "could not ask GitHub"). A fine-grained token with no permissions beyond public read access avoids that.

## Tests

```bash
npm test   # in checks/; no network, a stand-in for GitHub and the email binding
```

`npx wrangler dev --test-scheduled` runs it locally; there the binding only simulates sending (logged, not delivered).
