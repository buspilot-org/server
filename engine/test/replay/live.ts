/**
 * Live API test helpers: a signer for Supabase-like access tokens with a
 * fake JWKS endpoint, and an in-memory LiveStore whose snapshot follows a
 * replay Scenario (operator, route, stops, trips and their state in the
 * memory store) plus access rows set by the test.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { TokenVerifier } from '../../src/live/auth.ts';
import type { LiveInstanceRow, LivePart, LiveSnapshot, LiveStore, Visibility } from '../../src/live/types.ts';
import { LIVE_PARTS } from '../../src/live/types.ts';
import { OPERATOR, PATTERN, ROUTE, TZ, type Scenario } from './harness.ts';

export const SUPABASE_URL = 'http://supabase.test';
export const ISSUER = `${SUPABASE_URL}/auth/v1`;

export class TokenSigner {
  readonly kid = randomUUID();
  readonly #private: KeyObject;
  readonly #public: KeyObject;
  /** How often the JWKS was fetched. */
  fetches = 0;
  /** Make the JWKS endpoint fail (outage). */
  failFetch = false;

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.#private = privateKey;
    this.#public = publicKey;
  }

  jwks(): unknown {
    return { keys: [{ ...this.#public.export({ format: 'jwk' }), kid: this.kid, alg: 'ES256', use: 'sig', key_ops: ['verify'] }] };
  }

  verifier(now: () => Date = () => new Date()): TokenVerifier {
    return new TokenVerifier({
      supabaseUrl: SUPABASE_URL,
      now,
      fetcher: (url) => {
        this.fetches++;
        if (this.failFetch) return Promise.reject(new Error('unreachable'));
        if (url !== `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) return Promise.reject(new Error(`unexpected URL ${url}`));
        return Promise.resolve(this.jwks());
      },
    });
  }

  /** A signed ES256 token for `sub`, valid for an hour from `now`. */
  token(sub: string, over: Record<string, unknown> = {}, header: Record<string, unknown> = {}, now = new Date()): string {
    const iat = Math.floor(now.getTime() / 1000);
    const h = Buffer.from(JSON.stringify({ alg: 'ES256', kid: this.kid, typ: 'JWT', ...header })).toString('base64url');
    const p = Buffer.from(JSON.stringify({
      iss: ISSUER, aud: 'authenticated', role: 'authenticated', sub, iat, exp: iat + 3600, is_anonymous: true, ...over,
    })).toString('base64url');
    const s = sign('sha256', Buffer.from(`${h}.${p}`), { key: this.#private, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    return `${h}.${p}.${s}`;
  }
}

export const OPERATOR_SLUG = 'demo-op';
export const ROUTE_SLUG = 'line-a';
export const AUDIENCE = 'audience-1';
export const stopId = (sequence: number): string => `00000000-0000-4000-8000-0000000005${String(sequence).padStart(2, '0')}`;

/** Access rows and route settings a test changes; the rest follows the scenario. */
export interface LiveExtras {
  visibility: Visibility | null;
  defaultVisibility: Visibility;
  active: boolean;
  memberships: LiveSnapshot['memberships'];
  audienceRoutes: LiveSnapshot['audienceRoutes'];
  staffRoles: LiveSnapshot['staffRoles'];
  driverVehicles: LiveSnapshot['driverVehicles'];
  tripAudiences: LiveSnapshot['tripAudiences'];
  subscriptions: LiveSnapshot['subscriptions'];
  followedStops: LiveSnapshot['followedStops'];
  routeSlugHistory: LiveSnapshot['routeSlugHistory'];
  stopSlugHistory: LiveSnapshot['stopSlugHistory'];
  readableNames: LiveSnapshot['readableNames'];
  printSheets: LiveSnapshot['printSheets'];
  publicCodes: LiveSnapshot['publicCodes'];
  catalogVersions: LiveSnapshot['catalogVersions'];
  /** Live trips (and other instances) not in the scenario. */
  instances: LiveSnapshot['instances'];
  stops: LiveSnapshot['stops'];
  /** Routes besides the scenario's, without patterns. */
  routes: LiveSnapshot['routes'];
}

export class MemoryLiveStore implements LiveStore {
  readonly s: Scenario;
  extras: LiveExtras;
  loads = 0;
  /** Parts asked for, per load. */
  partsLoaded: LivePart[][] = [];
  /** Trip instance ids asked for, per loadLiveInstances (server#241). */
  instancesLoaded: string[][] = [];
  failNext = 0;
  /** Make every load fail (e.g. a missing migration). */
  failAlways = false;
  /** Make loads that include this part fail (e.g. one broken query). */
  failPart: LivePart | null = null;
  #notify: ((payload: string) => void) | null = null;
  #reconnect: (() => void) | null = null;

  constructor(s: Scenario, extras: Partial<LiveExtras> = {}) {
    this.s = s;
    this.extras = {
      visibility: null, defaultVisibility: 'invited_eta', active: true, routes: [],
      memberships: [], audienceRoutes: [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: false }],
      staffRoles: [], driverVehicles: [], tripAudiences: [], subscriptions: [], followedStops: [], instances: [], stops: [],
      routeSlugHistory: [], stopSlugHistory: [], readableNames: [], printSheets: [], publicCodes: [], catalogVersions: [],
      ...extras,
    };
  }

  /** Always returns everything (a superset of the parts asked for). */
  loadLiveSnapshot(parts: readonly LivePart[] = LIVE_PARTS): Promise<LiveSnapshot> {
    this.loads++;
    this.partsLoaded.push([...parts]);
    if (this.failAlways || (this.failPart !== null && parts.includes(this.failPart))) {
      return Promise.reject(new Error('relation "public.route" has no column "slug"'));
    }
    if (this.failNext > 0) {
      this.failNext--;
      return Promise.reject(new Error('simulated database failure'));
    }
    return Promise.resolve(this.#snapshot());
  }

  #snapshot(): LiveSnapshot {
    const s = this.s;
    const e = this.extras;
    const rows = s.store.rows;
    // A place served twice (a loop) is one stop: the first sequence there names it.
    const idOf = (seq: number): string => {
      const at = s.def.stops.find((x) => x.sequence === seq)?.at;
      const first = s.def.stops.find((x) => at !== undefined && x.at.x === at.x && x.at.y === at.y);
      return stopId(first?.sequence ?? seq);
    };
    return structuredClone({
      loadedAt: s.clock.now(),
      operators: [{ id: OPERATOR, slug: OPERATOR_SLUG, name: { en: 'Demo operator' }, timezone: TZ, defaultVisibility: e.defaultVisibility }],
      routes: [{
        id: ROUTE, operatorId: OPERATOR, slug: ROUTE_SLUG, name: { en: 'Line A' }, shortName: 'A', color: '1E6FD9', textColor: 'FFFFFF',
        visibility: e.visibility, active: e.active,
      }, ...e.routes],
      stops: [
        ...s.def.stops.filter((st) => idOf(st.sequence) === stopId(st.sequence)).map((st) => {
          const ll = s.plane.toLonLat(st.at);
          return { id: stopId(st.sequence), operatorId: OPERATOR, slug: `stop-${st.sequence}`, name: { en: `Stop ${st.sequence}` }, lon: ll.lon, lat: ll.lat };
        }),
        ...e.stops,
      ],
      patterns: [{ id: PATTERN, operatorId: OPERATOR, routeId: ROUTE }],
      patternStops: s.def.stops.map((st) => ({
        patternId: PATTERN, sequence: st.sequence, stopId: idOf(st.sequence), arrivalOffsetS: st.arrivalOffsetS, departureOffsetS: st.departureOffsetS,
      })),
      trips: rows.instances.filter((i) => i.kind === 'scheduled').map((i) => ({
        id: i.tripId ?? '', patternId: PATTERN, startTimeS: i.startTimeS ?? 0, headsign: { en: 'School' }, vehicleId: i.defaultVehicleId,
      })),
      instances: [
        ...rows.instances.filter((i) => i.kind === 'scheduled').map((i) => ({
          id: i.id, operatorId: OPERATOR, kind: 'scheduled' as const, tripId: i.tripId, patternId: PATTERN, routeId: ROUTE,
          serviceDate: i.serviceDate, status: i.status, vehicleId: i.vehicleId, visibleUntil: null, title: null, plannedStart: null,
          startedAt: i.startedAt, endedAt: i.endedAt, offRouteSince: i.offRouteSince, stopEvents: [...i.stopEvents], plannedStops: [],
        })),
        ...e.instances,
      ],
      staffRoles: e.staffRoles,
      driverVehicles: e.driverVehicles,
      memberships: e.memberships,
      audienceRoutes: e.audienceRoutes,
      tripAudiences: e.tripAudiences,
      subscriptions: e.subscriptions,
      followedStops: e.followedStops,
      routeSlugHistory: e.routeSlugHistory,
      stopSlugHistory: e.stopSlugHistory,
      readableNames: e.readableNames,
      printSheets: e.printSheets, importedOperatorIds: [],
      publicCodes: e.publicCodes,
      catalogVersions: e.catalogVersions,
    } satisfies LiveSnapshot);
  }

  /** The trip instances of a full load with these ids (the scenario's and `extras.instances`). */
  loadLiveInstances(ids: readonly string[]): Promise<LiveInstanceRow[]> {
    this.instancesLoaded.push([...ids]);
    if (this.failAlways || this.failPart === 'trips') return Promise.reject(new Error('relation "public.trip_instance" does not exist'));
    if (this.failNext > 0) {
      this.failNext--;
      return Promise.reject(new Error('simulated database failure'));
    }
    const wanted = new Set(ids);
    return Promise.resolve(this.#snapshot().instances.filter((i) => wanted.has(i.id)));
  }

  listenLiveChanges(onChange: (payload: string) => void, onReconnect: () => void): Promise<() => Promise<void>> {
    this.#notify = onChange;
    this.#reconnect = onReconnect;
    return Promise.resolve(() => {
      this.#notify = null;
      this.#reconnect = null;
      return Promise.resolve();
    });
  }

  /** Simulates LISTEN connecting again (notifications may have been missed). */
  reconnect(): void {
    this.#reconnect?.();
  }

  /** Simulates a NOTIFY on buspilot_live with the table (or `trip_instance:<id>`) as payload. */
  notify(payload = 'membership'): void {
    this.#notify?.(payload);
  }
}

/** Reads an SSE response incrementally. */
export class SseReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #decoder = new TextDecoder();
  text = '';
  done = false;

  constructor(res: Response) {
    assert.ok(res.body);
    this.#reader = res.body.getReader();
  }

  async until(pred: (text: string) => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!pred(this.text)) {
      if (this.done) throw new Error(`stream ended; got:\n${this.text}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout; got:\n${this.text}`);
      const chunk = await Promise.race([this.#reader.read(), new Promise<null>((r) => setTimeout(() => { r(null); }, left))]);
      if (chunk === null) continue;
      if (chunk.done) this.done = true;
      else this.text += this.#decoder.decode(chunk.value, { stream: true });
    }
  }

  events(name: string): unknown[] {
    return [...this.text.matchAll(new RegExp(`event: ${name}\\ndata: (.*)\\n\\n`, 'g'))].map((m) => JSON.parse(m[1] ?? 'null') as unknown);
  }

  async cancel(): Promise<void> {
    await this.#reader.cancel();
  }
}
