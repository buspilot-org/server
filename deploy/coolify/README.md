# The engine in Coolify

For a host where [Coolify](https://coolify.io) runs the containers. [`compose.yaml`](compose.yaml) has the same services as [`../compose.yaml`](../compose.yaml); its first lines say what is different and why. Without Coolify, use [`../README.md`](../README.md) alone.

**Who does what:** Coolify starts, stops and shows the containers. [`../engine-update.sh`](../engine-update.sh) still decides which engine runs: every 5 minutes it checks the signature of the newest image, gives it the local name `buspilot-engine:deployed`, asks Coolify to start the engine again, and goes back to the image before if the new one is not healthy. The setup in Coolify knows only that name, so a click on *Redeploy* or a changed setup never starts an unchecked image.

**The clone stays on the host**, in `/srv/buspilot-engine`: the script, the settings files, the tunnel's files and the scripts of Valhalla are read from there. If yours is elsewhere, change the paths in `compose.yaml`.

**Never put a password into Coolify's *Environment Variables*.** Coolify gives each of them to every container of the service, also to the validators, which read files from elsewhere and must not have any.

## Set up

1. The host has a clone with `.env`, and `gtfs.env` for the gtfs service, as in [`../README.md`](../README.md), and the script's one-time setup is done ("Automatic updates"). `./engine-update.sh status` names a deployed image.
2. In `.env`, set `ROUTING_URL=http://routing-door:8002` if you use Valhalla. **On a host that still runs with Docker Compose, do this only during the move.**
3. Write the settings files of the demo drive and of Centrifugo. The command prints names only:

   ```bash
   ./coolify/settings.sh
   ```

4. On a new host, create the three volumes. After a move they are there already:

   ```bash
   for v in engine-timetables gtfs-work valhalla-data; do docker volume create "buspilot-engine_$v"; done
   ```

   New volumes belong to root, but the services do not run as root. Give the first two to them:

   ```bash
   docker run --rm --user 0 --network none -v buspilot-engine_engine-timetables:/a -v buspilot-engine_gtfs-work:/b buspilot-engine:deployed chown 1000:1000 /a /b
   ```

   Build Valhalla's tiles as in [`../README.md`](../README.md), "valhalla service".
5. In Coolify, create a service of the kind *Docker Compose Empty* and paste `compose.yaml`. Leave out the services and files you do not use. Do not start it yet.
6. In Coolify, create an API token that may only **deploy**, for **this one service**. On the host, write `coolify/update.env` in an editor, readable only for you (`chmod 600`):

   ```bash
   COOLIFY_URL=https://app.coolify.io
   COOLIFY_TOKEN='…'
   COOLIFY_SERVICE=…   # the service's ID, the last part of its address in Coolify
   COOLIFY_ENGINE=…    # the engine's ID, the last part of its address inside the service
   COOLIFY_DEMO=…      # the same for demo-drive; leave the line out without it
   ```

   As soon as this file is there, `engine-update.sh` uses Coolify and no longer Docker Compose. So on a host that is moving, write it under another name first.

## Move from Docker Compose

Never let two engines run at the same time. The apps lose the engine from step 2 until step 4, so choose a quiet time.

1. `sudo systemctl stop buspilot-engine-update.timer`
2. Stop the old containers, but keep them and their volumes: `docker compose --profile '*' stop`
3. Set `ROUTING_URL` as above, run `./coolify/settings.sh`, and give `update.env` its real name.
4. Start the service in Coolify, and wait until it is healthy.
5. Check: `/healthz` with `routing` answering, positions arrive, the live view, the demo buses, `./engine-update.sh status`, and one restart from `./engine-update.sh pin sha-<running build>` and `unpin`.
6. `sudo systemctl start buspilot-engine-update.timer`

**The way back:** stop the timer and the service in Coolify, take `coolify/update.env` away, set `ROUTING_URL=http://valhalla:8002` again, `docker compose up -d` (the profiles come from `.env`), start the timer. Both setups use the same volumes, so nothing has to be copied.

Remove the old containers only when the new setup has run for some days: `docker compose --profile '*' rm`, **without** `-v`. Never run `docker compose down -v` in `deploy/`: the volumes are in use.

## Later

- **Change the setup:** change `compose.yaml` here, `git pull` on the host, paste it into Coolify and restart the service. The engine keeps its image.
- **Change a setting:** edit `.env` or `gtfs.env`, run `./coolify/settings.sh`, restart the service in Coolify.
- **Update gtfs:** take the image from the summary of the newest *GTFS image* run on `main`, check its signature, and change both places in `compose.yaml`:

  ```bash
  cosign verify --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    --certificate-identity https://github.com/buspilot-org/server/.github/workflows/gtfs-image.yml@refs/heads/main \
    ghcr.io/buspilot-org/buspilot-gtfs@sha256:… > /dev/null && echo signed
  ```

- **New tiles for Valhalla:** build them as in [`../README.md`](../README.md), then restart `valhalla` in Coolify.
- **Logs:** in Coolify, or `docker logs engine-<service ID>`.
