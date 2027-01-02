# Area files (rider search data)

Format `v: 1`. Issue: server#95. Consumer: the rider app's search and trip planner (rider-app#68).

The rider app finds buses without sending the rider's position or search terms anywhere: it downloads the timetable of a whole **area** (a prefecture) and searches and plans on the phone. The server learns only which area was downloaded.

## In short

| | |
|---|---|
| Catalogue | `GET <engine>/v1/public/areas`: every area with id, name, bounding box, version, download address and size, validity dates, operators with attribution |
| Area file | `GET <engine>/v1/public/areas/<id>/<version>.json`: operators, routes, stops, patterns, calendars and trips of one area, gzip |
| Area | One prefecture, id `jp-<JIS code>` (`jp-28` Hyogo, `jp-16` Toyama) |
| Version | First 16 hex characters of the SHA-256 of the uncompressed file. Same data, same version |
| Who | Anyone, no account, no token, no query parameters. Nothing in a request depends on the rider. Feeds whose licence doesn't allow that are only in the signed-in files ("Signed-in files" below) |
| Contents | Public data only: in `v: 1` the open GTFS-JP timetables Buspilot imports (server#46). Never invite-only or private routes, rider data or vehicle positions. Routes that operators run with Buspilot are in a third set ("Listed files" below), only when the operator chose to be found |
| Size | Measured 2026-12-02: Toyama 335 KB, Hyogo 400 KB gzipped ("Sizes" below). Budget: under 1 MB gzipped per area; the catalogue grows by about 120 bytes gzipped per operator (attribution included) |

`<engine>` is the engine address the app already uses for the live API.

## How the app uses them

1. On start (and before showing results for tomorrow), fetch the catalogue with `If-None-Match` (the ETag of the last answer). `304`: nothing changed.
2. For each area the app keeps (the ones the rider uses, see step 4), compare `version` with the stored one. If it differs, download `url` and replace the stored file once the download is complete and parsed.
3. Search and plan on the stored files. Show the attribution of the operator wherever its data is shown (below).
4. Which areas to keep: the one the rider is in, or those they pick from a list. The app works out the prefecture from the phone's position on the phone, with outlines it carries; the position is never sent, but the download tells the server which prefecture was asked for, and that is usually where the rider is. A followed stop or an opened link names a feed: find the area whose catalogue operator has that `feedKey`.

An area file's address never changes its content, so it can be cached forever. A replaced version keeps answering for 11 minutes after it was replaced (longer than a catalogue can be cached at the edge and on the phone), then answers `404`: fetch the catalogue again. The engine keeps the files on disk, so this holds across an engine restart too (files from before a restart that the catalogue no longer names count as replaced at the restart).

## Signed-in files

Feeds under the ODPT Basic License may be shown in our app, but not handed out for reuse (server#217). They are never in the files above. Signed-in clients get them from a second catalogue in the same format:

| | |
|---|---|
| Catalogue | `GET <engine>/v1/member/areas` |
| Area file | the catalogue's `url`: `/v1/member/areas/<id>/<version>.json` |
| Who | `Authorization: Bearer <Supabase access token>`: rider devices (anonymous sign-in) and staff. Without a valid one, and with the anon key alone: `401` |
| Shapes | `GET <engine>/v1/live/shapes/routes/<route>`; the public address answers `404` for these routes |

What an app does:

- Fetch both catalogues and merge them. The same area id (`jp-13`) can be in both: these are two files with different operators, each with its own version. Indexes and `group` numbers are valid only inside their file.
- Keep the files only in the app's own storage. Don't export or share them.
- Without a session, or on `401`, `429` or `503`: go on with the public files and the copies the app has, and try again later (`Retry-After`).
- For each of these operators show that the data comes from the Public Transportation Open Data Center (`attribution.provider`), that its accuracy isn't guaranteed, our contact address, and when we fetched it (`obtainedAt`).

## Listed files

Public routes of operators that work in Office, when the operator switched on "listed in search" (server#113). `public` alone means "anyone with the link"; being found by people who don't know the operator is a choice of its own, off by default. (Imported operators are listed from the start; one that moves to Office keeps that until its owner switches it off.) A third catalogue in the same format:

| | |
|---|---|
| Catalogue | `GET <engine>/v1/public/listed-areas` |
| Area file | the catalogue's `url`: `/v1/public/listed-areas/<id>/<version>.json` |
| Who | Anyone, no token |
| Contents | Active `public` routes of operators with `listed_in_search`, except routes with `hide_from_search`; their stops, patterns in use, calendars and trips, until the day after a calendar's last day. One definition, in the database: `private.search_scope()` |

What is different from the open files:

- `source` is `"office"` and `realtime` is `true`: Buspilot shows these buses live. `id` is the row id that the live API and follows use; there is no `feedKey`, `ref`, `gtfsId`, `attribution`, `provider` or `processedBy`, and no licence note is needed. In the catalogue an operator has `id`, `name`, `source` and `realtime`; `validFrom` and `validTo` are `null`.
- **Area:** the prefecture most of the operator's listed stops are in (of two with as many, the lower code). An operator is in one area.
- **Holidays:** the national holidays a calendar skips are in `removed`. An `added` date still wins. Those a calendar runs on whatever the weekday (土日祝) are in `added`, unless the operator removed the day.
- **`fare`:** a number only when every listed route has the same flat fare, `0` when all are free. A trip without a headsign gets its last stop, except on a loop.
- **A withdrawn route is gone within seconds.** The engine builds these files itself, in memory, as soon as an operator's data changes (the catalog versions, `engine/README.md`), and serves only the current version: a replaced one answers `404` at once, with `no-store`. Answers are `Cache-Control: public, no-cache` with an `ETag`: a copy may be kept, but must be checked before it is used. Never add an edge cache rule for this path that ignores that. `503` while the engine can't tell what is listed: when a change it knows of could not be read for a minute, or after a long outage.
- The topic `search` of the topic stream sends the catalogue's version (its `ETag`) on connect and when it changes. An app with an open stream then fetches the catalogue again; others do so when they start or search. An area that is no longer in the catalogue: delete the stored file.

An operator's own published GTFS-JP file (server#44) is recognised and not imported back, so it doesn't bring an unlisted operator into search (how, and the cases it can't tell apart: `gtfs/README.md`, "Our own files").

## Catalogue

`GET /v1/public/areas`

```jsonc
{
  "v": 1,
  "areas": [{
    "id": "jp-28",
    "name": { "ja": "兵庫県", "en": "Hyogo" },
    "bbox": [134.25, 34.15, 135.47, 35.67],        // [west, south, east, north] of its stops
    "version": "3f9c0a1b2c3d4e5f",
    "url": "/v1/public/areas/jp-28/3f9c0a1b2c3d4e5f.json",   // relative to <engine>
    "bytes": 412345,                                 // gzipped download size
    "validFrom": "2026-04-01",                       // earliest timetableStartsOn of its operators (null if none has one)
    "validTo": "2027-03-31",                         // latest timetableEndsOn (null if none has one)
    "counts": { "operators": 29, "routes": 140, "stops": 4200, "trips": 2900 },
    "operators": [{
      "id": "…", "feedKey": "…",                       // stable feed key, when set; as in the area file
      "name": { "ja": "明石市", "en": "Akashi City" },
      "realtime": false,
      "attribution": { /* as in the area file */ }
    }]
  }],
  "provider": { "name": { "ja": "GTFSデータリポジトリ", "en": "GTFS data repository" }, "url": "https://gtfs-data.jp/", "licenceId": "CC BY 4.0" },   // null when there is no area
  "processedBy": { "ja": "Buspilot が加工して作成", "en": "Processed by Buspilot" }
}
```

Areas are sorted by id, operators by slug (as in the area file). An area without any operator is not listed. The data page of the app ("each region with publisher, licence, validity dates, realtime yes/no") can be built from the catalogue alone.

## Area file

`GET /v1/public/areas/<id>/<version>.json`. JSON, UTF-8, served gzipped (`Content-Encoding: gzip`; Dart's `HttpClient` and the `http` package decompress it).

References between lists are **indexes** into the lists of the same file (0-based), so the file stays small and needs no lookup tables. Every row also has its Buspilot **row id** (`id`), which is what follows (server#73), the live API and future live snapshots use. Optional fields are left out when empty (no `null`), except where noted.

```jsonc
{
  "v": 1,
  "area": { "id": "jp-16", "name": { "ja": "富山県", "en": "Toyama" } },
  "provider": { … },                 // as in the catalogue
  "processedBy": { … },              // as in the catalogue
  "operators": [{
    "id": "…",
    "feedKey": "7230001002032-maidohayabus",       // stable feed key (server#171), when set; see "Stable ids" below
    "slug": "gtfs-toyamacity-maidohayabus",
    "name": { "ja": "富山市", "en": "Toyama City" },
    "timeZone": "Asia/Tokyo",
    "source": "import",              // "import" (open data); "office" in the listed files
    "realtime": false,               // Buspilot shows live status for this operator; false: label everything "timetable"
    "publisherHasRealtime": true,    // the publisher lists GTFS-RT (server#47), not shown by Buspilot yet
    "fare": 200,                     // yen per ride when the whole feed has exactly one price; 0: free; null: unknown, or it varies ("Flat fare" below)
    "attribution": {
      "publisherName": "富山市", "publisherUrl": "https://…",
      "feedName": "まいどはやバス", "feedPageUrl": "https://gtfs-data.jp/…",
      "licenceId": "CC0 1.0", "licenceUrl": "https://…",
      "asOf": "2026-10-04T00:00:00.000Z",          // when the publisher last updated the timetable
      "timetableStartsOn": "2026-10-01", "timetableEndsOn": "2027-03-31"
    }
  }],
  "routes": [{
    "id": "…", "op": 0,              // index into operators
    "ref": "7230001002032-maidohayabus:west",      // stable id, when the feed has a key and the route a route_id
    "gtfsId": "west",                // route_id in the feed
    "name": { "ja": "西ルート", "en": "West Route" },
    "shortName": "西",
    "color": "E60012", "textColor": "FFFFFF",      // both or neither, checked by the import
    "type": 3                        // GTFS route_type (3 bus)
  }],
  "stops": [{
    "id": "…", "ref": "7230001002032-maidohayabus:1001_01", "op": 0, "gtfsId": "1001_01",
    "name": { "ja": "富山駅前", "ja-Hrkt": "とやまえきまえ", "en": "Toyama Station" },
    "lon": 137.212345, "lat": 36.701234,           // 6 decimals
    "platform": "1",                 // platform_code, when the feed has one
    "group": 17                      // pole group: same operator and same Japanese name (two poles of one stop)
  }],
  "patterns": [{
    "route": 0,                      // index into routes
    "direction": 0,                  // GTFS direction_id, when the feed has one
    "stops": [3, 4, 9],              // indexes into stops, in order (a loop can visit a stop twice)
    "times": [0, 0, 120, 120, 300, 300],  // arrival and departure of each stop, seconds from the trip's start
    "noPickup": [2],                 // positions in `stops` where riders can't board
    "noDropOff": [0],                // positions in `stops` where riders can't alight
    "headsigns": [{ "ja": "アピア方面" }, { "ja": "アピア方面" }, null]   // what the bus shows at each stop; null: the trip's headsign
  }],
  "calendars": [{
    "op": 0,
    "weekdays": 31,                  // bit 0 Monday … bit 6 Sunday
    "start": "2026-10-01", "end": "2027-03-31",
    "added": [["2026-12-30", "2026-12-30"]],       // runs on these dates (inclusive ranges), whatever the weekday
    "removed": [["2026-12-29", "2027-01-03"]]      // does not run on these dates
  }],
  "trips": [{
    "id": "…", "ref": "7230001002032-maidohayabus:%E5%B9%B3%E6%97%A5_1_0700", "gtfsId": "平日_1_0700",
    "pattern": 0,                    // index into patterns
    "calendar": 0,                   // index into calendars
    "start": 25200,                  // seconds after midnight of the service day; can be 24:00 or later
    "headsign": { "ja": "富山駅", "en": "Toyama Station" }
  }]
}
```

### Rules

- **Service day and times.** A trip runs on a service date when its calendar runs on that date: an `added` range covers it, or the date is within `start`…`end`, its weekday bit is set and no `removed` range covers it. Its stop times are that date's midnight (in the operator's `timeZone`) + `start` + the pattern's offset. Times past 24:00 belong to the previous service date: look at yesterday's trips after midnight too.
- **Holidays** are already in the calendars: GTFS-JP feeds list them as `added`/`removed` dates themselves. The app needs no holiday table. In the listed files the server has expanded national holidays into `removed` for calendars that skip them, and into `added` for calendars that run on them.
- **Only what the import kept.** A trip whose times go backwards or that refers to something missing is dropped by the import (server#46) and is not in the file. Only active routes of feeds that are neither excluded nor gone, and only routes, stops, patterns, calendars and trips that belong to them.
- **Pole groups.** In these feeds a stop with two poles is usually two stops with the same name and no parent station. `group` is the same number for stops of the same operator with the same `name.ja`; it is unique within the file. Search lists a group once (「のりば 2か所」); the next stop of each departure tells the poles apart.
- **Names** always carry `ja`; stop names also `ja-Hrkt` (reading) and `en`, operator and route names and headsigns `en`, when the feed has them. A name the feed has only in English shows that under `ja` too. Missing reading: show the kanji and match romaji from `en`.
- **Ordering** is stable, so the same data always gives the same file and the same version: operators by slug; within an operator, routes by sort order, feed id, row id; stops and calendars by feed id, row id; patterns by route, row id; trips by pattern, start, feed id, row id.
- **Flat fare** (server#111). `fare` is a number only when every ride in the feed costs the same: all prices in `fare_attributes.txt` are the same whole number of yen, no rule in `fare_rules.txt` depends on where riders board or alight or names a fare without a price, and every route in the file has a fare. In every other case it is `null`: don't say anything about the price then. It is `price` as the publisher gives it, the adult fare paid in cash; an IC card may cost less (`ic_price`, not read); whether a transfer costs again is not in the file.
- **Boarding and alighting** (server#114). `noPickup` and `noDropOff` list the positions (0-based, in the pattern's `stops`; a loop has the same stop at two positions) with GTFS `pickup_type` / `drop_off_type` 1. Never plan a trip that boards at a `noPickup` position or alights at a `noDropOff` one. The last stop is never for boarding and the first never for alighting, listed or not. Types 2 and 3 (phone the operator first, ask the driver) count as allowed and are not marked. Each list is left out when empty.
- **Stop headsigns** (server#114). `headsigns` has one entry per position, or is left out when no stop of the pattern has one. An entry replaces the trip's `headsign` at that stop; `null` means the trip's applies. Loops use it to show the direction (アピア方面, then グランドプラザ方面) while the trip's headsign is the terminal.
- **Pole groups** need a Japanese name: a stop without one in the feed is a group of its own.
- **Stable ids** (server#171). `id` is a database row id and goes away when imported timetables move to SQLite files (server#159). `ref` doesn't: `<feedKey>:<GTFS id>`, the GTFS id encoded like `encodeURIComponent`, the feed key `<corporate number>-<feed name>` (the datamodels.jp convention). Store `ref` for anything kept across versions (follows, favourites); a ref is missing while the feed has no key yet, and for a row without a GTFS id (e.g. a trip the feed gives no trip_id). The same refs are in the live views (`operator.feedKey`, `route.ref`, `stop.ref`).
- **Live status** is not in this file. `realtime: false` means: label times as 時刻表 (timetable), also in alerts. Live data per operator is server#47.
- Unknown fields must be ignored. A breaking change raises `v` (and the path, if needed).

## Attribution (required)

Every feed is under its publisher's licence (CC BY 4.0, CC BY 2.1 JP or CC0 1.0; in the signed-in files the ODPT Basic License); the GTFS data repository's metadata is CC BY 4.0, and its terms ask us to name the publisher and licence. Wherever imported data is shown (search results, a departure, a stop, the data page), show for that operator:

- `publisherName` and `licenceId` (linked to `licenceUrl`),
- "as of" `asOf` as a date in the operator's time zone (not by cutting the UTC string),
- the repository (`provider`) and `processedBy`.

For example 「時刻表: 富山市（CC0 1.0）、2026年10月4日時点。GTFSデータリポジトリより、Buspilot が加工して作成」. The data page lists each area with its operators, licences and `timetableStartsOn`…`timetableEndsOn`.

## Caching and answers

| Request | Answer |
|---|---|
| Catalogue | `200`, gzipped when the request accepts it, `Cache-Control: public, max-age=300, s-maxage=300`, `ETag`; `304` with `If-None-Match` |
| Area file, current version or replaced within 11 minutes | `200`, `Content-Encoding: gzip` (plain JSON for a request without `Accept-Encoding: gzip`), `Cache-Control: public, max-age=31536000, s-maxage=31536000, immutable`, `ETag: "<version>"`; `304` with `If-None-Match` |
| Area file, unknown area or version | `404`, `Cache-Control: public, max-age=60, s-maxage=60` |
| Engine without area files yet (first start, before the first sync) | `503`, `Retry-After: 5`, `no-store` |

The signed-in files: `Cache-Control: private, max-age=300`, `Vary: Authorization`, the same `ETag`s; errors `no-store`; at most 0.5 requests per second and user (60 at once), then `429`.

CORS is open (`*`, `GET`, no cookies), like the other public endpoints.

## How the server builds them

Since server#173:

- The **gtfs service** builds the files with each timetable build (`gtfs/src/areas/`, `gtfs/README.md`, "Timetable files"), from the merged SQLite file, one prefecture at a time. What can change without a new feed version comes from Postgres, filled into the merged file at the build: operator slugs and names, and whether a route is shown (active, public) and its sort order. These are part of the build's hash, so a change to them gives a new build.
- It uploads them to the bucket next to the build, gzipped and content-addressed (`timetables/areas/<id>/<version>.json.gz`, the catalogue as `timetables/areas/catalogue-<hash>.json`), and the manifest names them. Replaced area files are deleted with their build (3 days after it was replaced), unless a newer build still names them.
- The **engine** checks the manifest every `TIMETABLES_SYNC_SECONDS` (5 minutes), downloads the catalogue and the area files it doesn't have yet, checks their size and sha256, keeps them in `TIMETABLES_DATA_DIR` and serves them from there; only the catalogue is in memory. A failed download keeps the current files. After a restart it serves the last files at once. A request never reads the database or the bucket.
- A new timetable becomes the active version at 04:00 JST on its start date (server#46); its area file is built at the end of that run and served within about 5 minutes of it.
- Restricted feeds (`gtfs_source.access`, server#217) are built into files and a catalogue of their own (`timetables/restricted-areas/`, `restrictedAreas` in the manifest). Anything not marked open counts as restricted.
- An area whose data did not change keeps its version, so phones download nothing.
- **Edge caching** (optional, host setting): Cloudflare does not cache JSON by default. A cache rule "eligible for cache, respect origin headers" on `/v1/public/areas*` lets the edge answer most downloads. Without it the engine answers every download from its disk, which is cheap too.

## Sizes

Measured on 2026-12-02 from a local import of the 55 current Hyogo and Toyama feeds (`GTFS_STORAGE=fs`, local copies, no requests to the repository):

| Area | Operators | Routes | Stops | Patterns (stops) | Calendars | Trips | JSON | gzip |
|---|---|---|---|---|---|---|---|---|
| `jp-16` Toyama | 23 | 350 | 3,209 | 811 (22,453) | 75 | 2,569 | 1.40 MB | **335 KB** |
| `jp-28` Hyogo | 32 | 184 | 4,741 | 744 (20,016) | 117 | 2,682 | 1.68 MB | **400 KB** |
| Catalogue | | | | | | | 30 KB | 6.6 KB |

- **Row ids** (UUIDs of stops and trips) are about 45 % of the gzipped size: without them Toyama would be 188 KB and Hyogo 209 KB. They stay, because follows (server#73) and the live API refer to rows. Leaving out the trips' feed ids would save only 3 %.
- **Database egress:** none from the engine since server#173. The gtfs service reads the operators' slugs and their routes' visibility once per run.

## Decisions (maintainer, 2026-12-02)

- **Area = prefecture**, v1 = imported open data only.
- **Buspilot operators' public routes** join only through a "listed in search" switch, off by default for existing operators (server#113). Decided 2026-12-25: one switch per operator, and single routes can be left out; publishing GTFS-JP doesn't list an operator; search results show timetable times, the page of one bus its live status.
- **Flat fare:** one value per feed when it has exactly one price, else `null` (server#111, in the files since 2026-12-24).
- **Shapes:** not in v1; later a separate, optional, simplified download (server#112).
- **Edge caching** is an optional host setting (above); nothing depends on it.
- **Row ids** stay in the file, although they are about 45 % of its size.

## Not in v1

- **Stops by arrangement** (`pickup_type` / `drop_off_type` 2 and 3): the timetable files keep them, the area files don't mark them yet.
- **Fares** by distance, route or passenger.
- **Places** (stations, hospitals, sights) for destination search: source and licence still open.
- **Notices** per area or operator: server#91. **Live snapshots** per realtime operator: server#47.
