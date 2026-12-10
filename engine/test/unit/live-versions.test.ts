/**
 * Catalog versions (server#253): the operators list of the request, and
 * which operators' counters a viewer gets.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Directory } from '../../src/live/directory.ts';
import type { LiveSnapshot } from '../../src/live/types.ts';
import { catalogVersionsView, MAX_VERSION_OPERATORS, parseOperatorIds } from '../../src/live/versions.ts';
import type { ViewContext } from '../../src/live/views.ts';

const NOW = new Date('2026-12-10T01:00:00Z');
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OFFICE = id(1);
const PRIVATE = id(2);
const IMPORTED = id(3);

function ctx(): ViewContext {
  const s: LiveSnapshot = {
    loadedAt: NOW,
    operators: [
      { id: OFFICE, slug: 'office', name: { en: 'Office' }, timezone: 'Asia/Tokyo', defaultVisibility: 'public' },
      { id: PRIVATE, slug: 'private', name: { en: 'Private' }, timezone: 'Asia/Tokyo', defaultVisibility: 'invited_eta' },
      // As the directory adds imported operators from the timetable file.
      { id: IMPORTED, slug: 'imported', name: { en: 'Imported' }, timezone: 'Asia/Tokyo', defaultVisibility: 'public', imported: true },
    ],
    routes: [OFFICE, PRIVATE, IMPORTED].map((operatorId, n) => ({
      id: id(100 + n), operatorId, slug: `r${n}`, name: { en: 'R' }, shortName: null, color: null, textColor: null, visibility: null, active: true,
    })),
    stops: [], patterns: [], patternStops: [], trips: [], instances: [],
    staffRoles: [{ operatorId: PRIVATE, userId: 'editor', role: 'editor' }],
    driverVehicles: [], memberships: [], audienceRoutes: [], tripAudiences: [], subscriptions: [], followedStops: [],
    routeSlugHistory: [], stopSlugHistory: [], operatorSlugHistory: [], printSheets: [], importedOperatorIds: [], publicCodes: [],
  };
  return { dir: new Directory(s), runtime: () => undefined, fix: () => undefined, atStartStop: () => undefined, now: NOW, staleAfterS: 120 };
}

describe('catalog versions: the operators list', () => {
  it('takes 1 to 100 uuids, any case, without duplicates', () => {
    assert.deepEqual(parseOperatorIds(`${OFFICE},${OFFICE.toUpperCase()}, ${PRIVATE}`), [OFFICE, PRIVATE]);
    assert.equal(parseOperatorIds(Array.from({ length: MAX_VERSION_OPERATORS }, (_, n) => id(n)).join(','))?.length, MAX_VERSION_OPERATORS);
  });
  it('refuses a missing, empty, malformed or too long list', () => {
    for (const raw of [undefined, '', ',', `${OFFICE},`, 'a/b', `${OFFICE};${PRIVATE}`, 'x'.repeat(65)]) assert.equal(parseOperatorIds(raw), null, String(raw));
    assert.equal(parseOperatorIds(Array.from({ length: MAX_VERSION_OPERATORS + 1 }, (_, n) => id(n)).join(',')), null);
  });
});

const VERSIONS = new Map([[PRIVATE, { timetable: 4, places: 2, posts: 9 }]]);

describe('catalog versions: which operators a viewer gets', () => {
  const c = ctx();
  it('a visitor: the Office operator with a public route, at 0; not the private, imported or unknown one', () => {
    const v = catalogVersionsView(c, { uid: null }, [PRIVATE, IMPORTED, id(99), OFFICE], VERSIONS);
    assert.deepEqual(v.operators, { [OFFICE]: { timetable: 0, places: 0, posts: 0 } });
  });
  it('staff of the private operator: its counters, sorted by id', () => {
    const v = catalogVersionsView(c, { uid: 'editor' }, [PRIVATE, OFFICE], VERSIONS);
    assert.deepEqual(Object.keys(v.operators), [OFFICE, PRIVATE]);
    assert.deepEqual(v.operators[PRIVATE], { timetable: 4, places: 2, posts: 9 });
  });
});
