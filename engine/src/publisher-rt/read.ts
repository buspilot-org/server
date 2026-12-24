/**
 * Reads what Buspilot uses of a publisher's GTFS-Realtime feed (server#47):
 * trip updates, vehicle positions and alerts, as plain objects.
 *
 * The bytes come from outside, so nothing in them is trusted: the caller
 * limits their size (fetch.ts), and here every length is checked against
 * what is there, the number of messages is limited, groups (never used by
 * GTFS-Realtime) and anything malformed make the whole feed unreadable
 * (`FeedError`). Unknown fields are skipped, as extensions are common.
 *
 * Written here, as gtfs-rt/proto.ts is: one page instead of a protobuf
 * runtime. The tests write feeds with the official package and read
 * recorded ones. Field numbers: https://gtfs.org/documentation/realtime/proto/
 */

/** The feed can't be used: too large, malformed, or not GTFS-Realtime. */
export class FeedError extends Error {
  override name = 'FeedError';
}

/** Most messages (entities, stop times, translations, …) read from one feed. */
export const MAX_MESSAGES = 300_000;

export interface RtTrip {
  tripId?: string;
  startTime?: string;
  startDate?: string;
  /** 0 scheduled, 1 added, 2 unscheduled, 3 canceled, 5 replacement, 6 duplicated, 7 deleted, 8 new. */
  scheduleRelationship?: number;
  routeId?: string;
  directionId?: number;
}
export interface RtEvent { delay?: number; time?: number }
export interface RtStopTime {
  stopSequence?: number;
  arrival?: RtEvent;
  departure?: RtEvent;
  stopId?: string;
  /** 0 scheduled, 1 skipped, 2 no data, 3 unscheduled. */
  scheduleRelationship?: number;
}
export interface RtTripUpdate { trip?: RtTrip; stopTimeUpdate: RtStopTime[]; timestamp?: number; delay?: number }
export interface RtVehicle {
  trip?: RtTrip;
  position?: { latitude?: number; longitude?: number; bearing?: number; speed?: number };
  currentStopSequence?: number;
  /** 0 incoming at, 1 stopped at, 2 in transit to. */
  currentStatus?: number;
  timestamp?: number;
  stopId?: string;
  vehicle?: { id?: string };
}
export interface RtText { translation: { text?: string; language?: string }[] }
export interface RtAlert {
  activePeriod: { start?: number; end?: number }[];
  informedEntity: { agencyId?: string; routeId?: string; routeType?: number; trip?: RtTrip; stopId?: string; directionId?: number }[];
  cause?: number;
  effect?: number;
  url?: RtText;
  headerText?: RtText;
  descriptionText?: RtText;
}
export interface RtEntity { id?: string; isDeleted?: number; tripUpdate?: RtTripUpdate; vehicle?: RtVehicle; alert?: RtAlert }
export interface RtFeed {
  header: { gtfsRealtimeVersion?: string; incrementality?: number; timestamp?: number };
  entity: RtEntity[];
}

type Field =
  | { name: string; type: 'string' | 'int' | 'float' | 'stamp' }
  | { name: string; type: 'message'; of: Schema; many: boolean };
type Schema = Readonly<Record<number, Field>>;

const str = (name: string): Field => ({ name, type: 'string' });
/** int32, int64, uint32, uint64, bool and enums: all varints. */
const int = (name: string): Field => ({ name, type: 'int' });
/** When something was said: 0, as some write for "not known", is left out. */
const stamp = (name: string): Field => ({ name, type: 'stamp' });
const float = (name: string): Field => ({ name, type: 'float' });
const one = (name: string, of: Schema): Field => ({ name, type: 'message', of, many: false });
const many = (name: string, of: Schema): Field => ({ name, type: 'message', of, many: true });

const TRIP: Schema = { 1: str('tripId'), 2: str('startTime'), 3: str('startDate'), 4: int('scheduleRelationship'), 5: str('routeId'), 6: int('directionId') };
const EVENT: Schema = { 1: int('delay'), 2: int('time') };
const TEXT: Schema = { 1: many('translation', { 1: str('text'), 2: str('language') }) };
const FEED: Schema = {
  1: one('header', { 1: str('gtfsRealtimeVersion'), 2: int('incrementality'), 3: stamp('timestamp') }),
  2: many('entity', {
    1: str('id'),
    2: int('isDeleted'),
    3: one('tripUpdate', {
      1: one('trip', TRIP),
      2: many('stopTimeUpdate', { 1: int('stopSequence'), 2: one('arrival', EVENT), 3: one('departure', EVENT), 4: str('stopId'), 5: int('scheduleRelationship') }),
      4: stamp('timestamp'),
      5: int('delay'),
    }),
    4: one('vehicle', {
      1: one('trip', TRIP),
      2: one('position', { 1: float('latitude'), 2: float('longitude'), 3: float('bearing'), 5: float('speed') }),
      3: int('currentStopSequence'),
      4: int('currentStatus'),
      5: stamp('timestamp'),
      7: str('stopId'),
      8: one('vehicle', { 1: str('id') }),
    }),
    5: one('alert', {
      1: many('activePeriod', { 1: int('start'), 2: int('end') }),
      5: many('informedEntity', { 1: str('agencyId'), 2: str('routeId'), 3: int('routeType'), 4: one('trip', TRIP), 5: str('stopId'), 6: int('directionId') }),
      6: int('cause'),
      7: int('effect'),
      8: one('url', TEXT),
      10: one('headerText', TEXT),
      11: one('descriptionText', TEXT),
    }),
  }),
};

// Lenient: one text cut inside a character must not cost the whole feed. An id read wrongly matches nothing.
const utf8 = new TextDecoder('utf-8');

class Reader {
  readonly #b: Buffer;
  #at = 0;
  #messages = 0;

  constructor(b: Buffer) {
    this.#b = b;
  }

  /** A varint as a signed 64-bit number; beyond 2^53 it is only roughly right (no field needs that). */
  #varint(end: number): number {
    let low = 0;
    let high = 0;
    for (let n = 0; n < 10; n++) {
      if (this.#at >= end) throw new FeedError('cut off inside a number');
      const byte = this.#b[this.#at++] ?? 0;
      const bits = byte & 0x7f;
      if (n < 4) low += bits * 2 ** (7 * n);
      else if (n === 4) {
        low += (bits & 0x0f) * 2 ** 28;
        high += bits >> 4;
      } else high += bits * 2 ** (7 * n - 32);
      if (byte < 0x80) {
        high %= 2 ** 32;
        return (high >= 2 ** 31 ? high - 2 ** 32 : high) * 2 ** 32 + low;
      }
    }
    throw new FeedError('a number longer than 10 bytes');
  }

  #length(end: number): number {
    const n = this.#varint(end);
    if (n < 0 || n > end - this.#at) throw new FeedError('a length beyond the end');
    return n;
  }

  #skip(wire: number, end: number): void {
    if (wire === 0) this.#varint(end);
    else {
      const n = wire === 1 ? 8 : wire === 2 ? this.#length(end) : wire === 5 ? 4 : -1;
      if (n < 0) throw new FeedError(`wire type ${String(wire)}`);
      if (n > end - this.#at) throw new FeedError('cut off');
      this.#at += n;
    }
  }

  message(schema: Schema, end = this.#b.length): Record<string, unknown> {
    if (++this.#messages > MAX_MESSAGES) throw new FeedError(`more than ${String(MAX_MESSAGES)} messages`);
    const out: Record<string, unknown> = {};
    for (const f of Object.values(schema)) if (f.type === 'message' && f.many) out[f.name] = [];
    while (this.#at < end) {
      const tag = this.#varint(end);
      if (tag < 8 || tag > 0xffffffff) throw new FeedError('a bad field number');
      const wire = tag % 8;
      const field = schema[Math.floor(tag / 8)];
      if (field?.type === 'int' && wire === 0) out[field.name] = this.#varint(end);
      else if (field?.type === 'stamp' && wire === 0) {
        const at = this.#varint(end);
        if (at > 0) out[field.name] = at;
      } else if (field?.type === 'float' && wire === 5) {
        if (end - this.#at < 4) throw new FeedError('cut off inside a number');
        out[field.name] = this.#b.readFloatLE(this.#at);
        this.#at += 4;
      } else if (field?.type === 'string' && wire === 2) {
        const stop = this.#length(end) + this.#at;
        out[field.name] = utf8.decode(this.#b.subarray(this.#at, stop));
        this.#at = stop;
      } else if (field?.type === 'message' && wire === 2) {
        const value = this.message(field.of, this.#length(end) + this.#at);
        if (field.many) (out[field.name] as unknown[]).push(value);
        else out[field.name] = value;
      } else if (field) throw new FeedError(`${field.name} has wire type ${String(wire)}`);
      else this.#skip(wire, end);
    }
    return out;
  }
}

/** Reads a feed, or throws `FeedError`. Only full datasets: a difference to an earlier feed can't be used alone. */
export function readFeed(bytes: Buffer): RtFeed {
  const feed = new Reader(bytes).message(FEED) as unknown as Partial<RtFeed> & { entity: RtEntity[] };
  // Something else (an error page, an empty file) has no header with a version.
  if (feed.header?.gtfsRealtimeVersion === undefined) throw new FeedError('no GTFS-Realtime header');
  if ((feed.header.incrementality ?? 0) !== 0) throw new FeedError('not a full dataset');
  return { header: feed.header, entity: feed.entity.filter((e) => (e.isDeleted ?? 0) === 0) };
}
