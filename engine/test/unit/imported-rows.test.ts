/**
 * ImportedRows (server#104) without a database: the token query is answered
 * by a fake transaction, the loader is a stub.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type postgres from 'postgres';
import { ImportedRows } from '../../src/store/imported.ts';

type Tokens = Record<string, string>;

/** A transaction whose token query answers like the database would for `tokens`. */
function fakeTx(tokens: Tokens): postgres.TransactionSql {
  const digest = JSON.stringify(Object.entries(tokens).sort());
  const tx = (_strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const previous = values[0];
    if (previous === digest) return Promise.resolve([{ digest, operator_id: null, token: null }]);
    const rows = Object.entries(tokens).map(([id, token]) => ({ digest, operator_id: id, token }));
    return Promise.resolve(rows.length > 0 ? rows : [{ digest, operator_id: null, token: null }]);
  };
  return tx as unknown as postgres.TransactionSql;
}

function rowsWith(loader: (ids: string[]) => Promise<Map<string, string[]>>): { rows: ImportedRows<string[]>; calls: string[][] } {
  const calls: string[][] = [];
  const rows = new ImportedRows<string[]>((_tx, ids) => {
    calls.push([...ids].sort());
    return loader(ids);
  }, () => []);
  return { rows, calls };
}

const byId = (ids: string[], tag: string): Promise<Map<string, string[]>> => Promise.resolve(new Map(ids.map((id) => [id, [`${id}:${tag}`]])));

describe('ImportedRows', () => {
  it('loads every operator first, then nothing while the digest is unchanged', async () => {
    const { rows, calls } = rowsWith((ids) => byId(ids, 'v1'));
    const tx = fakeTx({ a: '1', b: '1' });
    const first = await rows.refresh(tx);
    assert.deepEqual([...first].sort(), [['a', ['a:v1']], ['b', ['b:v1']]]);
    await rows.refresh(tx);
    await rows.refresh(tx);
    assert.deepEqual(calls, [['a', 'b']]);
    assert.equal(rows.stats.checks, 3);
    assert.equal(rows.stats.operatorLoads, 2);
  });

  it('loads only the operator whose token changed, and drops the one that is gone', async () => {
    let tag = 'v1';
    const { rows, calls } = rowsWith((ids) => byId(ids, tag));
    await rows.refresh(fakeTx({ a: '1', b: '1', c: '1' }));
    tag = 'v2';
    const after = await rows.refresh(fakeTx({ a: '1', b: '2' }));
    assert.deepEqual(calls, [['a', 'b', 'c'], ['b']]);
    assert.deepEqual([...after].sort(), [['a', ['a:v1']], ['b', ['b:v2']]]);
    assert.deepEqual(rows.stats.lastLoaded, ['b']);
  });

  it('keeps an operator the loader returned nothing for, as empty', async () => {
    const { rows } = rowsWith(() => Promise.resolve(new Map<string, string[]>()));
    assert.deepEqual([...await rows.refresh(fakeTx({ a: '1' }))], [['a', []]]);
  });

  it('handles no imported operators at all', async () => {
    const { rows, calls } = rowsWith((ids) => byId(ids, 'v1'));
    assert.equal((await rows.refresh(fakeTx({}))).size, 0);
    await rows.refresh(fakeTx({}));
    assert.deepEqual(calls, []);
    await rows.refresh(fakeTx({ a: '1' }));
    assert.deepEqual(calls, [['a']]);
  });

  it('changes nothing when the load fails, and loads again next time', async () => {
    let fail = false;
    let tag = 'v1';
    const { rows, calls } = rowsWith((ids) => (fail ? Promise.reject(new Error('timeout')) : byId(ids, tag)));
    await rows.refresh(fakeTx({ a: '1' }));
    fail = true;
    tag = 'v2';
    await assert.rejects(rows.refresh(fakeTx({ a: '2' })), /timeout/);
    fail = false;
    const after = await rows.refresh(fakeTx({ a: '2' }));
    assert.deepEqual(after.get('a'), ['a:v2']);
    assert.deepEqual(calls, [['a'], ['a'], ['a']]);
  });

  it('refuses an overlapping refresh', async () => {
    let release = (): void => undefined;
    const { rows } = rowsWith((ids) => new Promise((resolve) => { release = () => { resolve(new Map(ids.map((id) => [id, [id]]))); }; }));
    const first = rows.refresh(fakeTx({ a: '1' }));
    await new Promise((r) => setImmediate(r));
    await assert.rejects(rows.refresh(fakeTx({ a: '1' })), /already running/);
    release();
    assert.deepEqual((await first).get('a'), ['a']);
    await rows.refresh(fakeTx({ a: '1' }));
  });
});
