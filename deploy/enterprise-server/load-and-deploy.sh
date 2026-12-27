#!/usr/bin/env bash
# One-click OFFLINE deployment for the harness.jz enterprise server bundle.
#
# Runs on the target Linux server (Docker + docker compose v2 required) with
# ZERO internet access: no image pulls, no package installs. All images were
# exported into images/*.tar by build-offline-bundle.mjs and are loaded with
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
#   DEPLOY_DIR=.                              bundle directory (default: script dir)
#   ENV_FILE=<path>                           env file (default: ${DEPLOY_DIR}/enterprise-server.env)

set -euo pipefail

DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
DEPLOY_DIR="${DEPLOY_DIR%/}"
DEPLOY_DIR="${DEPLOY_DIR:-/}"
ENV_FILE="${ENV_FILE:-${DEPLOY_DIR}/enterprise-server.env}"
cd "$DEPLOY_DIR"

log() { printf '[load-and-deploy] %s\n' "$*"; }
die() { printf '[load-and-deploy] ERROR: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die "docker is not installed"
docker compose version >/dev/null 2>&1 || die "docker compose v2 is not available"

# ---------------------------------------- CA private key hygiene (fail-closed)
# Root CA private keys and PKCS#12/PFX containers MUST NEVER be present in the
# server deployment bundle. Any legacy copy, extended key filename, or symlink
# aborts deployment BEFORE integrity verification; nothing is moved or copied
# to another location on the production server.
reject_forbidden_ca_keys() {
  while IFS= read -r -d '' hit; do
    local rel="${hit#"$DEPLOY_DIR"/}"
    if [ -L "$hit" ]; then
      die "refusing to deploy: symbolic link found in bundle: $rel"
    fi
    die "refusing to deploy: forbidden CA private key found in bundle: $rel"
  # Only ./data and ./downloads are pruned so ./plugin-seed is strictly
  # covered by symlink and forbidden CA private key checks.
  done < <(find "$DEPLOY_DIR" \
    \( -path "$DEPLOY_DIR/data" -o -path "$DEPLOY_DIR/downloads" \) -prune \
    -o \( -type l -o \( -type f \( \
      -iname 'ca.key' -o -iname '*.ca.key' \
      -o -iname 'ca.key.pem' -o -iname '*.ca.key.pem' \
      -o -iname 'ca-key.pem' -o -iname 'ca_key.pem' \
      -o -iname 'cakey.pem' -o -iname 'ca_private.key' \
      -o -iname 'rootca.key' -o -iname 'root-ca.key' -o -iname 'root_ca.key' \
      -o -iname 'rootca-key.pem' -o -iname 'root-ca-key.pem' -o -iname 'root_ca_key.pem' -o -iname 'rootca_key.pem' \
      -o -iname 'intermediateca.key' -o -iname 'intermediate-ca.key' -o -iname 'intermediate_ca.key' \
      -o -iname 'intermediate-ca-key.pem' -o -iname 'intermediate_ca_key.pem' \
      -o -iname '*.p12' -o -iname '*.pfx' -o -iname '*.p8' -o -iname '*.jks' \
    \) \) \) -print0)
}
reject_forbidden_ca_keys
if [ -f SHA256SUMS.txt ] && grep -Eqi '[[:space:]](\*|\./)?([^[:space:]]*/)?(([^[:space:]]*\.)?ca\.key(\.pem)?|ca[-_]?key\.pem|ca_private\.key|(root|intermediate)[-_]?ca([-_]?key\.pem|\.key(\.pem)?)|[^[:space:]]*\.(p12|pfx|p8|jks))$' SHA256SUMS.txt; then
  die "refusing to deploy: SHA256SUMS.txt references a forbidden CA private key; regenerate the bundle without the CA private key"
fi

# ---------------------------------------------------------------- integrity
# SHA256SUMS.txt covers every bundle file including all entries under ./images/ and ./plugin-seed/.
log "verifying SHA256SUMS.txt against the bundle contents"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is not available"
sha256sum -c SHA256SUMS.txt || die "bundle integrity check FAILED - do not deploy this bundle"

# Reverse completeness check: abort if the bundle directory contains any
# regular file not registered in SHA256SUMS.txt (aligned with
# build-offline-bundle.mjs: excludes SHA256SUMS.txt, data/*, downloads/*
# except downloads/README.txt, and pre-configured root enterprise-server.env).
verify_no_unlisted_delivery_files() {
  local listed_tmp
  listed_tmp="$(mktemp)" || die "failed to create temporary file for checksum verification"
  trap 'rm -f "${listed_tmp:-}"' EXIT
  trap 'rm -f "${listed_tmp:-}"; trap - EXIT RETURN' RETURN
  awk '
    {
      line = $0
      sub(/\r$/, "", line)
      if (length(line) >= 67 && substr(line, 1, 64) ~ /^[0-9a-fA-F]+$/ && substr(line, 65, 1) ~ /[ \t]/ && substr(line, 66, 1) ~ /[ \t*]/) {
        path = substr(line, 67)
        if (substr(path, 1, 2) == "./") path = substr(path, 3)
        print path
      }
    }
  ' SHA256SUMS.txt > "$listed_tmp"

  local missing=0
  local hit
  local rel
  while IFS= read -r -d '' hit; do
    rel="${hit#./}"
    case "$rel" in
      *$'\n'*|*$'\r'*)
        echo "[ERROR] 非法文件名包含换行/回车字符，已拒绝部署" >&2
        exit 1
        ;;
      SHA256SUMS.txt|enterprise-server.env|data/*)
        continue
        ;;
      downloads/README.txt)
        ;;
      downloads/*)
        continue
        ;;
    esac
    if ! grep -Fxq -- "$rel" "$listed_tmp"; then
      printf '[load-and-deploy] ERROR: unlisted file found outside SHA256SUMS.txt: %s\n' "$rel" >&2
      missing=1
    fi
  done < <(find . -type f -print0)
  rm -f "$listed_tmp"
  if [ "$missing" -ne 0 ]; then
    die "bundle contains unlisted files not covered by SHA256SUMS.txt - aborting deployment"
  fi
}
verify_no_unlisted_delivery_files

# ------------------------------------------------------------------- images
log "loading offline images from images/*.tar"
for tar in images/*.tar; do
  [ -f "$tar" ] || die "no image tar found in images/"
  log "docker load -i $tar"
  docker load -i "$tar"
done
docker image inspect dsh-enterprise-server:0.2.1-offline >/dev/null 2>&1 \
  || die "image dsh-enterprise-server:0.2.1-offline is not present after docker load"
docker image inspect nginx:stable-alpine >/dev/null 2>&1 \
  || die "image nginx:stable-alpine is not present after docker load"

# ------------------------------------------------------------- prerequisites
[ -f "$ENV_FILE" ] || die "enterprise-server.env is missing ($ENV_FILE)"
[ -f docker-compose.yml ] || die "docker-compose.yml is missing"
[ -f nginx-harness.jz.conf ] || die "nginx-harness.jz.conf is missing"
for f in ca.pem server.crt server.key; do
  [ -f "$f" ] || die "TLS file $f is missing"
done
if grep -q 'set-me-before-first-start' "$ENV_FILE"; then
  log "WARNING: $ENV_FILE still contains the placeholder admin password line."
  log "         Leave it commented; pass the real password via DSH_BOOTSTRAP_ADMIN_PASSWORD."
fi

# First-start bootstrap password: the database initializes on the first start
# only and requires an admin password. Pass it through the environment —
# enterprise-server.env is NEVER edited (it stays covered by SHA256SUMS.txt,
# and the password never lands on disk). Any characters (| & \ " ' etc.) are
# safe because the value is only passed as an environment variable.
if [ ! -f data/enterprise.sqlite ]; then
  password_in_env_file=no
  grep -Eq '^[[:space:]]*DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD=[[:alnum:][:punct:]]+' "$ENV_FILE" \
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
for f in server.key "$ENV_FILE"; do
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

# Client installer mount: create ./downloads and keep files world-readable
# inside the container. An empty directory is fine; the portal shows the
# friendly "no package uploaded yet" state instead of blocking deployment.
mkdir -p ./downloads
chmod 755 ./downloads 2>/dev/null || log "NOTE: could not chmod 755 ./downloads on this host"
find ./downloads -maxdepth 1 -type f -exec chmod 644 {} + 2>/dev/null \
  || log "NOTE: could not chmod 644 files in ./downloads on this host"
if ! find ./downloads -maxdepth 1 -type f \( -name 'jz-harness_*.deb' -o -name 'jz-harness-*.AppImage.tar.gz' \
  -o -name 'jizai-harness-win*-setup-x64.exe' -o -name 'jizai-harness-win*-portable-x64.zip' \) | grep -q .; then
  log "NOTE: ./downloads has no recognized client installers yet; the portal will show 暂未上传安装包 until packages are added"
fi

# Plugin market seed mount: ensure ./plugin-seed exists and stays readable
# inside the container so docker compose up -d never fails on a missing bind path.
mkdir -p ./plugin-seed
chmod 755 ./plugin-seed 2>/dev/null || log "NOTE: could not chmod 755 ./plugin-seed on this host"
find ./plugin-seed -type d -exec chmod 755 {} + 2>/dev/null \
  || log "NOTE: could not chmod 755 directories in ./plugin-seed on this host"
find ./plugin-seed -type f -exec chmod 644 {} + 2>/dev/null \
  || log "NOTE: could not chmod 644 files in ./plugin-seed on this host"
if [ -f ./plugin-seed/SEED_MANIFEST.json ]; then
  log "detected ./plugin-seed/SEED_MANIFEST.json; server will import plugin seeds idempotently on startup"
else
  log "NOTE: ./plugin-seed has no SEED_MANIFEST.json yet; administrators can upload plugins and skills via https://harness.jz/admin/plugin-market"
fi

# -------------------------------------------------------------------- start
log "starting docker compose -f ${DEPLOY_DIR}/docker-compose.yml --env-file ${ENV_FILE} up -d (no image pulls: pull_policy never)"
docker compose -f "${DEPLOY_DIR}/docker-compose.yml" --env-file "${ENV_FILE}" up -d

log "waiting for the enterprise-server container health check (healthz)"
cid="$(docker compose -f "${DEPLOY_DIR}/docker-compose.yml" --env-file "${ENV_FILE}" ps -q enterprise-server)"
[ -n "$cid" ] || die "enterprise-server container not found after docker compose up"
deadline=$((SECONDS + 180))
while true; do
  health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null)" || health=""
  if [ "$health" = "healthy" ]; then
    log "enterprise-server is healthy"
    break
  fi
  [ "$SECONDS" -ge "$deadline" ] && die "enterprise-server did not become healthy in 180s - check: docker compose -f ${DEPLOY_DIR}/docker-compose.yml --env-file ${ENV_FILE} logs enterprise-server"
  sleep 3
done

log "nginx is listening on https://harness.jz:443 (intranet DNS/hosts must point harness.jz at this server)"

# ---------------------------------------------------------------- next steps
cat <<'EOF'

Deployment complete. Next steps:

1. (First start only) register the paired client key that is baked into the
   desktop client packages (values from client-embed-metadata.json):
     docker compose -f "${DEPLOY_DIR:-.}/docker-compose.yml" --env-file "${ENV_FILE:-./enterprise-server.env}" exec enterprise-server node /app/register-client-key.mjs \
       --key-id <CLIENT_KEY_ID> --key-hash <CLIENT_KEY_SHA256> --last4 <CLIENT_KEY_LAST4>

2. DNS: point harness.jz at this server (dnsmasq-harness.jz.conf /
   Corefile.harness.jz templates), or use a hosts entry on the client.

3. Open https://harness.jz/admin (trust ca.pem in the browser or import it),
   log in as the bootstrap admin, finish the forced password change, then add
   employee accounts and intranet model endpoints.

4. Clients: auth base https://harness.jz/auth, gateway base https://harness.jz/v1.
   Client machines trust ca.pem (already embedded in the paired client builds).

5. Plugin market (integrated single-port 443, zero Verdaccio):
   - Catalog URL: https://harness.jz/plugin-market/index.json
   - Admin console upload page: https://harness.jz/admin/plugin-market
     (supports chunked uploads for large packages such as 154 MiB+ offline
      voice plugins and standalone Skills archives).

Health probe:
  curl --cacert ca.pem https://harness.jz/healthz
EOF
