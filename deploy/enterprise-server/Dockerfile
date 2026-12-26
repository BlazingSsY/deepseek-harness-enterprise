# syntax=docker/dockerfile:1
#
# Offline image for the DeepSeek Harness enterprise server (linux/amd64).
#
# The image is fully self-contained: the builder stage materializes the
# production dependency closure of the `dsh` CLI (`pnpm deploy`), including
# the compiled workspace packages, the Ant Design v5 admin console static
# assets (`packages/host/enterprise-server/static/`), and the locale files.
# The runtime stage performs ZERO installs at deploy time — no npm, no
# network, no native addon builds (the server uses Node 24's built-in
# `node:sqlite`).
#
# Build (from the repository root, with the workspace already built):
#   docker build --platform linux/amd64 \
#     -f deploy/enterprise-server/Dockerfile \
#     -t dsh-enterprise-server:0.2.1-offline .
#
# The build context must contain the whole pnpm workspace (package.json,
# pnpm-workspace.yaml, pnpm-lock.yaml, patches/, vendor/, packages/, apps/,
# native/, benchmarks/, website/, python/) minus node_modules. The
# `build-offline-bundle.mjs` script stages exactly this context and records
# the base image digest it pinned in IMAGES_MANIFEST.json.

# Base image: node:24-slim (linux/amd64), pinned by digest for
# reproducibility. See deploy/enterprise-server/build-offline-bundle.mjs
# (NODE_IMAGE_DIGEST) for the recorded value; verify with
#   docker image inspect node:24-slim --format '{{json .RepoDigests}}'
FROM node:24-slim@NODE_IMAGE_DIGEST_PLACEHOLDER AS builder

# Build toolchain for the one native module in the CLI's production closure
# (node-pty, compiled by node-gyp). The runtime stage does not need it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

WORKDIR /src

# Workspace manifests and the lockfile first: the install layer can be
# cached across source-only edits.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches/ patches/
COPY vendor/ vendor/
COPY packages/ packages/
COPY apps/ apps/
COPY native/ native/
COPY benchmarks/ benchmarks/
COPY website/ website/
COPY python/ python/

# Materialize the pruned production install of the dsh CLI into /out.
# - --prod: runtime dependencies only (no dev/test tooling).
# - strictDepBuilds=false: the only skipped lifecycle script is the vendored
#   subprocess-local macOS exec-bit restore, which is irrelevant on Linux;
#   every script that matters (node-pty, koffi, esbuild) is reviewed in
#   pnpm-workspace.yaml and runs.
# - vendor/group is copied afterwards because it is a peer dependency of
#   dsh-app-boot that no production dependency declares, so `pnpm deploy`
#   prunes it from the closure (see deploy/enterprise-server/README notes).
RUN corepack pnpm --filter "@deepseek-ai/dsh" deploy --prod --config.strictDepBuilds=false /out \
 && cp -r vendor/group /out/node_modules/@deepseek-ai/cordis-plugin-group \
 && find /out -type f -name '*.map' -delete

FROM node:24-slim@NODE_IMAGE_DIGEST_PLACEHOLDER

ENV NODE_ENV=production \
    DSH_TELEMETRY_DISABLED=1 \
    DSH_ENTERPRISE_HOST=auto \
    DSH_ENTERPRISE_PORT=18088 \
    DSH_ENTERPRISE_DATA_DIR=/var/lib/dsh-enterprise \
    DSH_ENTERPRISE_DB_PATH=/var/lib/dsh-enterprise/enterprise.sqlite \
    DSH_HOME=/var/lib/dsh-enterprise/home \
    # The enterprise server enforces native TLS on non-loopback listeners;
    # the compose stack mounts the intranet CA at /certs/ca.pem so the
    # container's Node trust store (healthcheck + upstream fetches) includes
    # it. A missing file is only a startup warning in Node.
    NODE_EXTRA_CA_CERTS=/certs/ca.pem

WORKDIR /app

# The self-contained dsh installation (package.json, lib/, config/,
# node_modules with the compiled workspace packages, admin console static/
# and locale files).
COPY --from=builder /out /app

# Container launcher (resolves DSH_ENTERPRISE_HOST=auto to the container's
# bridge IPv4) and the zero-dependency client-key registration helper, which
# operators run once after the first database initialization:
#   docker compose exec enterprise-server node /app/register-client-key.mjs \
#     --key-id <CLIENT_KEY_ID> --key-hash <CLIENT_KEY_SHA256> --last4 <CLIENT_KEY_LAST4>
COPY docker-entrypoint.mjs register-client-key.mjs /app/

# Ensure every runtime file is readable/executable by the unprivileged node
# account (UID/GID 1000:1000). The container intentionally starts as root via
# the entrypoint (no hardcoded USER node) so legacy root-owned data volumes
# can be migrated before privileges are irreversibly dropped for the server
# process and all hosted `dsh web` children.
RUN chmod -R a+rX /app

# State volume: SQLite database, Harness home (profile state). The entrypoint
# migrates ownership to 1000:1000 and enforces mode 0700/0600 at startup.
RUN mkdir -p /var/lib/dsh-enterprise && chmod 700 /var/lib/dsh-enterprise
VOLUME /var/lib/dsh-enterprise

# The listener binds the container's bridge IPv4 on the compose network with
# native TLS (the server rejects plain HTTP off-loopback); it is NOT
# published to the host directly (nginx terminates TLS on 443 in front).
EXPOSE 18088

# Healthcheck: the entrypoint's --healthcheck path drops privileges to
# 1000:1000 first when invoked as root (never touches the data directory) using
# the same interface discovery, hitting https://<container-ipv4>:18088/healthz
# (native TLS; a liveness probe skips certificate-name verification because the
# certificate is issued for harness.jz, not the dynamic container IP — nginx verifies the
# real hop with ca.pem). Answers 200 {"ok":true}.
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=5 \
  CMD node /app/docker-entrypoint.mjs --healthcheck

ENTRYPOINT ["node", "/app/docker-entrypoint.mjs"]
