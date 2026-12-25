/**
 * Asks the operator's own Valhalla for routes (server#124). Everything here
 * may fail or be slow without anyone noticing but /healthz: callers never
 * wait for an answer (road-times.ts asks and goes on with the straight line).
 *
 * - At most `maxParallel` requests at a time and `maxWaiting` waiting; more
 *   are refused at once.
 * - Each request ends after `timeoutMs`, also while its body trickles in.
 * - After `failuresToPause` failures in a row nothing is asked until /status
 *   answers again (looked at every `probeDownMs`, else every `probeUpMs`).
 * - Requests carry coordinates only, in the body (POST). Neither they nor
 *   error texts of the service are logged: they could hold coordinates.
 */
import type { LonLat } from '../geo/plane.ts';
import type { Logger } from '../log.ts';
import type { RoadRoute } from './valhalla.ts';
import { readRoute, routeRequest } from './valhalla.ts';

export interface RoutingLimits {
  timeoutMs: number;
  maxParallel: number;
  maxWaiting: number;
  maxBytes: number;
  failuresToPause: number;
  probeUpMs: number;
  probeDownMs: number;
}

export const defaultRoutingLimits: RoutingLimits = {
  timeoutMs: 3000, maxParallel: 2, maxWaiting: 200, maxBytes: 512 * 1024, failuresToPause: 3, probeUpMs: 60_000, probeDownMs: 15_000,
};

/**
 * `none`: the service answered, but knows no usable route (a place outside
 * its data, a ferry, nonsense). `failed`: no answer. `notAsked`: paused, or
 * too many waiting. After these two another try later may work.
 */
export type RouteAnswer = { kind: 'route'; route: RoadRoute } | { kind: 'none' } | { kind: 'failed' } | { kind: 'notAsked' };

export interface RouteSource {
  /** False: down, so nothing is worth waiting for. */
  readonly up: boolean;
  /** Never throws and never rejects. */
  route(from: LonLat, to: LonLat, opts: { avoidTolls: boolean }): Promise<RouteAnswer>;
}

export interface RoutingState {
  /** The last look at the service was answered; null: not looked yet. */
  answering: boolean | null;
  routes: number;
  noRoute: number;
  failures: number;
  /** Not asked: the service was down, or too many requests were waiting. */
  notAsked: number;
}

export class RoutingClient implements RouteSource {
  readonly #url: string;
  readonly #limits: RoutingLimits;
  readonly #fetch: typeof fetch;
  readonly #log: Logger;
  readonly #waiting: (() => void)[] = [];
  #running = 0;
  #failuresInARow = 0;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  /** What the log said last: it tells of a change once, not with every try. */
  #told: boolean | null = null;
  /** The first look at the service has ended. */
  readonly #looked: Promise<void>;
  #endFirstLook: () => void = () => { /* set below */ };
  readonly state: RoutingState = { answering: null, routes: 0, noRoute: 0, failures: 0, notAsked: 0 };

  constructor(opts: { url: string; log: Logger; limits?: Partial<RoutingLimits>; fetch?: typeof fetch }) {
    this.#url = opts.url.replace(/\/+$/, '');
    this.#limits = { ...defaultRoutingLimits, ...opts.limits };
    this.#fetch = opts.fetch ?? fetch;
    this.#log = opts.log;
    this.#looked = new Promise((r) => { this.#endFirstLook = r; });
  }

  get up(): boolean {
    return this.state.answering !== false;
  }

  /** Looks at the service now and from time to time; nothing waits for it. */
  start(): void {
    void this.#probe();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#endFirstLook();
    for (const go of this.#waiting.splice(0)) go();
  }

  async route(from: LonLat, to: LonLat, opts: { avoidTolls: boolean }): Promise<RouteAnswer> {
    // Right after the start: the first look takes a moment, and the time limit at most.
    if (this.state.answering === null) await this.#looked;
    // Down: the straight line, without a request.
    if (this.#isDown() || this.#stopped || this.#waiting.length >= this.#limits.maxWaiting) {
      this.state.notAsked++;
      return { kind: 'notAsked' };
    }
    // One that waited takes over the place of the one that ended.
    if (this.#running >= this.#limits.maxParallel) await new Promise<void>((go) => this.#waiting.push(go));
    else this.#running++;
    try {
      // It may have gone down while this one waited.
      if (this.#isDown() || this.#hasStopped()) {
        this.state.notAsked++;
        return { kind: 'notAsked' };
      }
      return await this.#ask(from, to, opts.avoidTolls);
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running--;
    }
  }

  #hasStopped(): boolean {
    return this.#stopped;
  }

  #isDown(): boolean {
    return this.state.answering !== true;
  }

  async #ask(from: LonLat, to: LonLat, avoidTolls: boolean): Promise<RouteAnswer> {
    let route: RoadRoute | null;
    try {
      const res = await this.#request('/route', JSON.stringify(routeRequest(from, to, avoidTolls)));
      // 400: it answered that there is no route (or no road near a place).
      if (res.status !== 200 && res.status !== 400) throw new Error('unexpected status');
      route = res.status === 200 ? readRoute(res.body, from, to) : null;
    } catch {
      this.state.failures++;
      this.#failuresInARow++;
      if (this.#failuresInARow >= this.#limits.failuresToPause && !this.#isDown()) this.#setAnswering(false);
      return { kind: 'failed' };
    }
    this.#failuresInARow = 0;
    if (this.#told === false) this.#tell(true);
    if (route === null) {
      this.state.noRoute++;
      return { kind: 'none' };
    }
    this.state.routes++;
    return { kind: 'route', route };
  }

  async #request(path: string, body?: string): Promise<{ status: number; body: unknown }> {
    const res = await this.#fetch(this.#url + path, {
      ...(body === undefined ? {} : { method: 'POST', body, headers: { 'content-type': 'application/json' } }),
      signal: AbortSignal.timeout(this.#limits.timeoutMs),
      // Never sent on to another place.
      redirect: 'error',
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (res.body) {
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > this.#limits.maxBytes) throw new Error('answer too large');
        chunks.push(chunk);
      }
    }
    return { status: res.status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
  }

  async #probe(): Promise<void> {
    let ok: boolean;
    try {
      const { status, body } = await this.#request('/status');
      // It answers without readable tiles too, then with their time as 0.
      const built = (body as { tileset_last_modified?: unknown } | null)?.tileset_last_modified;
      ok = status === 200 && typeof built === 'number' && built > 0;
    } catch {
      ok = false;
    }
    if (this.#stopped) return;
    if (ok) this.#failuresInARow = 0;
    this.#setAnswering(ok);
    this.#endFirstLook();
    this.#plan();
  }

  #plan(): void {
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#stopped) return;
    this.#timer = setTimeout(() => { void this.#probe(); }, this.state.answering === true ? this.#limits.probeUpMs : this.#limits.probeDownMs);
    this.#timer.unref();
  }

  #setAnswering(ok: boolean): void {
    if (this.state.answering === ok) return;
    this.state.answering = ok;
    // After a failure it "answers" only once a route has come: /status may answer while /route does not.
    if (!ok && this.#told !== false) this.#tell(false);
    else if (ok && this.#told === null) this.#tell(true);
    if (!ok) this.#plan();
  }

  #tell(answers: boolean): void {
    this.#told = answers;
    if (answers) this.#log.info('routing service answers');
    else this.#log.warn('routing service does not answer: arrival times without a plan use the straight line');
  }
}
