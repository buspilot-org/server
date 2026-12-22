# buspilot-engine. Node runs the TypeScript sources directly (type stripping),
# so there is no build step: the first stage only installs the production
# dependencies, the second one copies them next to the sources.
#
# The base image is pinned to a Node patch release and an Alpine release.
# To update, pick a newer `26.x.y-alpine3.z` tag from
# https://hub.docker.com/_/node/tags?name=26. and change both lines.

FROM node:26.15.0-alpine3.24 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:26.15.0-alpine3.24
ENV NODE_ENV=production
# The commit the image was built from (engine-image.yml), shown in /healthz:
# the uptime check tells an update from a crash by it (server#342).
ARG ENGINE_REVISION=""
ENV ENGINE_REVISION=${ENGINE_REVISION}
WORKDIR /app

# Owned by root and read-only for the `node` user the engine runs as. The
# engine logs to stdout; the only thing it writes is the timetable file
# (server#173) in /var/lib/buspilot/timetables, a volume in Compose.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
# The demo buses' drive (server#225, compose profile `demo`); nothing in src
# imports it.
COPY tools/demo-drive.ts ./tools/demo-drive.ts
RUN mkdir -p /var/lib/buspilot/timetables && chown node:node /var/lib/buspilot/timetables
ENV TIMETABLES_DATA_DIR=/var/lib/buspilot/timetables

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:${PORT:-8080}/healthz > /dev/null || exit 1
CMD ["node", "src/main.ts"]
