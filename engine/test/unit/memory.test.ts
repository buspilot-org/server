import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LogFields, Logger } from '../../src/log.ts';
import { HIGH_SAMPLES, memoryShare, MemoryWatch, type MemorySample } from '../../src/memory.ts';

const MB = 1024 * 1024;
const sample = (heapMB: number, rssMB: number, containerMB?: number): MemorySample => ({
  heapUsed: heapMB * MB, heapLimit: 268 * MB, rss: rssMB * MB, containerLimit: containerMB === undefined ? undefined : containerMB * MB,
});

function recorder(): { log: Logger; lines: [string, string, LogFields | undefined][] } {
  const lines: [string, string, LogFields | undefined][] = [];
  const at = (level: string) => (msg: string, fields?: LogFields): void => { lines.push([level, msg, fields]); };
  return { log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }, lines };
}

describe('memory watch (server#342)', () => {
  it('share: the larger of heap and RSS against the container; no container limit counts as none', () => {
    assert.equal(memoryShare(sample(134, 100, 384)), 0.5);
    assert.equal(Math.round(memoryShare(sample(60, 345.6, 384)) * 100), 90);
    assert.equal(memoryShare(sample(134, 5000)), 0.5);
    assert.equal(memoryShare(sample(134, 5000, 0)), 0.5);
    assert.equal(memoryShare({ ...sample(134, 5000), containerLimit: Number.MAX_SAFE_INTEGER }), 0.5);
  });

  it('high after three minutes above 80 %, one warning; ok again after three below 70 %', () => {
    let next = sample(100, 150, 384);
    const { log, lines } = recorder();
    const w = new MemoryWatch(log, () => next);
    w.sample();
    assert.equal(w.state, 'ok');
    next = sample(230, 300, 384); // heap 86 %
    w.sample();
    w.sample();
    assert.equal(w.state, 'ok');
    next = sample(100, 150, 384); // one dip resets the streak
    w.sample();
    next = sample(230, 300, 384);
    for (let i = 0; i < HIGH_SAMPLES; i++) w.sample();
    assert.equal(w.state, 'high');
    for (let i = 0; i < 5; i++) w.sample();
    assert.equal(lines.filter(([l]) => l === 'warn').length, 1);
    next = sample(200, 300, 384); // 75 %: not yet ok
    for (let i = 0; i < 5; i++) w.sample();
    assert.equal(w.state, 'high');
    next = sample(100, 150, 384);
    for (let i = 0; i < HIGH_SAMPLES; i++) w.sample();
    assert.equal(w.state, 'ok');
    assert.ok(lines.some(([l, m]) => l === 'info' && m === 'memory ok again'));
  });

  it('logs the figures on the first sample and then once an hour', () => {
    const { log, lines } = recorder();
    const w = new MemoryWatch(log, () => sample(100, 150, 384));
    for (let i = 0; i < 121; i++) w.sample();
    const figures = lines.filter(([, m]) => m === 'memory');
    assert.equal(figures.length, 3);
    assert.deepEqual(figures[0]?.[2], { heapUsedMB: 100, heapLimitMB: 268, rssMB: 150, containerLimitMB: 384, percent: 39 });
  });
});
