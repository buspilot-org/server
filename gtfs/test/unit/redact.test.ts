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

  it('refuses a DATABASE_URL the driver would cut, without echoing it', () => {
    for (const bad of [
      'postgres://postgres.ref:1234/abcd@pooler.example:5432/postgres', // "/" in the password
      'postgres://postgres.ref:ex?mple@pooler.example:5432/postgres', // "?" in the password
      'mysql://user:secretpw@db.example/x',
      'not a url secretpw',
      'postgres://user:%E0%A4%A@db.example/x',
    ]) {
      assert.throws(() => checkDatabaseUrl(bad), (err: Error) => {
        assert.match(err.message, /percent-encode/);
        assert.ok(!/1234|abcd|ex\?mple|secretpw|%E0/.test(err.message), 'the value is never in the error');
        return true;
      }, bad);
    }
  });

  it('accepts what the driver reads correctly and returns the password, raw and decoded', () => {
    for (const ok of [
      'postgres://postgres.ref:pa#ss@pooler.example:5432/postgres', // "#" is fine for the driver
      'postgres://u:p%2Fw@h1:5432,h2:5432/db', // several hosts
      'postgres://u:pw@/db?host=/var/run/postgresql', // socket
      'postgresql://u:pw@[::1]:5432/db?sslmode=require',
      'postgres://localhost/db',
    ]) assert.doesNotThrow(() => checkDatabaseUrl(ok), ok);
    const parts = checkDatabaseUrl('postgres://postgres.ref:pa%23ss%40word@pooler.example:5432/postgres');
    assert.deepEqual(parts, ['pa%23ss%40word', 'pa#ss@word']);
  });

  it('hides the password, bucket keys and URL user info in logged errors, not the user name', () => {
    loadConfig({ DATABASE_URL: 'postgres://postgres:pa%23ss%40word@pooler.example:5432/postgres', ...s3 });
    const msg = errorMessage(new Error('auth failed for postgres with pa#ss@word / pa%23ss%40word; key AKIDEXAMPLEKEY secret-access-key-example'));
    assert.ok(!/pa#ss|pa%23ss|AKIDEXAMPLEKEY|secret-access-key/.test(msg), msg);
    assert.match(msg, /^auth failed for postgres with \[redacted\]/);
    assert.equal(redact('ENOTFOUND postgres://u:p@host'), 'ENOTFOUND postgres://[redacted]@host');
    assert.equal(redact('see https://h:8080?mail=a@b'), 'see https://h:8080?mail=a@b', 'query text untouched');
    assert.equal(errorMessage('plain text'), 'plain text', 'other messages unchanged');
  });

  it('ignores very short values, so ordinary words survive', () => {
    addSecrets('pg', undefined, '');
    assert.equal(redact('pg is up'), 'pg is up');
  });
});

describe('the feeds bucket (server#44)', () => {
  const base = { DATABASE_URL: 'postgres://localhost/db', ...s3 };
  const feeds = { GTFS_FEEDS_S3_BUCKET: 'public', GTFS_FEEDS_S3_ACCESS_KEY_ID: 'AKIDFEEDSKEY', GTFS_FEEDS_S3_SECRET_ACCESS_KEY: 'feeds-secret-example' };
  afterEach(() => { clearSecrets(); });

  it('is optional, has its own token, and shares the endpoint', () => {
    assert.equal(loadConfig(base).feeds, null);
    assert.deepEqual(loadConfig({ ...base, ...feeds }).feeds, {
      endpoint: s3.GTFS_S3_ENDPOINT, bucket: 'public', accessKeyId: 'AKIDFEEDSKEY', secretAccessKey: 'feeds-secret-example', region: 'auto',
    });
    assert.ok(!/AKIDFEEDSKEY|feeds-secret/.test(redact('AKIDFEEDSKEY feeds-secret-example')));
  });

  it('refuses half settings and the private bucket', () => {
    for (const key of Object.keys(feeds)) assert.throws(() => loadConfig({ ...base, ...feeds, [key]: '' }), /feeds bucket needs/, key);
    assert.throws(() => loadConfig({ ...base, ...feeds, GTFS_FEEDS_S3_BUCKET: 'b' }), /another bucket/);
  });
});
