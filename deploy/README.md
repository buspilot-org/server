# Deploying the engine

The engine runs on a single host with Docker Compose, next to Traccar, and is reachable at `https://engine.buspilot.org` through its own Cloudflare named tunnel. No port is published on the host. The pattern is the same as `karida-org/meshtastic-hub` and `/srv/traccar` on srv01: the repository is cloned on the server and Compose builds the image from source.

```text
Crew app (OsmAnd) ───────▶ Cloudflare ──tunnel──▶ cloudflared ──▶ engine:8080 /v1/positions ──▶ Supabase (session pooler)
Rider app, public pages ─▶ Cloudflare ──tunnel──▶ cloudflared ──▶ engine:8080 /v1/live, /v1/public
Traccar (deprecated) ────▶ Cloudflare ──tunnel──▶ cloudflared ──▶ engine:8080 /v1/traccar/positions/<secret>
```

Phones send their positions straight to the engine (server#41, internal concept `positions.md`); the Traccar server is no longer in the path. The Traccar route stays only while the demo vehicle still goes through Traccar, and only with `TRACCAR_FORWARD_SECRET` set.

| File | |
|---|---|
| `compose.yaml` | `engine` (built from `../engine`) and `cloudflared` |
| `.env.example` | Engine settings; copy to `.env` |
| `compose.override.example.yaml` | Host-specific additions (FCM key, shared network with Traccar); copy to `compose.override.yaml` |
| `data/cloudflared/config.example.yml` | Tunnel ingress; copy to `config.yml` |

`.env`, `compose.override.yaml` and everything in `data/` except the example are ignored by git, so `git pull` never touches them.

What the containers get, compared with a plain `docker run`:

- **Engine:** runs as the `node` user (uid 1000) on a read-only file system with no Linux capabilities, a 384 MB memory limit (about 60 MB in use when idle), and a healthcheck on `/healthz`. On `docker compose stop` it ends open streams and finishes sends in progress (at most 10 s; Compose waits 15 s).
- **cloudflared:** pinned release, read-only, no capabilities, 128 MB memory limit. `docker compose up` starts it only once the engine is healthy (after a reboot, Docker starts both at once, and the tunnel answers 502 for the few seconds until the engine is up).
- **Logs:** Docker's `json-file` driver with rotation, at most 5 × 10 MB per service.

## First installation

Wait until [server#17](https://github.com/buspilot-org/server/issues/17) (privacy windows) is merged, so the deployed engine stores no positions outside trip windows.

### 1. Clone

```bash
sudo mkdir -p /srv/buspilot-engine
sudo chown "$USER": /srv/buspilot-engine
git clone https://github.com/buspilot-org/server.git /srv/buspilot-engine
cd /srv/buspilot-engine/deploy
```

All later commands run in `/srv/buspilot-engine/deploy`.

### 2. Tunnel and DNS

`buspilot.org` is a zone in the Cloudflare account; `engine.buspilot.org` is a first-level subdomain, so Universal SSL covers it.

Run `cloudflared` from its container with a login directory of its own. **Don't run `cloudflared tunnel login` on the host:** it would overwrite `~/.cloudflared/cert.pem`, which may belong to another zone (Traccar's tunnel for `karida.info`), and `tunnel route dns` always uses the zone of that certificate.

```bash
mkdir -p ~/.cloudflared-buspilot && chmod 700 ~/.cloudflared-buspilot
cfd() { docker run --rm -it --user "$(id -u):$(id -g)" -e HOME=/cf \
  -v "$HOME/.cloudflared-buspilot:/cf/.cloudflared" \
  -v "$PWD/data/cloudflared:/out" \
  cloudflare/cloudflared:2026.11.2 "$@"; }

cfd tunnel login                     # open the URL, choose the zone buspilot.org
cfd tunnel create --credentials-file /out/credentials.json buspilot-engine   # prints the tunnel ID
cfd tunnel route dns buspilot-engine engine.buspilot.org
```

Instead of `route dns`, you can add the record in the dashboard: `engine` CNAME `<tunnel-id>.cfargotunnel.com`, proxied.

The cloudflared container runs as uid 65532 and must be able to read the credentials:

```bash
sudo chown 65532:65532 data/cloudflared/credentials.json
sudo chmod 600 data/cloudflared/credentials.json
cp data/cloudflared/config.example.yml data/cloudflared/config.yml
nano data/cloudflared/config.yml     # tunnel: "<tunnel-id>"
```

`~/.cloudflared-buspilot/cert.pem` can manage every tunnel and DNS record of the zone. Delete it once the tunnel works (`cfd tunnel login` creates a new one when needed).

**What reaches the logs.** The crew app puts its device ID and position in the form body of `POST /v1/positions`, not in the URL, so neither appears in cloudflared's or Cloudflare's request logs. Other OsmAnd senders that use `GET` or the query string do put them in the URL (and cloudflared logs the URL of a request that fails, e.g. while the engine restarts); the crew app never does. The rest of this paragraph is about the deprecated Traccar route only.

**Secret in logs (deprecated Traccar route).** The Traccar secret is part of the request path. cloudflared at `--loglevel info` (as in `compose.yaml`) logs no paths of successful requests, but it logs a failed request (`Request failed … dest=https://engine.buspilot.org/v1/traccar/positions/<secret>`) when the engine cannot be reached, for example for a few seconds during every update. The secret then sits in the cloudflared container log (`docker compose logs cloudflared`, readable by everyone in the `docker` group, kept until rotated out or `docker compose down`). Treat access to Docker on the host as access to the secret, or use the [shared network](#option-forward-from-traccar-without-leaving-the-host) for Traccar, which keeps Traccar's requests out of Cloudflare and cloudflared altogether. Don't turn on Cloudflare features that store full request URLs (Logpush with the URL field, for example) without masking the path.

### 3. Settings

```bash
cp .env.example .env
chmod 600 .env
nano .env
```

- `DATABASE_URL`: the hosted project's **session pooler** (Supabase dashboard → Connect → Session pooler, port 5432), user `postgres.<project-ref>`. Not the transaction pooler on port 6543: `LISTEN` receives nothing there.
- `TRACCAR_FORWARD_SECRET` (deprecated): only while a vehicle still sends through the Traccar server; a new one from `openssl rand -hex 32`, not the one used for tests. Leave it out once every phone sends to `/v1/positions`: the route then answers `404`.
- `SUPABASE_URL`: `https://<project-ref>.supabase.co`.
- `LIVE_CLIENT_IP_HEADER=CF-Connecting-IP` stays as it is: every public request comes through the tunnel. It also enables the per-IP rate limit on positions.

**Push (arrival alerts), later.** Put the Firebase service account key on the host, readable only by the container user (see [engine/README.md](../engine/README.md#firebase-service-account) for how to create the key):

```bash
sudo mkdir -p /etc/buspilot
sudo install -m 600 -o 1000 -g 1000 /path/to/key.json /etc/buspilot/fcm.json
cp compose.override.example.yaml compose.override.yaml   # keep the volumes part
echo 'FCM_SERVICE_ACCOUNT_FILE=/run/secrets/fcm.json' >> .env
```

The file must exist before the engine starts; otherwise Docker creates an empty directory in its place and the engine stops with an error.

### 4. Start

```bash
docker compose up -d --build
docker compose ps                    # engine: healthy, cloudflared: running
```

The engine is healthy once it reaches the database and has loaded its caches. Until then, cloudflared waits.

### 5. Check

```bash
curl -sS https://engine.buspilot.org/healthz | jq '{status, database, cacheLoaded, alerts, live: .live.loaded}'
```

(`sudo apt install jq` if it is missing, or drop the `| jq …` part.) `status` must be `ok`; a `503` with `"status": "degraded"` shows what is missing (`database`, `cacheLoaded`). `alerts` is `null` until the FCM key is set.

### 6. Phones

Point the crew app (and any other OsmAnd sender) to the engine:

```text
https://engine.buspilot.org/v1/positions
```

In the crew app this is the tracking server URL (`traccarUrl` in its setup QR code). The engine takes the device's positions only while it tracks an open shift, or when it is a vehicle's fixed device (`vehicle.traccar_device_id` with `sign_in_required = false`, at least 16 characters: give dedicated phones a `bpv-` + 32 hex ID); everything else is answered `200` and dropped. Details: [engine/README.md, Positions](../engine/README.md#positions-osmand).

Watch the first positions arrive: `metrics.positionsProcessed` in `/healthz` (and `docker compose logs -f engine` with `LOG_LEVEL=debug`, which logs each known device's ID and result, never coordinates).

### 7. Traccar (deprecated)

Only while a vehicle (the demo) still sends through the Traccar server. In Traccar, set the attribute of the group "Buspilot" (details in [engine/README.md, Traccar forwarding](../engine/README.md#traccar-forwarding-deprecated)):

```text
forward.url = https://engine.buspilot.org/v1/traccar/positions/<TRACCAR_FORWARD_SECRET>
```

Then watch the first positions arrive: `docker compose logs -f engine`, and `metrics.positionsProcessed` in `/healthz`.

### Option: forward from Traccar without leaving the host (deprecated)

By default Traccar sends positions to the public hostname, so they go out to Cloudflare and back. The engine can also join the Docker network of the Traccar stack, so Traccar reaches it directly; positions then never leave the host, and the secret no longer passes through Cloudflare or the cloudflared log. Recommended once the public path works.

1. Find the network of the Traccar stack: `docker network ls` (with the Compose default in `/srv/traccar` it is `traccar_default`).
2. Copy `compose.override.example.yaml` to `compose.override.yaml` (or add to it), keep the `networks` parts, and correct the network name if needed.
3. `docker compose up -d`.
4. Set Traccar's `forward.url` to `http://buspilot-engine:8080/v1/traccar/positions/<TRACCAR_FORWARD_SECRET>` (`buspilot-engine` is the engine's alias on that network).
5. Rotate the secret at the same time (new `TRACCAR_FORWARD_SECRET` in `.env`, `docker compose up -d`, new `forward.url`): the old one has passed through Cloudflare.

Nothing changes in `/srv/traccar`. The engine then depends on the Traccar network: start Traccar first after a reboot of the whole host (both stacks restart on their own; only a manual `docker compose up` fails if the network is missing). Every container on that network can reach the engine's port; that is the Traccar stack only. Those requests don't come through Cloudflare, so a container there could set its own `CF-Connecting-IP` and get around the per-IP stream limit (the overall limit still holds); don't route public traffic from the Traccar stack's own proxy or tunnel to `buspilot-engine:8080`, or anyone could. If the Traccar network is ever removed and recreated (`docker compose down` in `/srv/traccar`), the engine container still points to the old one and fails with "network … not found": `docker compose up -d --force-recreate engine`.

## Updating

```bash
cd /srv/buspilot-engine/deploy
git pull
docker compose up -d --build
docker compose ps
docker image prune -f                # remove the replaced image
```

Database migrations are not part of this: merging to `main` deploys them to the hosted project through the Supabase GitHub integration (see the [main README](../README.md#hosted-project-demo)). When a change needs both, its migration is live once it is merged, before the engine is updated.

**Base images** are pinned: `node:26.x.y-alpine3.z` in `engine/Dockerfile` (both `FROM` lines) and `cloudflare/cloudflared:YYYY.M.P` in `compose.yaml` and in the `cfd` helper above. Update them in a pull request, then deploy as above. For Node, stay on major version 26 unless the engine's `package.json` changes.

## Rolling back

```bash
git log --oneline -10 -- :/engine :/deploy
git checkout <commit>                # detached HEAD; not older than the commit that added deploy/
docker compose up -d --build
```

Back to the current version: `git checkout main && git pull && docker compose up -d --build`. A rollback of the engine does not roll back database migrations.

## Logs and status

```bash
docker compose logs -f engine                    # JSON lines
docker compose logs --since 1h engine | grep '"level":"error"'
docker compose logs -f cloudflared
docker compose ps
docker stats --no-stream buspilot-engine-engine-1 buspilot-engine-cloudflared-1
```

Docker keeps at most 50 MB of logs per container and deletes them with the container (`docker compose down`). The engine never logs coordinates or request paths, and nothing about unknown devices (not even their ID).

## Positions in the database

The engine keeps every position it may store (on a trip and after it, [privacy windows](../engine/README.md#privacy-windows)) in `public.recent_position` for 48 hours, and one simplified line per trip that ran in `public.trip_track` (as long as the operator's shift log). Both are cleaned up by the database itself (pg_cron job `buspilot-purge-positions`, hourly); nothing on the host stores positions.

Restart: `docker compose restart engine`. Stop everything: `docker compose down`.
