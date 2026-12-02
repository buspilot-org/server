# gtfs service

Imports open GTFS / GTFS-JP feeds into Buspilot (server#46). Design: internal `concept/gtfs.md` §2 and `concept/gtfs-design.md`.

It runs as its own process next to the engine, so a slow import never delays position matching, and the engine image stays small. It talks to Postgres (like the engine, with a role that bypasses RLS), to the GTFS data repository, and to one S3-compatible bucket. Riders' phones never call the repository.

## What it does (part 1)

Once a day (at `GTFS_DAILY_HOUR_JST`, default 04:00 Japan time), for the prefectures in [`sources.json`](sources.json):

1. **List** the feeds: `GET /v2/feeds` (GTFS-RT addresses, discontinued feeds) and `GET /v2/files?pref=<n>` per prefecture (current file, licence, publisher). Each feed becomes a row in `gtfs_source`, with what riders will see as attribution.
2. **Look for changes** without downloading: the current file's uid comes from `/files`; the next timetable's from a `HEAD` on the feed's fixed `rid=next` address (its redirect names the file). If no uid can be read there, the next timetable is not fetched (a warning is logged): it is picked up when it becomes the current file. Nothing is ever downloaded just to compare.
3. **Fetch** only a file uid we don't have yet, one request at a time with a pause (`GTFS_REQUEST_PAUSE_MS`, default 2 s), at most 50 MB.
4. **Guard** it before any tool reads it ([`src/zip.ts`](src/zip.ts), [`src/feed.ts`](src/feed.ts)): at most 50 MB zipped and 500 MB unzipped (sizes from the central directory, enforced while inflating), a compression-ratio limit, no encryption or ZIP64, no `..` or nested folders, each GTFS file once, UTF-8 only (a BOM is removed and noted). A file that fails is recorded as `rejected` and never stored or validated.
5. **Keep our copy** in the bucket: `gtfs-data.jp/<organization_id>/<feed_id>/<file uid>.zip`, written once.
6. **Validate** it with gtfs-jp-kit (`gtfs-jp check --profile v4 --format json`) and MobilityData's gtfs-validator (`-c jp`), each as a subprocess with a timeout (`GTFS_TOOL_TIMEOUT_S`, 300) and a memory limit (`GTFS_TOOL_MEMORY_MB`, 1536), without a shell and without network (the validator's update check is off). Output that isn't valid JSON is a **tool failure**, not a feed error. Findings are stored grouped by code and file.
7. **Record** the version in `gtfs_source_version`: file uid, `current` or `next`, our copy and its sha256, `feed_version`, the period it covers (`feed_info`, else the calendars; none if they can't be parsed, noted), the repository's publish and update times, and the validation. A file with the same content as one we have, under a new uid (e.g. the next file once it becomes current), is recorded as `duplicate` and not stored or validated again.
8. **Validate again** from our copy, on the next day's run, any version where a validator failed (timeout, crash, unreadable output): no download.

A feed that the repository no longer lists, or marks discontinued, becomes `gone`; one that comes back starts over. If a prefecture's listing comes back empty or with less than half the feeds it had, nothing is marked: that is more likely a problem of the (beta) API, and it is logged instead. Feeds on the exclude list in `sources.json` are recorded with their reason and never fetched.

**Not yet:** which findings block an import, mapping into the schedule tables, applying next timetables on their start date (part 2); the attribution view for riders (part 3). Before any of it reaches the hosted project: server#93.

### The repository's terms

[gtfs-data.jp](https://gtfs-data.jp)'s terms of use apply to every fetch: no disturbing its servers, each feed under its publisher's licence, the repository's metadata under CC BY 4.0. Hence: server side only, at most daily, one request at a time, a plain User-Agent, a download only when a file changed, our own copy, and attribution of each publisher and licence wherever imported data is shown.

## Running

```bash
npm install
npm run check                 # lint, typecheck, unit tests
node --env-file=.env src/main.ts check --pref 28                 # one check now
node --env-file=.env src/main.ts check --feed akashicity/tacobustacobusmini
node --env-file=.env src/main.ts run                             # daily, until stopped
```

Locally, `GTFS_STORAGE=fs` with `GTFS_STORAGE_DIR` keeps the copies in a folder, and `GTFS_JP_KIT=off` / `MOBILITYDATA_JAR=off` skip a validator you don't have installed. Please run real checks sparingly: the repository is a shared public service.

`npm run test:db` runs the check against a local database and a local stand-in for the repository API (nothing leaves the machine). With `GTFS_TEST_S3_*` set it writes to a real S3-compatible bucket, e.g. one made on the local Supabase stack (its S3 endpoint is `http://127.0.0.1:<api port>/storage/v1/s3`).

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | required | Postgres, role that bypasses RLS |
| `GTFS_STORAGE` | `s3` | `s3` or `fs` |
| `GTFS_S3_ENDPOINT` | required for s3 | e.g. `https://<account-id>.r2.cloudflarestorage.com` |
| `GTFS_S3_BUCKET` | required for s3 | |
| `GTFS_S3_ACCESS_KEY_ID`, `GTFS_S3_SECRET_ACCESS_KEY` | required for s3 | a token for this bucket only |
| `GTFS_S3_REGION` | `auto` | R2 uses `auto` |
| `GTFS_STORAGE_DIR` | required for fs | |
| `GTFS_JP_KIT` | `gtfs-jp` | command, or `off` |
| `MOBILITYDATA_JAR` | `/opt/gtfs-validator/gtfs-validator-cli.jar` | path, or `off` |
| `JAVA` | `java` | |
| `GTFS_TOOL_TIMEOUT_S` | `300` | per tool and file |
| `GTFS_TOOL_MEMORY_MB` | `1536` | per tool |
| `GTFS_DAILY_HOUR_JST` | `4` | |
| `GTFS_REQUEST_PAUSE_MS` | `2000` | between two requests to the repository |
| `LOG_LEVEL` | `info` | |

## The bucket (Cloudflare R2)

The service needs one private bucket and a token that can reach only that bucket. To create once, in the Cloudflare dashboard:

- **Bucket:** e.g. `buspilot-gtfs-sources`, location hint Asia-Pacific, no public access, no custom domain.
- **API token:** R2 → Manage API tokens → Create *Account API token* (or a user token) with permission **Object Read & Write**, applied to **that bucket only**, no expiry or a reviewed one. Copy the access key id and secret into `gtfs.env` on the host (`deploy/gtfs.env.example`); they never go into the repository.
- The endpoint is the account's S3 API address shown on the bucket's settings page.

Objects are written once and only read back for a re-import; nothing deletes them yet (about 7 MB for Hyogo and Toyama today, one new file per timetable change).

## Image

[`Dockerfile`](Dockerfile): Node (same release as the engine), gtfs-jp-kit installed from a pinned commit without PyPI, and MobilityData's validator jar from a pinned release checked by sha256, with a Java runtime. The service runs as `node` on a read-only file system and writes only to `/tmp`.
