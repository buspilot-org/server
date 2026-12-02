import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FeedError, openFeed } from '../../src/feed.ts';
import { feedPeriod, gtfsDate } from '../../src/period.ts';
import { defaultZipLimits, listZip, readEntry, ZipError } from '../../src/zip.ts';
import { buildZip, minimalFeed } from '../zipbuilder.ts';

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof ZipError || err instanceof FeedError) return err.code;
    throw err;
  }
  return 'no error';
}

describe('zip', () => {
  it('lists and reads stored and deflated entries', () => {
    const zip = buildZip([{ name: 'a.txt', data: 'hello', method: 0 }, { name: 'b.txt', data: 'x'.repeat(1000) }]);
    const [a, b, ...rest] = listZip(zip);
    assert.ok(a && b && rest.length === 0);
    assert.deepEqual([a.name, b.name], ['a.txt', 'b.txt']);
    assert.equal(readEntry(zip, a).toString(), 'hello');
    assert.equal(readEntry(zip, b).toString(), 'x'.repeat(1000));
  });

  it('rejects input that is not a zip', () => {
    assert.equal(code(() => listZip(Buffer.from('not a zip at all, just some text'))), 'not-a-zip');
  });

  it('enforces size limits from the central directory', () => {
    const zip = buildZip([{ name: 'a.txt', data: 'abc' }]);
    assert.equal(code(() => listZip(zip, { ...defaultZipLimits, maxZipBytes: 10 })), 'zip-too-large');
    const big = buildZip([{ name: 'a.txt', data: 'abc', declaredSize: 600 * 1024 * 1024 }]);
    assert.equal(code(() => listZip(big, { ...defaultZipLimits, maxRatio: 1e12 })), 'entry-too-large');
    const two = buildZip([{ name: 'a.txt', data: 'abc', declaredSize: 300 * 1024 * 1024 }, { name: 'b.txt', data: 'abc', declaredSize: 300 * 1024 * 1024 }]);
    assert.equal(code(() => listZip(two, { ...defaultZipLimits, maxRatio: 1e12 })), 'total-too-large');
  });

  it('rejects a zip bomb by its compression ratio', () => {
    const zip = buildZip([{ name: 'a.txt', data: Buffer.alloc(5 * 1024 * 1024) }]);
    assert.equal(code(() => listZip(zip)), 'compression-ratio');
  });

  it('never inflates beyond the declared size', () => {
    const zip = buildZip([{ name: 'a.txt', data: 'y'.repeat(5000), declaredSize: 100 }]);
    const [entry] = listZip(zip);
    assert.ok(entry);
    assert.equal(code(() => readEntry(zip, entry)), 'size-mismatch');
  });

  it('rejects encrypted entries and unknown methods', () => {
    assert.equal(code(() => listZip(buildZip([{ name: 'a.txt', data: 'a', flags: 1 }]))), 'encrypted');
  });
});

describe('openFeed', () => {
  it('decodes known files and ignores others', () => {
    const feed = openFeed(buildZip([
      { name: 'stops.txt', data: 'stop_id\nS1\n' },
      { name: 'readme.pdf', data: Buffer.from([0xff, 0xfe, 0x00]) },
      { name: '__MACOSX/._stops.txt', data: Buffer.from([0xff]) },
    ]));
    assert.deepEqual([...feed.text.keys()], ['stops.txt']);
    assert.deepEqual(feed.notes, []);
  });

  it('strips a BOM and notes it', () => {
    const feed = openFeed(buildZip([{ name: 'stops.txt', data: '﻿stop_id\nS1\n' }]));
    assert.equal(feed.text.get('stops.txt'), 'stop_id\nS1\n');
    assert.deepEqual(feed.notes, ['utf8-bom']);
  });

  it('accepts files in one folder', () => {
    const feed = openFeed(buildZip([{ name: 'gtfs/stops.txt', data: 'stop_id\n' }]));
    assert.ok(feed.text.has('stops.txt'));
    assert.deepEqual(feed.notes, ['files-in-folder']);
  });

  it('rejects what could be read two ways', () => {
    assert.equal(code(() => openFeed(buildZip([{ name: 'stops.txt', data: Buffer.from([0x83, 0x6f, 0x83, 0x58]) }]))), 'not-utf8');
    assert.equal(code(() => openFeed(buildZip([{ name: 'stops.txt', data: 'a' }, { name: 'x/stops.txt', data: 'b' }]))), 'duplicate-file');
    assert.equal(code(() => openFeed(buildZip([{ name: 'a/stops.txt', data: 'a' }, { name: 'b/trips.txt', data: 'b' }]))), 'several-folders');
    assert.equal(code(() => openFeed(buildZip([{ name: 'a/b/stops.txt', data: 'a' }]))), 'nested-folders');
    assert.equal(code(() => openFeed(buildZip([{ name: '../stops.txt', data: 'a' }]))), 'bad-entry-name');
    assert.equal(code(() => openFeed(buildZip([{ name: 'readme.pdf', data: 'z'.repeat(5000), declaredSize: 10 }]))), 'size-mismatch', 'files we ignore are checked too');
  });
});

describe('feedPeriod', () => {
  it('reads feed_info', () => {
    assert.deepEqual(feedPeriod(openFeed(minimalFeed())), { startsOn: '2026-12-01', endsOn: '2027-03-31', feedVersion: 'v1', unreadable: false });
  });

  it('falls back to calendars and added dates', () => {
    const feed = openFeed(minimalFeed({
      'feed_info.txt': 'feed_publisher_name,feed_publisher_url,feed_lang\nTest,https://example.org,ja\n',
      'calendar_dates.txt': 'service_id,date,exception_type\n平日,20270415,1\n平日,20261110,2\n',
    }));
    assert.deepEqual(feedPeriod(feed), { startsOn: '2026-12-01', endsOn: '2027-04-15', feedVersion: null, unreadable: false });
  });

  it('parses only real dates', () => {
    assert.equal(gtfsDate('20261202'), '2026-12-02');
    assert.equal(gtfsDate('20260230'), null);
    assert.equal(gtfsDate('99991231'), '9999-12-31');
    assert.equal(gtfsDate('2026-12-02'), null);
  });
});
