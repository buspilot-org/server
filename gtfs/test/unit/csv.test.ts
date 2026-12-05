import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CsvError, parseCsv, parseRecords } from '../../src/csv.ts';

describe('csv', () => {
  it('reads quoted fields, escaped quotes, commas and newlines inside quotes', () => {
    assert.deepEqual(parseRecords('a,"b, c","say ""hi""","x\ny"\r\n1,2,3,4'), [
      ['a', 'b, c', 'say "hi"', 'x\ny'],
      ['1', '2', '3', '4'],
    ]);
  });

  it('skips blank lines and keeps empty fields', () => {
    assert.deepEqual(parseRecords('a,,c\n\n1,2,\n'), [['a', '', 'c'], ['1', '2', '']]);
  });

  it('trims header names and values, notes header spaces', () => {
    const t = parseCsv('trip_id, arrival_time ,stop_id\nT1, 08:00:00 ,S1\n');
    assert.deepEqual(t.header, ['trip_id', 'arrival_time', 'stop_id']);
    assert.deepEqual(t.rows.map((r) => ({ ...r })), [{ trip_id: 'T1', arrival_time: '08:00:00', stop_id: 'S1' }]);
    assert.deepEqual(t.notes, ['header-spaces']);
  });

  it('fills short rows and notes extra fields', () => {
    const t = parseCsv('a,b,c\n1\n1,2,3,4\n');
    assert.deepEqual({ ...t.rows[0] }, { a: '1', b: '', c: '' });
    assert.deepEqual(t.notes, ['extra-fields']);
  });

  it('rejects a stray quote instead of guessing', () => {
    assert.throws(() => parseRecords('a,"b"x,c\n'), CsvError);
    assert.throws(() => parseRecords('a,b"c,d\n'), CsvError);
    assert.throws(() => parseRecords('a,"unterminated\n'), CsvError);
  });

  it('skips broken rows only when asked, and reports their lines', () => {
    const text = 'a,b\n1,2\n"x"y,3\n4,"multi\nline"\n5,b"c\r\n6,7';
    assert.throws(() => parseCsv(text), CsvError);
    const t = parseCsv(text, { skipBadRows: true });
    assert.deepEqual(t.rows.map((r) => ({ ...r })), [{ a: '1', b: '2' }, { a: '4', b: 'multi\nline' }, { a: '6', b: '7' }]);
    assert.deepEqual(t.skippedLines, [3, 6]);
    assert.deepEqual(parseCsv('a,b\n"x"y', { skipBadRows: true }).skippedLines, [2]);
  });

  it('still fails on a broken header or an unterminated quote when skipping rows', () => {
    assert.throws(() => parseCsv('"a"x,b\n1,2\n', { skipBadRows: true }), CsvError);
    assert.throws(() => parseCsv('\n"a"x,b\n1,2\n', { skipBadRows: true }), CsvError);
    assert.throws(() => parseCsv('a,b\n1,"2\n3,4\n', { skipBadRows: true }), CsvError);
    assert.throws(() => parseCsv('"a"x,b\n1,2\n', { skipBadRows: true }), /closing quote/);
  });

  it('fails instead of skipping when the rest of the bad line leaves a quote open', () => {
    // Starting again after this line would read the open field's end as a row.
    assert.throws(() => parseCsv('a,b,c\n1,"x"y,"\n"",P,Q\n2,3,4\n', { skipBadRows: true }), CsvError);
    assert.throws(() => parseCsv('a,b\n1,"x"y,"\n",z\n2,3\n', { skipBadRows: true }), CsvError);
    // Balanced quotes on the rest of the line are fine.
    assert.deepEqual(parseCsv('a,b\n"x"y,"z"\n2,3\n', { skipBadRows: true }).skippedLines, [2]);
  });

  it('reports the start line of a skipped row that spans lines, with any line ends', () => {
    assert.deepEqual(parseCsv('a,b\n"m\nl","x"y\n2,3\n', { skipBadRows: true }).skippedLines, [2]);
    const cr = parseCsv('a,b\r"m\rl",1\r"x"y,2\r3,4', { skipBadRows: true });
    assert.deepEqual(cr.skippedLines, [4]);
    assert.deepEqual(cr.rows.map((r) => ({ ...r })), [{ a: 'm\rl', b: '1' }, { a: '3', b: '4' }]);
  });

  it('rejects duplicate columns', () => {
    assert.throws(() => parseCsv('a,b,a\n1,2,3\n'), CsvError);
  });

  it('keeps a column named __proto__ as a plain column', () => {
    const t = parseCsv('__proto__,a\nx,1\n');
    assert.equal(t.rows[0]?.__proto__, 'x');
    assert.equal(Object.getPrototypeOf(t.rows[0]), null);
  });

  it('handles an empty file', () => {
    assert.deepEqual(parseCsv(''), { header: [], rows: [], notes: [], skippedLines: [] });
  });
});
