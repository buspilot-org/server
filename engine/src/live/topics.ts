/**
 * The topic stream (server#253): one Server-Sent Events connection per app,
 * `GET /v1/live/stream?topics=<topic>,<topic>`, instead of one stream per
 * route or trip. Topics (README "Topic stream"):
 *
 * - `route:<id or ref>`, `trip:<trip instance id>`: the same events and
 *   payloads as `/v1/live/routes/:id/stream` and `/v1/live/trips/:id/stream`
 *   (same views, same ContentDiffer), with the topic added; with
 *   `?part=live` route topics carry only the trips around now (server#311);
 * - `operator:<id>`: the operator's catalog versions (server#253, step 1),
 *   sent when they change; only for Office operators the viewer may see
 *   (private.can_see_operator), others answer exactly like unknown ones;
 * - `me`: hashes of the viewer's own access, audience trips and follows
 *   (AccessIndex.viewerKeys), sent when they change, so the app reloads
 *   them, and the locations of the stops the viewer follows
 *   (`followedStops`, server#311: route views no longer carry them);
 * - `staff:<operator id>` (server#286): counters of changes to the
 *   operator's trips, its vehicles' positions, its open shifts and the
 *   build of its published timetable (`feed`, server#44) and its crew messages
 *   (`messages`, server#425 to #427), for its owners and editors (who may read all of these), so Office re-reads only
 *   what changed instead of polling. Counters, never data;
 * - `shift:<shift id>` (server#286): a short hash of an open shift's state
 *   (bus, phone, crew, planned end, and the operator's crew messages) for its crew, its bus's screen and the
 *   operator's owners and editors, so Crew re-reads its shift when it
 *   changes; `gone` when the shift is no longer open (ended);
 * - `search` (server#113): the version of the listed area files' catalogue
 *   (`GET /v1/public/listed-areas`), so an app fetches it again as soon as a
 *   route is listed or withdrawn. The same for everyone.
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
import { crewUserIds, shiftKey } from '../core/shifts.ts';
import type { LiveHub } from './hub.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import { idOf, isIdOrRef, isUuid, isRef } from './ids.ts';
import type { EndReason, SseMessage, SsePull, SseSource } from './streams.ts';
import { ContentDiffer, hashOf } from './streams.ts';
import type { SharedView, SharedViews } from './shared-views.ts';
import type { CatalogVersions } from './types.ts';
import { OPERATOR_ID } from './versions.ts';
import type { ViewContext, Viewer } from './views.ts';
import { FORMAT_VERSION, round, routeView, tripOnlyView } from './views.ts';

/** At most this many topics per stream. */
export const MAX_TOPICS = 100;
/**
 * At most this many route and trip topics per stream: each is a whole view
 * to build on every reload (a busy route's is hundreds of KB) and keeps a
 * hash per trip. Operators and `me` are tiny and fill the rest.
 */
export const MAX_VIEW_TOPICS = 20;

export type Topic =
  | { kind: 'me'; name: 'me' }
  | { kind: 'search'; name: 'search' }
  | { kind: 'operator'; name: string; id: string }
  | { kind: 'route'; name: string; raw: string }
  | { kind: 'trip'; name: string; id: string }
  | { kind: 'staff'; name: string; id: string }
  | { kind: 'shift'; name: string; id: string };

const ZERO: CatalogVersions = Object.freeze({ timetable: 0, places: 0, posts: 0 });

/**
 * The topics of `?topics=`, without duplicates, in their canonical names
 * (uuids in lower case, refs as sent): what the events carry in `topic`. A
 * string is the error for a 400: missing or empty list, an empty entry, more
 * than MAX_TOPICS (or MAX_VIEW_TOPICS route and trip topics), an unknown
 * kind or a malformed id.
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
      case 'search':
        if (id === null) topic = { kind: 'search', name: 'search' };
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
      case 'staff':
        if (id !== null && OPERATOR_ID.test(id.toLowerCase())) topic = { kind: 'staff', name: `staff:${id.toLowerCase()}`, id: id.toLowerCase() };
        break;
      case 'shift':
        if (id !== null && isUuid(id.toLowerCase())) topic = { kind: 'shift', name: `shift:${id.toLowerCase()}`, id: id.toLowerCase() };
        break;
      default:
        return `topics: unknown kind ${JSON.stringify(kind.slice(0, 20))} (me, search, operator:<id>, staff:<id>, shift:<id>, route:<id or ref>, trip:<id>)`;
    }
    if (topic === null) return `topics: malformed ${JSON.stringify(part.slice(0, 80))}`;
    topics.set(topic.name, topic);
  }
  const views = [...topics.values()].filter((t) => t.kind === 'route' || t.kind === 'trip').length;
  if (views > MAX_VIEW_TOPICS) return `topics: at most ${String(MAX_VIEW_TOPICS)} route and trip topics`;
  return [...topics.values()];
}

/** The listed area files as the `search` topic needs them (timetables/listed.ts). */
export interface SearchCatalogue {
  /** Null until it is loaded, and while it can't be served. */
  catalogue(): { etag: string } | null;
  onChange(l: () => void): () => void;
}

interface TopicState {
  topic: Topic;
  /** route: the route id (a ref is resolved once, at the start); undefined: unknown ref. */
  routeId?: string | undefined;
  differ: ContentDiffer;
  /** shift: the shift's operator, once seen open. */
  operatorId?: string;
  /** shift: seen open on this stream (before that, nothing is sent). */
  seen?: boolean;
  /** operator and staff: the counters last sent; me and shift: the hashes last sent; search: the version. */
  last: string | null;
  dirty: boolean;
}

export type GoneReason = Extract<EndReason, 'not_found' | 'trip_ended'>;

/**
 * A short hash of one of a viewer's own keys (sha256, base64url, 16
 * characters): compared, never decoded. The uid is part of the input, so
 * equal access of two viewers does not give equal hashes; still stable
 * across restarts.
 */
function shortHash(uid: string, s: string): string {
  return hashOf(`${uid}\n${s}`).slice(0, 16);
}

const ME_PARTS = ['access', 'trips', 'follows'] as const;
type MeHashes = Record<(typeof ME_PARTS)[number], string>;

/** The content of one topic stream: what changed in its topics since the last pull. */
export class TopicSource implements Pick<SseSource, 'pull' | 'subscribe'> {
  readonly #hub: LiveHub;
  readonly #log: Logger;
  readonly #viewer: Viewer & { uid: string };
  readonly #states = new Map<string, TopicState>();
  readonly #byRoute = new Map<string, TopicState[]>();
  readonly #byTrip = new Map<string, TopicState[]>();
  readonly #shared: SharedViews | null;
  readonly #routePart: 'all' | 'live';
  readonly #search: SearchCatalogue | null;

  /**
   * `ctx` resolves route refs once, as the single route stream does.
   * `shared`: route and trip views shared with other streams (server#250).
   * `routePart`: the part of route views the route topics carry (server#311).
   */
  constructor(
    hub: LiveHub, viewer: Viewer & { uid: string }, topics: readonly Topic[], ctx: ViewContext, log: Logger, shared: SharedViews | null = null,
    routePart: 'all' | 'live' = 'all', search: SearchCatalogue | null = null,
  ) {
    this.#search = search;
    this.#hub = hub;
    this.#shared = shared;
    this.#routePart = routePart;
    this.#log = log;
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

  /** Messages for the topics marked since the last pull (all at first); `end` when no topic is left or the data is stale. */
  pull(): SsePull {
    const ctx = this.#hub.context();
    if (ctx === null || !this.#hub.fresh) return { messages: [], end: 'unavailable' };
    const messages: SseMessage[] = [];
    for (const [name, state] of this.#states) {
      if (!state.dirty) continue;
      let result: SseMessage | GoneReason | null;
      try {
        result = this.#build(ctx, state);
      } catch (err) {
        // This topic only: tried again with the next change; the others are sent.
        this.#log.error('live topic build failed', { kind: state.topic.kind, error: errorMessage(err) });
        continue;
      }
      state.dirty = false;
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
    // Only streams with staff or shift topics listen: the counters move with every position.
    const staffy = [...this.#states.values()].some((s) => s.topic.kind === 'staff' || s.topic.kind === 'shift');
    const offStaff = staffy ? this.#hub.onStaffChange((ops, part) => {
      let marked = false;
      for (const s of this.#states.values()) {
        if (s.topic.kind === 'staff') {
          if (ops === null || ops.has(s.topic.id)) marked = s.dirty = true;
        } else if (s.topic.kind === 'shift' && (ops === null || part === 'shifts' || part === 'messages')) {
          // Not seen open yet: its operator is not known.
          if (ops === null || s.operatorId === undefined || ops.has(s.operatorId)) marked = s.dirty = true;
        }
      }
      if (marked) wake();
    }) : () => undefined;
    const searches = [...this.#states.values()].filter((s) => s.topic.kind === 'search');
    const offSearch = searches.length > 0 ? this.#search?.onChange(() => {
      for (const s of searches) s.dirty = true;
      wake();
    }) : undefined;
    return () => { offChange(); offVersions(); offStaff(); offSearch?.(); };
  }

  #drop(state: TopicState): void {
    this.#states.delete(state.topic.name);
    if (state.routeId !== undefined) unindex(this.#byRoute, state.routeId, state);
    if (state.topic.kind === 'trip') unindex(this.#byTrip, state.topic.id, state);
  }

  /** A route or trip view: shared with other streams when a SharedViews was given. */
  #view(
    ctx: ViewContext, kind: 'route' | 'trip', id: string, build: () => object | null, variant = '',
  ): Pick<SharedView, 'view'> & Partial<Pick<SharedView, 'digest'>> | null {
    return this.#shared ? this.#shared.get(kind, id, ctx, this.#viewer, build, variant) : ownView(build());
  }

  /** The message for a topic, null if nothing to send, or why the topic is gone. */
  #build(ctx: ViewContext, state: TopicState): SseMessage | GoneReason | null {
    const { topic } = state;
    const uid = this.#viewer.uid;
    switch (topic.kind) {
      case 'route': {
        const routeId = state.routeId;
        const part = this.#routePart;
        const view = routeId === undefined ? null : this.#view(ctx, 'route', routeId, () => routeView(ctx, this.#viewer, routeId, part), part);
        if (view === null) return 'not_found';
        return withTopic('route', topic.name, state.differ.next(view.view, view.digest?.()));
      }
      case 'trip': {
        const view = this.#view(ctx, 'trip', topic.id, () => tripOnlyView(ctx, this.#viewer, topic.id));
        // Still visible, only no longer today's: the trip is over.
        if (view === null) return ctx.dir.access.tripAccess(uid, topic.id, ctx.now) >= 1 ? 'trip_ended' : 'not_found';
        return withTopic('trip', topic.name, state.differ.next(view.view, view.digest?.()));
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
      case 'staff': {
        // Not an owner or editor, or not an Office operator: exactly like an unknown operator.
        if (!ctx.dir.isOfficeOperator(topic.id) || !ctx.dir.access.canEdit(uid, topic.id)) return 'not_found';
        const counters = this.#hub.staffCounters(topic.id);
        const key = JSON.stringify(counters);
        if (key === state.last) return null;
        state.last = key;
        return { event: 'staff', data: { topic: topic.name, v: FORMAT_VERSION, ...counters } };
      }
      case 'shift': {
        // Unknown, not open (yet: the engine reads a new shift within
        // seconds, and after a restart), or not the viewer's: nothing, alike.
        // Once seen open, `gone` when it no longer is or the viewer left it.
        const shift = this.#hub.openShift(topic.id);
        const access = ctx.dir.access;
        const mine = shift !== undefined && (
          (crewUserIds(shift).includes(uid) && access.isStaff(uid, shift.operatorId))
          || access.isBusOf(uid, shift.operatorId, shift.vehicleId)
          || access.canEdit(uid, shift.operatorId));
        if (!mine) return state.seen === true ? 'not_found' : null;
        state.seen = true;
        state.operatorId = shift.operatorId;
        const key = shortHash(uid, `${this.#hub.shiftSalt}\n${shiftKey(shift)}\n${String(this.#hub.staffCounters(shift.operatorId).messages)}`);
        if (key === state.last) return null;
        state.last = key;
        return { event: 'shift', data: { topic: topic.name, v: FORMAT_VERSION, state: key } };
      }
      case 'search': {
        const version = this.#search?.catalogue()?.etag.replaceAll('"', '');
        if (version === undefined || version === state.last) return null;
        state.last = version;
        return { event: 'search', data: { topic: 'search', v: FORMAT_VERSION, catalogue: version } };
      }
      case 'me': {
        const keys = ctx.dir.access.viewerKeys(uid);
        const now: MeHashes = { access: shortHash(uid, keys.access), trips: shortHash(uid, keys.trips), follows: shortHash(uid, keys.follows) };
        const followedStops = followedStopsOf(ctx, uid);
        const last = { ...now, stops: JSON.stringify(followedStops) };
        const before = state.last === null ? null : JSON.parse(state.last) as typeof last;
        const changed = before === null ? [] : ME_PARTS.filter((p) => before[p] !== now[p]);
        if (before !== null && changed.length === 0 && before.stops === last.stops) return null;
        state.last = JSON.stringify(last);
        return { event: 'me', data: { topic: 'me', v: FORMAT_VERSION, ...now, followedStops, ...(before === null ? {} : { changed }) } };
      }
    }
  }
}

/** A followed stop's location in the `me` topic (server#311). */
export interface FollowedStop {
  id: string;
  /** Imported stops only: `<feed key>:<GTFS id>` (server#171). */
  ref?: string;
  /** [lon, lat] */
  location: [number, number];
}

/**
 * The stops whose location the viewer sees because they follow them
 * (private.follows_stop), with that location: what route views used to
 * show for them (server#311). Sorted by id.
 */
export function followedStopsOf(ctx: ViewContext, uid: string): FollowedStop[] {
  const out: FollowedStop[] = [];
  for (const id of ctx.dir.access.followedStopIds(uid, ctx.now)) {
    const stop = ctx.dir.stop(id);
    if (!stop) continue;
    const f: FollowedStop = { id, location: [round(stop.lon, 6), round(stop.lat, 6)] };
    if (stop.ref !== undefined) f.ref = stop.ref;
    out.push(f);
  }
  return out;
}

function ownView(view: object | null): Pick<SharedView, 'view'> & Partial<Pick<SharedView, 'digest'>> | null {
  return view === null ? null : { view };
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
