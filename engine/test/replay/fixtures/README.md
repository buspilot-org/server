# Recorded data for the replays

- `emulator-drive-57.ts`: a drive of an emulator, at a steady 30 km/h (server#57).
- `town-drives.json` (server#124): drives of town and country buses in Mie Prefecture, for "N minutes away" in towns.
  - **Positions:** recorded on 2026-12-25 from the open GTFS-Realtime vehicle positions of 三重交通株式会社 (Mie Kotsu), 伊勢市 (Ise City) and 菰野町 (Komono Town), published in the [GTFS data repository](https://gtfs-data.jp/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). **Changed:** the feeds have a position about every 60 seconds; between two, a position every 10 seconds was filled in along the road, as a crew phone would send them (not in gaps of more than 3 minutes, which two drives have). Vehicle and trip ids were left out.
  - **Which drives:** of each feed the one with the longest way among those that took about the routed way. The stops are the bus stops about every 2 km, the first and the last. They have no planned times here.
  - **`routes`:** what Valhalla 3.9.3 answered between these stops. The data is from OpenStreetMap, © OpenStreetMap contributors, [ODbL](https://opendatacommons.org/licenses/odbl/).
  - The buses pick up passengers at the stops in between too, which the engine does not know of here. A charter or shuttle bus that stops less often is faster.
