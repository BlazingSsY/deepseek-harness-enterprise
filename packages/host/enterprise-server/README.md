---
description: "Enterprise SQLite startup, authentication, and credential management."
kind: "package-reference"
---

# @deepseek-ai/dsh-enterprise-server

English | [中文](README.zh.md)

## Summary

Run the enterprise HTTP service: SQLite startup, health checks, login, token refresh and rotation, password changes, the model catalog, and the Chinese administration page on one listener. Mount it behind the [profile bundle](../../bundle/enterprise-server/README.md) or in your own Host composition. A bootstrap administrator credential is needed only while a fresh database initializes.

## Table of Contents

- [Use this package](#use-this-package)
- [HTTP interface](#http-interface)
- [Database startup and schema](#database-startup-and-schema)
- [Administration page](#administration-page)
- [Token cleanup](#token-cleanup)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The service activates inside a Host that provides `webServer` and `timer`. The [profile bundle](../../bundle/enterprise-server/README.md) owns the listener and deployment configuration; this package owns the database and the HTTP behavior.

| Field | Default | Meaning |
|---|---|---|
| `dbPath` | required | SQLite database file; POSIX startup enforces directory mode `0700` and file mode `0600` |
| `bootstrapAdminUsername` | `admin` | initial administrator username and display name for a fresh database |
| `bootstrapAdminPassword` | required while initializing | initial administrator credential; an initialized database retains its existing hash |
| `upstreamTimeoutMs` | `30000` | upstream request deadline in milliseconds |
| `maxJsonBodyBytes` | `2097152` | maximum JSON request size in bytes |
| `maxCsvBodyBytes` | `10485760` | maximum CSV upload size in bytes |
| `cleanupIntervalMs` | `3600000` | time between refresh-token cleanup runs |
| `adminStaticDir` | bundled `static/` | directory that serves the administration page |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-enterprise-server) is the exhaustive source for every accepted field.

-----

<a id="http-interface"></a>
## HTTP interface

A health request runs `SELECT 1` on the service connection and returns `200 {"ok":true}` on success.

Send nonempty `username` and `password` strings as JSON to `POST /auth/login`. A successful response includes `userId`, the user profile, and an HS256 access token. If `mustChangePassword` is `true`, the access token has scope `password-change`. When it is `false`, the access token has scope `full` and the response includes a refresh token. SQLite stores salted scrypt password hashes and SHA-256 refresh-token digests.

An unknown username or wrong password returns `401 invalid_credentials`. The fifth consecutive failure for an active account starts a 15-minute lock by default. During the lock, login returns `423 account_locked` with the remaining seconds. A correct password clears the count and expired lock for an active account. A disabled account with a verified password is rejected with `403 account_disabled` outside the lock period.

Send a JSON object with a string `refreshToken` to `POST /auth/refresh`. A successful response returns a new access token, a new refresh token, their expiry times in Unix milliseconds, and the current user profile with `userId` and `mustChangePassword: false`. The same SQLite transaction revokes the submitted token and stores the replacement digest. Concurrent requests using the same token can complete at most one rotation.

The refresh token expires when it reaches the idle lifetime in `settings.refresh_ttl_seconds` (30 days by default). An empty or unknown token returns `401 refresh_token_invalid`. An expired or revoked token for an active account returns the same code. A token that matches a disabled account returns `403 account_disabled`. A missing or non-string `refreshToken` returns `400 invalid_request`.

`POST /auth/logout` accepts a JSON object with a nonempty string `refreshToken`. In one SQLite transaction the service revokes the submitted token and any retained rotation successors for that device, including a successor created by a concurrent refresh. Logout returns `204` with an empty body, including on retries and for unknown or expired tokens. Other devices can still refresh. A missing, empty, or non-string `refreshToken` returns `400 invalid_request`.

`POST /auth/change-password` accepts a `full` or `password-change` token in the `Authorization: Bearer <accessToken>` header and nonempty `oldPassword` and `newPassword` strings in the JSON body. A successful change stores a newly salted hash, clears the lock and failed attempts, advances the account token version, and revokes its previous refresh tokens in one SQLite transaction. The response returns a new full token set with `mustChangePassword: false`.

An incorrect old password counts toward the same lock as login. During the lock, the route returns `423 account_locked` with the remaining seconds. Matching old and new passwords return `400 password_unchanged`. If another change advances the token version during verification, the transaction returns `409 conflict`.

`GET /v1/models` requires an active `X-DSH-Client-Key` and a current `full` bearer token for an active account. The catalog returns online models available to everyone, the account's department, or the individual account. It lists models by ID with their capabilities and available limits. An account with no visible models receives an empty list. Upstream routing and credentials stay server-side.

-----

<a id="database-startup-and-schema"></a>
## Database startup and schema

This package owns the enterprise SQLite tables and the shared JSON error format. `openEnterpriseDb` takes a database path and bootstrap administrator username. Supply a bootstrap credential for a version-zero database. The first transaction creates the v1 tables, an active administrator who must change the initial credential, and the default settings. The configured username also serves as the initial display name. The caller owns closing the returned database.

Disk databases use WAL and foreign keys. On POSIX, startup creates data directories and database files with modes `0700` and `0600`. Before creating or opening a database, it requires the immediate data directory and any existing database file to belong to the service's effective user ID and grant no access to group or other users. It rejects symbolic links at those entries.

For `unsafe-database-permissions`, point `dbPath` to a database file in a dedicated directory owned by the service account with mode `0700`. Make sure any existing database is a regular file owned by the service account with mode `0600`. If the current directory is shared, relocate the database to the dedicated location. Startup preserves existing ownership and modes.

Startup reads an existing file's schema version through a read-only connection before opening it for writing. It reports the stored and supported versions on mismatch and preserves the database contents.

`serializeEnterpriseError` selects the HTTP status and Chinese message from the public error code. Supply a server-defined field name for an invalid request or whole remaining seconds for a locked account. The response carries the metadata applicable to its error code.

-----

<a id="administration-page"></a>
## Administration page

Open `/` for the Chinese administration shell. `POST /admin/api/login` accepts administrator credentials and issues a short-lived access token. First login requires changing the bootstrap credential through `POST /admin/api/change-password`. That route also accepts a full administrator token for voluntary changes. Management authentication issues access tokens only, and protected routes require a current full token and an active administrator account.

The administration UI is a React and Ant Design application in `admin-ui/`. `pnpm run build:enterprise-admin` type-checks it and writes the offline bundle to `static/`, which is tracked and published; `pnpm run build` and `build:artifacts` run the same step. The server maps `static/` to both `/` and `/admin/`, and returns the application page for other `/admin/*` paths. Use `adminStaticDir` to serve another build. The listener loads the file list at startup, keeps API requests outside the page fallback, and uses weak ETags for cache revalidation.

-----

<a id="token-cleanup"></a>
## Token cleanup

Cleanup runs at startup and every `cleanupIntervalMs` (one hour by default). Revoked tokens are retained for seven days after revocation, and expired tokens for seven days after their idle lifetime in `settings.refresh_ttl_seconds`. A cleanup error goes to the service log. Unloading the service cancels the timer, unregisters the routes, waits for in-progress credential checks, and closes SQLite.

-----

<a id="model-experience"></a>
## Model Experience

None, as the service handles SQLite startup, HTTP health checks, and token retention outside model requests.

#### KV Cache effect

These operations send zero model tokens and leave cached request prefixes intact.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Administrator sessions have no refresh token, so the UI returns to the login page when the access token expires.

<a id="dev-note"></a>
### Dev Note

HTTP route handlers live in `src/http/`, per-domain services in `src/services/`, and the schema bootstrap in `src/db/schema.ts`; `openEnterpriseDb` and `EnterpriseDbError` are re-exported for the profile bundle.
