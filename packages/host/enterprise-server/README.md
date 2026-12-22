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
- [Public portal and download center](#public-portal-and-downloads)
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
| `portalStaticDir` | bundled `portal-static/` | directory that serves the public portal homepage |
| `downloads.enabled` | `true` | serve `/api/downloads` and `/downloads/*` |
| `downloads.dir` | `/var/lib/dsh-enterprise/downloads` | read-only directory containing client installers |
| `downloads.manifestFile` | `manifest.json` | optional override manifest filename inside `downloads.dir` |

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

`GET /auth/notifications` and `GET /v1/notifications` require the same active `X-DSH-Client-Key` and current `full` bearer token for an active account. Both return `200 {"notifications":[...]}` with only published notifications ordered by `publishedAt` descending and then `id` descending, limited to the 50 most recent entries. Each item carries `id`, `title`, `versionTag`, `content`, `publishedAt`, and `updatedAt`; drafts and retracted notifications are never returned.

`POST /v1/chat/completions` records one daily token usage increment per successful response into the `token_usage_daily` SQLite table keyed by Shanghai calendar day, company, department, user, and model. Non-streaming replies take `usage.prompt_tokens`, `usage.completion_tokens`, and `usage.total_tokens` directly; streaming requests inject `stream_options: { include_usage: true }` unless the upstream returned HTTP 400 for that option, in which case the proxy retries once without it and remembers the upstream. When an upstream omits valid usage, input and output tokens fall back to a Chinese/ASCII character heuristic and are marked as estimated. Usage accounting failures never interrupt or delay model responses.

-----

<a id="database-startup-and-schema"></a>
## Database startup and schema

This package owns the enterprise SQLite tables and the shared JSON error format. `openEnterpriseDb` takes a database path and bootstrap administrator username. Supply a bootstrap credential for a version-zero database. The first transaction creates the current v5 tables, an active administrator who must change the initial credential, and the default settings. The configured username also serves as the initial display name. Existing v1, v2, v3, and v4 databases migrate losslessly in one transaction to v5, adding the `system_notifications` table and the `token_usage_daily` table with its day/company, model/day, and company/day indexes without discarding stored rows. The caller owns closing the returned database.

Disk databases use WAL and foreign keys. On POSIX, startup creates data directories and database files with modes `0700` and `0600`. Before creating or opening a database, it requires the immediate data directory and any existing database file to belong to the service's effective user ID and grant no access to group or other users. It rejects symbolic links at those entries.

For `unsafe-database-permissions`, point `dbPath` to a database file in a dedicated directory owned by the service account with mode `0700`. Make sure any existing database is a regular file owned by the service account with mode `0600`. If the current directory is shared, relocate the database to the dedicated location. Startup preserves existing ownership and modes.

Startup reads an existing file's schema version through a read-only connection before opening it for writing. It reports the stored and supported versions on mismatch and preserves the database contents.

`serializeEnterpriseError` selects the HTTP status and Chinese message from the public error code. Supply a server-defined field name for an invalid request or whole remaining seconds for a locked account. The response carries the metadata applicable to its error code.

-----

<a id="administration-page"></a>
## Administration page

Open `/admin` for the Chinese administration shell. `POST /admin/api/login` accepts administrator credentials and issues a short-lived access token. First login requires changing the bootstrap credential through `POST /admin/api/change-password`. That route also accepts a full administrator token for voluntary changes. Management authentication issues access tokens only, and protected routes require a current full token and an active administrator account.

Protected notification management endpoints live under `/admin/api/notifications`. `GET` lists stored notifications with an optional `status` filter, `POST` creates a draft or immediately published notification, `PUT` or `PATCH /:id` edits the title, version tag, and content, `POST /:id/publish` publishes or republishes, `POST /:id/unpublish` retracts, and `DELETE /:id` removes the record. Every write records an administrator audit entry. The `/admin/notifications` page in the administration UI offers the same status filter, editor, publish, retract, and delete flow, rendering all notification text as React plain text with preserved line breaks.

Token usage management endpoints live under `/admin/api/token-usage` and `/admin/api/token-usage/export.csv`. `GET /admin/api/token-usage` accepts `range` (`today`, `7d`, `30d`, `all`, or `custom` with `startDate` and `endDate`), optional `modelId`, and optional `companyId`, returning summary, company/department drill-down rankings, model distribution, daily trend, and available models. The CSV export uses the same filters, starts with a UTF-8 BOM, escapes quotes, and prefixes formula-leading cells with a single quote. The `/admin/token-usage` page offers range and model filters, expandable company/department tables, metric cards, a daily trend chart, model rankings, and CSV download.

The administration UI is a React and Ant Design application in `admin-ui/`. `pnpm run build:enterprise-admin` type-checks it and writes the offline bundle to `static/`, which is tracked and published; `pnpm run build` and `build:artifacts` run the same step. The server maps `static/` to `/admin/` (and keeps root asset aliases for compatibility), and returns the application page for other `/admin/*` paths. Use `adminStaticDir` to serve another build. The listener loads the file list at startup, keeps API requests outside the page fallback, and uses weak ETags for cache revalidation.

-----

<a id="public-portal-and-downloads"></a>
## Public portal and download center

`GET /` and `HEAD /` serve the bundled portal homepage from `portal-static/` with cache revalidation and a strict same-origin CSP (`script-src 'self'`, `style-src 'self'`, `font-src 'self'`, and no inline scripts or styles). `/portal-assets/*` serves the preloaded script, stylesheet, logo, and ten static WOFF2 font files from memory; unknown paths and traversal attempts return 404 without falling back to HTML. The administration UI remains at `/admin` and `/admin/*`.

`GET /api/downloads` and `HEAD /api/downloads` return all six installer slots with `cache-control: no-store`. The server scans `downloads.dir` on each request, selects the newest file per slot by semantic version, revision, and modification time, normalizes legacy Windows `win7` filenames to the public `jizai-harness-windows-*` name, and computes SHA-256 digests serially in the background with an in-memory cache keyed by real path, size, and modification time. An optional `manifest.json` can pin a slot filename, verify an expected SHA-256 (mismatches unmount the package and log an error), or hide a slot with `hidden: true`.

`GET /downloads/<filename>` and `HEAD /downloads/<filename>` stream a whitelisted installer from the downloads directory with `createReadStream`, supporting full `200`, single-range `206`, `416`, and `If-Range` validation. Only currently available slot filenames (and their legacy physical Windows name) are accepted; traversal, manifest files, README files, and unrelated files return 404. Set `downloads.enabled: false` to disable both download routes, and set `DSH_ENTERPRISE_DOWNLOADS_DIR` to relocate the read-only installer directory.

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
