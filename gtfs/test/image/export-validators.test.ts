/**
 * The exported town passes both real validators. Needs the service's image,
 * which has them (CI, "Build the image"):
 *
 *   docker run --rm --network none -v "$PWD/test:/app/test:ro" buspilot-gtfs:check \
 *     node --test test/image/export-validators.test.ts
 *
 * With TEST_THROUGH_SOCKET they run in their own container (isolation.sh).
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { buildFeed } from '../../src/export/build.ts';
import { publishable } from '../../src/export/export.ts';
import { writeZip } from '../../src/export/write-zip.ts';
import type { ExportSource } from '../../src/export/source.ts';
import { runGtfsJpKit, runMobilityData } from '../../src/validate.ts';
import { townSource } from '../export-fixture.ts';

const tools = { gtfsJpKit: 'gtfs-jp', mobilityDataJar: '/opt/gtfs-validator/gtfs-validator-cli.jar', java: 'java', timeoutMs: 120_000, memoryMb: 1024, socket: process.env.TEST_THROUGH_SOCKET ? process.env.GTFS_VALIDATOR_SOCKET : null };

async function check(source: ExportSource): Promise<void> {
  const built = buildFeed(source, 'test');
  const dir = await mkdtemp(join(tmpdir(), 'gtfs-export-test-'));
  try {
    const path = join(dir, 'gtfs.zip');
    await writeFile(path, writeZip(built.files));
    const results = [await runGtfsJpKit(path, tools), await runMobilityData(path, tools)];
    for (const r of results) for (const f of r.findings) process.stdout.write(`${f.tool} ${f.severity} ${f.code} ×${String(f.count)} ${f.file ?? ''} ${f.sample ?? ''}\n`);
    assert.deepEqual(results.map((r) => [r.tool, r.status, r.error]), [['gtfs-jp-kit', 'ok', undefined], ['mobilitydata', 'ok', undefined]]);
    assert.equal(publishable(built.problems, results, built.withoutFares), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('the town passes', async () => { await check(townSource()); });
it('and with fares that vary on every route', async () => {
  const s = townSource();
  for (const r of s.routes) { r.fareKind = 'varies'; r.fareYen = null; }
  await check(s);
});

it('a file the validators cannot read is a failed check, not a clean one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gtfs-export-test-'));
  try {
    const path = join(dir, 'gtfs.zip');
    await writeFile(path, 'not a zip');
    const mobilityData = await runMobilityData(path, tools);
    assert.deepEqual([(await runGtfsJpKit(path, tools)).status, mobilityData.status], ['failed', 'failed']);
    assert.match(mobilityData.error ?? '', /i_o_error/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
