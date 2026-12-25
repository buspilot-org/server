/**
 * Stand-in for the engine's MCP address (server#497), for tokens instead of
 * keys. `lookUp(token, resource)` differs between the two trials; what is
 * checked afterwards does not: the engine asks its own data about the
 * connection on every request.
 */
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { serve } from './lib.mjs';

export const SCOPES = ['trips:read', 'notices:read'];

/** Assistants with an older version of MCP get their one answer as an event stream, which temporary tunnels do not pass on well. */
async function asJson(r) {
  if (!r.headers.get('content-type')?.startsWith('text/event-stream')) return r;
  const answers = (await r.text()).split(/\r?\n/).filter((l) => l.startsWith('data: {')).map((l) => l.slice(6));
  const headers = new Headers(r.headers);
  headers.set('content-type', 'application/json');
  return new Response(answers.at(-1) ?? null, { status: answers.length ? r.status : 202, headers });
}

export function createEngine({ issuer, origin, lookUp, live }) {
  const mcp = createMcpHandler(({ authInfo }) => {
    const c = authInfo.extra.connection;
    const s = new McpServer({ name: 'buspilot-trial', version: '0.0.0' }, { capabilities: { tools: { listChanged: false } } });
    s.registerTool('get_operator', { title: 'Operator and access', description: 'Whose buses these are, and what this connection may read.', annotations: { readOnlyHint: true, openWorldHint: false } }, () => ({
      content: [{ type: 'text', text: JSON.stringify({ operator: c.operator, for: c.person, assistant: c.assistant, permissions: c.permissions }) }],
    }));
    return s;
  }, { responseMode: 'json' });

  // `/other` stands for another address that has tokens of the same service.
  return serve(async (r) => {
    const path = new URL(r.url).pathname;
    const meta = /^\/\.well-known\/oauth-protected-resource(\/mcp|\/other)$/.exec(path)?.[1];
    if (meta) return Response.json({ resource: origin + meta, authorization_servers: [issuer], scopes_supported: SCOPES, bearer_methods_supported: ['header'] });
    if (path !== '/mcp' && path !== '/other') return new Response(null, { status: 404 });
    const resource = origin + path;
    const refuse = (error) => new Response(null, {
      status: 401, headers: { 'WWW-Authenticate': `Bearer ${error ? `error="${error}", ` : ''}resource_metadata="${origin}/.well-known/oauth-protected-resource${path}", scope="${SCOPES.join(' ')}"`, 'cache-control': 'no-store' },
    });
    const token = /^Bearer (\S+)$/.exec(r.headers.get('authorization') ?? '')?.[1];
    if (!token) return refuse();
    const found = await lookUp(token, resource);
    const connection = found && live(found.connection);
    if (!connection) return refuse('invalid_token');
    if (r.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    return asJson(await mcp.fetch(r, { authInfo: { token: '', clientId: found.connection, scopes: found.scopes, extra: { connection } } }));
  }, origin);
}
