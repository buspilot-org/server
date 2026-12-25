# Trial: sign-in for AI assistants (server#491)

**Throwaway code, never to be deployed.** It compares two libraries for the small service through which operators' AI assistants sign in. Office, the database and the engine's MCP address are stand-ins with invented people, and anybody can sign in as anybody.

| Folder | What |
|---|---|
| `node/` | the service with [oidc-provider](https://github.com/panva/node-oidc-provider), as a Node process with SQLite |
| `worker/` | the service with [@cloudflare/workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider), in the local Workers runtime |
| `shared/` | the stand-ins, the same for both |
| `check.mjs` | the same checks for both |

```bash
pnpm install
pnpm check        # all checks at the same time, a bit more than a minute
pnpm start:node   # or start:worker: leaves it running, to connect an assistant by hand
```

The checks fetch the documents with which Claude Code, Claude and ChatGPT register, so they need the internet. ChatGPT's server answers the local Workers runtime with 403: that one check fails for the Worker.

By hand, on 2026-12-25: Claude Code 2.1.332 and the MCP Inspector 2.20.0 (in a browser) connected to both.

## How it works

1. The assistant asks the MCP address, gets 401 and the address of the service, and opens the service in the person's browser.
2. The service keeps the request, bound to this browser by a cookie, and sends the browser to Office with a signed note: which assistant, and where the access goes.
3. The person signs in and agrees in Office. That makes a connection (person, assistant, operator, permissions) and a code that works once, for two minutes, for this request.
4. Office sends the browser back. The service swaps the code for the connection's ID and gives the assistant its tokens. The "account" of the library is the connection, not the person.
5. On each request the engine looks up the token, compares the address it was made for, and checks the connection in its own data.

## With assistants on the web

They need public https addresses for the service, Office and the engine (ports 4910, 4911, 4912), for example from a tunnel. The Node version is prepared for that:

```bash
TRIAL_PUBLIC=https://<service>,https://<office>,https://<engine> pnpm start:node
```

`check.mjs` tests this form without being online. Whatever is in front must overwrite the `X-Forwarded-*` headers. Only for an hour or so, and only with the invented data.
