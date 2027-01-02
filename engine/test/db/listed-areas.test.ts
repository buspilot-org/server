/**
 * Listed area files against the local database (server#113): only public,
 * active routes of listed Office operators are ever in a file; any other
 * route, its stops, trips and names are in none, also after every kind of
 * change while the engine runs. The real store, live hub, notifications and
 * HTTP routes; nothing is told to reload by the test.
 *
 * Creates its own operators (ids c113…) and removes them.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Hono } from 'hono';
import { systemClock } from '../../src/core/engine.ts';
import { registerListedAreaRoutes } from '../../src/http/areas.ts';
import { LiveHub } from '../../src/live/hub.ts';
import { silentLogger } from '../../src/log.ts';
import { loadListedOperators } from '../../src/store/listed.ts';
import { PgStore } from '../../src/store/pg.ts';
import { ListedAreas } from '../../src/timetables/listed.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;

const id = (kind: number, n: number): string => `c113000${String(kind)}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TOWN = id(0, 1), SCHOOL = id(0, 2), UNLISTED = id(0, 3), IMPORTED = id(0, 4);
const OPERATORS = [TOWN, SCHOOL, UNLISTED, IMPORTED];
const SLUGS = ['listed-areas-town', 'listed-areas-school', 'listed-areas-unlisted', 'listed-areas-import'];

/** Every route has two stops, a pattern, a calendar and a trip of its own, all with its number in the name. */
const ROUTES = [
  { n: 1, op: TOWN, visibility: null, active: true },
  { n: 2, op: TOWN, visibility: 'public', active: true },
  { n: 3, op: TOWN, visibility: 'invited_eta', active: true },
  { n: 4, op: TOWN, visibility: 'invited_map', active: true },
  { n: 5, op: TOWN, visibility: 'public', active: false },
  { n: 6, op: SCHOOL, visibility: null, active: true },
  { n: 7, op: SCHOOL, visibility: 'public', active: true },
  { n: 8, op: UNLISTED, visibility: 'public', active: true },
  { n: 9, op: UNLISTED, visibility: null, active: true },
];

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id = any(${OPERATORS}::uuid[])`;
  await sql`delete from public.operator_slug_history where slug = any(${SLUGS})`;
}

const hub = new LiveHub({
  store, clock: systemClock, log: silentLogger, trips: () => new Map(), shifts: () => [], staleAfterS: 60, debounceMs: 20, minReloadIntervalMs: 0,
});
const listed = new ListedAreas({ load: (ids) => loadListedOperators(sql, ids), versions: () => hub.catalogVersions(), log: silentLogger });
hub.onVersionsChange(() => { void listed.changed(); });
const app = new Hono();
registerListedAreaRoutes(app, listed);

/** Everything a phone can download: the catalogue and all its files, as text. */
async function published(): Promise<{ all: string; files: { url: string; json: string }[] }> {
  const res = await app.request('/v1/public/listed-areas');
  assert.equal(res.status, 200);
  const catalogue = await res.text();
  const files = [];
  for (const a of (JSON.parse(catalogue) as { areas: { url: string }[] }).areas) {
    const f = await app.request(a.url);
    if (f.status === 404) return published(); // replaced meanwhile
    files.push({ url: a.url, json: await f.text() });
  }
  return { all: [catalogue, ...files.map((f) => f.json)].join('\n'), files };
}

interface File { routes: { id: string }[]; calendars: { added?: string[][]; removed?: string[][] }[] }
const parse = (f: { json: string }): File => JSON.parse(f.json) as File;
const shownRoutes = (p: { files: { json: string }[] }): number[] => {
  const ids = new Set(p.files.flatMap((f) => parse(f).routes.map((r) => r.id)));
  return ROUTES.map((r) => r.n).filter((n) => ids.has(id(1, n)));
};

/** Waits until exactly these routes are in the files, then checks that nothing at all of any other route is. */
async function expectRoutes(expected: number[], what: string): Promise<void> {
  const until = Date.now() + 5000;
  let p = await published();
  while (Date.now() < until && String(shownRoutes(p)) !== String(expected)) {
    await new Promise((r) => setTimeout(r, 25));
    p = await published();
  }
  assert.deepEqual(shownRoutes(p), expected, what);
  for (const { n } of ROUTES) {
    const parts = [id(1, n), id(2, n * 10 + 1), id(2, n * 10 + 2), id(5, n), `秘密路線${String(n)}号`, `停留所${String(n)}番`];
    for (const part of parts) {
      assert.equal(p.all.includes(part), expected.includes(n), `${what}: ${part} of route ${String(n)}`);
    }
  }
  const operators = new Set(ROUTES.filter((r) => expected.includes(r.n)).map((r) => r.op));
  for (const op of OPERATORS) assert.equal(p.all.includes(op), operators.has(op), `${what}: operator ${op}`);
}

describe('listed area files against the local database', () => {
  before(async () => {
    await cleanup();
    await sql.begin(async (tx) => {
      await tx`insert into public.operator (id, slug, name, default_visibility) values
        (${TOWN}, ${SLUGS[0] ?? ''}, ${tx.json({ ja: '町' })}, 'public'),
        (${SCHOOL}, ${SLUGS[1] ?? ''}, ${tx.json({ ja: '学校' })}, 'invited_eta'),
        (${UNLISTED}, ${SLUGS[2] ?? ''}, ${tx.json({ ja: '村' })}, 'public')`;
      await tx`insert into public.operator (id, slug, name, source, default_visibility) values (${IMPORTED}, ${SLUGS[3] ?? ''}, ${tx.json({ ja: '市' })}, 'import', 'public')`;
      for (const r of ROUTES) {
        await tx`insert into public.route (id, operator_id, name, visibility, active) values
          (${id(1, r.n)}, ${r.op}, ${tx.json({ ja: `秘密路線${String(r.n)}号` })}, ${r.visibility}, ${r.active})`;
        for (const k of [1, 2]) {
          await tx`insert into public.stop (id, operator_id, name, location) values
            (${id(2, r.n * 10 + k)}, ${r.op}, ${tx.json({ ja: `停留所${String(r.n)}番${String(k)}` })},
             extensions.st_setsrid(extensions.st_makepoint(${135.19 + k / 100}, 34.69), 4326)::extensions.geography)`;
        }
        await tx`insert into public.trip_pattern (id, operator_id, route_id, name) values (${id(3, r.n)}, ${r.op}, ${id(1, r.n)}, 'P')`;
        await tx`insert into public.pattern_stop (operator_id, pattern_id, stop_id, stop_sequence, arrival_offset, departure_offset) values
          (${r.op}, ${id(3, r.n)}, ${id(2, r.n * 10 + 1)}, 1, 0, 0), (${r.op}, ${id(3, r.n)}, ${id(2, r.n * 10 + 2)}, 2, 300, 300)`;
        await tx`insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays) values
          (${id(4, r.n)}, ${r.op}, ${`C${String(r.n)}`}, 127, '2027-01-01', '2099-12-31', true)`;
        await tx`insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time) values (${id(5, r.n)}, ${r.op}, ${id(3, r.n)}, ${id(4, r.n)}, 28800)`;
      }
    });
    await hub.listen();
    await hub.reload();
    await listed.changed();
  });

  after(async () => {
    listed.stop();
    await hub.close();
    await cleanup();
    await store.close();
  });

  it('nothing of anyone who has not switched it on', async () => {
    await expectRoutes([], 'the default');
  });

  it('a listed operator: its public, active routes and nothing else of it', async () => {
    await sql`update public.operator set listed_in_search = true where id = any(${[TOWN, SCHOOL]}::uuid[])`;
    await expectRoutes([1, 2, 7], 'switched on');
  });

  it('a file replaced by a withdrawal answers 404 at once', async () => {
    const { files } = await published();
    const urls = files.filter((f) => f.json.includes(id(1, 1))).map((f) => f.url);
    assert.equal(urls.length, 1);
    await sql`update public.route set hide_from_search = true where id = ${id(1, 1)}`;
    await expectRoutes([2, 7], 'left out');
    assert.equal((await app.request(urls[0] ?? '')).status, 404);
    await sql`update public.route set hide_from_search = false where id = ${id(1, 1)}`;
    await expectRoutes([1, 2, 7], 'back');
  });

  // Each change is made on the running engine and then taken back.
  const changes: [string, () => Promise<unknown>, () => Promise<unknown>, number[]][] = [
    ['a route made inactive', () => sql`update public.route set active = false where id = ${id(1, 2)}`, () => sql`update public.route set active = true where id = ${id(1, 2)}`, [1, 7]],
    ['a route made invited only', () => sql`update public.route set visibility = 'invited_map' where id = ${id(1, 2)}`, () => sql`update public.route set visibility = 'public' where id = ${id(1, 2)}`, [1, 7]],
    ['the operator\'s default made invited only', () => sql`update public.operator set default_visibility = 'invited_eta' where id = ${TOWN}`, () => sql`update public.operator set default_visibility = 'public' where id = ${TOWN}`, [2, 7]],
    ['a school route made public', () => sql`update public.route set visibility = 'public' where id = ${id(1, 6)}`, () => sql`update public.route set visibility = null where id = ${id(1, 6)}`, [1, 2, 6, 7]],
    ['one operator switched off', () => sql`update public.operator set listed_in_search = false where id = ${TOWN}`, () => sql`update public.operator set listed_in_search = true where id = ${TOWN}`, [7]],
    ['all operators switched off', () => sql`update public.operator set listed_in_search = false where id = any(${[TOWN, SCHOOL]}::uuid[])`, () => sql`update public.operator set listed_in_search = true where id = any(${[TOWN, SCHOOL]}::uuid[])`, []],
  ];
  for (const [what, change, undo, expected] of changes) {
    it(`${what}: the files follow, and back`, async () => {
      await change();
      await expectRoutes(expected, what);
      await undo();
      await expectRoutes([1, 2, 7], `${what}, taken back`);
    });
  }

  it('publishing open data does not list an operator (off means off)', async () => {
    await sql`insert into public.gtfs_publication (operator_id, enabled, website, contact_email) values (${UNLISTED}, true, 'https://example.org', 'bus@example.org')`;
    await sql`update public.route set sort_order = 5 where id = ${id(1, 8)}`; // its counter moves: read again
    await new Promise((r) => setTimeout(r, 300));
    await expectRoutes([1, 2, 7], 'publishing');
  });

  it('national holidays are removed days, and a new holiday reaches the files', async () => {
    const removed = async (): Promise<string[]> =>
      (await published()).files.map(parse).filter((f) => f.routes.some((r) => r.id === id(1, 7))).flatMap((f) => f.calendars.flatMap((c) => (c.removed ?? []).map((r) => r[0] ?? '')));
    assert.ok((await removed()).includes('2027-01-11'), 'Coming of Age Day');
    assert.ok(!(await removed()).includes('2027-02-26'));
    await sql`insert into public.national_holiday (date, name) values ('2027-02-26', ${sql.json({ ja: 'テストの日' })})`;
    try {
      for (let i = 0; i < 100 && !(await removed()).includes('2027-02-26'); i++) await new Promise((r) => setTimeout(r, 30));
      assert.ok((await removed()).includes('2027-02-26'));
    } finally {
      await sql`delete from public.national_holiday where date = '2027-02-26'`;
    }
  });

  it('a calendar that runs on national holidays has them as added days', async () => {
    const calendar = (await loadListedOperators(sql, null)).flatMap((o) => o.calendars).find((c) => c.id === id(4, 7));
    assert.equal(calendar?.runsOnHolidays, false);
    await sql`update public.service_calendar set weekdays = 96, skip_national_holidays = false, run_on_national_holidays = true where id = ${id(4, 7)}`;
    const added = async (): Promise<string[]> =>
      (await published()).files.map(parse).filter((f) => f.routes.some((r) => r.id === id(1, 7))).flatMap((f) => f.calendars.flatMap((c) => (c.added ?? []).map((r) => r[0] ?? '')));
    for (let i = 0; i < 100 && !(await added()).includes('2027-01-11'); i++) await new Promise((r) => setTimeout(r, 30));
    assert.ok((await added()).includes('2027-01-11'), 'Coming of Age Day');
  });

  it('a timetable that is over leaves the files, one that starts later is in them', async () => {
    const today = sql`(now() at time zone 'Asia/Tokyo')::date`;
    await sql`update public.service_calendar set start_date = ${today} - 30, end_date = ${today} - 2 where id = ${id(4, 1)}`;
    await sql`update public.service_calendar set start_date = ${today} + 30 where id = ${id(4, 2)}`;
    await expectRoutes([2, 7], 'over');
    await sql`update public.service_calendar set end_date = ${today} - 1 where id = ${id(4, 1)}`;
    await expectRoutes([1, 2, 7], 'its last day was yesterday');
    const [town] = await loadListedOperators(sql, [TOWN]);
    const [row] = await sql<{ at: Date }[]>`select (${today} + 1)::timestamp at time zone 'Asia/Tokyo' as at`;
    assert.equal(town?.shownUntil, row?.at.getTime(), 'until the next midnight there');
    await sql`update public.service_calendar set end_date = '2099-12-31' where id = ${id(4, 1)}`;
  });

  it('a time zone or date that makes no sense does not stop the read for the others', async () => {
    await sql`update public.operator set timezone = 'Nowhere/Town' where id = ${TOWN}`;
    await sql`update public.service_calendar set end_date = '5000000-01-01' where id = ${id(4, 1)}`;
    assert.deepEqual((await loadListedOperators(sql, null)).map((o) => o.id).filter((o) => OPERATORS.includes(o)).sort(), [TOWN, SCHOOL]);
    await sql`update public.service_calendar set end_date = '2099-12-31' where id = ${id(4, 1)}`;
    await sql`update public.operator set timezone = 'Asia/Tokyo' where id = ${TOWN}`;
  });

  it('a deleted operator is gone', async () => {
    await sql`delete from public.operator where id = ${TOWN}`;
    await expectRoutes([7], 'deleted');
  });
});
