/** The published realtime feeds in memory: a reload that is asked for during another. What is published is decided in the database: test/db/gtfs-rt-feeds.test.ts. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FeedStore, PublishedFeed } from '../../src/gtfs-rt/feeds.ts';
import { PublishedFeeds } from '../../src/gtfs-rt/feeds.ts';
import { silentLogger } from '../../src/log.ts';
import { atEveryStep } from '../replay/steps.ts';

describe('a reload of the published feeds that is asked for during another', () => {
  it('is never lost, at whatever moment it comes', async () => {
    let published: PublishedFeed[] = [];
    const store: FeedStore = {
      publishedFeeds: () => Promise.resolve([...published]),
      loadFeeds: (codes) => Promise.resolve(published.filter((f) => codes.includes(f.code))),
      routePosts: () => Promise.resolve([]),
      listenFeedChanges: () => Promise.resolve(() => Promise.resolve()),
    };
    const feeds = new PublishedFeeds({ store, log: silentLogger, now: () => new Date(0), maxAgeS: 300 });
    await atEveryStep({
      start: () => feeds.reload(),
      ask: async (steps) => {
        const row = String(steps);
        published = [{ code: 'town', operatorId: 'op', version: '1', row, index: { v: 1 } as PublishedFeed['index'] }];
        await feeds.reload();
        assert.equal(feeds.get('town')?.row, row);
      },
    });
  });
});
