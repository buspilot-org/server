import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import type { HttpRequest, HttpResponse } from '../../src/alerts/fcm.ts';
import { FcmSender, classifyFcmResponse, loadServiceAccount, parseServiceAccount } from '../../src/alerts/fcm.ts';
import { buildNoticePayload, buildPayload, languageOf, notificationText, pick } from '../../src/alerts/messages.ts';
import type { FollowNotice, PushPayload } from '../../src/alerts/types.ts';
import { FakeClock, subscription } from '../replay/harness.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY_JSON = JSON.stringify({
  type: 'service_account', project_id: 'buspilot-test', client_email: 'engine@buspilot-test.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: 'https://oauth2.example.test/token',
});

function response(status: number, body: unknown = {}, headers: Record<string, string> = {}): HttpResponse {
  return { status, header: (n) => headers[n] ?? null, text: typeof body === 'string' ? body : JSON.stringify(body) };
}

function fcmError(status: number, code: string, message = '', fcmCode?: string): HttpResponse {
  const details = fcmCode ? [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: fcmCode }] : [];
  return response(status, { error: { code: status, status: code, message, details } });
}

const payload = { data: { kind: 'approaching' } } as unknown as PushPayload;

/** Fake HTTP: OAuth token endpoint and FCM. */
function fakeHttp(fcm: (req: HttpRequest) => HttpResponse) {
  const requests: HttpRequest[] = [];
  let tokens = 0;
  const http = (req: HttpRequest): Promise<HttpResponse> => {
    requests.push(req);
    if (req.url === 'https://oauth2.example.test/token') {
      tokens++;
      return Promise.resolve(response(200, { access_token: `access-${tokens}`, expires_in: 3600, token_type: 'Bearer' }));
    }
    return Promise.resolve(fcm(req));
  };
  return { http, requests, tokenRequests: () => tokens };
}

describe('FCM service account', () => {
  it('parses a key file and rejects anything else', () => {
    const sa = parseServiceAccount(KEY_JSON);
    assert.equal(sa.projectId, 'buspilot-test');
    assert.throws(() => parseServiceAccount('{"type": "authorized_user"}'), /service_account/);
    assert.throws(() => parseServiceAccount('not json'), /not valid JSON/);
  });

  it('comes from FCM_SERVICE_ACCOUNT_JSON or _FILE; none means push is off', () => {
    assert.equal(loadServiceAccount({}), null);
    assert.equal(loadServiceAccount({ FCM_SERVICE_ACCOUNT_JSON: KEY_JSON })?.clientEmail, 'engine@buspilot-test.iam.gserviceaccount.com');
    assert.throws(() => loadServiceAccount({ FCM_SERVICE_ACCOUNT_JSON: KEY_JSON, FCM_SERVICE_ACCOUNT_FILE: '/x' }), /not both/);
  });
});

describe('FCM sender', () => {
  it('gets an OAuth token with a signed JWT, caches it, and sends to the FID', async () => {
    const clock = new FakeClock(new Date('2026-11-24T07:00:00Z'));
    const fake = fakeHttp(() => response(200, { name: 'projects/buspilot-test/messages/1' }));
    const sender = new FcmSender({ serviceAccount: parseServiceAccount(KEY_JSON), http: fake.http, clock });
    assert.deepEqual(await sender.send({ target: 'fid-123', payload }), { ok: true });
    assert.deepEqual(await sender.send({ target: 'fid-456', payload }), { ok: true });
    assert.equal(fake.tokenRequests(), 1, 'token cached');

    const [tokenReq, send] = fake.requests;
    assert.ok(tokenReq && send);
    const form = new URLSearchParams(tokenReq.body);
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [h, c, sig] = (form.get('assertion') ?? '').split('.');
    assert.ok(h && c && sig);
    assert.ok(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sig, 'base64url')), 'signed with the key');
    const claims = JSON.parse(Buffer.from(c, 'base64url').toString()) as Record<string, unknown>;
    assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
    assert.equal(claims.aud, 'https://oauth2.example.test/token');

    assert.equal(send.url, 'https://fcm.googleapis.com/v1/projects/buspilot-test/messages:send');
    assert.equal(send.headers.authorization, 'Bearer access-1');
    assert.deepEqual(JSON.parse(send.body), { message: { fid: 'fid-123', data: { kind: 'approaching' } } });

    clock.set(new Date('2026-11-24T07:56:00Z')); // less than 5 min before expiry
    await sender.send({ target: 'fid-123', payload });
    assert.equal(fake.tokenRequests(), 2, 'refreshed before it expires');
  });

  it('can address a registration token instead (FCM_TARGET=token)', async () => {
    const fake = fakeHttp(() => response(200));
    const sender = new FcmSender({ serviceAccount: parseServiceAccount(KEY_JSON), http: fake.http, targetField: 'token', projectId: 'other' });
    await sender.send({ target: 't', payload });
    const send = fake.requests[1];
    assert.equal(send?.url, 'https://fcm.googleapis.com/v1/projects/other/messages:send');
    assert.equal((JSON.parse(send.body) as { message: Record<string, unknown> }).message.token, 't');
  });

  it('401: retryable, and the next attempt gets a new access token', async () => {
    let first = true;
    const fake = fakeHttp(() => {
      const r = first ? fcmError(401, 'UNAUTHENTICATED') : response(200);
      first = false;
      return r;
    });
    const sender = new FcmSender({ serviceAccount: parseServiceAccount(KEY_JSON), http: fake.http });
    assert.deepEqual(await sender.send({ target: 'f', payload }), { ok: false, code: 'UNAUTHENTICATED', retryable: true, invalidTarget: false });
    assert.deepEqual(await sender.send({ target: 'f', payload }), { ok: true });
    assert.equal(fake.tokenRequests(), 2);
  });

  it('network errors and token endpoint failures are retryable', async () => {
    const sender = new FcmSender({ serviceAccount: parseServiceAccount(KEY_JSON), http: () => Promise.reject(new Error('ECONNRESET')) });
    assert.deepEqual(await sender.send({ target: 'f', payload }), { ok: false, code: 'AUTH', retryable: true, invalidTarget: false });
    let calls = 0;
    const flaky = new FcmSender({
      serviceAccount: parseServiceAccount(KEY_JSON),
      http: (req) => (++calls === 1 || req.url.includes('oauth2') ? Promise.resolve(response(200, { access_token: 'a' })) : Promise.reject(new Error('timeout'))),
    });
    assert.deepEqual(await flaky.send({ target: 'f', payload }), { ok: false, code: 'NETWORK', retryable: true, invalidTarget: false });
  });
});

describe('FCM error classification', () => {
  const c = (r: HttpResponse) => {
    const res = classifyFcmResponse(r);
    return res.ok ? 'ok' : `${res.code} retry=${String(res.retryable)} invalid=${String(res.invalidTarget)}${res.retryAfterS ? ` after=${res.retryAfterS}` : ''}`;
  };

  it('maps FCM errors', () => {
    assert.equal(c(response(200)), 'ok');
    assert.equal(c(fcmError(404, 'NOT_FOUND', 'Requested entity was not found.', 'UNREGISTERED')), 'UNREGISTERED retry=false invalid=true');
    // Every send would get these (wrong project or key, a field FCM does not know): never clear tokens.
    assert.equal(c(fcmError(403, 'PERMISSION_DENIED', '', 'SENDER_ID_MISMATCH')), 'SENDER_ID_MISMATCH retry=false invalid=false');
    const badRequest = (field: string, message: string) => response(400, {
      error: { code: 400, status: 'INVALID_ARGUMENT', message, details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field }] }] },
    });
    assert.equal(c(badRequest('message.fid', 'The registration token is not a valid FCM registration token')), 'INVALID_ARGUMENT retry=false invalid=true');
    assert.equal(c(badRequest('message.token', 'The registration token is not a valid FCM registration token')), 'INVALID_ARGUMENT retry=false invalid=true');
    assert.equal(c(badRequest('message', 'Invalid JSON payload received. Unknown name "fid" at \'message\': Cannot find field.')), 'INVALID_ARGUMENT retry=false invalid=false', 'an unknown fid field does not wipe tokens');
    assert.equal(c(fcmError(400, 'INVALID_ARGUMENT', 'The registration token is not a valid FCM registration token', 'INVALID_ARGUMENT')), 'INVALID_ARGUMENT retry=false invalid=false', 'without a field violation on the target: kept');
    assert.equal(c(fcmError(400, 'INVALID_ARGUMENT', 'Invalid value at \'message.android.ttl\'', 'INVALID_ARGUMENT')), 'INVALID_ARGUMENT retry=false invalid=false', 'a bad message does not clear the target');
    assert.equal(c({ ...fcmError(429, 'RESOURCE_EXHAUSTED', '', 'QUOTA_EXCEEDED'), header: (n) => (n === 'retry-after' ? '3600' : null) }), 'QUOTA_EXCEEDED retry=true invalid=false after=60', 'Retry-After capped');
    assert.equal(c(fcmError(429, 'RESOURCE_EXHAUSTED', '', 'QUOTA_EXCEEDED')), 'QUOTA_EXCEEDED retry=true invalid=false');
    assert.equal(c({ ...fcmError(503, 'UNAVAILABLE', '', 'UNAVAILABLE'), header: (n) => (n === 'retry-after' ? '30' : null) }), 'UNAVAILABLE retry=true invalid=false after=30');
    assert.equal(c(fcmError(500, 'INTERNAL', '', 'INTERNAL')), 'INTERNAL retry=true invalid=false');
    assert.equal(c(fcmError(401, 'UNAUTHENTICATED', '', 'THIRD_PARTY_AUTH_ERROR')), 'THIRD_PARTY_AUTH_ERROR retry=true invalid=false');
    assert.equal(c(response(502, '<html>bad gateway</html>')), 'HTTP_502 retry=true invalid=false');
    assert.equal(c(fcmError(403, 'PERMISSION_DENIED')), 'PERMISSION_DENIED retry=false invalid=false');
  });
});

describe('push messages', () => {
  const now = new Date('2026-11-24T07:35:00+09:00');
  const base = {
    sub: subscription('A', 4), sequence: 4, route: { id: 'route-1', name: { ja: '朝便A', en: 'Morning route A' }, shortName: 'A' },
    patternId: 'pattern-1', tripInstanceId: 'T1' as string | null, tripId: 'trip-1' as string | null, serviceDate: '2026-11-24', fromTimetable: false,
    tripKind: 'scheduled' as const, tripTitle: null,
    tripStart: new Date('2026-11-24T07:30:00+09:00'), eta: new Date(now.getTime() + 290_000), delayS: null, deliveryId: 'd1', now, ttlS: 1800,
  };

  it('language: ja or en from the device tag (others get English); Japanese without one', () => {
    assert.equal(languageOf(null), 'ja');
    assert.equal(languageOf('ja-JP'), 'ja');
    assert.equal(languageOf('de'), 'en');
    assert.equal(languageOf('pt-BR'), 'en');
    assert.equal(pick({ ja: '北野', de: 'Kitano' }, 'en'), '北野');
    assert.equal(pick({ fr: 'x' }, 'ja'), 'x');
  });

  it('texts for every kind', () => {
    const t = (variant: Parameters<typeof notificationText>[0]['variant'], lang: string, over = {}) =>
      notificationText({ ...base, variant, sub: subscription('A', 4, { language: lang }), ...over }).body;
    assert.equal(notificationText({ ...base, variant: 'approaching' }).title, 'A Morning route A');
    assert.equal(t('approaching', 'en'), 'The bus arrives at Stop 4 in about 5 min.');
    assert.equal(t('approaching', 'en', { eta: null }), 'The bus is approaching Stop 4.');
    assert.equal(t('approaching', 'en', { eta: new Date(now.getTime() + 10_000) }), 'The bus arrives at Stop 4 in about 1 min.');
    assert.equal(t('arrived', 'ja'), 'バスが停留所4に到着しました。');
    assert.equal(t('passed', 'en'), 'The bus passed Stop 4 without stopping.');
    assert.equal(t('delayed', 'en', { delayS: 720 }), 'The bus is running about 12 min late. Expected at Stop 4 around 07:39.');
    assert.equal(t('cancelled', 'en'), 'The 07:30 trip on 24/11 is cancelled.');
    assert.equal(t('cancelled', 'ja'), '11月24日 07:30発の便は運休です。');
    assert.equal(t('cancelled', 'en', { endedEarly: true }), "The 07:30 trip has ended early. The bus won't come to Stop 4.");
    assert.equal(t('cancelled', 'ja', { endedEarly: true }), '07:30発の便は途中で運行を終了しました。バスは停留所4には来ません。');
    assert.equal(t('cancelled', 'en', { endedEarly: true, tripKind: 'live' }), "This trip has ended early. The bus won't come to Stop 4.");
    assert.equal(t('cancelled', 'ja', { endedEarly: true, tripKind: 'live' }), 'この運行は途中で終了しました。バスは停留所4には来ません。');
    assert.equal(t('passed', 'de'), 'The bus passed Stop 4 without stopping.', 'German devices get English');
  });

  it('payload: string data, channel, TTL and collapse keys', () => {
    const p = buildPayload({ ...base, variant: 'approaching' });
    assert.equal(p.android.ttl, '1800s');
    assert.equal(p.android.priority, 'HIGH');
    assert.equal(p.apns.headers['apns-expiration'], String(Math.floor(now.getTime() / 1000) + 1800));
    assert.equal(p.apns.headers['apns-collapse-id'], 'T1:4');
    assert.equal(p.data.eta, base.eta.toISOString());
    assert.equal(p.data.delay_s, '');
    assert.equal(buildPayload({ ...base, variant: 'cancelled', ttlS: 5 }).android.ttl, '60s', 'at least a minute');
    assert.equal(p.data.source, 'live');
    assert.equal(p.data.scheduled_arrival, '');
  });

  it('refs of imported timetables (server#174): feed key, stop, trip and route; "" for Office operators', () => {
    const office = buildPayload({ ...base, variant: 'approaching' });
    assert.deepEqual([office.data.feed_key, office.data.stop_ref, office.data.trip_ref, office.data.route_ref], ['', '', '', '']);
    const imported = buildPayload({
      ...base, variant: 'approaching', tripInstanceId: null, fromTimetable: true,
      sub: subscription('A', 4, { feedKey: '9000020282031-t', stopRef: '9000020282031-t:S4' }),
      tripRef: '9000020282031-t:T%201', routeRef: '9000020282031-t:R1',
    });
    assert.deepEqual([imported.data.feed_key, imported.data.stop_ref, imported.data.trip_ref, imported.data.route_ref],
      ['9000020282031-t', '9000020282031-t:S4', '9000020282031-t:T%201', '9000020282031-t:R1']);
    assert.equal(imported.data.stop_id, base.sub.stopId, 'ids stay for older apps');
  });

  it('follow notices carry the refs written with them (server#174)', () => {
    const n: FollowNotice = {
      id: 'n1', operatorId: 'op', deviceId: 'dev', subscriptionId: 'sub-1', kind: 'ended', reason: 'route_removed', scope: 'routes',
      stopId: 'stop-4', stopName: { ja: '病院前' }, tripId: null, tripInstanceId: null, routeIds: ['route-1', 'route-2'],
      nearbyStopId: null, audienceName: null, createdAt: now, pushToken: 'tok', language: 'ja',
    };
    const office = buildNoticePayload(n).data;
    assert.deepEqual([office.feed_key, office.stop_ref, office.route_refs], ['', '', '']);
    const imported = buildNoticePayload({
      ...n, refs: { feedKey: 'k', stopRef: 'k:S4', tripRef: null, routeRefs: ['k:R1', null], nearbyStopRef: null },
    }).data;
    assert.deepEqual([imported.feed_key, imported.stop_ref, imported.trip_ref, imported.route_refs, imported.nearby_stop_ref],
      ['k', 'k:S4', '', 'k:R1,', '']);
    const long = `9000020282031-${'x'.repeat(80)}:${encodeURIComponent('長い路線名の路線'.repeat(4))}`;
    const many = buildNoticePayload({
      ...n, routeIds: Array.from({ length: 30 }, () => n.subscriptionId),
      refs: { feedKey: 'k', stopRef: 'k:S4', tripRef: null, routeRefs: Array.from({ length: 30 }, () => long), nearbyStopRef: null },
    }).data;
    assert.equal(many.route_refs, '', 'route refs left out past the FCM size budget');
    assert.ok(JSON.stringify(many).length < 4000);
    assert.equal(many.stop_ref, 'k:S4');
    const byRef = buildNoticePayload({ ...n, stopId: null, routeIds: [], refs: { feedKey: 'k', stopRef: 'k:S4', tripRef: null, routeRefs: [], nearbyStopRef: null } }).data;
    assert.equal(byRef.stop_id, '', 'a follow by ref has no stop id: all data values are strings');
  });

  it('a follow that moved to a new timetable says both times (server#487)', () => {
    const n: FollowNotice = {
      id: 'n1', operatorId: 'op', deviceId: 'd', subscriptionId: 'old', kind: 'moved', reason: 'trip_removed', scope: 'trip',
      stopId: 'stop-4', stopName: { ja: '病院前', en: 'Hospital' }, tripId: 'trip-1', tripInstanceId: null, routeIds: [],
      moved: { subscriptionId: 'new', tripId: 'trip-2', oldStopTime: 27120, newStopTime: 27300 },
      nearbyStopId: null, audienceName: null, createdAt: new Date('2026-12-26T00:00:00Z'), pushToken: 'tok', language: 'ja',
    };
    const p = buildNoticePayload(n);
    assert.equal(p.notification.body, '時刻表が新しくなりました。「病院前」の07:32のバスは07:35になりました。お知らせは07:35のバスで続きます。');
    assert.deepEqual([p.data.kind, p.data.reason, p.data.new_subscription_id, p.data.new_trip_id], ['moved', 'trip_removed', 'new', 'trip-2']);
    const en = (oldStopTime: number | null, newStopTime: number | null): string => buildNoticePayload({
      ...n, language: 'en', moved: { subscriptionId: 'new', tripId: 'trip-2', oldStopTime, newStopTime } }).notification.body;
    assert.equal(en(86100, 87000), 'There is a new timetable. Your 23:55 bus at Hospital now comes at 00:10. Your alerts continue for the 00:10 bus.');
    assert.equal(en(27120, 27120), 'There is a new timetable. Your alerts for the 07:32 bus at Hospital continue as before.');
    assert.equal(en(null, 27120), 'There is a new timetable. Your alerts for Hospital continue with the bus at the new time.');
  });

  it('keeps the APNs collapse id within 64 bytes for a long trip ref (server#174)', () => {
    const tripRef = `9000020282031-t:${encodeURIComponent('平日朝の急行便'.repeat(3))}`;
    const p = buildPayload({ ...base, variant: 'approaching', tripInstanceId: null, tripId: tripRef, fromTimetable: true });
    const tag = p.apns.headers['apns-collapse-id'];
    assert.ok(tag !== undefined && Buffer.byteLength(tag) <= 64, tag);
    assert.equal(p.android.notification.tag, tag);
    const short = buildPayload({ ...base, variant: 'approaching', tripInstanceId: null, tripId: 'trip-1', fromTimetable: true });
    assert.equal(short.apns.headers['apns-collapse-id'], `trip-1:${base.serviceDate}:${String(base.sequence)}`, 'short tags unchanged');
  });

  it('timetable alerts (server#94): labelled as from the timetable in title, text and data, never as live', () => {
    const tt = { ...base, variant: 'approaching' as const, tripInstanceId: null, fromTimetable: true };
    const ja = notificationText({ ...tt, sub: subscription('A', 4, { language: 'ja' }) });
    assert.equal(ja.title, 'A 朝便A（時刻表）');
    assert.equal(ja.body, '時刻表では5分後（07:39）に停留所4に着く予定です。');
    const en = notificationText({ ...tt, sub: subscription('A', 4, { language: 'en' }) });
    assert.equal(en.title, 'A Morning route A (timetable)');
    assert.equal(en.body, 'By the timetable, the bus is due at Stop 4 in 5 min (07:39).');
    const p = buildPayload(tt);
    assert.equal(p.data.source, 'timetable');
    assert.equal(p.data.eta, '', 'no ETA: an app that does not know the flag shows nothing live');
    assert.equal(p.data.scheduled_arrival, base.eta.toISOString());
    assert.equal(p.data.trip_instance_id, '');
    assert.equal(p.data.trip_id, 'trip-1');
    assert.equal(p.apns.headers['apns-collapse-id'], 'trip-1:2026-11-24:4');
    assert.equal(p.apns.payload.aps['thread-id'], 'trip-1:2026-11-24');
  });

  it('the trip\'s first stop (server#123): when the bus leaves, ja and en, live and timetable', () => {
    const dep = base.eta;
    const fs = { ...base, firstStop: true, departure: dep };
    const t = (variant: Parameters<typeof notificationText>[0]['variant'], lang: string, over = {}) =>
      notificationText({ ...fs, variant, sub: subscription('A', 4, { language: lang }), ...over }).body;
    assert.equal(t('approaching', 'ja'), 'バスはあと約5分で停留所4を出発します。');
    assert.equal(t('approaching', 'en'), 'The bus leaves Stop 4 in about 5 min.');
    assert.equal(t('approaching', 'ja', { eta: null }), 'バスはまもなく停留所4を出発します。');
    assert.equal(t('arrived', 'ja', { eta: null }), 'バスが停留所4に来ています。07:39発です。');
    assert.equal(t('arrived', 'en', { eta: null }), 'The bus is at Stop 4. It leaves at 07:39.');
    assert.equal(t('arrived', 'ja', { eta: null, departure: new Date(now.getTime() - 60_000) }), 'バスが停留所4に来ています。まもなく出発します。', 'never a time already past');
    assert.equal(t('arrived', 'en', { eta: null, departure: null }), 'The bus is at Stop 4.', 'no planned time');
    assert.equal(t('delayed', 'ja', { delayS: 720 }), 'バスは約12分遅れています。停留所4を07:39ごろ出発予定です。');
    assert.equal(t('delayed', 'en', { delayS: 720 }), 'The bus is running about 12 min late. Expected to leave Stop 4 around 07:39.');

    const tt = { ...fs, variant: 'approaching' as const, tripInstanceId: null, fromTimetable: true, scheduledArrival: new Date(dep.getTime() - 120_000) };
    assert.equal(notificationText({ ...tt, sub: subscription('A', 4, { language: 'ja' }) }).body, '時刻表では5分後（07:39）に停留所4を出発する予定です。');
    assert.equal(notificationText({ ...tt, sub: subscription('A', 4, { language: 'en' }) }).body, 'By the timetable, the bus leaves Stop 4 in 5 min (07:39).');
    assert.equal(notificationText({ ...tt, sub: subscription('A', 4, { language: 'ja' }) }).title, 'A 朝便A（時刻表）');
    const p = buildPayload(tt);
    assert.equal(p.data.scheduled_departure, dep.toISOString());
    assert.equal(p.data.scheduled_arrival, tt.scheduledArrival.toISOString());
    assert.equal(buildPayload({ ...base, variant: 'approaching' }).data.scheduled_departure, '', 'other stops: empty');
    assert.equal(buildPayload({ ...fs, variant: 'approaching' }).data.scheduled_departure, dep.toISOString(), 'live too');
  });

  it('passed after stopping (server#26): "the bus has left", ja and en', () => {
    const t = (lang: string) => notificationText({ ...base, variant: 'passed', stopped: true, sub: subscription('A', 4, { language: lang }) }).body;
    assert.equal(t('ja'), 'バスは停留所4を出発しました。');
    assert.equal(t('en'), 'The bus has left Stop 4.');
    assert.equal(notificationText({ ...base, variant: 'passed', stopped: false, sub: subscription('A', 4, { language: 'ja' }) }).body, 'バスは停留所4に停車せずに通過しました。');
  });
});
