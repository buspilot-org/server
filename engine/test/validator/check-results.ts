/**
 * Reads what the validator wrote next to each feed (run.sh) and fails on any
 * finding, error or warning, that is not meant so, and when a feed was not
 * checked at all.
 *
 *   node test/validator/check-results.ts <folder>
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

interface Finding {
  errorMessage: { validationRule: { errorId: string; title: string } };
  occurrenceList: { prefix: string }[];
}

/** Also in write-feeds.ts. */
const CANCELLED = '00000000-0000-4000-8000-0000000007a2';

const root = process.argv[2] ?? '';
if (root === '') throw new Error('usage: node test/validator/check-results.ts <folder>');

/** What the feeds say on purpose. */
function isMeant(rule: string, what: string): boolean {
  // No bus runs a cancelled trip.
  if (rule.startsWith('W002 ')) return what === `trip_id trip-${CANCELLED}`;
  // Cancelled, just ended, or the position is too old to show. The other way round is a fault.
  return rule.startsWith('W003 ') && what.endsWith('is in TripUpdates but not in VehiclePositions feed');
}

let checked = 0;
const found = new Map<string, { count: number; first: string }>();
for (const drive of await readdir(root)) {
  const kinds = (await readdir(join(root, drive), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  for (const kind of kinds) await check(join(drive, kind));
}

async function check(folder: string): Promise<void> {
  const files = await readdir(join(root, folder));
  for (const feed of files.filter((f) => f.endsWith('.pb')).sort()) {
    if (!files.includes(`${feed}.results.json`)) throw new Error(`${folder}/${feed} was not checked`);
    checked++;
    for (const f of JSON.parse(await readFile(join(root, folder, `${feed}.results.json`), 'utf8')) as Finding[]) {
      const rule = `${f.errorMessage.validationRule.errorId} ${f.errorMessage.validationRule.title}`;
      const real = f.occurrenceList.filter((o) => !isMeant(rule, o.prefix));
      if (real.length === 0) continue;
      const known = found.get(rule) ?? { count: 0, first: `${folder}/${feed}: ${real[0]?.prefix ?? ''}` };
      found.set(rule, { ...known, count: known.count + real.length });
    }
  }
}
if (checked === 0) throw new Error('no feeds to check');
for (const [rule, { count, first }] of found) process.stdout.write(`${rule}: ${String(count)} times, first in ${first}\n`);
process.stdout.write(`${String(checked)} feeds checked, ${String(found.size)} rules broken\n`);
process.exitCode = found.size === 0 ? 0 : 1;
