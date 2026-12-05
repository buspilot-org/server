import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseRef, stableRef } from '../../src/ref.ts';

describe('stable refs (server#171)', () => {
  it('feed key and GTFS id, the id encoded like encodeURIComponent', () => {
    assert.equal(stableRef('8000020282049-loop', 'S1_1'), '8000020282049-loop:S1_1');
    assert.equal(stableRef('8000020282049-loop', '駅前/1 番'), '8000020282049-loop:%E9%A7%85%E5%89%8D%2F1%20%E7%95%AA');
    assert.equal(stableRef('8000020282049-loop', 'a:b'), '8000020282049-loop:a%3Ab', 'a colon in the id cannot be mistaken for the separator');
  });

  it('none without a key or a GTFS id', () => {
    assert.equal(stableRef(null, 'S1'), undefined);
    assert.equal(stableRef('8000020282049-loop', null), undefined);
    assert.equal(stableRef(undefined, ''), undefined);
  });

  it('parses only refs stableRef makes (server#174)', () => {
    assert.deepEqual(parseRef('8000020282049-loop:%E9%A7%85%E5%89%8D%2F1%20%E7%95%AA'), { feedKey: '8000020282049-loop', gtfsId: '駅前/1 番' });
    assert.deepEqual(parseRef('8000020282049-loop:a%3Ab'), { feedKey: '8000020282049-loop', gtfsId: 'a:b' });
    assert.equal(parseRef('8000020282049-loop:a:b'), undefined, 'an unencoded colon');
    assert.equal(parseRef('8000020282049-loop:%41'), undefined, 'an encoded unreserved character');
    assert.equal(parseRef('8000020282049-loop:%e9%a7%85'), undefined, 'lower-case escapes');
    assert.equal(parseRef('8000020282049-loop:%E9'), undefined, 'not UTF-8');
    assert.equal(parseRef(':S1'), undefined);
    assert.equal(parseRef('8000020282049-loop:'), undefined);
    assert.equal(parseRef('S1'), undefined);
  });
});
