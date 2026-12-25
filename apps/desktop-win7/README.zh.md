# 机载Harness办公助手 — Windows 7 SP1 独立客户端

[English](README.md) | 中文

本目录为完全隔离的 Electron 22.3.27（Chromium 108 + Node 16.17）Windows 7 SP1 x64 独立客户端工程，已在 `enterprise/pnpm-workspace.yaml` 中通过 `!apps/desktop-win7` 排除，与主仓 `apps/desktop`（Electron 44）零依赖冲突。

## 核心能力

- **Win7 SP1 x64 原生运行**：精确锁定 `electron@22.3.27` 与 `electron-builder@24.13.3`，脱离 360 浏览器独立运行。
- **内嵌企业私有 CA 严格校验**：通过 `session.defaultSession.setCertificateVerifyProc` 与 Node 16 `crypto.X509Certificate` 对目标企业域名（默认 `harness.jz`）执行签名链、域名/IP 与有效期校验（通过返回 `0`，失败返回 `-2`），非目标域名一律返回 `-3` 交回系统默认校验。
- **托管工作区会话管理**：内置中文登录页（`GET /auth/companies`、`POST /auth/login`、`POST /app/session`），自动写入 `dsh_hosted_session` Cookie 并跳转 `https://harness.jz/app/`；监听 `401` 并执行 Single-flight 自动续签。
- **双形态发布**：同时产出 NSIS `.exe` 安装程序与免安装绿色便携版 `.zip`（便携版根目录自带 `portable.flag`，自动将 `userData` 留在程序同目录）。

## 本地开发与构建

```bash
cd apps/desktop-win7
npm install
npm test
npm run dist:win7
```

## 注入企业 CA 与 Client Key（不提交到 Git）

`scripts/prepare-assets.js` 优先通过环境变量注入部署包中的 `ca.pem` 与 `client-embed-metadata.json`（未设置时回退探测仓库相对目录 `../../deploy/enterprise-server`）：

- `DSH_WIN7_DEPLOY_DIR`（部署包根目录，自动探测 `<dir>/certs/ca.pem` 或 `<dir>/ca.pem` 及 `client-embed-metadata.json`）
- `DSH_WIN7_CA_PEM_PATH`
- `DSH_WIN7_CLIENT_KEY`
- `DSH_WIN7_SERVER_URL`

运行时亦可在可执行文件同目录放置 `win7-client.config.json`（参考 `resources/config.example.json`）覆盖服务器地址或证书路径。
