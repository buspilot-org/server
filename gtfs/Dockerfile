# syntax=docker/dockerfile:1.7
# buspilot-gtfs: imports open GTFS / GTFS-JP feeds (server#46).
#
# Node runs the TypeScript sources directly, as in the engine. The image also
# carries the two validators. They run in a container of their own, from this
# same image, without a network or credentials (src/validator.ts, server#396):
# - gtfs-jp-kit (Python, MIT, no dependencies), pinned to a commit, which git
#   checks (fetch-commit.sh);
# - MobilityData's gtfs-validator (Java), pinned to a release, checked by sha256.
#
# The Node base is pinned like the engine's (same release); to update, change
# both Dockerfiles. To update a validator, change its pin here and check the
# import on the measured feeds before merging.

FROM node:26.15.0-alpine3.24 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:26.15.0-alpine3.24 AS tools
# gtfs-jp-kit at a fixed commit, installed without network access to PyPI
# (no dependencies; setuptools comes from Alpine). Fetched with git, not as
# GitHub's archive of the commit: git checks the content against the commit's
# hash, while the bytes of an archive may change without a change in the code.
# To update, change the commit; it is the checksum too.
ARG GTFS_JP_KIT_COMMIT=b98e69a4489d42d456681471e465c75641b3599c
COPY fetch-commit.sh /usr/local/bin/
RUN apk add --no-cache git python3 py3-setuptools \
  && fetch-commit.sh https://github.com/Jasonin2099/gtfs-jp-kit.git "$GTFS_JP_KIT_COMMIT" /tmp/gtfs-jp-kit \
  && python3 -m venv --system-site-packages /opt/gtfs-jp-kit \
  && /opt/gtfs-jp-kit/bin/pip install --no-cache-dir --no-deps --no-build-isolation /tmp/gtfs-jp-kit \
  && rm -rf /tmp/gtfs-jp-kit
# MobilityData gtfs-validator release jar, verified.
ADD --checksum=sha256:80aaf4d745058c77e67307565048a40d42c521a55887f2c8f197481af3e14350 \
  https://github.com/MobilityData/gtfs-validator/releases/download/v9.0.0/gtfs-validator-9.0.0-cli.jar \
  /opt/gtfs-validator/gtfs-validator-cli.jar

FROM node:26.15.0-alpine3.24
ENV NODE_ENV=production
RUN apk add --no-cache python3 openjdk21-jre-headless
COPY --from=tools /opt/gtfs-jp-kit /opt/gtfs-jp-kit
COPY --from=tools /opt/gtfs-validator /opt/gtfs-validator
RUN chmod 0444 /opt/gtfs-validator/gtfs-validator-cli.jar
ENV PATH="/opt/gtfs-jp-kit/bin:${PATH}"
WORKDIR /app

# Owned by root and read-only for the `node` user the service runs as. It
# writes to /tmp (a tmpfs in Compose) for each feed while it is checked, and
# builds timetable files in GTFS_WORK_DIR (a volume in Compose: all of Japan
# needs a few hundred MB there, server#160).
COPY --from=deps /app/node_modules ./node_modules
COPY package.json sources.json ./
COPY src ./src
RUN mkdir -p /var/lib/buspilot-gtfs/work && chown node:node /var/lib/buspilot-gtfs/work
ENV GTFS_WORK_DIR=/var/lib/buspilot-gtfs/work
# SQLite's own temp files (the merged build's VACUUM copies it) go there too, not to the tmpfs.
ENV SQLITE_TMPDIR=/var/lib/buspilot-gtfs/work

# The socket of the validators' container, in a volume both mount. Set here, so
# a service started without that container reports the validators as failed
# instead of running them beside its credentials.
RUN mkdir -p /run/validator && chown node:node /run/validator && chmod 0700 /run/validator
COPY validator-ready.sh /usr/local/bin/
ENV GTFS_VALIDATOR_SOCKET=/run/validator/validator.sock

USER node
CMD ["node", "src/main.ts", "run"]
