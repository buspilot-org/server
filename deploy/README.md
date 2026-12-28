# Deploying the engine

The engine runs on a single host with Docker Compose and is reachable at `https://engine.buspilot.org` through its own Cloudflare named tunnel. No port is published on the host. The repository is cloned on the host and Compose builds the image from source.

**What the host needs**, and who keeps it up to date:

| Tool | For | Updated by |
|---|---|---|
| Docker Engine with Compose v2 | everything | the package manager (Docker's repository) |
| `flock` (util-linux), `curl`, `git` | the updater, installing, this clone | the package manager |
| cosign v3 | checking the image's signature before each update ([Signed images](#signed-images)) | **us:** `./install-cosign.sh`, version in [`cosign.env`](cosign.env) |

The workflow [Host tools](../.github/workflows/host-tools.yml) looks every six hours whether a newer cosign is out and whether the engine runs the newest image, and opens an issue if not (server#375).

```text
Crew app (OsmAnd) ───────▶ Cloudflare ──tunnel──▶ cloudflared ──▶ engine:8080 /v1/positions ──▶ Supabase (session pooler)
Rider app, public pages ─▶ Cloudflare ──tunnel──▶ cloudflared ──▶ engine:8080 /v1/live, /v1/member, /v1/public
```

Phones send their positions straight to the engine (server#41, internal concept `positions.md`); the Traccar server is no longer in the path, and the engine's former Traccar route is gone (server#53).

| File | |
|---|---|
| `compose.yaml` | `engine` (built from `../engine`, or the published image) and `cloudflared` |
| `.env.example` | Engine settings; copy to `.env` |
| `gtfs.env.example` | gtfs service settings (profile `gtfs`); copy to `gtfs.env` |
| `compose.override.example.yaml` | Host-specific additions (FCM key); copy to `compose.override.yaml` |
| `data/cloudflared/config.example.yml` | Tunnel ingress; copy to `config.yml` |
| `engine-update.sh`, `systemd/` | Optional automatic updates from GHCR (see [Automatic updates](#automatic-updates)) |
| `valhalla/` | Build and start of the valhalla service (profile `routing`) |
| `cosign.env`, `install-cosign.sh` | cosign's version and checksums, and its install and update on the host |

`.env`, `gtfs.env`, `compose.override.yaml` and everything in `data/` except the example (including the updater's state in `data/engine-update/`) are ignored by git, so `git pull` never touches them.

What the containers get, compared with a plain `docker run`:

- **Engine:** runs as the `node` user (uid 1000) on a read-only file system with no Linux capabilities, a 384 MB memory limit (about 60 MB in use when idle), and a healthcheck on `/healthz`. On `docker compose stop` it ends open streams and finishes sends in progress (at most 10 s; Compose waits 15 s).
- **cloudflared:** pinned release, read-only, no capabilities, 128 MB memory limit. `docker compose up` starts it only once the engine is healthy (after a reboot, Docker starts both at once, and the tunnel answers 502 for the few seconds until the engine is up).
- **Logs:** Docker's `json-file` driver with rotation, at most 5 × 10 MB per service.

**Engine memory as data grows** (server#318). The engine keeps the live data of every Office operator in memory, whether or not anyone is watching. Imported GTFS feeds mostly stay in the timetable file on disk: only their operator and route list, the trips at followed stops and recent shapes are in memory. Node takes about half the container's limit as its heap, more at small limits: 268 MB at 384 MB, 408 MB at 768 MB, 816 MB at 1.5 GB. So the container limit is the only setting to change. Measured with the S3 test data (server#210, `engine/loadtest/README.md`, "Scale steps": 100 operators with 5 routes, 5 buses and 500 riders each, about 475 trips a day, so about 1,400 trip instances in memory from yesterday to tomorrow):

- The heap needs about 60 MB, plus about 7 MB per operator of that size. A timetable change briefly needs room for one more copy of the trip data, about 1 MB per operator.
- At S3 size the engine starts with a 750 MB heap and peaks at about 1.3 GB of memory at startup. With the extra room for a timetable change, give it a 2 GB container (`mem_limit: 2g`, about 1 GB of heap).
- The default 384 MB holds about 20 operators of that size. That is an estimate from the figures above, not a measurement.

To raise the limit, set `mem_limit` for `engine` in `compose.override.yaml`, then run `docker compose up -d engine`. The engine warns before that: it logs `memory high` and, with the uptime check in `checks/` on, an email says so; another email follows when it started again after being killed (server#342). At the limit, the engine is killed and restarted again and again. `docker inspect --format '{{.RestartCount}} {{.State.OOMKilled}}' $(docker compose ps -q engine)` shows the restarts. `journalctl -k | grep -i oom` shows the kills in the kernel log, which is more reliable than `OOMKilled`, since that flag may be reset when the container is started again.

Does [Coolify](https://coolify.io) run the containers on your host? Then also read [`coolify/README.md`](coolify/README.md).

## First installation

Wait until [server#17](https://github.com/buspilot-org/server/issues/17) (privacy windows) is merged, so the deployed engine stores no positions outside trip windows.

### 1. Clone

```bash
sudo mkdir -p /srv/buspilot-engine  # an example; any directory works
sudo chown "$USER": /srv/buspilot-engine
git clone https://github.com/buspilot-org/server.git /srv/buspilot-engine
cd /srv/buspilot-engine/deploy
```

All later commands run in `/srv/buspilot-engine/deploy`.

### 2. Tunnel and DNS

`buspilot.org` is a zone in the Cloudflare account; `engine.buspilot.org` is a first-level subdomain, so Universal SSL covers it.

Run `cloudflared` from its container with a login directory of its own. **Don't run `cloudflared tunnel login` on the host:** it would overwrite `~/.cloudflared/cert.pem`, which may belong to another tunnel and zone on the same host, and `tunnel route dns` always uses the zone of that certificate.

```bash
mkdir -p ~/.cloudflared-buspilot && chmod 700 ~/.cloudflared-buspilot
cfd() { docker run --rm -it --user "$(id -u):$(id -g)" -e HOME=/cf \
  -v "$HOME/.cloudflared-buspilot:/cf/.cloudflared" \
  -v "$PWD/data/cloudflared:/out" \
  cloudflare/cloudflared:2026.12.0 "$@"; }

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

**What reaches the logs.** The crew app puts its device ID and position in the form body of `POST /v1/positions`, not in the URL, so neither appears in cloudflared's or Cloudflare's request logs. Other OsmAnd senders that use `GET` or the query string do put them in the URL (and cloudflared logs the URL of a request that fails, e.g. while the engine restarts); the crew app never does. Don't turn on Cloudflare features that store full request URLs (Logpush with the URL field, for example) for such senders without masking the query string.

### 3. Settings

```bash
cp .env.example .env
chmod 600 .env
nano .env
```

- `DATABASE_URL`: the hosted project's **session pooler** (Supabase dashboard → Connect → Session pooler, port 5432), user `postgres.<project-ref>`. Not the transaction pooler on port 6543: `LISTEN` receives nothing there.
- `SUPABASE_URL`: `https://<project-ref>.supabase.co`.
- `LIVE_CLIENT_IP_HEADER=CF-Connecting-IP` stays as it is: every public request comes through the tunnel. It also enables the per-IP rate limit on positions.
- An older `.env` may still have `TRACCAR_FORWARD_SECRET` (the Traccar route, removed in server#53): the engine ignores it; delete the line. Likewise drop a `traccar` network from `compose.override.yaml` if you added one, and remove any `forward.url` pointing to the engine from Traccar (Traccar would keep retrying a `404`).

**Push (arrival alerts), later.** Put the Firebase service account key on the host, readable only by the container user (see [engine/README.md](../engine/README.md#firebase-service-account) for how to create the key):

```bash
sudo mkdir -p /etc/buspilot
sudo install -m 600 -o 1000 -g 1000 /path/to/key.json /etc/buspilot/fcm.json
cp compose.override.example.yaml compose.override.yaml   # keep the volumes part
echo 'FCM_SERVICE_ACCOUNT_FILE=/run/secrets/fcm.json' >> .env
```

The file must exist before the engine starts; otherwise Docker creates an empty directory in its place and the engine stops with an error.

**Emails to owners, optional** (support access, server#198; keys of the public API, server#451; timetables that end soon, server#521). Add the mail server to `.env` (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM`, `OFFICE_URL`; the same values as the Edge Function secrets of these names, password in single quotes), then `docker compose up -d`. The engine logs a line at start when they are off or incomplete. The host must be allowed to reach the mail server's port: some hosting providers block outgoing mail ports. See [engine/README.md](../engine/README.md#emails-about-support-access-server198).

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

In the crew app this is the tracking server URL (`traccarUrl` in its setup QR code). The engine takes the device's positions only while it tracks an open shift, or when it is a vehicle's fixed device ID (column `vehicle.traccar_device_id`, with `sign_in_required = false`, at least 16 characters: give dedicated phones a `bpv-` + 32 hex ID); everything else is answered `200` and dropped. Details: [engine/README.md, Positions](../engine/README.md#positions-osmand).

Watch the first positions arrive: `metrics.positionsProcessed` in `/healthz` (and `docker compose logs -f engine` with `LOG_LEVEL=debug`, which logs each known device's ID and result, never coordinates).

## Updating

There are two ways; use one at a time.

- **Manual** (the default): `git pull` and Compose builds the engine on the host. About 30 s, one SSH session per change.
- **Automatic**: GitHub Actions builds the engine image on every merge to `main` and publishes it to GHCR; a systemd timer on the host pulls it every 5 minutes and restarts the engine when it changed. See [Automatic updates](#automatic-updates).

Database migrations are not part of either: merging to `main` deploys them to the hosted project through the Supabase GitHub integration (see the [main README](../README.md#hosted-project-demo)). A manual update after the merge always comes after the migration; automatic updates wait for it (below).

**Base images** are pinned: `node:26.x.y-alpine3.z` in `engine/Dockerfile` (both `FROM` lines) and `cloudflare/cloudflared:YYYY.M.P` in `compose.yaml` and in the `cfd` helper above. Dependabot opens the pull requests for the Dockerfiles and `compose.yaml`; it does not read this README, so set the `cfd` helper to the same cloudflared release in that pull request. Then deploy as below. For Node, stay on major version 26 unless the engine's `package.json` changes.

### Manual

```bash
cd /srv/buspilot-engine/deploy
git pull
docker compose up -d --build
docker compose ps
docker image prune -f                # remove the replaced image
```

Rolling back:

```bash
git log --oneline -10 -- :/engine :/deploy
git checkout <commit>                # detached HEAD; not older than the commit that added deploy/
docker compose up -d --build
```

Back to the current version: `git checkout main && git pull && docker compose up -d --build`. A rollback of the engine does not roll back database migrations.

### Automatic updates

```text
merge to main ─▶ GitHub Actions: lint, typecheck, test ─▶ build ─▶ ghcr.io/buspilot-org/buspilot-engine:sha-<commit>
                                                                   │ waits for the "Supabase Preview" check (migrations live)
                                                                   ▼
                                                          ghcr.io/buspilot-org/buspilot-engine:main (signed, cosign)
host, every 5 min: engine-update.sh ─▶ signature ok? ─▶ docker pull that digest ─▶ changed? ─▶ restart engine only ─▶ healthy? ─▶ done
                                                                                                └─ no ─▶ previous image again
```

**The image.** [`.github/workflows/engine-image.yml`](../.github/workflows/engine-image.yml) runs on pushes to `main` that change `engine/` (or the workflow; or by hand from the Actions tab). It checks the engine (`npm run check`), builds `engine/Dockerfile` and pushes two tags to `ghcr.io/buspilot-org/buspilot-engine`: `sha-<7 hex>` for each commit (a manual rebuild of the same commit replaces it; the full commit is in the label `org.opencontainers.image.revision`) and `main`. The image is multi-platform, `linux/amd64` and `linux/arm64`: each is built natively on its own hosted runner and pushed as `sha-<7 hex>-amd64` / `-arm64`, and the two tags above are manifest lists over them, so Docker pulls the host's own platform. The package is public, so the host pulls without credentials and stores none.

**Migrations first.** The `main` tag moves only once the Supabase GitHub integration's check run "Supabase Preview" has succeeded on the head of `main`, i.e. once the migrations up to that commit are applied to the hosted project (usually within a minute of the merge). If the check fails or does not succeed within 15 minutes, `main` stays where it is and the run fails; the `sha-` image is published and can be pinned by hand once the migration is fixed. If a newer commit that changes the engine lands on `main` meanwhile, that commit's run moves the tag; a newer commit that doesn't (docs, `deploy/`, `supabase/` only) is waited for, and then this run moves it.

**On the host.** [`engine-update.sh`](engine-update.sh), run by [`systemd/buspilot-engine-update.timer`](systemd/buspilot-engine-update.timer) every 5 minutes:

1. checks the signature of `ghcr.io/buspilot-org/buspilot-engine:main` (or the pinned tag) and pulls exactly the digest it checked, for the host's platform ([Signed images](#signed-images)); an image without a valid signature is never pulled, and the engine is not touched; if it is the image that already runs, it ends without a word. An image for another platform is refused before the engine is touched (Docker itself would only warn, and the engine would then fail with `exec format error`) and skipped like a failed one until a newer image is published;
2. tags the running image `buspilot-engine:previous` and the new one `buspilot-engine:deployed`, which is the engine's `image` in Compose (through `ENGINE_IMAGE` in `.env`);
3. recreates only the `engine` service (`docker compose up -d --no-deps --no-build --pull never --force-recreate engine`): never cloudflared, never another project's container, never a prune;
4. waits up to 180 s for Docker's health check (`/healthz`: database reachable, caches loaded);
5. if the engine is not healthy, logs its last 20 lines, starts the previous image again and skips the failed image until a newer one is published. If the previous image is not healthy either, the cause is probably the database or `.env`, not the image: nothing is skipped and the next run tries again (so while the database is down and a new image is waiting, the engine restarts every few minutes; it is down anyway). If the database comes back during such a run, the new image may be marked failed although it is fine: `./engine-update.sh status` shows it, `rm data/engine-update/failed` lets the next run try it again.

The engine is unreachable for a few seconds during the restart (cloudflared answers `502`), as with a manual update. A run takes a lock, so the timer and a manual command never overlap. Everything is logged to the journal: `journalctl -u buspilot-engine-update`.

**Clean-ups on the host.** Some hosts delete unused Docker images regularly, and the previous image is one of them. So the script holds the running and the previous image each with a container that never starts (`docker ps -a` shows them as `buspilot-engine-keep-<image ID>`, status *Created*): Docker does not delete an image that a container uses. A clean-up can still take the names `buspilot-engine:deployed` and `buspilot-engine:previous` away; the next run puts them back. A forced removal (`docker image rm -f`) gets past this, and so does `docker container prune` or `docker system prune` followed by an image clean-up: then go back with `pin`.

What stays manual: changes to `deploy/` itself (`compose.yaml`, this script, the unit files) and to `.env` still need `git pull` (and, for the unit files, the copy below). In automatic mode, don't run `docker compose up -d --build`: it would build from the clone and replace the published image until the next update.

#### One-time setup on the host

Before the first time, the package must exist and be public:

1. Merge a change under `engine/` (or run **Engine image** from the Actions tab on `main`) and wait for the run to finish.
2. Open the package (organization `buspilot-org` → Packages → `buspilot-engine` → Package settings). If it says *Private*: Danger Zone → Change visibility → Public. Under "Manage Actions access" the repository `server` is listed (a package first pushed by this repository's workflow gets that automatically).
3. Check that pulling works without logging in (`docker logout ghcr.io` first if you are logged in), and that the image is for the host's platform: on the host, `docker pull ghcr.io/buspilot-org/buspilot-engine:main && docker image inspect --format '{{.Architecture}}' ghcr.io/buspilot-org/buspilot-engine:main` should print the same as `docker version --format '{{.Server.Arch}}'` (`amd64` or `arm64`). Each build also leaves `sha-<7 hex>-amd64` and `-arm64` tags on the package page; they are the parts of the multi-platform tags.

If the organization does not allow public packages (Organization settings → Packages → Package creation), allow *Public* there first.

Then on the host:

```bash
cd /srv/buspilot-engine/deploy
git pull                                             # brings engine-update.sh and systemd/
printf '\nENGINE_IMAGE=buspilot-engine:deployed\n' >> .env
./install-cosign.sh                                  # checks the images' signatures; asks sudo for the copy
./engine-update.sh                                   # first update by hand: pull, restart engine, health check
./engine-update.sh status

sed "s/@USER@/$USER/" systemd/buspilot-engine-update.service | sudo tee /etc/systemd/system/buspilot-engine-update.service >/dev/null
sudo cp systemd/buspilot-engine-update.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now buspilot-engine-update.timer
systemctl list-timers buspilot-engine-update.timer
```

The service runs as your user (it needs the `docker` group, like your manual commands) in `/srv/buspilot-engine/deploy`; if the clone is elsewhere, change both paths in the unit file. The first `./engine-update.sh` keeps the image built from source as `buspilot-engine:previous`, so both the automatic rollback and `./engine-update.sh rollback` can go back to it.

Images are published for `linux/amd64` and `linux/arm64` (`uname -m`: `x86_64` or `aarch64`). Builds published before server#131 are `linux/amd64` only; `engine-update.sh` refuses them on an `arm64` host (once, then it waits), so the first image such a host takes comes from the next run of **Engine image** (the merge of server#131 runs one).

#### Everyday commands

```bash
cd /srv/buspilot-engine/deploy
./engine-update.sh status                 # running, previous, pinned, skipped, mode
journalctl -u buspilot-engine-update -n 50 # what the timer did
./engine-update.sh rollback               # back to the previous image (already on the host, no pull), and stay there
./engine-update.sh pin sha-abc1234        # run that build, and stay there (tags: git log --format=%h --abbrev=7 -- :/engine)
./engine-update.sh unpin                  # follow main again
./engine-update.sh                        # update now instead of waiting for the timer
```

`rollback` and `pin` keep the engine on that image until `unpin`, so the timer does not bring the bad one back. They go through the same health check. Only commits that changed `engine/` have an image. A rollback of the engine does not roll back database migrations.

#### Signed images

Every image the workflow publishes is signed keyless with [cosign](https://github.com/sigstore/cosign) (server#97): the signature names the workflow `.github/workflows/engine-image.yml` of `buspilot-org/server` on `refs/heads/main` as the signer, with a short-lived certificate from Sigstore's public authority, and is recorded in Sigstore's public transparency log. There is no key to keep or leak. Before it pulls, `engine-update.sh` runs `cosign verify` with exactly that signer, then pulls the digest cosign checked, so a tag that moves in between is never pulled unchecked. Whoever can push to the package but cannot run that workflow on `main` can no longer get an image onto the host. Rollbacks run a local image, checked when it was pulled.

Install cosign on the host once, right after the `git pull` that brings the script. An update run without cosign touches nothing and fails with `cosign is not installed`; the next one after the install works.

```bash
./install-cosign.sh      # the version in cosign.env, checked against the checksum there; asks sudo for the copy to /usr/local/bin
./engine-update.sh status # last line: the installed version, and whether it is older than cosign.env
```

To update it: when Host tools opens "A newer cosign release is out", change `cosign.env` as the issue says, then `git pull` and run `./install-cosign.sh` on the host. The image workflow signs with the same version.

The check also requires that the signature came from a run in `buspilot-org/server` on `refs/heads/main`. That way, a caller in another repository can't use the same signer name, even if the workflow were made reusable one day.

cosign needs to reach Sigstore's public services (`tuf-repo-cdn.sigstore.dev` and friends) besides GHCR, and keeps their trust data in `~/.sigstore` of the user the timer runs as. If they are unreachable, the check fails and the engine stays on its image until they are back. A failed check is not remembered like a failed health check: every timer run tries again and logs an error (`journalctl -u buspilot-engine-update`, and `systemctl status` shows the unit as failed). If the engine is then not on the newest image an hour after it was published, Host tools opens an issue at its next run; it can't tell when the engine doesn't answer or was built by hand. Look yourself after a `git pull` that changes `engine-update.sh`.

A signature doesn't expire: whoever can write the package could point `main` at an **older** signed build, and the host would take it (`D-IMAGE-NOT-VERIFIED`).

Builds published before server#97 are not signed: `./engine-update.sh pin sha-<old>` refuses them. To run one anyway, run `ENGINE_VERIFY=off ./engine-update.sh pin sha-<old>`, and set `Environment=ENGINE_VERIFY=off` with `sudo systemctl edit buspilot-engine-update.service` while the pin stays. Remove both again afterwards. A fork that publishes its own image sets `ENGINE_REMOTE`, `ENGINE_SIGNER` (the workflow's URL with `@refs/heads/main`) and `ENGINE_SIGNER_REPOSITORY` the same way.

#### Back to manual updates

```bash
cd /srv/buspilot-engine/deploy
sudo systemctl disable --now buspilot-engine-update.timer
sed -i '/^ENGINE_IMAGE=/d' .env
git pull
docker compose up -d --build              # builds buspilot-engine:local again
docker ps -aq --filter label=buspilot-engine-keep | xargs -r docker rm   # no longer hold the published images
rm -f data/engine-update/image-*
```

To remove the timer for good: `sudo rm /etc/systemd/system/buspilot-engine-update.{service,timer} && sudo systemctl daemon-reload`. Old images: `docker image rm buspilot-engine:deployed buspilot-engine:previous` and the `ghcr.io/buspilot-org/buspilot-engine` ones in `docker image ls`.

## gtfs service

The gtfs service (`../gtfs`, server#46) imports open GTFS-JP feeds, and builds the GTFS-JP files of operators that publish theirs (server#44, [gtfs/README.md](../gtfs/README.md#export-publishing-gtfs-jp)). It is in `compose.yaml` under the Compose profile `gtfs`, so `docker compose up -d` leaves it off. **Don't switch it on before server#93 is deployed**: until then, imported timetables would make the scheduler create planned trips every day that are never deleted.

1. Create the bucket and its token ([gtfs/README.md](../gtfs/README.md#the-bucket-cloudflare-r2)); for operators that publish their timetable, also [the feeds bucket](../gtfs/README.md#the-feeds-bucket).
2. `cp gtfs.env.example gtfs.env && chmod 600 gtfs.env`, fill in.
3. One check by hand, then the daily service:

   ```bash
   docker compose --profile gtfs build gtfs
   docker compose --profile gtfs run --rm gtfs node src/main.ts check --pref 28
   docker compose --profile gtfs up -d gtfs
   docker compose logs -f gtfs gtfs-validator
   ```

The profile starts two containers from the same image: `gtfs`, the service, and `gtfs-validator`, in which the two third-party validators check each feed without network and without the keys in `gtfs.env` ([gtfs/README.md](../gtfs/README.md#the-validators-container)). `gtfs` starts it and waits for it, also with `docker compose run`. After an update, renew both: `docker compose up -d --build gtfs gtfs-validator`.

The daily run can move to GitHub Actions instead (server#333, [gtfs/README.md](../gtfs/README.md#running-on-github-actions-server333)); then the profile stays off here, and the commands above stay useful for a single feed or `apply`.

It runs as `node` on a read-only file system with no capabilities, `/tmp` as a 512 MB tmpfs (one feed at a time), the volume `gtfs-work` for building timetable files and SQLite's temp files (all of Japan: about 450 MB while it builds, with the VACUUM copy of the merged build; emptied after each run), and a 2 GB memory limit. `gtfs-validator` has the same limits and its own `/tmp`, no volume but the one for the socket, and no network; it uses memory only while it checks a feed. Neither publishes a port. Don't set `GTFS_WORK_DIR` in `gtfs.env`: the image points it at the volume.

**The engine reads the timetables from the same bucket** (server#173): the gtfs service writes `timetables/manifest.json` and the timetable file, the engine downloads it into the volume `engine-timetables` and answers timetable alerts for imported operators from it. Give the engine a second R2 token, scoped to the bucket with **Object Read only**, and set the `TIMETABLES_*` lines in `.env` (see `.env.example`), then `docker compose up -d engine`. Without them the engine runs, logs a warning at start, and imported operators get no timetable alerts. Engines from before server#173 read the imported timetables from Postgres: once one with the timetable file is deployed, set these lines in the same update.

## demo-drive service

The demo-drive service (`../engine/tools/demo-drive.ts`, server#81, server#225) moves the buses of the two sales-demo operators, Yamabuki Driving School and Hotel Asagi Kobe, along their timetable all day, so a demo works whenever you open it. It is in `compose.yaml` under the Compose profile `demo`, so `docker compose up -d` leaves it off.

```bash
docker compose --profile demo up -d demo-drive    # on; restarts with the host
docker compose logs -f demo-drive
docker compose --profile demo stop demo-drive     # off
docker compose --profile demo rm -f demo-drive    # and remove the container
```

It runs the engine's image. With automatic updates, `engine-update.sh` restarts it on the new image after each engine update (if that fails, it logs a warning and the service follows at the next engine update). With manual updates, include the profile so it is rebuilt and restarted too: `git pull && docker compose --profile demo up -d --build` (and `docker compose --profile demo down` to stop everything).

It gets only `DATABASE_URL` from `.env` (Compose fills it in), not the engine's other keys. That is the engine's database login: the script only runs `select`s, but the login itself could write. For a tighter setup, point it at a role that may only read the tables it needs, in `compose.override.yaml`. It sends positions to the engine on the Compose network, like a phone would. It drives only buses of operators on the demo plan (`operator.plan = 'demo'`) that send with a fixed device ID and need no sign-in; a bus that needs sign-in (シャトル3, for the crew-app demo, server#226) is left to the crew app. Cancel a trip in Office and its bus stays at the depot (after the next reload: the trip rows are read every 30 minutes, each shape only once, server#247). `DEMO_OPERATORS`, `DEMO_INTERVAL_SECONDS` and `DEMO_RELOAD_SECONDS` (see the script) can be set in `.env`.

## centrifugo service

[Centrifugo](https://centrifugal.dev) (Apache-2.0, one Go binary) carries route views to the rider app over WebSocket (server#312, server#313; how it works: [engine/README.md](../engine/README.md#route-channels-on-centrifugo)). The engine publishes to it and signs the tokens clients subscribe with; Centrifugo never calls the engine. It is in `compose.yaml` under the Compose profile `centrifugo`, so it stays off until you switch it on. Without it the engine sends route views on its own streams only, as before.

**Switch it on:**

1. Two keys, each used by the engine and by Centrifugo:

   ```bash
   openssl rand -hex 24    # CENTRIFUGO_API_KEY
   openssl rand -hex 32    # CENTRIFUGO_TOKEN_SECRET
   ```

2. In `.env` (see `.env.example`):

   ```bash
   COMPOSE_PROFILES=centrifugo
   CENTRIFUGO_API_URL=http://centrifugo:9000
   CENTRIFUGO_API_KEY=<the first key>
   CENTRIFUGO_TOKEN_SECRET=<the second key>
   CENTRIFUGO_CLIENT_URL=wss://engine.buspilot.org/connection/websocket
   ```

   `COMPOSE_PROFILES` makes every `docker compose up` include the service; it replaces other profiles, so a host that also runs gtfs or demo-drive lists them all (`COMPOSE_PROFILES=centrifugo,gtfs,demo`), and a `--profile` on the command line overrides it for that command. Compose passes Centrifugo only its two keys, not the rest of `.env`. Add all four `CENTRIFUGO_*` lines at once (the engine refuses to start with only some of them), and with automatic updates do steps 2 to 4 together or stop the timer meanwhile (`sudo systemctl stop buspilot-engine-update.timer`, start it again after): the timer may restart the engine with the new settings before Centrifugo and the tunnel rule are up, and apps would get tokens for an address that answers `404` until then.
3. The tunnel: uncomment the `path: ^/connection/websocket$` rule from `data/cloudflared/config.example.yml` in `data/cloudflared/config.yml`, **above** the engine's rule (the first match wins).
4. Start it, then restart the engine with the new settings and the tunnel with the new rule:

   ```bash
   docker compose up -d centrifugo
   docker compose ps centrifugo                  # healthy
   docker compose up -d --force-recreate engine cloudflared
   curl -sS https://engine.buspilot.org/healthz | jq .live.centrifugo   # reachable: true (within 5 s)
   ```

**What it can reach and who can reach it:** it publishes no port. Port 8000 serves only client connections (`/connection/websocket`), and the tunnel sends only that path there. Port 9000 serves the server API (only with the key, which only the engine has), `/health` and the Prometheus metrics (no key), and is reachable only on the Compose network, never from outside. Clients connect only with a token the engine signed, may subscribe only with a subscription token for that channel, and cannot publish. A user may have at most 10 connections. Browser origins: Centrifugo's default, which lets apps connect (they send no `Origin`) and browsers only from the same origin; once a web page on another origin connects, set `CENTRIFUGO_CLIENT_ALLOWED_ORIGINS` (space-separated, e.g. `https://buspilot.org`) for the service in `compose.override.yaml`. It runs as its own user on a read-only file system with no capabilities and a 256 MB memory limit, with `GOMEMLIMIT` at 200 MiB (about 75 MB measured with 1,800 subscriptions, server#299).

**Settings** (`centrifugo/config.json`, no secrets): the `route` namespace keeps the last publication of each channel for 15 minutes (`history_size: 1`, `history_ttl: 900s`; the engine publishes an unchanged view again every 5 minutes), gives it to new subscribers (`force_recovery`, mode `cache`), and sends changes as fossil deltas. Channels live in memory only: after a restart of Centrifugo the engine publishes every channel again within seconds, and clients reconnect by themselves.

**Metrics** (Prometheus format) and health, from the host:

```bash
docker compose exec centrifugo wget -qO- http://127.0.0.1:9000/metrics | grep -E '^centrifugo_(node_num_|transport_messages_sent)'   # connections, channels; messages once there is traffic
docker compose exec centrifugo wget -qO- http://127.0.0.1:9000/health
docker stats --no-stream buspilot-engine-centrifugo-1
```

The engine's own view is in `/healthz` under `live.centrifugo` (channels, token holders, whether Centrifugo answers, counters).

**Update:** the image is pinned (`centrifugo/centrifugo:v6.10.6`). To update, change the tag in `compose.yaml` to a newer 6.x release from the [changelog](https://github.com/centrifugal/centrifugo/releases), then `docker compose up -d centrifugo`. Automatic updates (`engine-update.sh`) only update the engine.

**Switch it off:** remove the `CENTRIFUGO_*` lines and `COMPOSE_PROFILES` from `.env`, the tunnel rule from `config.yml`, then `docker compose up -d --force-recreate engine cloudflared` and `docker compose --profile centrifugo rm -sf centrifugo`. The token endpoint then answers `404`, and apps use the engine's streams.

## valhalla service

[Valhalla](https://github.com/valhalla/valhalla) (MIT) computes drive times and routes on the road network, for the arrival times of trips without a timetable (server#124). It answers from tiles built from an [OpenStreetMap](https://www.openstreetmap.org/copyright) extract. It is in `compose.yaml` under the Compose profile `routing`, so it stays off until you switch it on. The engine asks it only with `ROUTING_URL` (engine/README.md, "Drive times by road").

**Build the tiles, then switch it on:**

```bash
docker compose --profile routing-build run --rm valhalla-build    # downloads the extract, builds, checks
docker compose --profile routing up -d valhalla
docker compose --profile routing ps valhalla                      # healthy
docker compose --profile routing exec valhalla cat /data/current/BUILD   # which extract
```

To start it with every `docker compose up`, add `routing` to `COMPOSE_PROFILES` in `.env`. Leave `routing-build` out of it.

**Let the engine use it:** set `ROUTING_URL=http://valhalla:8002` in `.env`, then

```bash
docker compose up -d engine
```

`/healthz` then shows `routing` with `"answering": true`. To switch it off, remove the setting and run the same command. The engine runs on without the service, so stopping it for new tiles is safe. **Never set the address of a public routing server:** the engine sends it where buses are. It refuses public addresses.

**What the build does** ([`valhalla/build.sh`](valhalla/build.sh)): it downloads the extract (default: Kansai, from [Geofabrik](https://download.geofabrik.de/asia/japan.html)) and compares it with the MD5 checksum published beside it, builds the admin data and the tiles, packs them into one file, and checks that file: a route between two places, on roads that belong to a country and, in Japan, are driven on the left. Only then does it switch to the new tiles. If a step fails, the ones in use stay. It keeps the tiles before those too, and deletes the download (after a failed build it stays, for the next try).

Two things are set for Japan:

- **The country** ([`admins.py`](valhalla/admins.py)). A regional extract does not hold Japan's whole border. Valhalla would then leave the country out and take every road as driven on the right. The build adds Japan around the prefectures it finds.
- **Speeds** ([`speeds.json`](valhalla/speeds.json)). Most Japanese roads have no speed limit in OpenStreetMap, and Valhalla's guess is too high (75 km/h on a main road outside a town), so it would avoid expressways. The file sets the limit that is typical for each class of road where one is mapped: 50 km/h on trunk and primary roads, 40 on secondary and tertiary, 30 on unclassified, 20 on residential roads. These replace mapped limits on the same classes. Expressways, where most limits are mapped, keep them. The price: a free expressway that is mapped as a trunk road also gets 50 km/h, which is too slow.

Drive times are for an empty road, without traffic and with little for traffic lights, so in towns they are too short.

**Settings** are in `.env.example` (`ROUTING_*`). Another region: `ROUTING_EXTRACT_URL`, and two places inside it for the check, `ROUTING_CHECK_FROM` and `ROUTING_CHECK_TO`, at most 200 km apart by road. To build the same tiles again, give the dated file (`.../kansai-261223.osm.pbf`) and its checksum in `ROUTING_EXTRACT_MD5`, on the same version of this repository. Geofabrik deletes most dated files after a while.

**Size**, measured with the Kansai extract of 2026-12-23 on an Apple M-series Mac that was busy with other work (2 CPUs for the build). The Japan column is Kansai × 7.3, the ratio of the two extracts, **not a measurement**; for memory it is a cautious guess:

| | Kansai | All of Japan (estimate) |
|---|---|---|
| Download | 358 MB | 2.6 GB |
| Build time, without the download | 2 to 4 minutes | 15 to 30 minutes |
| Memory while building | 0.6 to 0.9 GB (also built with `ROUTING_BUILD_MEMORY=1g`) | up to 7 GB: allow 8 GB |
| Free disk while building | 3.2 GB | about 25 GB |
| Tiles, for each build kept | 0.5 GB | about 4 GB |
| Service memory at rest | 50 MB | not measured |
| Service memory in use | 200 MB with routes and 5 × 5 matrices, 700 MB at most with 25 × 25 | not measured |
| Answer, half of the requests / 95 % | route 20 / 45 ms, 5 × 5 matrix 180 / 300 ms | longer for long routes |

**Every month,** run the build again and restart the service, which reads new tiles only when it starts:

```bash
docker compose --profile routing-build run --rm valhalla-build && docker compose --profile routing restart valhalla
```

To go back to the tiles before:

```bash
docker compose --profile routing-build run --rm valhalla-build ls -l /data                           # folders, and which is current
docker compose --profile routing-build run --rm valhalla-build ln -sfn <folder> /data/current
docker compose --profile routing restart valhalla
```

**Build elsewhere, serve here.** The service needs only the folder that `current` points to (`tiles.tar` and `BUILD`), so another machine with the same Valhalla version can build it. Copy the folder into the volume `valhalla-data`, with a name that contains `-valhalla-`, owned by root and readable for all (`chown -R 0:0`, `chmod -R a+rX`; otherwise later builds cannot remove it), and set `current` as above.

**What it can reach and who can reach it:** it publishes no port and is only on the Compose network `routing`, which has no way out. The engine is on that network too; nothing else should be. (In Coolify it has no network at all; there every service on the default network can ask it through `routing-door`.) It runs as uid 1000 on a read-only file system with no capabilities, and reads the tiles read-only. Only the build needs the internet.

**No log of coordinates.** Valhalla's own log is off, and its access log, which would hold the whole request for `GET`, is discarded ([`serve.sh`](valhalla/serve.sh)). So `docker compose logs valhalla` shows only errors at start.

**Licence.** The tiles are made from OpenStreetMap data (ODbL): show "© OpenStreetMap contributors" with a link to <https://www.openstreetmap.org/copyright> wherever people see a routed line or time.

**Update Valhalla:** change the tag and the digest in `compose.yaml`, build the tiles again, then `docker compose --profile routing up -d valhalla`.

**Switch it off:** `docker compose --profile routing rm -sf valhalla`, and take `routing` out of `COMPOSE_PROFILES`. `docker volume rm buspilot-engine_valhalla-data` deletes the tiles.

## Change log

The engine follows the database's changes through a change log (logical replication, server#283), instead of reading tables again on timers. Changes reach the engine within milliseconds, and it reads far less from the database (most of the project's egress was those reads). Without `REPLICATION_DATABASE_URL`, or while the change log is down, the engine works as before (notifications and reloads) and logs `change log off` or `change log down`.

The change log has its own connection and role. One-time setup:

1. **The role.** The migration `20270201100000_engine_change_log.sql` creates `buspilot_engine_replication` (LOGIN, REPLICATION, no table grants) where the migrating role may. Check in the SQL editor:

   ```sql
   select rolname, rolreplication, rolcanlogin from pg_roles where rolname = 'buspilot_engine_replication';
   ```

   If there is no row (the migration logged a notice), create it as a role that may:

   ```sql
   create role buspilot_engine_replication with login replication noinherit nocreatedb nocreaterole nobypassrls connection limit 3;
   ```

   What the role can see: Postgres cannot limit a replication role to one publication. With its password, a client can open a slot of its own and read every table's changes (table grants do not apply to replication). Treat the password like the database password for reading, keep it only in the engine's `.env`, and check `select slot_name, plugin, active from pg_replication_slots` now and then for slots that are neither the engine's nor Supabase's own.

2. **Its password**: a new, long random one, kept as a secret of its own (not the database password). Set it with `psql` (`\password` sends only a hash; a statement in the SQL editor would stay in its history), connected as `postgres` through the session pooler:

   ```bash
   psql 'postgres://postgres.<project-ref>@<pooler-host>:5432/postgres' -c '\password buspilot_engine_replication'
   ```

3. **The CA certificate.** The connection is verified (`sslmode=verify-full`). Download the project's certificate (Supabase dashboard → Database settings → SSL configuration), put it on the host and mount it into the engine in `compose.override.yaml` (see `compose.override.example.yaml`):

   ```bash
   sudo install -m 644 /path/to/downloaded.crt /etc/buspilot/supabase-ca.crt
   ```

4. **A direct connection.** Replication does not pass Supabase's poolers: the engine connects to `db.<project-ref>.supabase.co:5432` directly. That host has an IPv6 address only, unless the project has the IPv4 add-on. With IPv6 on the host, give the Compose network IPv6 (Docker Engine 27 or later; see `compose.override.example.yaml`). Check from the host first: `getent ahostsv6 db.<project-ref>.supabase.co` and `curl -6 -sI https://example.com`.

5. **`.env`**, then `docker compose up -d`:

   ```bash
   REPLICATION_DATABASE_URL='postgres://buspilot_engine_replication:<password>@db.<project-ref>.supabase.co:5432/postgres?sslmode=verify-full&sslrootcert=/run/secrets/supabase-ca.crt'
   ```

If the URL is refused (no `sslmode=verify-full`, a CA file that does not exist, a `host=` parameter), the engine logs `change log off` with the reason and works as before; if the connection fails, it logs `change log could not start` and tries again after 1, 2, 5 and then every 10 minutes.

**Check.** The log shows `change log started` and `change log live`. `docker compose kill -s USR1 engine` compares what the change log built with a fresh read and logs `change log consistency`: every `onlyMine` and `onlyFresh` should be 0. `/healthz` shows the live API as fresh.

**Turn it off**: `ENGINE_REPLICATION=0` in `.env`, then `docker compose up -d`. The slot is temporary: Postgres keeps no backlog for a stopped engine, so nothing needs cleaning up.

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

The engine keeps every position it may store (on a trip and after it, [privacy windows](../engine/README.md#privacy-windows)) in `public.recent_position` for 48 hours (at most one every 10 s per vehicle), and one simplified line per trip that ran in `public.trip_track` (`operator.trip_track_retention_days`, default 180 days). Both are cleaned up by the database itself (pg_cron job `buspilot-purge-positions`, hourly); nothing on the host stores positions.

Restart: `docker compose restart engine`. Stop everything: `docker compose down`.
