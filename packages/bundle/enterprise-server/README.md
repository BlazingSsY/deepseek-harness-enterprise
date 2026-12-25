---
description: "Run the enterprise server profile with a private SQLite database, loopback or native TLS, and systemd."
kind: "package-bundle"
---

# @deepseek-ai/dsh-enterprise-server-bundle

English | [中文](README.zh.md)

## Summary

`dsh --profile enterprise-server` starts the Cordis timer, the Host WebServer, and the [enterprise database service](../../host/enterprise-server/README.md). The service is ready when `GET /healthz` returns `200 {"ok":true}` on its configured port.

## Table of Contents

- [Configuration](#configuration)
- [Linux service](#linux-service)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="configuration"></a>
## Configuration

| Environment variable | Default or meaning |
|---|---|
| `DSH_ENTERPRISE_DB_PATH` | Defaults to `$DSH_HOME/enterprise-server/enterprise.sqlite`. On POSIX the service account owns the database directory (0700) and file (0600). |
| `DSH_ENTERPRISE_BOOTSTRAP_ADMIN_USERNAME` | Defaults to `admin` for a new database. |
| `DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD` | Supply a generated credential for the first start. An initialized database retains its existing password hash. |
| `DSH_ENTERPRISE_HOST` | Defaults to `127.0.0.1`. Use loopback for a local TLS reverse proxy or a concrete local interface address for native HTTPS. |
| `DSH_ENTERPRISE_PORT` | Defaults to `8443` in both modes. |
| `DSH_ENTERPRISE_TLS_CERT`, `DSH_ENTERPRISE_TLS_KEY` | Set both to readable PEM files for native HTTPS. Supply the leaf certificate first in the chain and its matching, unencrypted private key. Omit both for loopback HTTP. |

## Linux service

Install `dsh` on the system service search path and provision the service account named in the [systemd unit](../../../deploy/enterprise-server/dsh-enterprise-server.service). Install the unit in `/etc/systemd/system/`. Copy the [environment example](../../../deploy/enterprise-server/enterprise-server.env.example) to `/etc/dsh-enterprise-server/env` with root ownership and mode `0600`, then set the initial credential there. The unit creates its service-owned state directory at `/var/lib/dsh-enterprise-server` with mode `0700` and uses the system CA store through `NODE_OPTIONS=--use-system-ca`.

Run `systemctl daemon-reload` and `systemctl enable --now dsh-enterprise-server.service`. Check the service with `systemctl is-active dsh-enterprise-server.service` and request `/healthz` over the configured HTTP or HTTPS listener. After the first successful boot, remove the bootstrap password from the environment file and restart the service. Startup diagnostics are available through `journalctl -u dsh-enterprise-server.service`.

## Model Experience

None, as the standalone profile mounts only the timer, HTTP listener, and enterprise database service.

#### KV Cache effect

Starting this profile issues zero model requests and consumes zero model tokens.

## Known Limitations and Deferred Work

- **The listener reads its certificate and key at startup** — restart the service after replacing either file.

<a id="dev-note"></a>
### Dev Note

The composition is declared in [`cordis.patch.yml`](./cordis.patch.yml); the [enterprise-server startup module](../../bundle/enterprise-server/src/startup.ts) parses the invocation so `--help` starts no listener.
