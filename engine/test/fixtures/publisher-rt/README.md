# Recorded GTFS-Realtime feeds (server#47)

Four publishers' files as fetched on Friday 2026-12-25 at about 07:30 JST, cut to two trips each, and the part of their timetables these trips need (`timetables.json`, in the gtfs service's import model; `at` is when the files were fetched). Used by `test/unit/publisher-rt-recorded.test.ts`. They differ in how they tell a delay:

| Files | Source | What is special | Licence |
|---|---|---|---|
| `toyama-tram` | 富山地方鉄道市内電車 | predicted times only, stops behind left out, no `start_date` | CC0 1.0 |
| `mie-chusei` | 三重交通 中勢営業所 | delays only, all stops | CC BY 4.0 |
| `kumamoto-sanko` | 産交バス | times and delays, all stops; one vehicle's data is over 3 minutes old in a fresh file | CC BY 4.0 |
| `nagai` | 永井バス | one delay at the next stop, no `start_date` | CC BY 4.0 |

All from the [GTFS data repository](https://gtfs-data.jp/); changed only by leaving out the other trips, the shapes and the names in other languages. Licence texts: [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

The `*.alerts.pb` files (server#91) are the same day's alerts, fetched at about 15:25 JST and read by `test/unit/publisher-rt-notices.test.ts`: `nagai` (永井バス, cut to three alerts of each of its two messages), `mie-chusei` (三重交通 中勢営業所), `kuma` (熊本バス) and `chita` (知多市コミュニティバス「あいあいバス」), all CC BY 4.0, otherwise unchanged.
