/**
 * The topic stream (server#253): one Server-Sent Events connection per app,
 * `GET /v1/live/stream?topics=<topic>,<topic>`, instead of one stream per
 * route or trip. Topics (README "Topic stream"):
 *
 * - `route:<id or ref>`, `trip:<trip instance id>`: the same events and
 *   payloads as `/v1/live/routes/:id/stream` and `/v1/live/trips/:id/stream`
 *   (same views, same ContentDiffer), with the topic added;
 * - `operator:<id>`: the operator's catalog versions (server#253, step 1),
 *   sent when they change; only for Office operators the viewer may see
 *   (private.can_see_operator), others answer exactly like unknown ones;
 * - `me`: hashes of the viewer's own access and follows (AccessIndex
 *   .viewerKeys), sent when they change, so the app reloads them.
 *
 * Access is checked for every topic on every rebuild: a topic the viewer may
 * no longer see gets one `event: gone` (`not_found`, or `trip_ended` for a
 * trip that is over) and is dropped; the connection stays for the others,
 * and ends with `not_found` when none is left. The list is fixed for the
 * connection: to change it, the app opens a new stream and closes the old.
 *
 * Work per change is in the topics it concerns (indexes by route and trip
 * id); a reload of a part rebuilds every topic of every open topic stream,
 * as it does for the single streams, and computes `me` only for viewers
 * with an open stream.
 */
import type { LiveHub } from './hub.ts';
import { idOf, isIdOrRef, isUuid, isRef } from './ids.ts';
import type { EndReason, SseMessage, SsePull, SseSource } from './streams.ts';
import { ContentDiffer, hashOf } from './streams.ts';
import type { CatalogVersions } from './types.ts';
import { OPERATOR_ID } from './versions.ts';
import type { ViewContext, Viewer } from './views.ts';
import { FORMAT_VERSION, routeView, tripOnlyView } from './views.ts';

/** At most this many topics per stream. */
export const MAX_TOPICS = 100;

export type Topic =
  | { kind: 'me'; name: 'me' }
  | { kind: 'operator'; name: string; id: string }
  | { kind: 'route'; name: string; raw: string }
  | { kind: 'trip'; name: string; id: string };

const ZERO: CatalogVersions = Object.freeze({ timetable: 0, places: 0, posts: 0 });

/**
 * The topics of `?topics=`, without duplicates, in their canonical names
 * (uuids in lower case, refs as sent): what the events carry in `topic`. A
 * string is the error for a 400: missing or empty list, an empty entry, more
 * than MAX_TOPICS, an unknown kind or a malformed id.
 */
export function parseTopics(raw: string | undefined): Topic[] | string {
  if (raw === undefined || raw === '') return 'topics: 1 to 100 topics, separated by commas';
  const parts = raw.split(',');
  if (parts.length > MAX_TOPICS) return `topics: at most ${String(MAX_TOPICS)}`;
  const topics = new Map<string, Topic>();
  for (const part of parts) {
    const sep = part.indexOf(':');
    const kind = sep < 0 ? part : part.slice(0, sep);
    const id = sep < 0 ? null : part.slice(sep + 1);
    let topic: Topic | null = null;
    switch (kind) {
      case 'me':
        if (id === null) topic = { kind: 'me', name: 'me' };
        break;
      case 'operator':
        if (id !== null && OPERATOR_ID.test(id.toLowerCase())) topic = { kind: 'operator', name: `operator:${id.toLowerCase()}`, id: id.toLowerCase() };
        break;
      case 'route':
        if (id !== null && isIdOrRef(id)) {
          const canonical = isRef(id) ? id : id.toLowerCase();
          topic = { kind: 'route', name: `route:${canonical}`, raw: canonical };
        }
        break;
      case 'trip':
        if (id !== null && isUuid(id.toLowerCase())) topic = { kind: 'trip', name: `trip:${id.toLowerCase()}`, id: id.toLowerCase() };
        break;
      default:
        return `topics: unknown kind ${JSON.stringify(kind.slice(0, 20))} (me, operator:<id>, route:<id or ref>, trip:<id>)`;
    }
    if (topic === null) return `topics: malformed ${JSON.stringify(part.slice(0, 80))}`;
    topics.set(topic.name, topic);
  }
  return [...topics.values()];
}

interface TopicState {
  topic: Topic;
  /** route: the route id (a ref is resolved once, at the start); undefined: unknown ref. */
  routeId?: string | undefined;
  differ: ContentDiffer;
  /** operator: the counters last sent; me: the hashes last sent. */
  last: string | null;
  dirty: boolean;
}

export type GoneReason = Extract<EndReason, 'not_found' | 'trip_ended'>;

/** A short hash of a viewer's own keys (sha1, base64url, 16 characters): compared, never decoded. */
function shortHash(s: string): string {
  return hashOf(s).slice(0, 16);
}

/** The content of one topic stream: what changed in its topics since the last pull. */
export class TopicSource implements Pick<SseSource, 'pull' | 'subscribe'> {
  readonly #hub: LiveHub;
  readonly #viewer: Viewer & { uid: string };
  readonly #states = new Map<string, TopicState>();
  readonly #byRoute = new Map<string, TopicState[]>();
  readonly #byTrip = new Map<string, TopicState[]>();

  /** `ctx` resolves route refs once, as the single route stream does. */
  constructor(hub: LiveHub, viewer: Viewer & { uid: string }, topics: readonly Topic[], ctx: ViewContext) {
    this.#hub = hub;
    this.#viewer = viewer;
    for (const topic of topics) {
      const state: TopicState = { topic, differ: new ContentDiffer(topic.kind === 'route'), last: null, dirty: true };
      if (topic.kind === 'route') {
        state.routeId = idOf(ctx, 'route', topic.raw);
        if (state.routeId !== undefined) index(this.#byRoute, state.routeId, state);
      } else if (topic.kind === 'trip') {
        index(this.#byTrip, topic.id, state);
      }
      this.#states.set(topic.name, state);
    }
  }

  /** Topics still followed. */
  get size(): number {
    return this.#states.size;
  }

  /** Messages for the topics marked since the last pull (all at first); `end` when no topic is left or the data is stale. */
  pull(): SsePull {
    const ctx = this.#hub.context();
    if (ctx === null || !this.#hub.fresh) return { messages: [], end: 'unavailable' };
    const messages: SseMessage[] = [];
    for (const [name, state] of this.#states) {
      if (!state.dirty) continue;
      state.dirty = false;
      const result = this.#build(ctx, state);
      if (result === null) continue;
      if (typeof result === 'string') {
        messages.push({ event: 'gone', data: { topic: name, reason: result } });
        this.#drop(state);
        continue;
      }
      messages.push(result);
    }
    return this.#states.size === 0 ? { messages, end: 'not_found' } : { messages };
  }

  /** Wakes on changes of its routes and trips, on every part load (all topics) and on versions loads (operator topics). */
  subscribe(wake: () => void): () => void {
    const offChange = this.#hub.onChange((c) => {
      let marked = false;
      if (c.all) {
        for (const s of this.#states.values()) s.dirty = true;
        marked = this.#states.size > 0;
      } else {
        for (const id of c.routeIds) for (const s of this.#byRoute.get(id) ?? []) marked = s.dirty = true;
        for (const id of c.tripIds) for (const s of this.#byTrip.get(id) ?? []) marked = s.dirty = true;
      }
      if (marked) wake();
    });
    const offVersions = this.#hub.onVersionsChange(() => {
      let marked = false;
      for (const s of this.#states.values()) if (s.topic.kind === 'operator') marked = s.dirty = true;
      if (marked) wake();
    });
    return () => { offChange(); offVersions(); };
  }

  #drop(state: TopicState): void {
    this.#states.delete(state.topic.name);
    if (state.routeId !== undefined) unindex(this.#byRoute, state.routeId, state);
    if (state.topic.kind === 'trip') unindex(this.#byTrip, state.topic.id, state);
  }

  /** The message for a topic, null if nothing to send, or why the topic is gone. */
  #build(ctx: ViewContext, state: TopicState): SseMessage | GoneReason | null {
    const { topic } = state;
    const uid = this.#viewer.uid;
    switch (topic.kind) {
      case 'route': {
        const view = state.routeId === undefined ? null : routeView(ctx, this.#viewer, state.routeId);
        if (view === null) return 'not_found';
        return withTopic('route', topic.name, state.differ.next(view));
      }
      case 'trip': {
        const view = tripOnlyView(ctx, this.#viewer, topic.id);
        // Still visible, only no longer today's: the trip is over.
        if (view === null) return ctx.dir.access.tripAccess(uid, topic.id, ctx.now) >= 1 ? 'trip_ended' : 'not_found';
        return withTopic('trip', topic.name, state.differ.next(view));
      }
      case 'operator': {
        // Imported, unknown and hidden operators alike (as GET /v1/live/catalog-versions).
        if (!ctx.dir.isOfficeOperator(topic.id) || !ctx.dir.access.canSeeOperator(uid, topic.id)) return 'not_found';
        // Not loaded (yet), or stale: nothing until a good load.
        const versions = this.#hub.catalogVersions();
        if (versions === null) return null;
        const v = versions.get(topic.id) ?? ZERO;
        const counters = { timetable: v.timetable, places: v.places, posts: v.posts };
        const key = JSON.stringify(counters);
        if (key === state.last) return null;
        state.last = key;
        return { event: 'operator', data: { topic: topic.name, v: FORMAT_VERSION, versions: counters } };
      }
      case 'me': {
        const keys = ctx.dir.access.viewerKeys(uid);
        const access = shortHash(keys.access);
        const follows = shortHash(keys.follows);
        const before = state.last === null ? null : JSON.parse(state.last) as { access: string; follows: string };
        if (before !== null && before.access === access && before.follows === follows) return null;
        state.last = JSON.stringify({ access, follows });
        const changed = before === null ? [] : [
          ...(before.access === access ? [] : ['access']),
          ...(before.follows === follows ? [] : ['follows']),
        ];
        return { event: 'me', data: { topic: 'me', v: FORMAT_VERSION, access, follows, ...(before === null ? {} : { changed }) } };
      }
    }
  }
}

function withTopic(event: string, topic: string, content: object | null): SseMessage | null {
  return content === null ? null : { event, data: { topic, ...content } };
}

function index(map: Map<string, TopicState[]>, id: string, state: TopicState): void {
  const list = map.get(id);
  if (list) list.push(state);
  else map.set(id, [state]);
}

function unindex(map: Map<string, TopicState[]>, id: string, state: TopicState): void {
  const list = (map.get(id) ?? []).filter((s) => s !== state);
  if (list.length > 0) map.set(id, list);
  else map.delete(id);
}
