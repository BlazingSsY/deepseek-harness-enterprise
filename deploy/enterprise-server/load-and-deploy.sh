#!/usr/bin/env bash
# One-click OFFLINE deployment for the harness.jz enterprise server bundle.
#
# Runs on the target Linux server (Docker + docker compose v2 required) with
# ZERO internet access: no image pulls, no package installs. All images were
# exported into images/*.tar by build-offline-bundle.mjs and are loaded with
# `docker load`.
#
# Usage:
#   chmod +x load-and-deploy.sh
#   ./load-and-deploy.sh
#
# Optional environment:
#   DSH_BOOTSTRAP_ADMIN_PASSWORD=<password>   first-start admin password
#   DEPLOY_DIR=.                              bundle directory (default: script dir)

set -euo pipefail

DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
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
log "loading offline images from images/*.tar"
for tar in images/*.tar; do
  [ -f "$tar" ] || die "no image tar found in images/"
  log "docker load -i $tar"
  docker load -i "$tar"
done
docker image inspect dsh-enterprise-server:0.1.1-offline >/dev/null 2>&1 \
  || die "image dsh-enterprise-server:0.1.1-offline is not present after docker load"
docker image inspect nginx:stable-alpine >/dev/null 2>&1 \
  || die "image nginx:stable-alpine is not present after docker load"

# ------------------------------------------------------------- prerequisites
[ -f enterprise-server.env ] || die "enterprise-server.env is missing"
[ -f docker-compose.yml ] || die "docker-compose.yml is missing"
[ -f nginx-harness.jz.conf ] || die "nginx-harness.jz.conf is missing"
for f in ca.pem server.crt server.key; do
  [ -f "$f" ] || die "TLS file $f is missing"
done

if ! grep -Eq '^\s*#?\s*DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD=\S' enterprise-server.env \
   && [ -z "${DSH_BOOTSTRAP_ADMIN_PASSWORD:-}" ]; then
  log "WARNING: DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD is commented out in enterprise-server.env."
  log "         Set it only if ./data/enterprise.sqlite does not exist yet (first start)."
fi
if grep -q 'set-me-before-first-start' enterprise-server.env; then
  log "WARNING: enterprise-server.env still contains the placeholder admin password."
  log "         Edit it before the FIRST start, then comment the line out again."
fi

if [ -n "${DSH_BOOTSTRAP_ADMIN_PASSWORD:-}" ]; then
  if grep -q '^# DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD=' enterprise-server.env; then
    log "enabling DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD from the environment"
    sed -i "s|^# DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD=.*|DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD=${DSH_BOOTSTRAP_ADMIN_PASSWORD}|" \
      enterprise-server.env
    chmod 600 enterprise-server.env
  fi
fi

[ -d data ] || { log "creating ./data state directory"; mkdir -m 700 data; }

# -------------------------------------------------------------------- start
log "starting docker compose up -d (no image pulls: pull_policy never)"
docker compose up -d

log "waiting for the enterprise-server container health check (healthz)"
deadline=$((SECONDS + 180))
while true; do
  health="$(docker compose ps --format json enterprise-server 2>/dev/null | head -n1)" || health=""
  if printf '%s' "$health" | grep -q '"Health":"healthy"'; then
    log "enterprise-server is healthy"
    break
  fi
  [ "$SECONDS" -ge "$deadline" ] && die "enterprise-server did not become healthy in 180s - check: docker compose logs enterprise-server"
  sleep 3
done

log "nginx is listening on https://harness.jz:443 (intranet DNS/hosts must point harness.jz at this server)"

# ---------------------------------------------------------------- next steps
cat <<'EOF'

Deployment complete. Next steps:

1. (First start only) register the paired client key that is baked into the
   desktop client packages:
     docker compose exec enterprise-server node /app/register-client-key.mjs

2. DNS: point harness.jz at this server (dnsmasq-harness.jz.conf /
   Corefile.harness.jz templates), or use a hosts entry on the client.

3. Open https://harness.jz/admin (trust ca.pem in the browser or import it),
   log in as the bootstrap admin, finish the forced password change, then add
   employee accounts and intranet model endpoints.

4. Clients: auth base https://harness.jz/auth, gateway base https://harness.jz/v1.
   Client machines trust ca.pem (already embedded in the paired client builds).

Health probe:
  curl --cacert ca.pem https://harness.jz/healthz
EOF
