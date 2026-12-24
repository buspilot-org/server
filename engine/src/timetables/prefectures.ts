/**
 * Japan's prefectures by JIS code (JIS X 0401), the area unit of the area
 * files, and which one a stop is in. The names are those of the gtfs service
 * (gtfs/src/areas/prefectures.ts); the outlines (Natural Earth, public
 * domain) are the rider app's `assets/geo/prefectures.json`, made by its
 * tool/prefecture_outlines.py, so phone and server agree on borders.
 */
import OUTLINES from './prefectures.json' with { type: 'json' };

const NAMES: readonly (readonly [string, string])[] = [
  ['北海道', 'Hokkaido'], ['青森県', 'Aomori'], ['岩手県', 'Iwate'], ['宮城県', 'Miyagi'], ['秋田県', 'Akita'],
  ['山形県', 'Yamagata'], ['福島県', 'Fukushima'], ['茨城県', 'Ibaraki'], ['栃木県', 'Tochigi'], ['群馬県', 'Gunma'],
  ['埼玉県', 'Saitama'], ['千葉県', 'Chiba'], ['東京都', 'Tokyo'], ['神奈川県', 'Kanagawa'], ['新潟県', 'Niigata'],
  ['富山県', 'Toyama'], ['石川県', 'Ishikawa'], ['福井県', 'Fukui'], ['山梨県', 'Yamanashi'], ['長野県', 'Nagano'],
  ['岐阜県', 'Gifu'], ['静岡県', 'Shizuoka'], ['愛知県', 'Aichi'], ['三重県', 'Mie'], ['滋賀県', 'Shiga'],
  ['京都府', 'Kyoto'], ['大阪府', 'Osaka'], ['兵庫県', 'Hyogo'], ['奈良県', 'Nara'], ['和歌山県', 'Wakayama'],
  ['鳥取県', 'Tottori'], ['島根県', 'Shimane'], ['岡山県', 'Okayama'], ['広島県', 'Hiroshima'], ['山口県', 'Yamaguchi'],
  ['徳島県', 'Tokushima'], ['香川県', 'Kagawa'], ['愛媛県', 'Ehime'], ['高知県', 'Kochi'], ['福岡県', 'Fukuoka'],
  ['佐賀県', 'Saga'], ['長崎県', 'Nagasaki'], ['熊本県', 'Kumamoto'], ['大分県', 'Oita'], ['宮崎県', 'Miyazaki'],
  ['鹿児島県', 'Kagoshima'], ['沖縄県', 'Okinawa'],
];

export function prefectureName(areaId: string): { ja: string; en: string } {
  const n = NAMES[Number(areaId.slice(3)) - 1];
  if (!n) throw new Error(`unknown area ${areaId}`);
  return { ja: n[0], en: n[1] };
}

export interface Place { lon: number; lat: number }

/** The outlines are good to about 2 km; a stop on a pier or a small island is still near its prefecture. */
const REACH_M = 10_000;
const METRES_PER_DEGREE = 111_320;

/** Rings of [lon, lat, lon, lat, …] in hundredths of a degree, by area id. */
const RINGS = Object.entries(OUTLINES as Record<string, number[][]>).map(([id, rings]) => {
  // Degrees, wider by REACH_M (a degree of longitude is at least 77 km up to 46° N): outside it no distance is worked out.
  const lon = rings.flatMap((r) => r.filter((_, i) => i % 2 === 0)), lat = rings.flatMap((r) => r.filter((_, i) => i % 2 === 1));
  return { id, rings, west: Math.min(...lon) / 100 - 0.14, east: Math.max(...lon) / 100 + 0.14, south: Math.min(...lat) / 100 - 0.1, north: Math.max(...lat) / 100 + 0.1 };
});

/** Metres to the outline, 0 inside it (flat around the point, exact enough for a few kilometres). */
function distance(rings: readonly number[][], at: Place): number {
  const perLon = METRES_PER_DEGREE * Math.cos((at.lat * Math.PI) / 180);
  const x = (v: number): number => (v / 100 - at.lon) * perLon;
  const y = (v: number): number => (v / 100 - at.lat) * METRES_PER_DEGREE;
  let best = Infinity;
  for (const ring of rings) {
    let inside = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const ax = x(ring[j] ?? 0), ay = y(ring[j + 1] ?? 0), bx = x(ring[i] ?? 0), by = y(ring[i + 1] ?? 0);
      if ((ay > 0) !== (by > 0) && ax + ((bx - ax) * -ay) / (by - ay) > 0) inside = !inside;
      const dx = bx - ax, dy = by - ay;
      const len = dx * dx + dy * dy;
      const t = len === 0 ? 0 : Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len));
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
    if (inside) return 0;
  }
  return best;
}

/** The area id (`jp-28`) of the prefecture a place is in or closest to; null when none is within reach. */
export function areaAt(at: Place): string | null {
  let found: string | null = null;
  let best = REACH_M;
  for (const { id, rings, west, east, south, north } of RINGS) {
    if (at.lon < west || at.lon > east || at.lat < south || at.lat > north) continue;
    const d = distance(rings, at);
    if (d === 0) return id;
    if (d < best) { best = d; found = id; }
  }
  return found;
}

/** The area most of these stops are in (a tie: the lowest code); null when none is in Japan. */
export function areaOf(stops: readonly Place[]): string | null {
  const count = new Map<string, number>();
  for (const s of stops) {
    const id = areaAt(s);
    if (id !== null) count.set(id, (count.get(id) ?? 0) + 1);
  }
  const [first] = [...count].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return first?.[0] ?? null;
}
