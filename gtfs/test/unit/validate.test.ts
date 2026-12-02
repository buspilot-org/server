import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ToolConfig } from '../../src/validate.ts';
import { parseGtfsJpKit, parseMobilityData, run, runGtfsJpKit } from '../../src/validate.ts';

const tools: ToolConfig = { gtfsJpKit: null, mobilityDataJar: null, java: 'java', timeoutMs: 5000, memoryMb: 512 };

describe('validator output', () => {
  it('groups gtfs-jp-kit findings by code and file', () => {
    const out = JSON.stringify({
      summary: { error: 2, warning: 1, info: 0 },
      findings: [
        { code: 'fare-rule-reference', severity: 'error', message: "fare_id '0-0_00' is not defined", file: 'fare_rules.txt', line: 9 },
        { code: 'fare-rule-reference', severity: 'error', message: "fare_id '0-0_01' is not defined", file: 'fare_rules.txt', line: 10 },
        { code: 'reading-missing', severity: 'warning', message: 'no reading', file: 'stops.txt' },
        { code: 'odd', severity: 'fatal' },
      ],
    });
    assert.deepEqual(parseGtfsJpKit(out), [
      { tool: 'gtfs-jp-kit', code: 'fare-rule-reference', severity: 'error', count: 2, file: 'fare_rules.txt', sample: "fare_id '0-0_00' is not defined" },
      { tool: 'gtfs-jp-kit', code: 'reading-missing', severity: 'warning', count: 1, file: 'stops.txt', sample: 'no reading' },
    ]);
  });

  it('reads MobilityData notices', () => {
    const report = JSON.stringify({
      notices: [
        { code: 'number_out_of_range', severity: 'ERROR', totalNotices: 2, sampleNotices: [{ filename: 'stops.txt', csvRowNumber: 55, fieldName: 'stop_lat' }] },
        { code: 'foreign_key_violation', severity: 'ERROR', totalNotices: 1, sampleNotices: [{ childFilename: 'trips.txt', fieldValue: '112002' }] },
        { code: 'unknown_column', severity: 'INFO', totalNotices: 3, sampleNotices: [] },
      ],
    });
    const f = parseMobilityData(report);
    assert.equal(f.length, 3);
    assert.deepEqual(f.map((x) => [x.code, x.severity, x.count, x.file]), [
      ['number_out_of_range', 'error', 2, 'stops.txt'],
      ['foreign_key_violation', 'error', 1, 'trips.txt'],
      ['unknown_column', 'info', 3, undefined],
    ]);
  });

  it('treats unreadable output as an error', () => {
    assert.throws(() => parseGtfsJpKit('Traceback (most recent call last):'));
    assert.throws(() => parseMobilityData('{}'));
  });
});

describe('running tools', () => {
  it('kills a tool that runs too long', async () => {
    const r = await run('/bin/sh', ['-c', 'sleep 5'], 300);
    assert.equal(r.timedOut, true);
  });

  it('reports a tool that prints no JSON as failed, not as findings', async () => {
    const r = await runGtfsJpKit('/nonexistent.zip', { ...tools, gtfsJpKit: 'false' });
    assert.equal(r.status, 'failed');
    assert.deepEqual(r.findings, []);
  });

  it('skips a tool that is not configured', async () => {
    assert.equal((await runGtfsJpKit('/x.zip', tools)).status, 'skipped');
  });

  it('runs without a shell for the arguments', async () => {
    const r = await run('/bin/echo', ['$(touch /tmp/should-not-exist)'], 2000);
    assert.equal(r.stdout.trim(), '$(touch /tmp/should-not-exist)');
  });
});
