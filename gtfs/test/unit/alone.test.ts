import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { alone, runGtfsJpKit, runMobilityData } from '../../src/validate.ts';

it('memory-hungry jobs run one at a time, also after one that failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gtfs-alone-'));
  try {
    const tool = join(dir, 'tool');
    await writeFile(tool, `#!/bin/sh\necho start >> '${dir}/log'\nsleep 0.05\necho end >> '${dir}/log'\n`);
    await chmod(tool, 0o755);
    const config = { gtfsJpKit: tool, mobilityDataJar: 'x.jar', java: tool, timeoutMs: 5000, memoryMb: 512 };
    const failing = alone(() => Promise.reject(new Error('no')));
    await Promise.all([assert.rejects(failing), runGtfsJpKit('x', config), runMobilityData('x', config), runGtfsJpKit('x', config)]);
    assert.deepEqual((await readFile(join(dir, 'log'), 'utf8')).trim().split('\n'), ['start', 'end', 'start', 'end', 'start', 'end']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
