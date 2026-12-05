import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseSources } from '../../src/config.ts';
import { agencyIdsOf, corporateNumberOf, deriveFeedKey, isCorporateNumber, isFeedKey } from '../../src/feedkey.ts';

describe('feed keys (server#171)', () => {
  it('tests the corporate number check digit', () => {
    // Real numbers from gtfs-data.jp feeds (Nishinomiya, Kakogawa, Uozu).
    assert.equal(isCorporateNumber('8000020282049'), true);
    assert.equal(isCorporateNumber('9000020282031'), true);
    assert.equal(isCorporateNumber('9000020162043'), true);
    assert.equal(isCorporateNumber('7000020282049'), false, 'wrong check digit');
    assert.equal(isCorporateNumber('90000020162043'), false, '14 digits (a typo in a real feed)');
    assert.equal(isCorporateNumber('2802057'), false, 'a local government code');
  });

  it('reads the number from an agency id, with or without a _n suffix', () => {
    assert.equal(corporateNumberOf('8000020282049'), '8000020282049');
    assert.equal(corporateNumberOf('8000020282049_2'), '8000020282049');
    assert.equal(corporateNumberOf(' 9000020282031_1 '), '9000020282031');
    assert.equal(corporateNumberOf('2802057_1'), null);
    assert.equal(corporateNumberOf('8000020282049-2'), null);
  });

  it('derives <number>-<feed id> when all agencies share one number', () => {
    assert.deepEqual(deriveFeedKey(['8000020282049_2'], 'guruttoNamaze', undefined), { key: '8000020282049-guruttonamaze', from: 'agency' });
    assert.deepEqual(deriveFeedKey(['8000020282049_2', '8000020282049_3'], 'loop', undefined), { key: '8000020282049-loop', from: 'agency' });
  });

  it('needs a mapping when the agency ids give no single number', () => {
    for (const ids of [[], ['2802057_1'], ['90000020162043'], ['8000020282049', '9000020282031']]) {
      const r = deriveFeedKey(ids, 'loop', undefined);
      assert.equal(r.key, null, JSON.stringify(ids));
    }
    assert.deepEqual(deriveFeedKey(['2802057_1'], 'loop', '9000020282031-loop'), { key: '9000020282031-loop', from: 'sources' });
  });

  it('reads agency ids leniently', () => {
    const feed = (text?: string) => ({ text: new Map(text === undefined ? [] : [['agency.txt', text]]), entries: [], notes: [] });
    assert.deepEqual(agencyIdsOf(feed('agency_id,agency_name\n8000020282049_2,町\n,無\n')), ['8000020282049_2']);
    assert.deepEqual(agencyIdsOf(feed()), []);
    assert.deepEqual(agencyIdsOf(feed('agency_id\n"open')), []);
  });

  it('checks feed_keys in sources.json', () => {
    const base = { provider: 'gtfs-data.jp', prefectures: [28], exclude: [] };
    const entry = { organization_id: 'sumotocity', feed_id: 'bus', feed_key: '9000020282031-bus', reason: 'agency_id is not a corporate number' };
    assert.deepEqual(parseSources(JSON.stringify({ ...base, feed_keys: [entry] })).feed_keys, [entry]);
    assert.deepEqual(parseSources(JSON.stringify(base)).feed_keys, []);
    assert.throws(() => parseSources(JSON.stringify({ ...base, feed_keys: [{ ...entry, reason: '' }] })));
    assert.throws(() => parseSources(JSON.stringify({ ...base, feed_keys: [{ ...entry, feed_key: '7000020282031-bus' }] })), /corporate number/);
    assert.throws(() => parseSources(JSON.stringify({ ...base, feed_keys: [{ ...entry, feed_key: '9000020282031-Bus' }] })));
    assert.throws(() => parseSources(JSON.stringify({ ...base, feed_keys: [entry, { ...entry, feed_id: 'other' }] })), /twice/);
    assert.throws(() => parseSources(JSON.stringify({ ...base, feed_keys: [entry, { ...entry, feed_key: '8000020282049-bus' }] })), /two feed_keys/);
    assert.equal(isFeedKey('9000020282031-bus'), true);
  });
});
