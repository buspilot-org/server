/** Answers as Valhalla's /route gives them, for tests (server#124). */
import type { LonLat } from '../src/geo/plane.ts';

/** Degrees of longitude per km at latitude 34.7. */
export const KM = 1 / (111.195 * Math.cos((34.7 * Math.PI) / 180));

function encode(points: readonly LonLat[]): string {
  let out = '';
  let prev = [0, 0];
  for (const p of points) {
    const now = [Math.round(p.lat * 1e6), Math.round(p.lon * 1e6)];
    for (const k of [0, 1]) {
      const d = (now[k] ?? 0) - (prev[k] ?? 0);
      let v = d < 0 ? ~(d << 1) : d << 1;
      while (v >= 0x20) {
        out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
        v >>= 5;
      }
      out += String.fromCharCode(v + 63);
    }
    prev = now;
  }
  return out;
}

/** `parts`: up to which point, and how long (s) it takes on an empty road. */
export function answer(points: readonly LonLat[], parts: readonly { to: number; time: number; highway?: boolean }[], summary: object = {}): string {
  let begin = 0;
  const maneuvers = parts.map((p) => {
    const m = { begin_shape_index: begin, end_shape_index: p.to, time: p.time, ...(p.highway ? { highway: true } : {}) };
    begin = p.to;
    return m;
  });
  return JSON.stringify({ trip: { legs: [{ shape: encode(points), maneuvers }], summary } });
}
