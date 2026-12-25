/**
 * The way in for an operator's own AI assistant (server#489): an MCP server
 * over Streamable HTTP, with the key of the public API. Off unless
 * PUBLIC_API_MCP is on.
 *
 * - One address, `POST /api/mcp`; on the public host name (PUBLIC_API_HOST)
 *   `/mcp`. It has no /v1: MCP agrees on its version by itself.
 * - The key is checked by `checked()` in public-api.ts, in the same order and
 *   with the same limits as every other request of the API, and before any of
 *   the body is read. The tools are in api/assistant.ts.
 * - A key with notices:publish is refused, although no tool here writes: the
 *   assistant would hold it, and could send notices past these tools.
 * - No state: every request stands alone (as in MCP 2026-07-28), and clients
 *   of earlier versions are answered the same way. No stream is kept open, so
 *   `subscriptions/listen` does not exist here, and a list of several
 *   messages is refused: it would count as one request against the limits.
 * - No CORS headers, and a request with an Origin is refused, as MCP asks for
 *   against DNS rebinding: a web page must not hold a key.
 * - No sign-in with an account (OAuth): not decided yet.
 */
import type { McpRequestContext } from '@modelcontextprotocol/server';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { INSTRUCTIONS, runTool, ToolRefusal, toolsFor } from '../api/assistant.ts';
import type { ApiKey } from '../api/keys.ts';
import { NoticesUnavailable } from '../api/notices.ts';
import type { ApiReads } from '../api/reads.ts';
import type { ViewContext } from '../live/views.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';

export const MCP_PATH = '/api/mcp';
/** A question is a few hundred bytes. */
export const MCP_BODY_MAX = 32 * 1024;

const NO_DATA = 'Buspilot has no current data right now, so this cannot be answered. That says nothing about the buses. Try again in half a minute.';

/** JSON-RPC's own codes; -32000 is free for servers to use. */
const METHOD_NOT_FOUND = -32601;
const INVALID_REQUEST = -32600;
const REFUSED = -32000;

function rpcError(status: number, code: number, message: string, id: string | number | null = null, headers: Record<string, string> = {}): Response {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

/** What can be refused without looking at the key. */
export function refuseBeforeKey(r: Request): Response | null {
  if (r.headers.has('Origin')) return rpcError(403, REFUSED, 'Requests from web pages are not accepted: a key must not be in a page.');
  // Earlier versions of MCP ask with GET for a stream and with DELETE for the end of a session; there is neither.
  if (r.method !== 'POST') return rpcError(405, REFUSED, 'Only POST is accepted here.', null, { Allow: 'POST' });
  return null;
}

/** What can be refused before reading the body. */
export function refuseKeyFor(key: ApiKey): Response | null {
  return key.permissions.includes('notices:publish')
    ? rpcError(403, REFUSED, 'This key may send notices to riders. Use one without notices:publish for an assistant: only a person publishes.')
    : null;
}

export interface McpEndpointDeps {
  reads: ApiReads;
  /** The engine's data; null: none that is recent enough. */
  context: () => ViewContext | null;
  log: Logger;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Answers a request whose key was checked and whose body was read. */
export function createMcpEndpoint({ reads, context, log }: McpEndpointDeps): (request: Request, key: ApiKey, body: unknown) => Promise<Response> {
  const serverFor = ({ authInfo }: McpRequestContext): McpServer => {
    const key = authInfo?.extra?.key as ApiKey | undefined;
    if (!key) throw new Error('an MCP request without a checked key');
    const server = new McpServer({ name: 'buspilot', title: 'Buspilot', version: '1.0.0' }, {
      // The tools of a key do not change while it is connected, and nobody could be told: there is no stream.
      instructions: INSTRUCTIONS, capabilities: { tools: { listChanged: false } },
    });
    for (const tool of toolsFor(key)) {
      server.registerTool(tool.name, {
        title: tool.title, description: tool.description, inputSchema: tool.input, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      }, async (input) => {
        const refuse = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
        const ctx = context();
        if (!ctx) return refuse(NO_DATA);
        try {
          return { content: [{ type: 'text' as const, text: await runTool(tool, { key, ctx, reads }, input) }] };
        } catch (err) {
          if (err instanceof ToolRefusal) return refuse(err.message);
          // Never the text of another error: the SDK would hand it to the assistant.
          if (err instanceof NoticesUnavailable) log.warn('notices were not read for an assistant', { error: errorMessage(err) });
          else log.error('a tool for assistants failed', { tool: tool.name, error: errorMessage(err) });
          return refuse(err instanceof NoticesUnavailable ? NO_DATA : 'Something went wrong in Buspilot. This says nothing about the buses.');
        }
      });
    }
    return server;
  };

  // What clients send wrong is answered to them; it would fill the log.
  const quiet = (): void => undefined;
  const handler = createMcpHandler(serverFor, { responseMode: 'json', onerror: quiet, logger: { debug: quiet, warn: quiet } });

  return async (request, key, body) => {
    if (!isObject(body)) return rpcError(400, INVALID_REQUEST, 'Send one JSON-RPC message for each request.');
    if (body.method === 'subscriptions/listen') {
      return rpcError(404, METHOD_NOT_FOUND, 'Method not found', typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null);
    }
    const answer = await handler.fetch(request, { parsedBody: body, authInfo: { token: '', clientId: key.id, scopes: [...key.permissions], extra: { key } } });
    const headers = new Headers(answer.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(answer.body, { status: answer.status, headers });
  };
}
