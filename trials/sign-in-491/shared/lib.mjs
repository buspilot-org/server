import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const random = () => randomBytes(32).toString('base64url');
export const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** What the sign-in service tells Office about a request. Signed: anybody can write a link to Office. */
export const signTicket = (data, secret) => {
  const body = Buffer.from(JSON.stringify(data)).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
};
export const readTicket = (ticket, secret) => {
  const [body, mac] = String(ticket).split('.');
  const want = createHmac('sha256', secret).update(body ?? '').digest();
  const got = Buffer.from(mac ?? '', 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  const data = JSON.parse(Buffer.from(body, 'base64url').toString());
  return data.exp > Date.now() ? data : null;
};

/** node:http handler from a function (Request) => Response. */
export const serve = (fn, origin) => async (req, res) => {
  const chunks = [];
  try { for await (const c of req) chunks.push(c); } catch { return res.destroy(); } // the other side went away
  const url = `${origin}${req.url}`;
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks);
  let r;
  try { r = await fn(new Request(url, { method: req.method, headers: Object.entries(req.headers).flatMap(([k, v]) => [].concat(v).map((x) => [k, x])), body })); } catch (e) { console.error(e); r = new Response('error', { status: 500 }); }
  res.statusCode = r.status;
  r.headers.forEach((v, k) => { if (k !== 'set-cookie') res.setHeader(k, v); });
  const cookies = r.headers.getSetCookie();
  if (cookies.length) res.setHeader('set-cookie', cookies);
  res.end(Buffer.from(await r.arrayBuffer()));
};
