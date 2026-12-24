import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { eachCsvRow, parseCsv } from '../../src/csv.ts';
import { inspectZip, inspectZipInWorker } from '../../src/inspect.ts';
import { readStopTimes } from '../../src/stop-times.ts';
import { minimalFeed } from '../zipbuilder.ts';

class Codes {
  readonly list: string[] = [];
  add(code: string, id = ''): void { this.list.push(id === '' ? code : `${code}:${id}`); }
}

describe('reading big files compactly (server#218)', () => {
  it('eachCsvRow gives the rows parseCsv keeps, with the same notes', () => {
    const text = 'a, b\n1,2\n3\n4,5,6\n';
    const rows: Record<string, string>[] = [];
    const t = eachCsvRow(text, {}, (r) => rows.push({ ...r }));
    const p = parseCsv(text);
    assert.deepEqual(rows, p.rows.map((r) => ({ ...r })));
    assert.deepEqual(t.notes, p.notes);
    assert.deepEqual(t.header, p.header);
  });

  it('readStopTimes groups interleaved trips in file order and keeps empty and unreadable times apart', () => {
    const fatal = new Codes();
    const st = readStopTimes(
      'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
      + 'T2,09:00:00,09:00:00,S1,1\nT1,08:10:00,,S2,2\nT2,9:1:0,09:10:00,S2,2\nT1,08:00:00,08:00:00,S1,1\nT1,,,S3,\n',
      new Codes(), fatal,
    );
    assert.deepEqual(st.of('T1'), [
      { seq: 2, stop: 'S2', arr: 29_400, dep: null, pickup: 0, dropOff: 0, headsign: '' },
      { seq: 1, stop: 'S1', arr: 28_800, dep: 28_800, pickup: 0, dropOff: 0, headsign: '' },
      { seq: Number.NaN, stop: 'S3', arr: null, dep: null, pickup: 0, dropOff: 0, headsign: '' },
    ]);
    assert.deepEqual(st.of('T2'), [
      { seq: 1, stop: 'S1', arr: 32_400, dep: 32_400, pickup: 0, dropOff: 0, headsign: '' },
      { seq: 2, stop: 'S2', arr: Number.NaN, dep: 33_000, pickup: 0, dropOff: 0, headsign: '' },
    ]);
    assert.deepEqual(st.of('T9'), []);
    assert.deepEqual(fatal.list, []);
  });

  it('readStopTimes reads lines that end with a lone CR, as parseCsv does', () => {
    const text = 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\rT1,08:00:00,08:00:00,S1,1\rT2,09:00:00,09:00:00,S1,1\rT1,08:10:00,08:10:00,S2,2\rT2,09:10:00,09:10:00,S2,2';
    const fatal = new Codes();
    const st = readStopTimes(text, new Codes(), fatal);
    assert.deepEqual(st.of('T1').map((r) => [r.stop, r.seq]), [['S1', 1], ['S2', 2]]);
    assert.deepEqual(st.of('T2').map((r) => [r.stop, r.seq]), [['S1', 1], ['S2', 2]]);
    assert.deepEqual(fatal.list, []);
  });

  it('reports a broken row before a duplicate column, as before', () => {
    assert.throws(() => parseCsv('a,a\n1,"2"x\n'), /closing quote/);
    assert.throws(() => parseCsv('a,a\n1,"2\n'), /unterminated/);
    assert.throws(() => parseCsv('a,a\n1,2\n'), /duplicate column a/);
  });

  it('readStopTimes reports a missing or unreadable file as fatal', () => {
    const fatal = new Codes();
    readStopTimes(undefined, new Codes(), fatal);
    readStopTimes('trip_id,stop_id\nT1,"S1"x\n', new Codes(), fatal);
    assert.deepEqual(fatal.list.map((c) => c.split(':')[0]), ['missing-file', 'unreadable-file']);
  });
});

describe('inspecting a new file in a worker (server#218)', () => {
  it('gives the same summary as reading it here', async () => {
    const zip = minimalFeed();
    const here = inspectZip(zip);
    assert.equal(here.kind, 'read');
    assert.deepEqual(await inspectZipInWorker(zip), here);
  });

  it('reports a file that fails a guard', async () => {
    assert.equal((await inspectZipInWorker(Buffer.from('not a zip'))).kind, 'unreadable');
  });

  it('reports a file too big for the heap limit, and the process goes on', async () => {
    // 400,000 stop times: far more than 8 MB of heap holds.
    const trips = ['route_id,service_id,trip_id'];
    const lines = ['trip_id,arrival_time,departure_time,stop_id,stop_sequence'];
    for (let t = 0; t < 20_000; t++) {
      trips.push(`R1,平日,T${String(t)}`);
      for (let s = 1; s <= 20; s++) {
        const hm = `08:${String(s).padStart(2, '0')}:00`;
        lines.push(`T${String(t)},${hm},${hm},S${String(1 + (s % 2))},${String(s)}`);
      }
    }
    const zip = minimalFeed({ 'trips.txt': `${trips.join('\n')}\n`, 'stop_times.txt': `${lines.join('\n')}\n` });
    assert.deepEqual(await inspectZipInWorker(zip, 8), { kind: 'too-big', maxHeapMb: 8 });
    assert.equal((await inspectZipInWorker(minimalFeed())).kind, 'read');
  });
});
