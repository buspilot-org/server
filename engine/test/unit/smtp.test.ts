/**
 * The SMTP sender (server#198) against a stand-in mail server on this
 * machine: what counts as sent, as certainly not taken (tried again) and as
 * unknown (never again). Its certificate is made with openssl for each run.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo, Socket } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { TLSSocket, createSecureContext } from 'node:tls';
import { SmtpSender } from '../../src/mail/smtp.ts';

const MAIL = { to: 'owner@example.org', subject: '担当者に編集を任せました / Support', text: '本文です。\nText.\n.\nEnd' };

interface Behaviour {
  startTls?: boolean;
  pipelining?: boolean;
  /** Answers instead of the usual ones; 'drop' closes, 'hang' stays silent. */
  greeting?: string;
  auth?: string;
  from?: string;
  rcpt?: string;
  data?: string;
  /** After the whole message arrived. */
  body?: string;
}

let dir = '';
let key = '';
let cert = '';

async function withServer(behaviour: Behaviour, use: (port: number, seen: { commands: string[]; messages: string[]; plainAuth: boolean }) => Promise<void>): Promise<void> {
  const seen = { commands: [] as string[], messages: [] as string[], plainAuth: false };
  const sockets = new Set<Socket>();
  const serve = (socket: Socket, secure: boolean): void => {
    let buffer = '';
    let inData = false;
    const answer = (custom: string | undefined, usual: string): void => {
      const line = custom ?? usual;
      if (line === 'drop') socket.destroy();
      else if (line === 'hang') socket.removeAllListeners('data').resume(); // answers nothing any more
      else socket.write(`${line}\r\n`);
    };
    socket.on('error', () => undefined);
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const end = buffer.indexOf(inData ? '\r\n.\r\n' : '\r\n');
        if (end < 0 || socket.listenerCount('data') === 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (inData ? 5 : 2));
        if (inData) {
          inData = false;
          seen.messages.push(line);
          answer(behaviour.body, '250 ok');
          continue;
        }
        const command = line.split(' ')[0]?.toUpperCase() ?? '';
        seen.commands.push(line.startsWith('AUTH') ? 'AUTH' : line);
        if (command === 'EHLO') socket.write(`250-stub\r\n${behaviour.pipelining ? '250-PIPELINING\r\n' : ''}${!secure && behaviour.startTls !== false ? '250-STARTTLS\r\n' : ''}250 AUTH PLAIN LOGIN\r\n`);
        else if (command === 'STARTTLS' && behaviour.startTls === false) socket.write('502 not here\r\n');
        else if (command === 'STARTTLS') {
          socket.removeListener('data', onData);
          socket.write('220 go\r\n');
          const tls = new TLSSocket(socket, { isServer: true, secureContext: createSecureContext({ key, cert }) });
          sockets.add(tls);
          serve(tls, true);
          return;
        } else if (command === 'AUTH') { if (!secure) seen.plainAuth = true; answer(behaviour.auth, '235 ok'); }
        else if (command === 'MAIL') answer(behaviour.from, '250 ok');
        else if (command === 'RCPT') answer(behaviour.rcpt, '250 ok');
        else if (command === 'DATA') { inData = behaviour.data === undefined; answer(behaviour.data, '354 go on'); }
        else answer(undefined, '221 bye');
      }
    };
    socket.on('data', onData);
    if (!secure) answer(behaviour.greeting, '220 stub');
  };
  const server = createServer((s) => { sockets.add(s); serve(s, false); });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  try {
    await use((server.address() as AddressInfo).port, seen);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((r) => { server.close(r); });
  }
}

const sender = (port: number, timeouts = {}): SmtpSender =>
  new SmtpSender({ host: '127.0.0.1', port, user: 'mailer', password: 'test-only', from: 'Buspilot <noreply@example.org>' }, { tls: { ca: cert }, timeouts: { idleMs: 300, ...timeouts } });

describe('SMTP sender', () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'buspilot-smtp-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=stub', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
    key = readFileSync(join(dir, 'key.pem'), 'utf8');
    cert = readFileSync(join(dir, 'cert.pem'), 'utf8');
  });
  after(() => { rmSync(dir, { recursive: true, force: true }); });

  it('sends one mail to one person over TLS', async () => {
    await withServer({}, async (port, seen) => {
      assert.deepEqual(await sender(port).send(MAIL), { outcome: 'sent' });
      assert.equal(seen.plainAuth, false, 'the password only goes over TLS');
      assert.ok(seen.commands.some((c) => c.startsWith('MAIL FROM:<noreply@example.org>')));
      assert.deepEqual(seen.commands.filter((c) => c.startsWith('RCPT')), ['RCPT TO:<owner@example.org>']);
      assert.equal(seen.messages.length, 1);
      assert.match(seen.messages[0] ?? '', /^Subject: =\?UTF-8\?/m);
      assert.match(seen.messages[0] ?? '', /^Auto-Submitted: auto-generated/m);
    });
  });

  it('tries again later: nothing listening, no TLS, login refused, busy, sender refused', async () => {
    let closed = 0;
    await withServer({}, (port) => { closed = port; return Promise.resolve(); });
    assert.equal((await sender(closed).send(MAIL)).outcome, 'retry', 'nothing listening');
    // With the code, so a case can't pass because of another failure.
    const cases: [string, Behaviour, RegExp][] = [
      ['no STARTTLS', { startTls: false }, /^ETLS/], ['busy greeting', { greeting: '421 busy' }, / 421 /], ['silent greeting', { greeting: 'hang' }, /^ETIMEDOUT/],
      ['login refused', { auth: '535 no' }, /^EAUTH 535/], ['closed at login', { auth: 'drop' }, /^(ECONNECTION|ESOCKET|CLOSED)/], ['sender refused', { from: '550 sender not allowed' }, / 550 MAIL FROM$/],
      ['recipient later', { rcpt: '451 later' }, / 451 RCPT TO$/], ['refused after the text', { body: '451 later' }, / 451 DATA$/], ['quota', { body: '554 quota' }, / 554 DATA$/],
      // Stalled or closed before the server asked for the text: it has nothing to deliver.
      ...(['from', 'rcpt', 'data'] as const).flatMap((step): [string, Behaviour, RegExp][] => [
        [`${step} silent`, { [step]: 'hang' }, /^ETIMEDOUT/], [`${step} closed`, { [step]: 'drop' }, /^(ECONNECTION|ESOCKET|CLOSED)/], [`${step} 421`, { [step]: '421 too many' }, / 421/],
      ]),
    ];
    await Promise.all(cases.flatMap(([name, behaviour, code]) => [false, true].map((pipelining) => withServer({ ...behaviour, pipelining }, async (port, seen) => {
      const res = await sender(port, { connectMs: name === 'silent greeting' ? 300 : 5000 }).send(MAIL);
      assert.equal(res.outcome, 'retry', `${name}: ${JSON.stringify(res)}`);
      assert.match('code' in res ? res.code : '', code, name);
      assert.equal(seen.plainAuth, false, name);
    }))));
  });

  it('does not log in to a server whose certificate it does not trust', async () => {
    await withServer({}, async (port, seen) => {
      const untrusting = new SmtpSender({ host: '127.0.0.1', port, user: 'mailer', password: 'test-only', from: 'noreply@example.org' });
      assert.equal((await untrusting.send(MAIL)).outcome, 'retry');
      assert.ok(!seen.commands.includes('AUTH'));
    });
  });

  it('gives up on a recipient refused for good, with codes only', async () => {
    for (const pipelining of [false, true]) {
      await withServer({ rcpt: '550 no such user owner@example.org', pipelining }, async (port) => {
        assert.deepEqual(await sender(port).send(MAIL), { outcome: 'failed', code: 'EENVELOPE 550 RCPT TO' });
      });
    }
    await withServer({}, async (port, seen) => {
      assert.equal((await sender(port).send({ ...MAIL, to: 'not an address' })).outcome, 'failed');
      assert.equal(seen.messages.length, 0);
    });
  });

  it('is unknown when the server took the message and gave no answer', async () => {
    for (const behaviour of [{ body: 'drop' }, { body: 'hang' }]) {
      await withServer(behaviour, async (port, seen) => {
        assert.equal((await sender(port).send(MAIL)).outcome, 'unknown', behaviour.body);
        assert.equal(seen.messages.length, 1);
      });
    }
    await withServer({ body: 'hang' }, async (port) => {
      assert.deepEqual(await sender(port, { idleMs: 60_000, totalMs: 500 }).send(MAIL), { outcome: 'unknown', code: 'DEADLINE' });
    });
  });
});
