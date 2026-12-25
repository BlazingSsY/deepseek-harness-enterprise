# AVIC Airborne Harness Office Assistant — Windows 7 SP1 Standalone Client

English | [中文](README.zh.md)

This directory is a fully isolated Electron 22.3.27 (Chromium 108 + Node 16.17) Windows 7 SP1 x64 standalone client project. It is excluded from `enterprise/pnpm-workspace.yaml` via `!apps/desktop-win7` so it has zero dependency conflict with the main `apps/desktop` (Electron 44) workspace.

## Core capabilities

- **Native Windows 7 SP1 x64 execution**: Pins `electron@22.3.27` and `electron-builder@24.13.3` so the client runs standalone without relying on 360 Browser.
- **Strict embedded enterprise private CA verification**: Uses `session.defaultSession.setCertificateVerifyProc` and Node 16 `crypto.X509Certificate` to verify the certificate chain, hostname/IP, and validity window for the target enterprise host (default `harness.jz`), returning `0` on success, `-2` on failure, and `-3` for all non-target hosts to delegate back to system verification.
- **Hosted workspace session management**: Includes a built-in Chinese login page (`GET /auth/companies`, `POST /auth/login`, `POST /app/session`), writes the `dsh_hosted_session` cookie automatically, redirects to `https://harness.jz/app/`, and monitors `401` responses with single-flight automatic renewal.
- **Dual distribution formats**: Builds both an NSIS `.exe` installer and a portable `.zip` archive (the portable root includes `portable.flag` to keep `userData` alongside the executable).

## Local development and build

```bash
cd apps/desktop-win7
npm install
npm test
npm run dist:win7
```

## Injecting enterprise CA and client key (not committed to Git)

`scripts/prepare-assets.js` prefers environment variables to inject `ca.pem` and `client-embed-metadata.json` from the deployment bundle (falling back to the relative repository directory `../../deploy/enterprise-server` when unset):

- `DSH_WIN7_DEPLOY_DIR` (deployment bundle root directory; automatically probes `<dir>/certs/ca.pem` or `<dir>/ca.pem` and `client-embed-metadata.json`)
- `DSH_WIN7_CA_PEM_PATH`
- `DSH_WIN7_CLIENT_KEY`
- `DSH_WIN7_SERVER_URL`

At runtime, you can also place a `win7-client.config.json` file next to the executable (see `resources/config.example.json`) to override the server URL or certificate path.
