import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Lifecycle } from '../../src/lifecycle.ts';
import { silentLogger } from '../../src/log.ts';

describe('lifecycle file (server#342)', () => {
  it('first start unknown; after a stop clean; after a kill unclean', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lifecycle-'));
    const first = new Lifecycle(dir, silentLogger);
    assert.equal(first.lastExit, 'unknown');
    first.stopping();
    const second = new Lifecycle(dir, silentLogger);
    assert.equal(second.lastExit, 'clean');
    // Killed: never told to stop.
    const third = new Lifecycle(dir, silentLogger);
    assert.equal(third.lastExit, 'unclean');
    assert.equal(third.uncleanEnds, 1);
    // The count stays across clean restarts and grows with each unclean end.
    third.stopping();
    assert.equal(new Lifecycle(dir, silentLogger).uncleanEnds, 1);
    assert.equal(new Lifecycle(dir, silentLogger).uncleanEnds, 2);
    assert.equal((JSON.parse(readFileSync(join(dir, 'engine-lifecycle.json'), 'utf8')) as { state: string }).state, 'running');
  });

  it('a damaged file or a missing folder reads as unknown and does not throw', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lifecycle-'));
    writeFileSync(join(dir, 'engine-lifecycle.json'), '{"sta');
    assert.equal(new Lifecycle(dir, silentLogger).lastExit, 'unknown');
    assert.equal(new Lifecycle(join(dir, 'not', 'yet'), silentLogger).lastExit, 'unknown');
    assert.equal(new Lifecycle(join(dir, 'not', 'yet'), silentLogger).lastExit, 'unclean');
  });
});
