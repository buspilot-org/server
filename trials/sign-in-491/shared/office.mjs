/**
 * Stand-in for Office and for the functions in the database behind it: people
 * sign in, agree, and see or end connections. In the real thing the parts
 * marked (db) are database functions.
 */
import { escape, random, readTicket, serve, sha256 } from './lib.mjs';

export const PEOPLE = {
  tanaka: { roles: { A: 'owner' } },
  suzuki: { roles: { A: 'editor' } },
  sato: { roles: { A: 'driver' } },
  yamada: { roles: { A: 'owner', B: 'driver' } },
  card: { roles: { A: 'owner' }, session: 'staff-card' }, // whoever holds a card session cannot connect
};

export function createOffice({ origin, secret, serviceReturn, onEnd }) {
  const sessions = new Map(); // cookie -> person
  const connections = new Map(); // id -> { person, operator, assistant, permissions, state }
  const codes = new Map(); // sha256(code) -> { connection, request, exp }

  const may = (person, operator) => ['owner', 'editor'].includes(PEOPLE[person]?.roles[operator]) && !PEOPLE[person].session;
  /** (db) Checked by the engine on every request, and by the sign-in service before it renews a token. */
  const live = (id) => {
    const c = connections.get(id);
    return c?.state === 'active' && may(c.person, c.operator) ? c : null;
  };
  const end = async (id) => {
    const c = connections.get(id);
    if (!c) return;
    c.state = 'ended';
    await onEnd(id);
  };

  const page = (html, status = 200) => new Response(`<!doctype html><meta charset="utf-8"><title>Office (stand-in)</title>${html}`, {
    status, headers: { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'", 'cache-control': 'no-store' },
  });

  const handler = serve(async (r) => {
    const url = new URL(r.url);
    const person = sessions.get(/(?:^|; )office=([^;]+)/.exec(r.headers.get('cookie') ?? '')?.[1]);
    if (url.pathname === '/login') { // stand-in for signing in
      const as = url.searchParams.get('as');
      if (!Object.hasOwn(PEOPLE, as)) return page('Nobody of this name', 400);
      const id = random();
      sessions.set(id, as);
      const next = url.searchParams.get('next') ?? '/';
      return new Response(null, { status: 302, headers: { location: next.startsWith('/connect?') ? next : '/', 'set-cookie': `office=${id}; HttpOnly; SameSite=Lax; Path=/` } });
    }
    if (url.pathname === '/connect' && r.method === 'GET') {
      const t = readTicket(url.searchParams.get('ticket'), secret);
      if (!t) return page('This link is not valid any more. Start again in your assistant.', 400);
      const next = encodeURIComponent(url.pathname + url.search);
      if (!person) return page(`<h1>Sign in</h1>${Object.keys(PEOPLE).map((p) => `<p><a href="/login?as=${p}&next=${next}">${p}</a>`).join('')}`);
      const operators = Object.keys(PEOPLE[person].roles).filter((o) => may(person, o));
      return page(`<h1>Connect an assistant</h1><p>${escape(t.name)} (<strong>${escape(t.address)}</strong>) wants to read trips and notices.</p>
        ${t.local ? '<p><strong>The access goes to a program on this computer.</strong></p>' : ''}<p>Go on only if you have just started this yourself. Signed in as ${escape(person)}.</p>
        <form method="post"><input type="hidden" name="ticket" value="${escape(url.searchParams.get('ticket'))}">
        <select name="operator">${operators.map((o) => `<option>${o}</option>`).join('')}</select>
        <button name="answer" value="yes">Connect</button> <button name="answer" value="no">Cancel</button></form>`);
    }
    if (url.pathname === '/connect' && r.method === 'POST') { // (db) agree
      if (r.headers.get('origin') !== url.origin) return page('Not from this page', 403);
      const form = await r.formData();
      const t = readTicket(form.get('ticket'), secret);
      if (!t || !person) return page('Start again in your assistant.', 400);
      const back = new URL(serviceReturn(t.request));
      if (form.get('answer') !== 'yes') back.searchParams.set('error', 'access_denied');
      else {
        const operator = String(form.get('operator'));
        if (!may(person, operator)) return page('Only owners and editors can connect an assistant.', 403);
        const id = random().slice(0, 16);
        const code = random();
        connections.set(id, { person, operator, assistant: `${t.name} (${t.address})${t.local ? ', a program on a computer' : ''}`, permissions: t.permissions, state: 'agreed' });
        codes.set(sha256(code), { connection: id, request: t.request, exp: Date.now() + 120_000 });
        back.searchParams.set('code', code);
      }
      return new Response(null, { status: 303, headers: { location: back.href } });
    }
    // Called by the sign-in service only, with its secret.
    if (url.pathname.startsWith('/internal/')) {
      if (r.headers.get('authorization') !== `Bearer ${secret}`) return new Response(null, { status: 401 });
      if (url.pathname === '/internal/redeem') { // (db) works once, only for the request it was given for
        const { code, request } = await r.json();
        const key = sha256(code);
        const c = codes.get(key);
        codes.delete(key);
        if (!c || c.request !== request || c.exp < Date.now()) return Response.json({ error: 'refused' }, { status: 403 });
        const connection = connections.get(c.connection);
        // Ended in the meantime, or no longer an owner or editor: it stays ended.
        if (connection.state !== 'agreed' || !may(connection.person, connection.operator)) return Response.json({ error: 'refused' }, { status: 403 });
        connection.state = 'active';
        return Response.json({ connection: c.connection, permissions: connection.permissions });
      }
      if (url.pathname === '/internal/live') return Response.json({ live: live(url.searchParams.get('connection')) !== null });
    }
    return page(`<p>${person ? `Signed in as ${escape(person)}` : 'Not signed in'}`, 200);
  }, origin);
  return { handler, connections, live, end };
}
