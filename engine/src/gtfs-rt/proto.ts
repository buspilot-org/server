/**
 * The part of GTFS-Realtime 2.0 that Buspilot writes (server#45), as plain
 * objects (also the JSON debug view), and their protobuf encoding.
 *
 * Written here, as it is one page: the official package brings a protobuf
 * runtime and its command line tools. The tests read the result with that
 * package. Field numbers: https://gtfs.org/documentation/realtime/proto/
 */

export interface TripDescriptor { tripId: string; startDate: string; scheduleRelationship: 'SCHEDULED' | 'CANCELED'; routeId: string }
export interface StopTimeEvent { time: number }
export interface StopTimeUpdate {
  stopSequence: number;
  arrival?: StopTimeEvent;
  departure?: StopTimeEvent;
  stopId: string;
  scheduleRelationship: 'SCHEDULED' | 'NO_DATA';
}
export interface TripUpdate { trip: TripDescriptor; stopTimeUpdate: StopTimeUpdate[]; vehicle?: { id: string }; timestamp: number }
export interface VehiclePosition {
  trip: TripDescriptor;
  position: { latitude: number; longitude: number; bearing?: number; speed: number };
  currentStopSequence?: number;
  currentStatus?: 'STOPPED_AT' | 'IN_TRANSIT_TO';
  timestamp: number;
  stopId?: string;
  vehicle: { id: string };
}
export interface TranslatedString { translation: { text: string; language: string }[] }
export interface Alert {
  activePeriod: { start: number; end?: number }[];
  informedEntity: ({ routeId: string } | { trip: TripDescriptor })[];
  cause: 'UNKNOWN_CAUSE';
  effect: 'REDUCED_SERVICE' | 'SIGNIFICANT_DELAYS';
  headerText: TranslatedString;
  descriptionText?: TranslatedString;
}
export interface FeedEntity { id: string; tripUpdate?: TripUpdate; vehicle?: VehiclePosition; alert?: Alert }
export interface FeedMessage {
  header: { gtfsRealtimeVersion: '2.0'; incrementality: 'FULL_DATASET'; timestamp: number; feedVersion: string };
  entity: FeedEntity[];
}

type Field =
  | { no: number; type: 'string' | 'varint' | 'float' }
  | { no: number; type: 'enum'; values: Record<string, number> }
  | { no: number; type: 'message'; of: Schema };
type Schema = Record<string, Field>;

const str = (no: number): Field => ({ no, type: 'string' });
const int = (no: number): Field => ({ no, type: 'varint' });
const float = (no: number): Field => ({ no, type: 'float' });
const oneOf = (no: number, values: Record<string, number>): Field => ({ no, type: 'enum', values });
const msg = (no: number, of: Schema): Field => ({ no, type: 'message', of });

const TRIP: Schema = { tripId: str(1), startDate: str(3), scheduleRelationship: oneOf(4, { SCHEDULED: 0, CANCELED: 3 }), routeId: str(5) };
const VEHICLE: Schema = { id: str(1) };
const EVENT: Schema = { time: int(2) };
const TEXT: Schema = { translation: msg(1, { text: str(1), language: str(2) }) };
const FEED: Schema = {
  header: msg(1, { gtfsRealtimeVersion: str(1), incrementality: oneOf(2, { FULL_DATASET: 0 }), timestamp: int(3), feedVersion: str(4) }),
  entity: msg(2, {
    id: str(1),
    tripUpdate: msg(3, {
      trip: msg(1, TRIP),
      stopTimeUpdate: msg(2, {
        stopSequence: int(1), arrival: msg(2, EVENT), departure: msg(3, EVENT), stopId: str(4),
        scheduleRelationship: oneOf(5, { SCHEDULED: 0, NO_DATA: 2 }),
      }),
      vehicle: msg(3, VEHICLE),
      timestamp: int(4),
    }),
    vehicle: msg(4, {
      trip: msg(1, TRIP),
      position: msg(2, { latitude: float(1), longitude: float(2), bearing: float(3), speed: float(5) }),
      currentStopSequence: int(3),
      currentStatus: oneOf(4, { STOPPED_AT: 1, IN_TRANSIT_TO: 2 }),
      timestamp: int(5),
      stopId: str(7),
      vehicle: msg(8, VEHICLE),
    }),
    alert: msg(5, {
      activePeriod: msg(1, { start: int(1), end: int(2) }),
      informedEntity: msg(5, { routeId: str(2), trip: msg(4, TRIP) }),
      cause: oneOf(6, { UNKNOWN_CAUSE: 1 }),
      effect: oneOf(7, { REDUCED_SERVICE: 2, SIGNIFICANT_DELAYS: 3 }),
      headerText: msg(10, TEXT),
      descriptionText: msg(11, TEXT),
    }),
  }),
};

/** A whole number from 0 (times in seconds need more than 32 bits). */
function varint(n: number): Buffer {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`not a protobuf unsigned integer: ${String(n)}`);
  const bytes: number[] = [];
  let rest = n;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

const VARINT = 0;
const LENGTH_DELIMITED = 2;
const FIXED32 = 5;

function encode(schema: Schema, value: object): Buffer {
  const out: Buffer[] = [];
  const delimited = (no: number, content: Buffer): void => { out.push(varint(no * 8 + LENGTH_DELIMITED), varint(content.length), content); };
  for (const [name, v] of Object.entries(value) as [string, unknown][]) {
    if (v === undefined) continue;
    const field = schema[name];
    if (!field) throw new Error(`not a GTFS-Realtime field here: ${name}`);
    for (const item of Array.isArray(v) ? v as unknown[] : [v]) {
      switch (field.type) {
        case 'string': delimited(field.no, Buffer.from(String(item), 'utf8')); break;
        case 'message': delimited(field.no, encode(field.of, item as object)); break;
        case 'varint': out.push(varint(field.no * 8 + VARINT), varint(item as number)); break;
        case 'enum': {
          const n = field.values[item as string];
          if (n === undefined) throw new Error(`${name}: unknown value ${String(item)}`);
          out.push(varint(field.no * 8 + VARINT), varint(n));
          break;
        }
        case 'float': {
          const b = Buffer.alloc(4);
          b.writeFloatLE(item as number);
          out.push(varint(field.no * 8 + FIXED32), b);
        }
      }
    }
  }
  return Buffer.concat(out);
}

export const encodeFeed = (feed: FeedMessage): Buffer => encode(FEED, feed);
