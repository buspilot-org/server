import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stableRef } from '../../src/ref.ts';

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
});
