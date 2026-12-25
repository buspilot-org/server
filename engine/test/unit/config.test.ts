import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { defaultThresholds, loadConfig } from '../../src/config.ts';
import { clearSecrets, errorMessage } from '../../src/log.ts';

describe('config', () => {
  const base = { DATABASE_URL: 'postgres://x' };

  it('loads defaults', () => {
    const c = loadConfig(base);
    assert.equal(c.port, 8080);
    assert.deepEqual(c.thresholds, defaultThresholds);
    assert.equal(c.gtfsRt, false, 'no feed gets online by itself');
    assert.equal(loadConfig({ ...base, GTFS_RT: 'on' }).gtfsRt, true);
  });

  it('the public API is off by default, and its host is a plain host name (server#452)', () => {
    assert.deepEqual(loadConfig(base).publicApi, { on: false, host: null, mcp: false });
    assert.deepEqual(loadConfig({ ...base, PUBLIC_API: 'on', PUBLIC_API_HOST: ' API.Example.org ' }).publicApi, { on: true, host: 'api.example.org', mcp: false });
    assert.deepEqual(loadConfig({ ...base, PUBLIC_API_HOST: 'api.example.org' }).publicApi, { on: false, host: 'api.example.org', mcp: false });
    assert.deepEqual(loadConfig({ ...base, PUBLIC_API: '1', PUBLIC_API_MCP: '1' }).publicApi, { on: true, host: null, mcp: true });
    for (const v of ['https://api.example.org', 'api.example.org:443', 'api.example.org/v1', 'api.example.org.', '*.example.org', 'a b', '-a.example.org']) {
      assert.throws(() => loadConfig({ ...base, PUBLIC_API_HOST: v }), /PUBLIC_API_HOST/, v);
    }
  });

  it('live data of publishers: off, all, or the feeds named (server#47)', () => {
    const of = (v?: string) => loadConfig({ ...base, ...(v === undefined ? {} : { PUBLISHER_REALTIME: v }) }).publisherRealtime;
    for (const v of [undefined, '', 'off', '0']) assert.equal(of(v), null);
    assert.equal(of('all'), 'all');
    assert.deepEqual(of(' 8000020282049-loop, 9000020281000-b ,'), new Set(['8000020282049-loop', '9000020281000-b']));
    for (const v of ['on', '1', 'a-b;c-d', ',']) assert.throws(() => of(v), /PUBLISHER_REALTIME/);
  });

  it('routing: only a service of our own, never a public address (server#124)', () => {
    const of = (v?: string) => {
      const c = loadConfig({ ...base, ...(v === undefined ? {} : { ROUTING_URL: v }) });
      return [c.routingUrl, c.routingOff === null];
    };
    for (const v of [undefined, '', 'off', '0']) assert.deepEqual(of(v), [null, true]);
    for (const v of ['http://valhalla:8002', 'http://127.0.0.1:8002', 'http://10.1.2.3:8002', 'http://[::1]:8002', 'http://[fd12:3456::1]:8002', 'https://routing.internal', 'http://valhalla:8002/']) {
      assert.deepEqual(of(v), [new URL(v).origin, true], v);
    }
    // Off with a reason, and the engine starts: buses matter more.
    for (const v of ['https://valhalla1.openstreetmap.de', 'http://8.8.8.8:8002', 'http://[2606:4700::1111]:8002', 'http://[::ffff:8.8.8.8]:8002', 'http://[64:ff9b::808:808]', 'http://[2002:808:808::1]', 'http://[2001:0:808:808::1]', 'http://[::8.8.8.8]', 'http://0.0.0.0:8002', 'http://169.254.169.254', 'http://[fe80::1]', 'http://xn--p1ai', 'http://134744072', 'http://valhalla:8002/route', 'http://u:p@valhalla:8002', 'valhalla:8002', 'ftp://valhalla', 'http://valhalla.']) {
      assert.deepEqual(of(v), [null, false], v);
    }
  });

  it('stream limits: soft warn level below the hard one (server#294)', () => {
    const c = loadConfig(base);
    assert.equal(c.live.streams.maxPerUser, 10);
    assert.equal(c.live.streams.warnPerUser, 4);
    assert.equal(c.live.streams.maxPerIp, 200);
    assert.equal(loadConfig({ ...base, LIVE_STREAMS_WARN_PER_USER: '6' }).live.streams.warnPerUser, 6);
    assert.throws(() => loadConfig({ ...base, LIVE_STREAMS_WARN_PER_USER: '10' }), /LIVE_STREAMS_WARN_PER_USER/);
  });

  it('Centrifugo (server#312): off without its variables, all four or none, never echoing a value', () => {
    assert.equal(loadConfig(base).live.centrifugo, null);
    const all = {
      ...base,
      CENTRIFUGO_API_URL: 'http://centrifugo:8000/',
      CENTRIFUGO_API_KEY: 'api-key-0123456789',
      CENTRIFUGO_TOKEN_SECRET: 'token-secret-0123456789-0123456789',
      CENTRIFUGO_CLIENT_URL: 'wss://live.example/connection/websocket',
    };
    assert.deepEqual(loadConfig(all).live.centrifugo, {
      apiUrl: 'http://centrifugo:8000', apiKey: all.CENTRIFUGO_API_KEY, tokenSecret: all.CENTRIFUGO_TOKEN_SECRET,
      clientUrl: all.CENTRIFUGO_CLIENT_URL, tokenTtlS: 600,
    });
    assert.equal(loadConfig({ ...all, CENTRIFUGO_TOKEN_TTL_SECONDS: '300' }).live.centrifugo?.tokenTtlS, 300);
    const refused = (env: Record<string, string>, re: RegExp) => {
      assert.throws(() => loadConfig(env), (err: unknown) => {
        const m = errorMessage(err);
        assert.match(m, re);
        assert.ok(!m.includes(all.CENTRIFUGO_API_KEY) && !m.includes(all.CENTRIFUGO_TOKEN_SECRET), m);
        return true;
      });
    };
    refused({ ...all, CENTRIFUGO_CLIENT_URL: '' }, /missing: CENTRIFUGO_CLIENT_URL/);
    refused({ ...all, CENTRIFUGO_TOKEN_SECRET: 'short' }, /CENTRIFUGO_TOKEN_SECRET must be at least 32/);
    refused({ ...all, CENTRIFUGO_API_KEY: 'short' }, /CENTRIFUGO_API_KEY must be at least 16/);
    refused({ ...all, CENTRIFUGO_CLIENT_URL: 'https://live.example' }, /CENTRIFUGO_CLIENT_URL must start with ws:\/\/ or wss:\/\//);
    refused({ ...all, CENTRIFUGO_API_URL: 'centrifugo:8000' }, /CENTRIFUGO_API_URL must/);
    refused({ ...all, CENTRIFUGO_TOKEN_TTL_SECONDS: '30' }, /between 60 and 3600/);
  });

  it('mail (server#198): off without its variables; incomplete or wrong ones switch it off with a reason, never a value', () => {
    assert.deepEqual([loadConfig(base).mail, loadConfig(base).mailOff, loadConfig(base).officeUrl], [null, null, null]);
    const all = { ...base, SMTP_HOST: 'smtp.example.org', SMTP_PORT: '465', SMTP_USER: 'mailer', SMTP_PASSWORD: 'mail-pass-0123', MAIL_FROM: 'Buspilot <noreply@example.org>', OFFICE_URL: 'https://office.example.org/' };
    const c = loadConfig(all);
    assert.deepEqual(c.mail, { host: 'smtp.example.org', port: 465, user: 'mailer', password: 'mail-pass-0123', from: 'Buspilot <noreply@example.org>' });
    assert.equal(c.officeUrl, 'https://office.example.org');
    assert.equal(errorMessage(new Error('login mail-pass-0123 refused')), 'login [redacted] refused');
    for (const from of ['noreply@example.org', '"Buspilot, Inc." <noreply@example.org>', 'バスパイロット <noreply@example.org>']) {
      assert.equal(loadConfig({ ...all, MAIL_FROM: from }).mail?.from, from);
    }
    for (const [env, reason] of [
      [{ ...all, SMTP_PASSWORD: '' }, /^missing: SMTP_PASSWORD$/], [{ ...all, SMTP_PORT: 'smtps' }, /SMTP_PORT/], [{ ...all, MAIL_FROM: 'Buspilot' }, /MAIL_FROM/], [{ ...all, MAIL_FROM: 'a@example.org, b@example.org' }, /MAIL_FROM/], [{ ...all, OFFICE_URL: 'office.example.org' }, /OFFICE_URL/],
    ] as const) {
      const off = loadConfig(env);
      assert.equal(off.mail, null);
      assert.match(off.mailOff ?? '', reason);
      assert.ok(!/smtps|mail-pass|office\.example/.test(off.mailOff ?? ''));
    }
    clearSecrets();
  });

  it('trip (privacy) windows and the start-stop radius are configurable', () => {
    const c = loadConfig({ ...base, TRIP_WINDOW_BEFORE_MINUTES: '10', TRIP_WINDOW_AFTER_MINUTES: '20', AT_START_STOP_RADIUS_METERS: '100' });
    assert.equal(c.thresholds.tripWindowBeforeS, 600);
    assert.equal(c.thresholds.tripWindowAfterS, 1200);
    assert.equal(c.thresholds.atStartStopM, 100);
    assert.throws(() => loadConfig({ ...base, TRIP_WINDOW_AFTER_MINUTES: '-5' }), /TRIP_WINDOW_AFTER_MINUTES/);
    assert.equal(loadConfig({ ...base, TRIP_WINDOW_BEFORE_MINUTES: '0' }).thresholds.tripWindowBeforeS, 0, 'no window before the start');
  });

  it('refuses a database URL the driver would cut, without echoing it, and hides the password in logs (server#107)', () => {
    for (const bad of [
      'postgres://postgres.ref:1234/abcd@pooler.example:5432/postgres',
      'postgres://postgres.ref:ex?mple@pooler.example:5432/postgres',
      'mysql://user:secretpw@db.example/x',
      'postgres://user:%E0%A4%A@db.example/x',
    ]) {
      assert.throws(() => loadConfig({ ...base, DATABASE_URL: bad }), (err: Error) => {
        assert.match(err.message, /percent-encode/);
        assert.ok(!/1234|abcd|ex\?mple|secretpw|%E0/.test(err.message), 'the value is never in the error');
        return true;
      }, bad);
    }
    for (const ok of ['postgres://postgres.ref:pa#ss@pooler.example:5432/postgres', 'postgres://u:pw@h1:5432,h2:5432/db', 'postgres://u:pw@/db?host=/tmp']) {
      assert.doesNotThrow(() => loadConfig({ ...base, DATABASE_URL: ok }), ok);
    }
    clearSecrets();
    loadConfig({ ...base, DATABASE_URL: 'postgres://postgres:pa%2Fss%40word@pooler.example:5432/postgres' });
    assert.equal(errorMessage(new Error('auth failed for postgres: pa/ss@word')), 'auth failed for postgres: [redacted]');
    clearSecrets();
  });

  it('requires a database URL and valid numbers', () => {
    assert.throws(() => loadConfig({ ...base, DATABASE_URL: '' }), /DATABASE_URL/);
    assert.throws(() => loadConfig({ ...base, PORT: 'abc' }), /PORT/);
    assert.throws(() => loadConfig({ ...base, ALERT_DELAY_MINUTES: ' ' }), /ALERT_DELAY_MINUTES/);
    assert.equal(loadConfig({ ...base, ALERT_DELAY_MINUTES: '' }).alerts.delayThresholdS, 600, 'blank: default');
    assert.equal(loadConfig({ ...base, ALERT_DELAY_MINUTES: '0' }).alerts.delayThresholdS, 0);
    assert.equal(loadConfig(base).push, null, 'no service account: alerts off');
  });

  it('ALERTS_DRY_RUN: off by default (also without FCM), 1/0 and true/false', () => {
    assert.equal(loadConfig(base).alertsDryRun, false);
    assert.equal(loadConfig({ ...base, ALERTS_DRY_RUN: '' }).alertsDryRun, false);
    assert.equal(loadConfig({ ...base, ALERTS_DRY_RUN: '1' }).alertsDryRun, true);
    assert.equal(loadConfig({ ...base, ALERTS_DRY_RUN: 'TRUE' }).alertsDryRun, true);
    assert.equal(loadConfig({ ...base, ALERTS_DRY_RUN: '0' }).alertsDryRun, false);
    assert.throws(() => loadConfig({ ...base, ALERTS_DRY_RUN: 'maybe' }), /ALERTS_DRY_RUN/);
  });

  it('OsmAnd limits are configurable', () => {
    const c = loadConfig(base);
    assert.equal(c.positions.perDevice.perSecond, 5);
    assert.equal(c.positions.maxPastFixS, 48 * 3600);
    const d = loadConfig({ ...base, POSITIONS_RATE_PER_DEVICE: '2', POSITIONS_BURST_PER_IP: '50', POSITIONS_MAX_AGE_HOURS: '24' });
    assert.equal(d.positions.perDevice.perSecond, 2);
    assert.equal(d.positions.perIp.burst, 50);
    assert.equal(d.positions.maxPastFixS, 24 * 3600);
    assert.throws(() => loadConfig({ ...base, POSITIONS_RATE_PER_IP: '0' }), /POSITIONS_RATE_PER_IP/);
    // A leftover TRACCAR_FORWARD_SECRET in an old .env is ignored.
    assert.equal(loadConfig({ ...base, TRACCAR_FORWARD_SECRET: 'short' }).port, 8080);
  });

  it('the change log is on by default, needs its own URL, and verify-full off the local machine (server#283)', () => {
    assert.equal(loadConfig(base).replication, null);
    assert.match(loadConfig(base).replicationOff ?? '', /REPLICATION_DATABASE_URL is not set/);
    const off = loadConfig({ ...base, ENGINE_REPLICATION: '0', REPLICATION_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/postgres' });
    assert.deepEqual([off.replication, off.replicationOff], [null, null]);
    const local = loadConfig({ ...base, REPLICATION_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/postgres' });
    assert.deepEqual(local.replication, { databaseUrl: 'postgres://u:p@127.0.0.1:5432/postgres', publication: 'buspilot_engine' });
    const plain = loadConfig({ ...base, REPLICATION_DATABASE_URL: 'postgres://u:p@db.example.org:5432/postgres?sslmode=require' });
    assert.equal(plain.replication, null);
    assert.match(plain.replicationOff ?? '', /verify-full/);
    assert.doesNotMatch(plain.replicationOff ?? '', /example|u:p/, 'the reason never contains the URL');
    // The CA file must exist (a missing one would stop the engine at connect).
    const ca = join(mkdtempSync(join(tmpdir(), 'ca-')), 'ca.crt');
    const missing = loadConfig({ ...base, REPLICATION_DATABASE_URL: `postgres://u:p@db.example.org:5432/postgres?sslmode=verify-full&sslrootcert=${ca}` });
    assert.match(missing.replicationOff ?? '', /CA file/);
    writeFileSync(ca, 'test');
    const verified = loadConfig({ ...base, REPLICATION_DATABASE_URL: `postgres://u:p@db.example.org:5432/postgres?sslmode=verify-full&sslrootcert=${ca}` });
    assert.equal(verified.replication?.publication, 'buspilot_engine');
    // host= would connect elsewhere than the URL's (local) host, without TLS.
    const redirected = loadConfig({ ...base, REPLICATION_DATABASE_URL: 'postgres://u:p@localhost:5432/postgres?host=db.example.org' });
    assert.equal(redirected.replication, null);
    assert.match(redirected.replicationOff ?? '', /host=/);
    const repeated = loadConfig({ ...base, REPLICATION_DATABASE_URL: `postgres://u:p@db.example.org:5432/postgres?sslmode=verify-full&sslrootcert=${ca}&sslmode=disable` });
    assert.equal(repeated.replication, null);
    const bad = loadConfig({ ...base, REPLICATION_DATABASE_URL: 'postgres://u:p/x@db.example.org/postgres?sslmode=verify-full' });
    assert.equal(bad.replication, null);
    clearSecrets();
  });
});
