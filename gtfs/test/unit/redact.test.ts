import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { checkDatabaseUrl, loadConfig } from '../../src/config.ts';
import { addSecrets, clearSecrets, errorMessage, redact } from '../../src/log.ts';

const s3 = {
  GTFS_S3_ENDPOINT: 'https://example.invalid',
  GTFS_S3_BUCKET: 'b',
  GTFS_S3_ACCESS_KEY_ID: 'AKIDEXAMPLEKEY',
  GTFS_S3_SECRET_ACCESS_KEY: 'secret-access-key-example',
};

describe('credentials stay out of logs (server#107)', () => {
  afterEach(() => { clearSecrets(); });

  it('rejects a DATABASE_URL the parser would cut, without echoing it', () => {
    for (const bad of [
      'postgres://postgres.ref:ex&mp*le#rest@pooler.example:5432/postgres',
      'postgres://postgres.ref:pa/ss@pooler.example:5432/postgres',
      'mysql://user:secretpw@db.example/x',
      'not a url secretpw',
      'postgres://user:%E0%A4%A@db.example/x',
    ]) {
      assert.throws(() => checkDatabaseUrl(bad), (err: Error) => {
        assert.match(err.message, /percent-encode/);
        assert.ok(!/ex&mp|pa\/ss|secretpw|%E0/.test(err.message), 'the value is never in the error');
        return true;
      }, bad);
    }
  });

  it('accepts an encoded password and returns user and password, raw and decoded', () => {
    const parts = checkDatabaseUrl('postgres://postgres.ref:pa%23ss%40word@pooler.example:5432/postgres');
    assert.ok(parts.includes('postgres.ref'));
    assert.ok(parts.includes('pa%23ss%40word'));
    assert.ok(parts.includes('pa#ss@word'));
  });

  it('hides the configured secrets and URL credentials in logged errors', () => {
    loadConfig({ DATABASE_URL: 'postgres://postgres.ref:pa%23ss%40word@pooler.example:5432/postgres', ...s3 });
    const msg = errorMessage(new Error('connect to postgres.ref with pa#ss@word / pa%23ss%40word failed; key AKIDEXAMPLEKEY secret-access-key-example'));
    assert.ok(!/postgres\.ref|pa#ss|pa%23ss|AKIDEXAMPLEKEY|secret-access-key/.test(msg), msg);
    assert.match(msg, /\[redacted\]/);
    assert.equal(redact('ENOTFOUND postgres://u:p@host'), 'ENOTFOUND postgres://[redacted]@host');
    assert.equal(errorMessage('plain text'), 'plain text', 'other messages unchanged');
  });

  it('ignores very short values, so ordinary words survive', () => {
    addSecrets('pg', undefined, '');
    assert.equal(redact('pg is up'), 'pg is up');
  });
});
