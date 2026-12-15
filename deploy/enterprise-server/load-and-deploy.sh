#!/usr/bin/env bash
# One-click OFFLINE deployment for the 机载Harness enterprise server bundle
# (single container, native HTTPS on 10.128.4.9:30098).
#
# Runs on the target Linux server (Docker + docker compose v2 required) with
# ZERO internet access: no image pulls, no package installs. The image was
# exported into images/*.tar by build-offline-bundle.mjs and is loaded with
# `docker load`.
#
# Usage (first start — supply the bootstrap admin password through the
# environment; it is passed into the container by docker-compose.yml without
# ever being written to enterprise-server.env or any other file on disk):
#   DSH_BOOTSTRAP_ADMIN_PASSWORD='<强密码，至少12位>' ./load-and-deploy.sh
#
# Later starts (database already initialized in ./data):
#   ./load-and-deploy.sh
#
# Optional environment:
#   DSH_BOOTSTRAP_ADMIN_PASSWORD=<password>   first-start admin password
#   DSH_PUBLISH_BIND_IP=0.0.0.0      host bind IP for docker-compose port mapping
#                                    (set to 10.128.4.9 on multi-NIC prod hosts)
#   DSH_PUBLISH_PORT=30098           host published port for docker-compose
#   DEPLOY_DIR=.                     bundle directory (default: script dir)
#   DSH_DEPLOY_TARGET_IP=10.128.4.9  gateway IP used in client guidance
#   DSH_DEPLOY_TARGET_PORT=30098     gateway port used in client guidance

set -euo pipefail

DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
TARGET_IP="${DSH_DEPLOY_TARGET_IP:-10.128.4.9}"
TARGET_PORT="${DSH_DEPLOY_TARGET_PORT:-30098}"
cd "$DEPLOY_DIR"

log() { printf '[load-and-deploy] %s\n' "$*"; }
die() { printf '[load-and-deploy] ERROR: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die "docker is not installed"
docker compose version >/dev/null 2>&1 || die "docker compose v2 is not available"

# ---------------------------------------------------------------- integrity
log "verifying SHA256SUMS.txt against the bundle contents"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is not available"
sha256sum -c SHA256SUMS.txt || die "bundle integrity check FAILED - do not deploy this bundle"

# ------------------------------------------------------------------- images
log "loading offline image from images/*.tar"
for tar in images/*.tar; do
  [ -f "$tar" ] || die "no image tar found in images/"
  log "docker load -i $tar"
  docker load -i "$tar"
done
docker image inspect dsh-enterprise-server:0.1.1-offline >/dev/null 2>&1 \
  || die "image dsh-enterprise-server:0.1.1-offline is not present after docker load"

# ------------------------------------------------------------- prerequisites
[ -f enterprise-server.env ] || die "enterprise-server.env is missing"
[ -f docker-compose.yml ] || die "docker-compose.yml is missing"
for f in ca.pem server.crt server.key; do
  [ -f "$f" ] || die "TLS file $f is missing"
done
if grep -q 'set-me-before-first-start' enterprise-server.env; then
  log "WARNING: enterprise-server.env still contains the placeholder admin password line."
  log "         Leave it commented; pass the real password via DSH_BOOTSTRAP_ADMIN_PASSWORD."
fi

# First-start bootstrap password: the database initializes on the first start
# only and requires an admin password. Pass it through the environment —
# enterprise-server.env is NEVER edited (it stays covered by SHA256SUMS.txt,
# and the password never lands on disk). Any characters (| & \ " ' etc.) are
# safe because the value is only passed as an environment variable.
if [ ! -f data/enterprise.sqlite ]; then
  password_in_env_file=no
  grep -Eq '^[[:space:]]*DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD=[[:alnum:][:punct:]]+' enterprise-server.env \
    && password_in_env_file=yes
  if [ "$password_in_env_file" = no ] && [ -z "${DSH_BOOTSTRAP_ADMIN_PASSWORD:-}" ]; then
    printf '[load-and-deploy] ERROR: 首次启动需要管理员初始密码（./data/enterprise.sqlite 尚不存在）。\n' >&2
    printf '请不要编辑 enterprise-server.env（保持 SHA256SUMS.txt 校验有效、密码不落盘），直接用环境变量运行：\n' >&2
    printf '  DSH_BOOTSTRAP_ADMIN_PASSWORD=%s ./load-and-deploy.sh\n' '<强密码，至少12位>' >&2
    printf '（密码可包含 | & \\ ! 引号等任意字符，仅作为环境变量传入容器，不会写入任何文件。）\n' >&2
    exit 1
  fi
fi

# Private material permissions (best effort on read-only bundles).
for f in server.key enterprise-server.env; do
  if [ -f "$f" ] && [ -w "$f" ]; then
    chmod 600 "$f" || log "WARNING: could not chmod 600 $f"
  fi
done

[ -d data ] || {
  log "creating ./data state directory"
  mkdir data 2>/dev/null || mkdir -p data
  # Mode 700 is enforced again by the container entrypoint before the
  # database opens; the host-side chmod is best-effort (some filesystems,
  # e.g. Windows bind mounts, cannot represent it).
  chmod 700 data 2>/dev/null || log "NOTE: could not chmod 700 ./data on this host; the container entrypoint enforces it"
}

# -------------------------------------------------------------------- start
log "starting docker compose up -d (no image pulls: pull_policy never)"
docker compose up -d

log "waiting for the enterprise-server container health check (healthz)"
cid="$(docker compose ps -q enterprise-server)"
[ -n "$cid" ] || die "enterprise-server container not found after docker compose up"
deadline=$((SECONDS + 180))
while true; do
  health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null)" || health=""
  if [ "$health" = "healthy" ]; then
    log "enterprise-server is healthy"
    break
  fi
  [ "$SECONDS" -ge "$deadline" ] && die "enterprise-server did not become healthy in 180s - check: docker compose logs enterprise-server"
  sleep 3
done

log "enterprise-server is listening on https://${TARGET_IP}:${TARGET_PORT} (native HTTPS, direct IP access - no DNS name needed)"

# ---------------------------------------------------------------- next steps
cat <<EOF

Deployment complete. Next steps:

1. (First start only) register the paired client key that is baked into the
   desktop client packages:
     docker compose exec enterprise-server node /app/register-client-key.mjs

2. Open https://${TARGET_IP}:${TARGET_PORT}/admin (trust ca.pem in the browser
   or import it), log in as the bootstrap admin, finish the forced password
   change, then add employee accounts and intranet model endpoints.

3. Clients: auth base https://${TARGET_IP}:${TARGET_PORT}/auth, gateway base
   https://${TARGET_IP}:${TARGET_PORT}/v1. Client machines trust ca.pem
   (already embedded in the paired client builds); server.crt carries
   IP:${TARGET_IP} in its SAN, so no DNS or hosts entry is required.

Health probe:
  curl --cacert ca.pem https://${TARGET_IP}:${TARGET_PORT}/healthz
EOF
