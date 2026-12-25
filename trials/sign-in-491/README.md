# Trial: sign-in for AI assistants (server#491)

**Throwaway code, never to be deployed.** It compares two libraries for the small service through which operators' AI assistants sign in. Office, the database and the engine's MCP address are stand-ins with invented people, and anybody can sign in as anybody.

| Folder | What |
|---|---|
| `node/` | the service with [oidc-provider](https://github.com/panva/node-oidc-provider), as a Node process with SQLite |
| `worker/` | the service with [@cloudflare/workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider), in the local Workers runtime |
| `shared/` | the stand-ins, the same for both |
| `check.mjs` | the same checks for both |
| `online.mjs` | the Node service behind temporary public addresses, to try assistants on the web |

```bash
pnpm install
pnpm check        # all checks at the same time, a bit more than a minute
pnpm start:node   # or start:worker: leaves it running, to connect an assistant by hand
```

The checks fetch the documents with which Claude Code, Claude and ChatGPT register, so they need the internet. ChatGPT's server answers the local Workers runtime with 403: that one check fails for the Worker.

By hand, on 2026-12-25: Claude Code 2.1.332 and the MCP Inspector 2.20.0 (in a browser) connected to both. Claude on the web and ChatGPT connected to the Node version.

## How it works

1. The assistant asks the MCP address, gets 401 and the address of the service, and opens the service in the person's browser.
2. The service keeps the request, bound to this browser by a cookie, and sends the browser to Office with a signed note: which assistant, and where the access goes.
3. The person signs in and agrees in Office. That makes a connection (person, assistant, operator, permissions) and a code that works once, for two minutes, for this request.
4. Office sends the browser back. The service swaps the code for the connection's ID and gives the assistant its tokens. The "account" of the library is the connection, not the person.
5. On each request the engine looks up the token, compares the address it was made for, and checks the connection in its own data.

## With assistants on the web

They need public https addresses for the service, Office and the engine. This opens three temporary ones with random names (Cloudflare "quick tunnels", without an account; `cloudflared` must be installed):

```bash
pnpm start:online
```

- **Whoever knows the addresses can sign in as anybody.** Invented data only, and only while somebody watches.
- It writes each request to the screen, without codes and tokens, and lines with `EVENT` for registrations, tokens and refusals. A token lasts 5 minutes here, so a renewal can be seen.
- `kill -USR2 <pid>` ends all connections, as "End" in Office would.
- Ctrl-C closes the addresses and checks that they no longer lead here. After 60 minutes this happens by itself (`MINUTES=30` for less). If the program is killed, the tunnels end within seconds.

What the person does (menus as documented by Anthropic and OpenAI on 2026-12-25), with the MCP address from the line `READY`:

**Claude:** claude.ai/customize/connectors → **+ Add** → **Add custom connector** → paste the address → **Continue** → name `Buspilot trial` → sign-in method **OAuth**, and leave the client that Claude has selected → **Add** → **Connect** if it does not ask by itself → on the stand-in page: **tanaka** → **Connect**. In a new chat: **+** → **Connectors** → switch it on → ask "Use Buspilot trial: which operator can you read?" In a Team or Enterprise plan an owner first adds it in the organization settings under Connectors.

**ChatGPT:** chatgpt.com/plugins → **+** → **Add custom MCP server** → name `Buspilot trial`, the address, authentication **OAuth** → tick **I understand and want to continue** → **Create as a plugin** → sign in on the stand-in page as above. In a new chat: **@**, choose the plugin, ask the same. OpenAI documents this for Business, Enterprise and Edu.

Afterwards the person removes the connector and the plugin again.

With other public addresses that lead to the ports 4910, 4911 and 4912: `TRIAL_PUBLIC=https://<service>,https://<office>,https://<engine> pnpm start:node`. `check.mjs` tests this form without being online.
