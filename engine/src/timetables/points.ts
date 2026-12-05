/**
 * Shape points in the timetable file: [lon, lat] pairs as little-endian
 * float64s, lon first (gtfs/src/sqlite.ts packPoints).
 */
export function unpackPoints(blob: Uint8Array): [number, number][] {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out: [number, number][] = [];
  for (let i = 0; i + 16 <= blob.byteLength; i += 16) out.push([view.getFloat64(i, true), view.getFloat64(i + 8, true)]);
  return out;
}
