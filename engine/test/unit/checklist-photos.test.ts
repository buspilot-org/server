import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PhotoCleaner } from '../../src/checklist-photos.ts';
import { silentLogger } from '../../src/log.ts';
import { FakeClock } from '../replay/harness.ts';

const HOUR = 3600_000;

function setup(answers: (() => Response)[]) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const warnings: string[] = [];
  const clock = new FakeClock(new Date('2026-12-25T00:00:00Z'));
  const cleaner = new PhotoCleaner({
    supabaseUrl: 'https://project.example',
    clock,
    log: { ...silentLogger, warn: (msg) => { warnings.push(msg); } },
    fetch: (url, init) => {
      calls.push({ url: url as string, init });
      const answer = answers.shift() ?? (() => Response.json({ done: true }));
      return new Promise((resolve) => { resolve(answer()); });
    },
  });
  return { calls, warnings, clock, cleaner };
}
const advance = (clock: FakeClock, ms: number): void => { clock.set(new Date(clock.now().getTime() + ms)); };

describe('old checklist photos', () => {
  it('calls the function once a day, without a key', async () => {
    const { calls, clock, cleaner } = setup([]);
    await cleaner.run();
    advance(clock, 23 * HOUR);
    await cleaner.run();
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call?.url, 'https://project.example/functions/v1/delete-checklist-photos');
    assert.equal(call.init?.method, 'POST');
    assert.equal(call.init.headers, undefined);
    advance(clock, HOUR);
    await cleaner.run();
    assert.equal(calls.length, 2);
  });

  it('calls again while there is more to delete', async () => {
    const { calls, cleaner } = setup([() => Response.json({ done: false }), () => Response.json({ done: false })]);
    await cleaner.run();
    assert.equal(calls.length, 3);
  });

  it('tries a failed run again an hour later', async () => {
    const { calls, warnings, clock, cleaner } = setup([
      () => new Response('{}', { status: 500 }),
      () => { throw new TypeError('fetch failed'); },
    ]);
    await cleaner.run();
    advance(clock, HOUR);
    await cleaner.run();
    assert.equal(warnings.length, 2);
    advance(clock, HOUR);
    await cleaner.run();
    advance(clock, HOUR);
    await cleaner.run();
    assert.equal(calls.length, 3);
    assert.equal(warnings.length, 2);
  });
});
