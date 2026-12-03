# buspilot-engine. Node runs the TypeScript sources directly (type stripping),
# so there is no build step: the first stage only installs the production
# dependencies, the second one copies them next to the sources.
#
# The base image is pinned to a Node patch release and an Alpine release.
# To update, pick a newer `26.x.y-alpine3.z` tag from
# https://hub.docker.com/_/node/tags?name=26. and change both lines.

FROM node:26.14.0-alpine3.24 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:26.14.0-alpine3.24
ENV NODE_ENV=production
WORKDIR /app

# Owned by root and read-only for the `node` user the engine runs as: the
# engine writes nothing to disk (it logs to stdout).
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:${PORT:-8080}/healthz > /dev/null || exit 1
CMD ["node", "src/main.ts"]
