# gtfs service

Imports open GTFS / GTFS-JP feeds into Buspilot (server#46). Design: internal `concept/gtfs.md` §2 and `concept/gtfs-design.md`.

It runs as its own process next to the engine, so a slow import never delays position matching, and the engine image stays small. It talks to Postgres (like the engine, with a role that bypasses RLS), to the GTFS data repository, and to one S3-compatible bucket. Riders' phones never call the repository.

## What it does

Once a day (at `GTFS_DAILY_HOUR_JST`, default 04:00 Japan time), for the prefectures in [`sources.json`](sources.json) (`"all"`, or a list of JIS codes; all of Japan since server#160):

1. **List** the feeds: `GET /v2/feeds` (GTFS-RT addresses, discontinued feeds) and `GET /v2/files?pref=<n>` per prefecture (current file, licence, publisher). Each feed becomes a row in `gtfs_source`, with what riders will see as attribution.
2. **Look for changes** without downloading: the current file's uid comes from `/files`; the next timetable's from a `HEAD` on the feed's fixed `rid=next` address (its redirect names the file). If no uid can be read there, the next timetable is not fetched (a warning is logged): it is picked up when it becomes the current file. Nothing is ever downloaded just to compare.
3. **Fetch** only a file uid we don't have yet, one request at a time with a pause (`GTFS_REQUEST_PAUSE_MS`, default 2 s), at most 50 MB. The API answers with a redirect to its file storage; it is followed only over https to the storage host listed in [`src/gtfsdatajp.ts`](src/gtfsdatajp.ts) (`fileHosts`), or on the API itself. If the repository moves its files, downloads fail with "redirect to an unexpected host" and the data we have stays, until the new host is added there.
4. **Guard** it before any tool reads it ([`src/zip.ts`](src/zip.ts), [`src/feed.ts`](src/feed.ts)): at most 50 MB zipped and 500 MB unzipped (sizes from the central directory, enforced while inflating), a compression-ratio limit, no encryption or ZIP64, no `..` or nested folders, each GTFS file once, UTF-8 only (a BOM is removed and noted). A file that fails is recorded as `rejected` and never stored or validated.
5. **Keep our copy** in the bucket: `gtfs-data.jp/<organization_id>/<feed_id>/<file uid>.zip`, written once.
6. **Validate** it with gtfs-jp-kit (`gtfs-jp check --profile v4 --format json`) and MobilityData's gtfs-validator (`-c jp`), each as a subprocess with a timeout (`GTFS_TOOL_TIMEOUT_S`, 300) and a memory limit (`GTFS_TOOL_MEMORY_MB`, 1536), without a shell, and in a container of their own without network or credentials (["The validators' container"](#the-validators-container)). Output that isn't valid JSON is a **tool failure**, not a feed error. Findings are stored grouped by code and file.
7. **Record** the version in `gtfs_source_version`: file uid, `current` or `next`, our copy and its sha256, `feed_version`, the period it covers (`feed_info`, else the calendars; none if they can't be parsed, noted), the repository's publish and update times, and the validation. A file with the same content as one we have, under a new uid (e.g. the next file once it becomes current), is recorded as `duplicate` and not stored or validated again.
8. **Validate again** from our copy, on the next day's run, any version where a validator failed (timeout, crash, unreadable output): no download.

A feed that the repository no longer lists, or marks discontinued, becomes `gone`; one that comes back starts over. If a prefecture's listing comes back empty or with less than half the feeds it had, nothing is marked (an empty listing of a prefecture that never had feeds is quiet): that is more likely a problem of the (beta) API, and it is logged instead. Feeds on the exclude list in `sources.json` are recorded with their reason and never fetched.

### Second source: ODPT (server#161)

After gtfs-data.jp, the run checks the feeds of the Public Transportation Open Data Center (ODPT) listed in `sources.json` (`odpt.feeds`, with a reason each). Only listed feeds are fetched: many ODPT datasets are copies of gtfs-data.jp feeds under another name (the feed key can't tell, since the names differ, and every route would show twice), and GTFS-RU or ODPT Basic License data needs a decision first. `odpt.left_out` records the datasets we decided against or hold back for now; it isn't read. Files come from `api-public.odpt.org`, which needs no key.

ODPT's catalogue (ckan.odpt.org) has no API, so, per feed and run:
- **dated** feeds (`<path>?date=YYYYMMDD`): one catalogue page; its GTFS resources are the files by date ("…-20261201"). The newest date up to today (Japan time) is the current file, the first later one the next. The date is the file uid.
- **fixed** files: one request for the redirect and a HEAD on the stored file; its MD5 (else ETag) is the uid.

Then a download only for a uid we don't have, and the same guards, validation and settling as above. Our copies are `odpt/<organisation>/<dataset>/<uid>.zip`. A feed taken off the list becomes `gone`. Locally, the 25 feeds took about 2½ minutes (26 files: Kan-etsu's next timetable too) and gave 25 operators. Each new file is read in a worker with its own heap limit (640 MB, `src/inspect.ts`): a file too big for it fails that feed for this run (nothing is recorded, so it is read again on the next run), and the run goes on with the other feeds. The importer and the timetable build read a received file again on the main thread, so this limit stays well below the service's own heap. Toei Bus, the largest (1.1 million stop times), reads within 192 MB (server#218). Redirects are followed only to the file storage (`fileHosts` in `src/odpt.ts`), over https.

**Licence and access** (server#217). `licence` in `sources.json` decides who gets a feed's timetable in bulk (`ODPT_LICENCES` in [`src/config.ts`](src/config.ts), recorded as `gtfs_source.access`): `CC BY 4.0` and `CC0 1.0` are **open**. `ODPT Basic License` is **restricted**: we may show the data in our app, not hand it out for reuse, so only signed-in app clients get it. The database refuses an open ODPT feed under any other licence. No feed under the Basic License is imported yet: those need an ODPT key, which the service has no support for (server#216).

ODPT's developer guideline asks apps to show that the data comes from the center, that its accuracy isn't guaranteed, a contact address, and when the data was obtained: the area files carry each operator's source and `obtainedAt` for that (rider-app#134).

Then each feed is **settled** (below): the right file becomes the feed's active version, and its timetable goes into the timetable files.

**Not yet:** the attribution view for riders (part 3). Before any of it reaches the hosted project: server#93.

## Import

Since server#175 an import writes no timetable rows to Postgres: routes, stops, shapes, patterns, trips and calendars of imported feeds are only in the [timetable files](#timetable-files), keyed by ref. Postgres keeps the operator, the feed (`gtfs_source`, its versions and their validation) and what riders make: follows and short codes by ref. Imported stops and routes have no slugs any more: public links to them go by short code or ref, and slug links from before server#175 no longer resolve. The migration that removed the rows left `private.delete_imported_timetable_rows()`: if a gtfs service from before server#175 writes rows again, calling it once removes them.

Each feed gets **one read-only operator** (`operator.source = 'import'`, public, no staff: a trigger rejects staff roles), created on its first import with the agency's name (or the feed's, if it has several agencies) and the slug `gtfs-<organization>-<feed>`.

**Feed key** ([`src/feedkey.ts`](src/feedkey.ts), server#171): each feed also gets a stable key, `gtfs_source.feed_key` = `<corporate number>-<feed name>` (the datamodels.jp convention), and the ids of its routes, stops and trips that don't depend on database rows are `<feed key>:<GTFS id>` (in the area files and live views as `ref`). The corporate number (法人番号) comes from `agency_id` when all agencies carry the same valid one (13 digits with a correct check digit, an optional `_n` suffix dropped); the feed name is the provider's feed id, lowercased. Where that gives no single number, `sources.json` maps the feed (`feed_keys`, with a reason; a city's number is its check digit, `000020` and its local government code). A feed without a key is `held` (`feed-key-missing`) until it's mapped; since server#175 that holds a new file of a feed already in use too (its last file stays in the build). The key is set once and never changes (the database refuses it): a later file that would give another key keeps the old one and logs it. Feeds imported before keys get theirs from the file in use on the next daily run.

**Mapping** ([`src/model.ts`](src/model.ts)), into the timetable file's tables; the names are those of the Postgres tables the import wrote before server#175:

| GTFS / GTFS-JP | Buspilot |
|---|---|
| `routes.txt` | `route`: `gtfs_id` = route_id, name {ja, en …} from the long (else short) name and translations, colours only as a valid pair, `route_type` (trams and ferries too) |
| `stops.txt` (location_type 0) | `stop`: `gtfs_id` = stop_id, name {ja, ja-Hrkt, en …}, position, `platform_code` |
| `shapes.txt` | `shape` (source `import`) |
| `calendar.txt` | `service_calendar`, `skip_national_holidays = false`: GTFS-JP feeds list holidays themselves |
| `calendar_dates.txt` | `calendar_exception`, consecutive dates merged into ranges; a service only in calendar_dates runs on its added dates |
| `trips.txt` + `stop_times.txt` | `trip` (`gtfs_id` = trip_id, start = first arrival, headsign) on a `trip_pattern` per distinct route, direction, shape, stops, times, `pickup_type`, `drop_off_type` and `stop_headsign`, keyed by `import_key`; stop_sequence kept as in the feed |
| `fare_attributes.txt`, `fare_rules.txt` | `feed.flat_fare` in yen, only when every ride on every imported route costs the same ([`src/fares.ts`](src/fares.ts), server#111) |
| `translations.txt` | names in every language tag Buspilot can store, from the v3/v4 layout (record_id or field_value) and the old `trans_id` layout |
| not imported | other fares, `office_jp`, `transfers`, `pattern_jp`, `frequencies`; only routes, stops, shapes and calendars that imported trips use |

**Lenient** (decided 2026-12-02): a single faulty record is repaired (a bad colour is dropped; empty times at stops that aren't timepoints are filled in from the other time or interpolated; a name over the database's size limit is cut, see below) or dropped with a finding (a trip whose times go backwards or can't be read, with an unknown route, service or stop; a stop outside Japan, e.g. with swapped coordinates, and its trips; a record whose id is over 255 characters; a trip with more than 500 stops). The **policy** ([`src/policy.ts`](src/policy.ts)) blocks a file only when the timetable as a whole is wrong or empty: a required file missing or unreadable, no calendar, no usable trip, or more than a fifth of its trips or stops dropped. Validator findings are stored but never block on their own, so a new upstream rule can't stop an import. A row of `translations.txt` that can't be read as CSV (e.g. text after a closing quote) is skipped with a `csv-row-skipped` finding naming its line, and the rest of the file is used (server#162); a file with an unterminated quote, a broken header, or a bad row whose rest leaves a quote open is still ignored as a whole. The decision is made when a file arrives (a broken next timetable shows days ahead) and again before it is applied.

**Our own files** ([`src/own-feed.ts`](src/own-feed.ts), server#113): an operator may publish its timetable from Buspilot as GTFS-JP, and an open catalogue may list that file. It is not imported: its operator is in Office already, and whether its routes are found in search is its own choice (`operator.listed_in_search`). A file is ours when one of its route ids is the row id of an Office operator's route (also after the operator stopped publishing), or when its only agency is an operator that publishes with Buspilot (corporate number, else the operator's id) and more than half of its route ids are the GTFS ids of that operator's routes. A file with GTFS ids only, offered after the operator stopped publishing here, can't be told from one made elsewhere and is imported. The other way round, a file made elsewhere for the same operator is taken for ours when it has a single agency and most of its few route ids happen to be the same (`1`, `2`): give the routes in Buspilot other GTFS ids then. Only files about to be applied are checked, not one already in use. The version is `rejected` with the blocking code `own-feed`, and an older version of the feed that is in use is `superseded`, so an operator that moves to Buspilot doesn't stay in search twice. Once it no longer publishes here, the feed's next new file is imported like any other.

**Size limits** ([`src/limits.ts`](src/limits.ts), server#134): the database refuses names over 500 characters per language (operator, route, stop, headsign), route short names over 100, pattern and calendar names over 200, platform codes over 50 and more than 10 languages per name. The import cuts such a text on a grapheme boundary (counted in code points, as the database does: never inside a surrogate pair, a kana with its combining mark or an emoji sequence) and ends it in "…"; it keeps ja, en and ja-Hrkt first when a name has more than 10 languages. Each cut is logged as a warning with the feed, file, record id, field, language and original length, stored in the version's `validation.import.cuts` (the first 100) and counted in the `text-cut` finding, so one odd value no longer rolls back the whole feed.

**Apply** ([`src/apply.ts`](src/apply.ts)): one transaction per feed creates the operator (or renames it) and marks the version active with its validation and the pinned feed key. There is no brake: a new file replaces the old one whatever it removes, since Postgres holds nothing it could lose (a feed the old brake held is applied on the next run). A follow by ref whose stop, route or trip left the feed is ended with a notice when the next build is published (server#174). Where the route or trip only got a new id with the next timetable edition, the rider moves on instead ([Route editions](#route-editions)).

**Next timetables** ([`src/versions.ts`](src/versions.ts)): Buspilot switches by the next file's own start date, not by the repository's swap (which can come later, and the old file's calendars often run on). A received file whose period has started is applied (of several, the one that starts latest); a next file that starts later is `staged` and applied by the daily run on its start date (04:00 Japan time, after the last trips of the day before); a staged file the repository no longer offers is `withdrawn`, and so is a file that starts before the timetable already in use. Feeds are settled even on a day the repository can't be reached, from our copies.

**Gone or excluded:** the feed is left out of the next timetable build, so riders no longer see it; when it is listed again, it is back in the next build. Its operator and its follows by ref stay (follows end only when their stop, route or trip leaves a feed that is still in the build).

Measured locally on the 58 current Hyogo and Toyama files (2026-12-02, before server#175): 55 imported (新温泉 rejected: its calendar files are named `.csv`; two excluded), 7,953 stops and 5,244 trips, then about 27 MB in the database, under 2 minutes with both validators; the next day's run downloads nothing.

### The sources' terms

[gtfs-data.jp](https://gtfs-data.jp)'s terms of use apply to every fetch: no disturbing its servers, each feed under its publisher's licence, the repository's metadata under CC BY 4.0. Hence: server side only, at most daily, one request at a time, a plain User-Agent, a download only when a file changed, our own copy, and attribution of each publisher and licence wherever imported data is shown. The same applies to ODPT (each dataset under its own licence; we import only CC BY 4.0 and CC0 1.0 datasets so far).

## Timetable files

Step 2 of server#159 ([`src/timetables.ts`](src/timetables.ts), server#172): after each run (and after `apply`), the imported timetables are written as **SQLite files** to the bucket, their only copy since server#175; the engine reads the merged file and serves the area files (server#173).

- **Per feed:** `timetables/feeds/<feed key>/<sha256 prefix>.sqlite`, one per active version, built once from our copy of the zip (the same model the import applied) and recorded in `gtfs_source_version.timetable_file`. Building it syncs the feed's short codes by ref (`private.sync_public_codes_of_feed`). A feed without a feed key is left out.
- **Merged:** `timetables/builds/<build>-<sha256 prefix>.sqlite`, every listed feed's file in one ([`src/merge.ts`](src/merge.ts)). What can change in Postgres without a new feed version is filled in here ([`src/extras.ts`](src/extras.ts)): the operator's slug, name and default visibility, the routes' slug, visibility, active flag and sort order and earlier route and stop slugs (only for feeds that still had rows: none since server#175), and every public code (also revoked ones and tombstones). With them the engine reads no imported rows from Postgres; a change to them reaches it with the next build (daily, or after `apply`). They are read in one repeatable-read transaction, so they are consistent with each other. The build id is a hash of what went in (schema, each feed's file, prefecture, access, attribution and addresses of live data, those Postgres values, the area format), so a run without changes builds nothing. A recorded feed file missing in the bucket is built again; if a feed's file can't be built, the current build stays.
- **Area files** ([`src/areas/`](src/areas/), server#173; format in [docs/area-files.md](../docs/area-files.md)): the rider app's search data, built from the merged file one prefecture at a time. Operator slugs and names and whether a route is shown are the Postgres values the merge filled in; a feed without rows (server#175) shows its routes while its operator is public, keyed by ref. Uploaded gzipped and content-addressed as `timetables/areas/<area id>/<version>.json.gz` with the catalogue `timetables/areas/catalogue-<sha256 prefix>.json`; an area whose data didn't change keeps its key. Restricted feeds go only into files and a catalogue of their own under `timetables/restricted-areas/` (server#217).
- **Manifest:** `timetables/manifest.json`: build id, file, size, sha256, the feeds (key, version, file uid, prefecture, file), the feeds whose follows are still to be checked (`unchecked`, [Route editions](#route-editions)), the area files (`areas`, and `restrictedAreas` for restricted feeds: format, catalogue and files with key, size and sha256) and the replaced builds. Replaced builds are deleted 3 days after they were replaced, with their area files unless the current or a kept build still names them.

### Route editions

Some publishers put the date of the timetable edition in their route and trip ids (`10020_3422_2_20261202`, then `10020_3422_2_20261229`), so each edition of a line is another route. On 2026-12-25 that was 16 of 567 operators; four had more than one edition in the feed. [`src/editions.ts`](src/editions.ts) finds a route's **next edition** (server#498): in the same feed, with an id that is equal apart from the date in it, the same name, short name and type and at least one identical list of stops in the same direction, starting after the route's last service day and at most 31 days later (or, when the route left the feed, new with that file). It must be the only one, and the route its only previous one. Otherwise there is none: nothing is guessed, and a follow ends with a notice as before. A route with a stable id has none: it can pause for another one (a holiday timetable) and come back under its id (server#504).

[`src/moves.ts`](src/moves.ts) then moves riders, after every daily check, also without a new build:

- **Follows of chosen routes and joined routes** get all later editions that stop at the followed stop added while both are in the feed. An edition is taken off once it is over (two days after its last service day, since its last buses can run after midnight) or left the feed.
- **Follows of one departure** move at the first check after its last bus: to the one trip with the same stops, start, time at the stop and weekdays, in a later edition of the route (their ids may differ in more than the date: some publishers number their trips anew), or in the same route if both trip ids have a date.
- **Two follows of one phone at the same stop**, one with an earlier edition and one with a later: the later edition stays with the follow the rider made for it, with the settings of that one (how long before, also when passed), so a bus is not announced twice. The other follow goes, without a notice, once nothing else is left in it (server#505). Two follows of the same edition stay two. Not if the one with the later edition is for fewer days or muted: then both have it. The same for two follows of one departure.
- **Codes** of a route that left the feed lead to its next edition (`public_code.next_ref`). What left is found by comparing the published build with the new files, before each publish.

What left can be told only from the earlier file. When the check of a feed's follows fails (it is tried twice), is held because most followed stops left at once, or can't be made because the feed is missing from the build, the manifest keeps the feed's earlier files (`unchecked`, at most 5, always with the oldest), and each run checks it again until it is done, also without a new build (server#506).

Known limits: a rider who takes off only the next edition of a route while the old one is still followed gets it back with the next check (the rider app takes off all editions of a line together). A departure follow moves with the daily check, so a bus before it on the first day of an edition is missed. A follow of a departure and one of its route at the same stop are not compared: riders who have both are told twice, as before. More: server#507.

Riders get no notice of this (`private.move_ref_follows`, `private.forward_route_codes`).

Builds are written in `GTFS_WORK_DIR` (default the system temp folder; in the image a folder that Compose puts on a volume, not the tmpfs, which would count against the container's memory): it needs room for all feed files and the merged one. Files go to and come from the bucket streamed (`putFile`, `getToFile`): one PUT with its length, never whole in memory.

Measured before schema 6 added fares and stop headsigns, so files are a little larger now. Hyogo and Toyama (52 feeds, 2026-12-05): feed files 17 MB in all, the merged build 11.4 MB (3.7 MB gzipped), all built from scratch in under 2 s, against 24 MB for the same rows in Postgres. Measured locally on all of Japan (server#160, the files of 2026-12-06, without validators): 529 feeds, 95,626 stops, 84,519 trips, 703,099 pattern stops; feed files 194 MB in all, the merged build 124 MB, area files 6.2 MB gzipped (40 prefectures, largest 0.75 MB); building every feed file took 15 s, merging 3 s, the area files 2.6 s.

**Tables** ([`src/sqlite.ts`](src/sqlite.ts), schema version in `PRAGMA user_version`, now 7: server#173 added `feed.timezone` (2), `stop.slug` (3) and the Postgres values of the merged file (4); 5 builds every file again without Postgres ids (server#175); `stop.slug` is the stop's Postgres slug when its feed file was built, which imports never change; 6 added `feed.flat_fare` (server#111) and `pickup_type`, `drop_off_type` and `headsign` of `pattern_stop` (server#114); 7 added `feed.access` (server#217)). The engine reads only 7 ([engine/README.md](../engine/README.md), "Deploying a new file schema"). Rows point at each other by integer ids valid only in their file; a row's stable id is `feed.key || ':' || gtfs_id` (server#171). Names and headsigns are JSON objects by language tag. `feed.operator_pg_id` is the operator's Postgres id; `pg_id` columns are null since server#175 (kept so the readers still handle older files); columns marked "merged file only" are filled in from Postgres when files are merged (null or empty in a per-feed file); `code` is the active public code as of the build. `pg_id` of routes, stops, patterns and trips is indexed.

| Table | Columns | Indexes |
|---|---|---|
| `feed` | `key`, `organization_id`, `feed_id`, `pref_id`, `version_id`, `file_uid`, `name`, `timezone`, `operator_pg_id`, `flat_fare` (yen; null: none or it varies); merged file only: `access` (`open`, `restricted`; `restricted` in a per-feed file, so a feed is open only when the merge says so), `attribution` (JSON), `realtime` (JSON: the publisher's live data addresses, `vehicle_position_url`, `trip_update_url`, `alert_url`, `update_interval`; null without; server#47), `operator_slug`, `operator_name` (JSON), `default_visibility` | `key` |
| `route` | `feed`, `gtfs_id`, `pg_id`, `name`, `short_name`, `color`, `text_color`, `route_type`; merged file only: `code`, `slug`, `visibility` (null: the operator's default), `active` (0/1), `sort_order` | `(feed, gtfs_id)` |
| `stop` | `feed`, `gtfs_id`, `pg_id`, `slug`, `name`, `lat`, `lon`, `platform_code`; merged file only: `code` | `(feed, gtfs_id)`, `slug`; R-tree `stop_rtree` (same id) for stops near a point |
| `shape` | `feed`, `gtfs_id`, `pg_id`, `points` (lon, lat pairs as little-endian float64) | `(feed, gtfs_id)` |
| `calendar` | `feed`, `gtfs_id`, `pg_id`, `weekdays` (bit 0 Monday), `start_date`, `end_date` | `(feed, gtfs_id)` |
| `calendar_exception` | `calendar`, `start_date`, `end_date`, `type` (`added`/`removed`) | `calendar` |
| `pattern` | `feed`, `key` (import key), `pg_id`, `route`, `shape`, `direction`, `name` | `(feed, key)`, `route` |
| `pattern_stop` | `pattern`, `seq`, `stop`, `arrival`, `departure` (seconds after the trip's start), `pickup_type`, `drop_off_type` (GTFS values, 0 regular), `headsign` (JSON; null: the trip's) | `(pattern, seq)`, `stop` |
| `trip` | `feed`, `gtfs_id`, `pg_id`, `pattern`, `calendar`, `start_time` (seconds since the service day start), `headsign` | `(feed, gtfs_id)`, `pattern` |
| `slug_history` | merged file only: `kind` (`route`/`stop`), `target` (its id), `slug` (an earlier one) | `slug` |
| `public_code` | merged file only: `code`, `kind` (`route`/`stop`), `feed`, `target` (its id; null for a tombstone of a deleted route or stop), `revoked` (0/1) | `code` |
| `build` | key/value: `build`, `built_at`, `schema`, `feeds` (merged file) | |

### One import at a time

The daily run, `check` and `apply` hold a lock from start to end (server#400, [`src/lock.ts`](src/lock.ts)). A second import, also on another machine, finds it taken: it logs `another import is running: nothing done, nothing changed` and changes nothing. `check` and `apply` then exit with code 1; `run` tries again every 10 minutes until it gets the lock, also when the database can't be reached; it asks the repositories nothing before that. `publish` needs no lock: each operator's feed has a claim of its own ("Export").

- **Where:** an advisory lock in the database, held by a transaction that stays open on a connection of its own. So it covers all runs that use the same database, needs no table, and works over a direct connection and through the pooler in session or transaction mode (`run` itself still needs session mode or a direct connection, for its notifications).
- **After a crash** it is free as soon as the connection closes. If the machine loses its power or network, the connection may stay open: then the database frees the lock after 5 minutes without a sign of life.
- **If a run loses its lock** (its connection broke, or the database restarted), it stops and logs `import lock lost: stopping`. It asks the database before each feed, and right before it uploads the merged build, ends follows, deletes old builds or writes the manifest. So it finishes at most the feed or the step it is at, and overwrites another run's manifest only if the lock is lost in the moment between that question and the write. `run` tries again after 10 minutes, at most three times a day, since each try asks the repositories again (files we have are not downloaded again); every step can be repeated.
- **Versions from before server#400** don't know the lock: don't run one beside a newer one.

## Export (publishing GTFS-JP)

[`src/export/`](src/export) turns an operator's public timetable into a GTFS-JP 4.0 zip (server#44). `run` keeps one checked file per operator that publishes, in a bucket with a public address if there is one ("The feeds bucket" below).

- **What is in it** is decided in the database only: `private.gtfs_export_scope()` (active, public routes of operators that work in Office). A school route can't get in, not even through a stop it shares.
- **Days** come from `private.gtfs_export_days()`, which asks the scheduler's own function whether a calendar runs, holidays included. The feed covers yesterday (trips after midnight) to 90 days ahead.
- **Settings** are in `gtfs_publication` (switch, licence, website, corporate number, contact), the fare is on the route: free, one flat fare, or varies (no price is published for that route).
- **Checks**: first our own, with codes Office can put in plain words (`build.ts`, `ProblemCode`), then gtfs-jp-kit and MobilityData's validator. An error, or a tool that didn't run or crashed, means the file is not publishable. GTFS has no field for the licence, so it is returned next to the file.
- The same timetable on the same day gives the same `contentHash`: an unchanged file is neither checked nor stored again.

**When it builds** ([`publisher.ts`](src/export/publisher.ts)): five minutes after the last change to an operator's timetable or settings (`GTFS_PUBLISH_DELAY_S`; at most six times that after the first change), every feed at the start of the service and daily at 02:00 JST, which moves the 90 days on. The database says what changed on the channel `buspilot_gtfs`, only for operators with publishing on. Missed notifications don't matter: after a lost connection every feed is built again.

**What is stored** ([`publish.ts`](src/export/publish.ts)): `<feed code>/gtfs.zip` in the feeds bucket (without one, `exports/<feed code>/gtfs.zip` in the private bucket), and the result of the last build in `gtfs_feed` for Office.

- Only a good file replaces the stored one. While the timetable has errors (`blocked`) or a validator could not run (`error`, tried again after 10 minutes), the last good file stays.
- **Except when it shows a route that is no longer public or was deleted.** Then the file is removed and a new one is built right after. Until that is done, or while the timetable has errors, there is no file.
- Switching publishing off, losing the plan's `gtfs_publishing`, or deleting the operator removes the file.
- With the file, `gtfs_feed.realtime` keeps **the ids in it** by row id (`RealtimeIndex` in `build.ts`): trips, routes, stops in order, and the days each calendar runs. The engine writes GTFS-Realtime with these (server#45), because the timetable in the database may be newer than the file. It changes when the upload is confirmed and goes when the file goes. After an upload without an answer nobody knows which file is there, so there is no index until the next good build.

**How fast a file goes.** Usually within seconds: removals run beside a build. One look handles all feeds side by side; a change during a look waits for the next one, at most 45 seconds if the database or the storage hangs. If the notification is lost or the deletion fails, the next look a minute later does it (this also covers a plan override that runs out). During an upload the file is deleted at once and again when the upload ends, at most 30 seconds later. An upload or a deletion that the storage never answered might still take effect: for two minutes after it started, a file that must go is deleted at each look, and nothing new is stored. So the new file comes two to three minutes later in these cases. Every upload checks right before it starts that all its routes are public. `gtfs_feed.storage_claim` keeps this across restarts and between processes. All this needs the service running, the database and the storage reachable, and storage that applies nothing later than two minutes after it was sent. Copies someone downloaded can't be taken back.

Office hears of a new result through the engine's stream (counter `feed` of the `staff` topic, [engine/README.md](../engine/README.md)).

`node src/main.ts publish` runs only this part, `publish --once` builds every feed and exits; it can run while the service does (a feed the service is just storing counts as failed, exit code 1).

`test/image/` runs both validators on an exported sample inside the image (CI does this on every pull request).

## Running

```bash
npm install
npm run check                 # lint, typecheck, unit tests
node --env-file=.env src/main.ts check --pref 28                 # one check now
node --env-file=.env src/main.ts check --feed akashicity/tacobustacobusmini
node --env-file=.env src/main.ts run                             # daily, until stopped
```

Locally, `GTFS_STORAGE=fs` with `GTFS_STORAGE_DIR` keeps the copies in a folder, and `GTFS_JP_KIT=off` / `MOBILITYDATA_JAR=off` skip a validator you don't have installed. Without `GTFS_VALIDATOR_SOCKET` the validators run as subprocesses of the service itself. Please run real checks sparingly: the repository is a shared public service.

`npm run test:db` runs the check against a local database and a local stand-in for the repository API (nothing leaves the machine). With `GTFS_TEST_S3_*` set it writes to a real S3-compatible bucket, e.g. one made on the local Supabase stack (its S3 endpoint is `http://127.0.0.1:<api port>/storage/v1/s3`).

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | required | Postgres, role that bypasses RLS; direct or session-mode connection (`run` listens for changes) |
| `GTFS_STORAGE` | `s3` | `s3` or `fs` |
| `GTFS_S3_ENDPOINT` | required for s3 | e.g. `https://<account-id>.r2.cloudflarestorage.com` |
| `GTFS_S3_BUCKET` | required for s3 | |
| `GTFS_S3_ACCESS_KEY_ID`, `GTFS_S3_SECRET_ACCESS_KEY` | required for s3 | a token for this bucket only |
| `GTFS_S3_REGION` | `auto` | R2 uses `auto` |
| `GTFS_STORAGE_DIR` | required for fs | |
| `GTFS_FEEDS_S3_BUCKET` | none | bucket with a public address for the operators' own feeds; never the one above |
| `GTFS_FEEDS_S3_ACCESS_KEY_ID`, `GTFS_FEEDS_S3_SECRET_ACCESS_KEY` | required with it | a token for that bucket only |
| `GTFS_FEEDS_S3_ENDPOINT`, `GTFS_FEEDS_S3_REGION` | as `GTFS_S3_*` | |
| `GTFS_JP_KIT` | `gtfs-jp` | command, or `off` |
| `MOBILITYDATA_JAR` | `/opt/gtfs-validator/gtfs-validator-cli.jar` | path, or `off` |
| `JAVA` | `java` | |
| `GTFS_VALIDATOR_SOCKET` | none (image: `/run/validator/validator.sock`) | the validators' container; without it they run beside the service |
| `GTFS_TOOL_TIMEOUT_S` | `300` | per tool and file |
| `GTFS_TOOL_MEMORY_MB` | `1536` | per tool |
| `GTFS_DAILY_HOUR_JST` | `4` | |
| `GTFS_PUBLISH` | `on` | `off`: `run` builds none of the operators' own feeds. Files that must go are still removed |
| `GTFS_PUBLISH_DELAY_S` | `300` | wait after the last change |
| `GTFS_REQUEST_PAUSE_MS` | `2000` | between two requests to the repository |
| `GTFS_WORK_DIR` | system temp folder (image: `/var/lib/buspilot-gtfs/work`) | where timetable files are built |
| `LOG_LEVEL` | `info` | |

### Running on GitHub Actions (server#333)

The workflow `.github/workflows/gtfs-daily.yml` can run the daily check instead of the host's `run` mode, so the host doesn't keep 2 GB of memory free all day. Every day at 04:00 JST (and when started by hand), it builds this image and runs `check` once, then exits. It uses the same image, so it reads and checks feeds and builds timetable files the same way. The work folder starts empty each time; the timetable files are rebuilt from the bucket's copies. One feed takes under a minute; all of Japan has not been timed on a runner yet (the job stops after 4 hours).

To switch it on:

1. Create the environment `gtfs-import` (Settings → Environments). Allow only the `main` branch to use it, add no required reviewers (they would hold every scheduled run), and give it these secrets: `DATABASE_URL` (the role that bypasses RLS), `GTFS_S3_ENDPOINT`, `GTFS_S3_BUCKET`, `GTFS_S3_ACCESS_KEY_ID`, `GTFS_S3_SECRET_ACCESS_KEY` (a read-write token for this bucket only).
2. Stop the host's service: `docker compose stop gtfs gtfs-validator`, and remove `gtfs` from `COMPOSE_PROFILES` if it is there. To keep building the operators' own feeds, leave it on with the command `node src/main.ts publish` in `compose.override.yaml` instead: that part doesn't run on GitHub. If both do run at the same time, the second one changes nothing and fails (["One import at a time"](#one-import-at-a-time)), so leave only one of them on.
3. Set the repository variable `GTFS_DAILY_RUN` to `on` (Settings → Secrets and variables → Actions → Variables), and switch on the missed-run check (`CHECK_GTFS_DAILY`, [checks/README.md](../checks/README.md)). Then start the first run by hand (Actions → gtfs daily run → Run workflow) and read its log.

To switch back, set `GTFS_DAILY_RUN` to `off` and start the host's service again.

**The logs are public.** The service logs only feed ids, counts and states, and hides the password and bucket keys. The workflow also masks the database host and user, the bucket name and the bucket's endpoint, in case an error message names them. An error with a bare IP address is not masked: read the first runs' logs.

**Late or skipped runs.** GitHub may start a scheduled run late or skip it, and turns schedules off after 60 days without activity in the repository. A skipped day means next timetables switch a day late. Rerun by hand. The outside checks ([checks/README.md](../checks/README.md), server#335) email the team when no run that started in the last 24 hours succeeded; switch that check on together with `GTFS_DAILY_RUN`.

## The bucket (Cloudflare R2)

The service needs one private bucket and a token that can reach only that bucket. To create once, in the Cloudflare dashboard:

- **Bucket:** e.g. `buspilot-gtfs-sources`, location hint Asia-Pacific, no public access, no custom domain.
- **API token:** R2 → Manage API tokens → Create *Account API token* (or a user token) with permission **Object Read & Write**, applied to **that bucket only**, no expiry or a reviewed one. Copy the access key id and secret into `gtfs.env` on the host (`deploy/gtfs.env.example`); they never go into the repository.
- The endpoint is the account's S3 API address shown on the bucket's settings page.

Without a feeds bucket (below), the operators' own feeds are here under `exports/`, one file each, replaced or removed as described above.

Feed copies are written once and only read back for a re-import or a timetable file; nothing deletes them yet (about 7 MB for Hyogo and Toyama today, one new file per timetable change). Timetable files are under `timetables/` (above); of those, only replaced builds are deleted.

### The feeds bucket

The operators' own feeds need a public address, and the bucket above must stay private: the feeds get a bucket of their own.

- **Bucket:** a second one, with a custom domain. A feed's address is then `https://<domain>/<feed code>/gtfs.zip`.
- **No caching.** Cloudflare caches `.zip` files on a custom domain for two hours by default, which would keep a removed file available. Add a cache rule for the domain with "Bypass cache" and check it: `cf-cache-status` must be `DYNAMIC` or `BYPASS`, also on the second request and for a missing file. The files also carry `Cache-Control: private, no-cache`.
- **API token:** as above, for this bucket only. Set the `GTFS_FEEDS_S3_*` lines in `gtfs.env`.

After switching to it, the service removes the files under `exports/` and builds them anew in the new bucket. **Before changing to another feeds bucket**, switch publishing off for everyone and wait until the files are gone: the service does not notice the change and leaves the files in the old one. To switch back, keep the settings until publishing is off for everyone and the files are gone: without them the service can't delete the public files (it logs an error every minute).

## Image

[`Dockerfile`](Dockerfile): Node (same release as the engine), gtfs-jp-kit installed from a pinned commit without PyPI (fetched with git, which checks the content against the commit's hash: [`fetch-commit.sh`](fetch-commit.sh)), and MobilityData's validator jar from a pinned release checked by sha256, with a Java runtime. The service runs as `node` on a read-only file system and writes only to `/tmp`, its work folder and, in the validators' container, the socket's folder.

## The validators' container

The validators are third-party programs that read files others wrote. So that a feed that takes one over reaches nothing (server#396), they run in the container `gtfs-validator` ([`deploy/compose.yaml`](../deploy/compose.yaml)), made from the same image:

- **No network**: only the loopback interface.
- **No credentials**: no env file, and the service's processes are not visible from there.
- **No files of the service**: only the image, `/tmp` in memory, and the folder of the socket.

The service sends one feed at a time over that Unix socket and gets the findings back ([`src/validator.ts`](src/validator.ts)). After each feed the container ends every process a validator left running and empties the folders it could write to; if it can't, or the socket was replaced, it stops and starts again, clean, and that feed's check has failed. The service doesn't trust the answer: it reads only the known fields, with limits, and an answer it can't read is a failed check.

**When the container is not there**, both checks fail ("validator container: …"), as after a crash of a validator: new timetables are still imported, on the service's own checks (step 4 and the import policy), but without the validators' findings, which the next day's run adds; the operators' own feeds are not published and are tried again after 10 minutes. The service never runs the validators itself instead, because the image sets `GTFS_VALIDATOR_SOCKET`.

**What remains:** both containers share the host's kernel. A feed that takes over a validator can falsify the result of its own check, and could stay in the container and falsify those of later feeds, or make them fail after a long wait, until it restarts. The findings don't decide what is imported; they do decide whether an operator's own file is published.

[`test/image/isolation.sh`](test/image/isolation.sh) checks all this with the real Compose file and a program that tries to reach out, in CI on every pull request.
