# 企业内网客户端自动更新、服务端多版本管理、故障回滚与签名热补丁架构及分步实施计划

| 项目 | 内容 |
| --- | --- |
| 文档性质 | 工程级架构设计与分步实施计划书（本轮只产出规划文档，不修改任何源码、测试或配置） |
| 文档版本 | v1.0 |
| 编写日期 | 2026-11-16 |
| 目标仓库 | `D:\Git Project\Deepseek Harness Kylin\enterprise` |
| 适用范围 | `apps/desktop`（麒麟 Linux DEB / AppImage）、`apps/desktop-win7`（Windows 7 SP1 x64 ~ Windows 10/11 NSIS / 绿色便携 zip）、`packages/host/enterprise-server`、`deploy/enterprise-server` |
| 关联基线文档 | `docs/kylin/PRD-dsh-kylin-enterprise.md`、`docs/kylin/PRD-dsh-kylin-enterprise-phase2.md`、`docs/kylin/PRD-dsh-kylin-enterprise-phase3-org-models.md` |
| 文档豁免说明 | `scripts/translation-pairing.manifest.json` 已把 `docs/kylin/` 列入 `excluded`，本目录文件不需要 `.zh.md` 或 `.i18n.yaml` 配对记录，且不得创建配对文件；`scripts/verify-md-wrap.ts` 仍覆盖 `docs/**/*.md`，所以本文所有散文段落均为单行不硬折行 |

## 执行摘要

本计划在完全不改写现有公网更新链路（`electron-updater` + COS Generic Provider）的前提下，为企业内网新增一条可审计、可回滚、可灰度、可离线部署的更新与应急止血体系。核心结论有四点：第一，服务端以宿主机持久化卷承载不可变制品，镜像只保留代码与静态资源，版本激活指针、故障版本名单和灰度单位全部落在 SQLite `release_channels` 中，切换版本与紧急回滚是同一数据库事务内的 O(1) 指针更新，动态生成的 `latest*.yml` 与门户下载链接秒级同步。第二，客户端按平台能力分流：`apps/desktop` 保留 `DesktopUpdateCoordinator` 状态机并扩展企业策略适配层与 Linux 原子安装器，`apps/desktop-win7` 复用现有 `ca.pem` 与 `cert-verifier.js` 信任底座新增轻量更新代理，统一消费 `GET /updates/policy` 并兼容 electron-updater Generic Provider 的 `latest*.yml` 元数据。第三，致命 Bug 止血采用双保险：机制一是服务端一键撤回并回滚激活指针，配合 `allowDowngrade`、`forceRollbackFrom` 和不可跳过的阻塞式回退界面，在客户端进入工作区前阻断故障版本继续写入数据；机制二是离线 Ed25519 私钥签名的轻量热补丁，客户端内置公钥强验签，配合启动哨兵与第 3 次启动自动隔离回退到安装包原始基线。第四，全部能力拆为 M1–M4 四个可独立验收的里程碑，M1 只做服务端制品库与协议，M2 完成三端更新与回滚，M3 完成签名热补丁与看门狗，M4 在内网灰度与混沌演练中完成闭环。

---

## 第 1 章 现状代码资产盘点与端到端差距分析

### 1.1 调研范围与事实来源

本章结论基于对目标仓库以下现有文件的只读核查，未执行任何源码修改：`apps/desktop/src/main.ts`、`apps/desktop/src/update-coordinator.ts`、`apps/desktop/src/update-http-executor.ts`、`apps/desktop/src/update-schedule.ts`、`apps/desktop/src/update-channel.ts`、`apps/desktop/src/update-journal.ts`、`apps/desktop/src/update-error.ts`、`apps/desktop/src/update-presentation.ts`、`apps/desktop/src/update-window.ts`、`apps/desktop/src/update-attention.ts`、`apps/desktop/src/update-dialog.ts`、`apps/desktop/src/update-overlay.ts`、`apps/desktop/src/mandatory-update-policy.ts`、`apps/desktop/src/mandatory-update-window.ts`、`apps/desktop/src/policy-test-auth.ts`、`apps/desktop/src/ipc.ts`、`apps/desktop/src/host-process.ts`、`apps/desktop/src/linux-distribution.ts`、`apps/desktop/src/appimage-shortcut.ts`、`apps/desktop/src/linux-portable-storage.ts`、`apps/desktop/scripts/electron-builder-config.mjs`、`apps/desktop/linux-electron-builder.config.mjs`、`apps/desktop/scripts/enterprise-embed.mjs`、`apps/desktop/scripts/desktop-auto-update-environment.mjs`、`apps/desktop/scripts/desktop-policy-environment.mjs`、`apps/desktop/scripts/installer.nsh`、`apps/desktop-win7/src/main.js`、`apps/desktop-win7/src/cert-verifier.js`、`apps/desktop-win7/src/config-loader.js`、`apps/desktop-win7/src/api-client.js`、`apps/desktop-win7/scripts/build-win7.js`、`apps/desktop-win7/scripts/prepare-assets.js`、`packages/host/enterprise-server/src/index.ts`、`packages/host/enterprise-server/src/db/schema.ts`、`packages/host/enterprise-server/src/http/*.ts`、`packages/host/enterprise-server/admin-ui/src/App.tsx`、`packages/host/enterprise-server/admin-ui/src/api.ts`、`deploy/enterprise-server/docker-compose.yml`、`deploy/enterprise-server/nginx-harness.jz.conf`、`deploy/enterprise-server/Dockerfile`、`deploy/enterprise-server/docker-entrypoint.mjs`、`deploy/enterprise-server/build-offline-bundle.mjs`、`deploy/enterprise-server/load-and-deploy.sh`。

### 1.2 `apps/desktop` 现有自动更新与强更底座

| 资产 | 真实文件与符号 | 已实现能力 | 对内网自动更新的限制 |
| --- | --- | --- | --- |
| 更新协调器 | `apps/desktop/src/update-coordinator.ts` 的 `DesktopUpdateCoordinator` | 拥有 `idle / available / downloading / verifying / ready / installing / error` 状态机；强制 `autoDownload=false`、`autoInstallOnAppQuit=false`；`check()`、`download(version)`、`install(version)` 严格区分检查、下载与安装授权；绑定 `DownloadProgress`、`UpdateDownloaded`、`Error` 事件 | `doCheck()` 只接受 `gt(version, currentVersion())` 的升级，低于当前版本一律置为 `idle`；构造器末尾强制 `allowDowngrade=false`，无法承接服务端强制降级；没有企业策略输入 |
| HTTP 执行器 | `apps/desktop/src/update-http-executor.ts` 的 `DesktopUpdateHttpExecutor` | 继承 `ElectronHttpExecutor`，用 `DSH_DESKTOP_UPDATE_HTTP_IDLE_TIMEOUT_MS` 约束头与数据块空闲超时，保留代理登录事件转发 | 走 Electron `net` 请求栈；当前桌面壳未调用 `setCertificateVerifyProc`，内网自签 CA 无法被上传器信任 |
| 轮询调度 | `apps/desktop/src/update-schedule.ts` 的 `DesktopUpdateSchedule` | 默认 600s 间隔、指数退避到 3600s、20% 抖动；前台聚焦、系统恢复、菜单手动检查共享同一完成期限；失败退避与手动可见失败已测试 | 轮询结果只服务公网频道，没有版本策略检查与故障版本熔断锁 |
| 更新通道 | `apps/desktop/src/update-channel.ts` 的 `desktopUpdateChannel()` | 从打包后的应用 `package.json` 读取 `dshDesktopUpdateChannel`，仅接受 `nightly` 或 `latest` | 无 `enterprise` 通道，也无从内网配置推导更新源的路径 |
| 公网源配置 | `apps/desktop/scripts/desktop-auto-update-environment.mjs` 的 `resolveDesktopAutoUpdateConfig()` | 只支持 `mac-arm64`、`mac-x64`、`win-x64`，公网固定 `https://download.deepseek.com`，产出 Generic Provider 的 `publish` 配置 | `UPDATE_TARGETS` 不含任何 Linux 目标；`linux-electron-builder.config.mjs` 显式设置 `publish: null`，所以 Linux 包没有 `app-update.yml`，`enabled()` 恒为假 |
| 打包与发布 | `apps/desktop/scripts/electron-builder-config.mjs` | `publish` 为 `[{ provider: 'generic', url: update.publicUrl, channel: update.channel }]`；`extraMetadata` 写入 `dshDesktopUpdateChannel` 与 `dshMandatoryUpdatePolicy`；主进程 Windows 安装器采用 per-user、`allowElevation=false` | 内网需要独立配置更新源 Base URL；Linux 包需要显式生成企业更新配置或启用策略端点；当前 `publish` 配置无法指向 `https://harness.jz/updates` |
| 内嵌企业配置与 CA | `apps/desktop/scripts/enterprise-embed.mjs` 的 `writeEnterpriseEmbedResources()`、`apps/desktop/src/host-process.ts` 第 241–244 行 | Linux 打包时写入 `resources/runtime/enterprise/{enterprise.json,policy.yml,ca.pem}`；Host 子进程启动时自动设置 `NODE_EXTRA_CA_CERTS` 指向同目录 `ca.pem` | `ca.pem` 只注入 Host 子进程，未注入 Electron 主进程及其更新器的 TLS 校验；打包后的 `apps/desktop` Windows 目标也没有统一嵌入 `ca.pem` 的路径 |
| 强更策略 | `apps/desktop/src/mandatory-update-policy.ts` 的 `DesktopMandatoryUpdatePolicy`、`mandatory-update-window.ts` 的 `DesktopMandatoryUpdateWindow` | 向 `/api/v0/check_client_update` 发送平台头、客户端版本头、通道头；解析 `code=40005` 阻塞决策；阻塞态保留已有决策即使网络失败；已有嵌入式覆盖层、任务栏闪烁、系统通知与安装确认能力 | 该协议当前由公网/飞书测试服务端提供，`enterprise-server` 尚未实现 `/api/v0/check_client_update`；`DesktopPolicyIdentity.platform` 只允许 `win32` 与 `darwin`，`main.ts` 对 Linux 会直接抛出 `unsupported platform`；策略模型没有 `forceRollbackFrom`、`allowDowngrade` 或故障锁语义 |
| 主进程触发链路 | `apps/desktop/src/main.ts` 第 1120–1160 行菜单 `messages.checkUpdatesMenu` → `openUpdatePrompt(true)`；`automaticCheck()` 绑定 `window.focus` 与 `powerMonitor.resume`；`openUpdatePrompt` 调用 `updateSchedule.check(true)`；`downloadUpdate()` 调用 `updates.download(version)` 与 `updates.install(version)` | 应用菜单已有“检查更新…”项，支持手动检查、检查中对话框、可用版本确认、下载/安装进度与错误分类展示 | 更新检查不触发后台静默下载；没有“撤回/回滚”状态；安装前只做任务停止与窗口准备，没有故障版本的数据写入阻断 |
| 安装与平台准备 | `apps/desktop/src/update-window.ts`、`update-dialog.ts`、`update-overlay.ts`、`update-attention.ts`、`update-presentation.ts`、`update-journal.ts`、`update-error.ts`、`ipc.ts` | 安装前全屏退出等待、`beforeRestart()` 任务锁定与 Host 优雅停机、`quitAndInstall(true,true)`、JSONL 更新日志、错误分类呈现、孤立覆盖层 IPC 校验 | `quitAndInstall` 依赖 electron-updater 各平台安装器；Linux AppImage 原子替换与 DEB 提权安装未实现；Windows `--updated` 只在 `main.ts` 第 526–527 行记录为启动后置顶，尚未与安装器联动验证 |
| Linux 包形态识别 | `apps/desktop/src/linux-distribution.ts` 的 `resolveLinuxDesktopDistribution()`、`appimage-shortcut.ts` | 通过 `process.env.APPIMAGE` 或解包目录 `AppRun`/desktop 标记识别 `appimage` 或 `deb`；已有 AppImage 图标与 `.desktop` 菜单注册、SHA-256 图标文件命名、所有权标记 | 没有更新时的 `$APPIMAGE` 原子替换、`.bak` 备份、可写性检查与重启拉起；DEB `/opt` 权限边界没有提权安装路径 |
| 便携存储与权限 | `apps/desktop/src/linux-portable-storage.ts`、`portable-storage-notice.ts` | 在不可写默认路径时选择账号所有的持久化目录并写所有权标记，启动前确认 | 更新缓存与临时文件需要遵循同一目录所有权和可写性约束，不能假设 `$HOME` 可写 |

### 1.3 `apps/desktop-win7` 现有底座

| 资产 | 真实文件与符号 | 已实现能力 | 差距 |
| --- | --- | --- | --- |
| 应用主进程 | `apps/desktop-win7/src/main.js` | Electron `22.3.27`；单实例锁 `requestSingleInstanceLock()`；`portable.flag` 检测后把 `userData` 切到可执行文件旁 `./userData`；窗口加载本地登录页，登录成功后改为加载服务端 `/app/`；托盘与退出流程完整 | 没有任何更新检查、下载、安装、回滚逻辑；没有“检查更新…”菜单或托盘入口；没有安装前停止服务/重启的 IPC |
| 证书校验 | `apps/desktop-win7/src/cert-verifier.js` 的 `createElectronCertVerifyProc()`、`verifyCertificateForHost()` | 严格按内网 `targetHostnames` 校验叶子证书有效期、主机名/IP、CA 链（含中间证书与 CA:TRUE 检查）；目标主机校验失败返回 `-2`，非目标主机返回 `-3` 交回系统默认；`main.js` 在 `session.defaultSession` 安装该处理器 | 该处理器只覆盖 Chromium session；若新增 Node `https` 下载器，需要显式传入嵌入的 `caPem` 与 `rejectUnauthorized: true`，不能依赖 session 处理器 |
| 配置与 CA 定位 | `apps/desktop-win7/src/config-loader.js` 的 `loadRuntimeConfig()` | 按优先级收集 `DSH_WIN7_CA_PEM_PATH`、可执行目录旁 `win7-client.config.json` 的 `caCertPath`、同目录 `ca.pem`、内嵌资源 `ca.pem`；同时合并 `serverUrl` 与 `clientKey`；只允许 HTTPS | 尚无更新源地址或更新通道配置；需要复用同一 `serverUrl` 作为 `/updates` 来源，不新增独立主机 |
| HTTP JSON 客户端 | `apps/desktop-win7/src/api-client.js` 的 `requestJson()` | 兼容 Node 16.17（Electron 22），使用 `https.request` 显式设置 `rejectUnauthorized: true` 与 `ca: caPem`，支持超时、Cookie 解析 | 无流式下载、Range 断点续传、SHA-512/SHA-256 双摘要校验与进度事件；需要新增独立更新下载器而非复用 JSON 缓冲函数 |
| 构建产物 | `apps/desktop-win7/scripts/build-win7.js`、`electron-builder.yml` | 同一版本构建 NSIS 安装版 `jizai-harness-win7-<version>-setup-x64.exe` 与绿色便携版 `jizai-harness-win7-<version>-portable-x64.zip`；zip 由 `win-unpacked` 注入 `portable.flag` 后 `--prepackaged` 生成；NSIS 为 per-user、`allowElevation:false`、可选安装目录 | 未生成或发布更新元数据 `latest.yml`；未提供静默升级参数约定、升级后 `--updated` 参数处理、绿色版目录替换器；`signAndEditExecutable: false`，无 Authenticode 签名 |
| 安全边界 | `apps/desktop-win7/src/security-guards.js` | 限制顶层导航只允许本地登录页与 `serverOrigin` 下 `/app*`，开放外链走系统浏览器 | 更新下载与安装 helper 必须继续遵守白名单来源、路径与子进程参数校验，禁止 shell 拼接 |

### 1.4 `enterprise-server` 与离线部署底座

| 资产 | 真实文件与符号 | 已实现能力 | 差距 |
| --- | --- | --- | --- |
| 服务装配 | `packages/host/enterprise-server/src/index.ts` 的 `EnterpriseServer[Service.init]()` | Cordis 服务注册 `/healthz`、`/auth/*`、网关路由、`/admin/api/*` 管理路由、`/app` 托管工作区与静态后台；`Config` 使用 `@deepseek-ai/schemastery` 校验 | 没有 `/updates/*`、`/downloads/*`、`/api/v0/check_client_update`、`/admin/api/releases*`、`/admin/api/hotfixes*`、热补丁遥测路由；无制品目录配置项 |
| SQLite 模式 | `packages/host/enterprise-server/src/db/schema.ts` | `ENTERPRISE_SERVER_SCHEMA_VERSION = 4`；使用 `node:sqlite` `DatabaseSync`、STRICT 表、WAL、`PRAGMA user_version` 与事务内迁移；已有 v1→v2→v3→v4 迁移函数和迁移回归测试基础 | 没有 `client_releases`、`client_release_artifacts`、`release_channels`、热补丁表与遥测表；升级到 schema v5 需要与并行 Worker 的事务迁移编号协调 |
| 管理鉴权与审计 | `packages/host/enterprise-server/src/http/admin-guard.ts`、`admin-routes.ts`、`services/audit-log-service.ts` | `Authorization: Bearer` 管理员访问令牌校验；`guardedAdminRoute` 统一返回企业错误信封；`AdminAuditRecorder` 将关键管理操作写入 `admin_audit_logs` | 新增强式、发布、上传、撤回操作需要接入同一管理员守卫与审计标签，并补充错误码 |
| 客户端鉴权 | `packages/host/enterprise-server/src/http/gateway-guard.ts` | 先按 `X-DSH-Client-Key` 的 SHA-256 查 `client_keys`，再校验 Bearer JWT 与 `token_version`；客户端密钥与账号状态均已建模 | 更新检查主要发生在登录前（尤其 Windows 登录页与桌面壳启动阶段），需要新增“只校验 `X-DSH-Client-Key`、可选校验 Bearer”的更新鉴权守卫，不能直接复用网关的强制 Bearer 校验 |
| 管理后台 | `packages/host/enterprise-server/admin-ui/src/App.tsx`、`api.ts`、`components.tsx`、`pages/*` | React + Ant Design v5 离线后台；`NAV` 分为运维、资源、系统三组；已有通知推送、组织用户、模型目录、API Key、运行参数、审计日志页面；`api()` 统一附加 Bearer 并处理 401/403 | 缺少“版本中心”导航与页面；`api.ts` 只有 JSON 与 xlsx/csv 上传能力，没有分片/大文件流式上传与进度、暂停、续传 API |
| 静态托管 | `packages/host/enterprise-server/src/http/admin-static.ts` | 预加载打包后的 admin SPA 资源，提供 `/` 与 `/admin/*` 回退，CSP 严格，`cache-control: no-cache` | 当前 `/` 直接落到 admin SPA 首页，没有独立的公开下载门户；需要新增 `/downloads/` 门户路由与稳定活动版链接，且不能被 admin fallback 抢占 |
| 部署卷与镜像 | `deploy/enterprise-server/docker-compose.yml`、`Dockerfile`、`docker-entrypoint.mjs` | 镜像完全离线自包含；仅挂载 `./data:/var/lib/dsh-enterprise` 与 `/certs/*`；`entrypoint` 准备 0700 数据目录、解析容器 IPv4、注入 `DSH_HOSTED_WEB_*` 与 `NODE_EXTRA_CA_CERTS=/certs/ca.pem` | 尚无 `./releases` 与 `./downloads` 持久化卷；需要在不膨胀镜像前提下增加挂载，并保证现有 `./data` 权限校验不被破坏 |
| Nginx 反代 | `deploy/enterprise-server/nginx-harness.jz.conf` | 443 终止内网 CA TLS，再以 `ca.pem` 双向校验代理到 `https://enterprise-server:18088`；`/app/` 启用 WebSocket、关闭缓冲、`client_max_body_size 100m`、600s 超时 | `location /` 没有 `client_max_body_size`，继承 Nginx 默认 1m，导致大包上传会 413；没有针对 `/admin/api/uploads/` 的流式无缓冲配置；没有明确 `/updates/` 与 `/downloads/` 的大文件 Range 透传、禁用缓存和长超时配置 |
| 离线打包部署 | `deploy/enterprise-server/build-offline-bundle.mjs`、`load-and-deploy.sh` | 构建上下文、导出 `dsh-enterprise-server:0.1.1-offline` 与 `nginx:stable-alpine`、生成 `IMAGES_MANIFEST.json` 与 `SHA256SUMS.txt`；部署前校验和并 `docker compose up -d`；健康检查等待 | 离线 bundle 不包含 `releases/` 客户端制品与历史版本；需要增加可选的制品目录同步/校验流程，且不能把 200MB 级客户端包打进 Docker 镜像层 |
| 门户下载页 | 当前代码不存在独立下载门户文件 | `/` 由 `createAdminStatic` 返回管理后台 `index.html` | 需要新增公开门户页，动态读取 `release_channels.active_version` 生成六类客户端包下载链接，并在紧急回滚后秒级切回稳定版 |

### 1.5 端到端差距对照表

| 需求条目 | 现状证据 | 缺失环节 | 计划落点 |
| --- | --- | --- | --- |
| 服务端多版本制品库 | `enterprise-server` 无发布表与制品目录，compose 无 releases 卷 | 版本/制品/通道数据模型、宿主机持久化卷、六类包槽位校验、审计 | 第 2 章；`schema.ts` v5、`services/release-service.ts`、`http/release-routes.ts`、`deploy/enterprise-server/docker-compose.yml`、`nginx-harness.jz.conf` |
| `/admin` 版本中心与流式分片上传 | 后台 `NAV` 无版本中心；`api.ts` 只有 JSON 小请求；Nginx 默认 1m 限制 | 草稿/灰度/激活/撤回状态机、分片上传与双摘要校验、原子入库、前端上传组件 | 第 2.4 节；`admin-ui/src/pages/Releases.tsx`、`admin-ui/src/api.ts`、`admin-routes.ts`、上传临时目录 |
| Generic Provider 协议与策略端点 | 目前只有公网 COS `update.publicUrl`；服务端无 `latest*.yml` 与 `/updates/policy` | 动态生成 `latest.yml`、`latest-linux.yml`、`latest-linux-arm64.yml`；统一策略 JSON；Range 下载与 ETag | 第 3.1 节；`http/update-routes.ts`、`services/update-feed-service.ts` |
| 内网自签 CA 注入 | `apps/desktop` 只把 `ca.pem` 给 Host 子进程；win7 只给 Chromium session 和 `api-client` | 桌面主进程 `setCertificateVerifyProc` 严格校验；win7 更新下载器显式 `ca`；两端共享测试向量 | 第 3.2 节；`apps/desktop/src/enterprise-ca.ts`、`apps/desktop-win7/src/update-client.js` |
| Linux 自动更新落地 | Linux `publish: null`，`enabled()` 恒 false；无 AppImage 替换与 DEB 提权 | AppImage 同分区 `.tmp` 原子替换与 `.bak`；DEB `pkexec dpkg -i` 与兜底引导；后台静默下载与校验 | 第 3.3 节；`apps/desktop/src/appimage-updater.ts`、`apps/desktop/src/deb-updater.ts`、`apps/desktop/src/update-coordinator.ts` 扩展 |
| Windows 双形态自动更新 | `apps/desktop-win7` 无更新模块；`build-win7.js` 只产出 NSIS 与 zip | 策略检查、静默下载、NSIS 静默升级、绿色版目录替换 helper、进程退出协调与失败回滚 | 第 3.4 节；`apps/desktop-win7/src/update-*.js`、`scripts/update-helper.ps1` |
| 一键紧急回滚与强退保护 | `allowDowngrade=false`；`doCheck` 只接受 `gt`；无 `forceRollbackFrom`；无故障锁 | 原子撤回 API、策略下发强降级、阻塞式不可跳过 UI、进入工作区前阻断写数据、门户秒级切换 | 第 4.1 节；`release-service.ts`、`update-coordinator.ts`、`mandatory-update-policy.ts`、`mandatory-update-window.ts`、`main.ts` |
| 签名热补丁与看门狗 | 仓库无 Ed25519 签名热补丁、无 overlay 加载器、无启动哨兵 | 离线签名工具、公钥内置与验签、受限 overlay、`boot_attempt_count` 哨兵、第 3 次启动隔离回退、遥测 | 第 4.2 节；`scripts/hotfix/*`、客户端 `hotfix-*.ts`、服务端热补丁表与路由 |
| 排期与验收 | 无统一里程碑、风险矩阵与混沌用例 | M1–M4 可交付切片、风险缓解、全链路验收矩阵 | 第 5 章 |

---

## 第 2 章 内网服务端多版本制品库管理设计（Artifact Repository & `/admin` 版本中心）

### 2.1 设计原则

制品与镜像解耦：所有客户端安装包、绿色版压缩包、热补丁包与签名文件只写入宿主机持久化卷，Docker 镜像不复制历史版本，避免镜像体积随版本线性膨胀，也便于离线 bundle 单独增量搬运。数据库是唯一事实源：版本元数据、激活指针、故障名单、灰度单位与摘要值存 SQLite，`latest*.yml`、策略 JSON 与门户链接都在请求时由数据库和不可变制品计算或渲染，不在磁盘保留会被遗忘的静态“最新版文件”。所有发布动作走状态机与审计：`draft → canary → active → recalled` 只能通过受管理员令牌保护且写入 `admin_audit_logs` 的接口推进，禁止直接编辑 `latest*.yml`。所有文件写入必须原子：先写同目录临时文件或临时目录，流式摘要校验通过后 `fsync` 再 `rename` 到最终路径，数据库事务失败则清理孤儿临时文件。所有路径必须闭环校验：上传文件名、下载路径、软链目标与热补丁解压条目均做规范化与根目录包含性校验，杜绝路径穿越和符号链接越界。

### 2.2 宿主机持久化卷与制品目录规划

现有 `deploy/enterprise-server/docker-compose.yml` 只挂载 `./data:/var/lib/dsh-enterprise` 与三个 TLS 文件。计划新增两个宿主机绑定卷，并保持容器内服务以 root（镜像默认 `node:24-slim` 运行用户）持有读写权限：

```yaml
# deploy/enterprise-server/docker-compose.yml（规划增量）
services:
  enterprise-server:
    environment:
      DSH_ENTERPRISE_RELEASES_DIR: /var/lib/dsh-enterprise/releases
      DSH_ENTERPRISE_DOWNLOADS_DIR: /var/lib/dsh-enterprise/downloads
      DSH_ENTERPRISE_PUBLIC_ORIGIN: https://harness.jz
      DSH_HOTFIX_TRUSTED_KEYS_FILE: /var/lib/dsh-enterprise/hotfix-keys.json
    volumes:
      - ./data:/var/lib/dsh-enterprise
      - ./releases:/var/lib/dsh-enterprise/releases
      - ./downloads:/var/lib/dsh-enterprise/downloads
      - ./hotfix-keys.json:/var/lib/dsh-enterprise/hotfix-keys.json:ro
```

`docker-entrypoint.mjs` 的 `prepareStateDir('/var/lib/dsh-enterprise')` 只检查顶层 `data` 目录本身不是符号链接且权限为 0700，不会解析其内部子目录；新增卷挂载点是其子目录，需在 entrypoint 中补充创建与权限设置：`releases` 与 `downloads` 允许 0750，内部临时目录 `.tmp` 仅 0700；如果只读挂载或权限不足应启动失败并输出明确诊断，不能静默退化到容器可写层。`load-and-deploy.sh` 需在 `mkdir data` 同时创建 `releases`、`downloads` 并提示运维把历史包 `rsync` 到 `releases/` 后核对清单；`build-offline-bundle.mjs` 默认不打包制品，新增可选参数 `--seed-releases <dir>` 把指定目录复制到 bundle 的 `releases/` 并纳入 `SHA256SUMS.txt`，避免 200MB 级安装包进入镜像构建上下文。

制品目录采用“版本 + 平台 + 架构 + 包类型 + 原始文件名”的不可变布局，同一版本内已入库文件禁止覆盖，替换必须先新建草稿版本或删除草稿重传：

```text
/var/lib/dsh-enterprise/releases/
  .tmp/
    uploads/<uploadId>/part             # 分片聚合临时文件，24h 过期清理
    extract/<uploadId>/                 # 上传完成的原子移动暂存（同卷 rename）
  <version>/                            # 语义化应用版本，如 0.1.2
    windows/x64/nsis/jizai-harness-win7-0.1.2-setup-x64.exe
    windows/x64/portable/jizai-harness-win7-0.1.2-portable-x64.zip
    linux/x64/deb/jz-harness_0.1.2_amd64.deb
    linux/x64/appimage/jz-harness-0.1.2-x64.AppImage
    linux/arm64/deb/jz-harness_0.1.2_arm64.deb
    linux/arm64/appimage/jz-harness-0.1.2-arm64.AppImage
  hotfixes/<targetAppVersion>/<patchId>/
    manifest.json
    manifest.sig
    hotfix-<targetAppVersion>-<patchId>.tar.gz
  quarantine/                           # 仅服务端异常上传隔离，不参与分发
    <uploadId>/
```

`/var/lib/dsh-enterprise/downloads/` 维护面向门户的稳定命名软链树，由 `ReleaseService.switchActiveDownloadLinks(version)` 在版本激活或回滚事务提交后重建：先在 `downloads/.next` 中创建全部指向 `../releases/<version>/...` 的相对符号链接，再原子 `rename('downloads/active', 'downloads/.old')`、`rename('downloads/.next', 'downloads/active')`、删除 `.old`。下载 URL 统一使用 `/downloads/active/<platform>/<arch>/<packageType>/<filename>`，门户首页与策略 JSON 同时附带该稳定链接和带版本号的 `/updates/files/<version>/...` 链接；即使软链切换失败，`/updates/policy` 与门户 HTML 仍以数据库指针即时渲染正确版本，软链仅作为兼容旧门户的稳定别名。服务端下载路由解析软链后必须 `realpath` 并确认最终路径仍位于 `releases` 根目录内。

### 2.3 SQLite 数据模型（Schema v4 → v5）

在 `packages/host/enterprise-server/src/db/schema.ts` 中把 `ENTERPRISE_SERVER_SCHEMA_VERSION` 提升为 `5`，新增 `migrateV4ToV5(db)` 并在 `initializeSchema()` 的 v4 分支调用；同步补齐 `SCHEMA_V5_SQL` 全量建库路径与 v1/v2/v3/v4 到 v5 的连续迁移。迁移必须在一个 `BEGIN IMMEDIATE` 事务内完成，先创建表与索引，再插入默认通道行；测试需要构造真实 v4 SQLite 文件验证迁移幂等、失败回滚与 `PRAGMA user_version`。若并行 Worker 已占用 v5，则本计划顺延到协调后的下一个版本号，禁止两个迁移共用同一版本号。以下为 v5 新增核心表定义（均使用 STRICT 与显式 CHECK）：

```sql
CREATE TABLE release_channels (
  channel TEXT PRIMARY KEY CHECK (channel IN ('latest', 'nightly')),
  active_version TEXT,
  min_mandatory_version TEXT,
  allow_downgrade INTEGER NOT NULL DEFAULT 0 CHECK (allow_downgrade IN (0, 1)),
  recalled_versions_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(recalled_versions_json) AND json_type(recalled_versions_json) = 'array'),
  force_rollback_from_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(force_rollback_from_json) AND json_type(force_rollback_from_json) = 'array'),
  canary_version TEXT,
  canary_company_ids_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(canary_company_ids_json) AND json_type(canary_company_ids_json) = 'array'),
  canary_expires_at INTEGER,
  policy_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(policy_json) AND json_type(policy_json) = 'object'),
  updated_at INTEGER NOT NULL,
  updated_by TEXT
) STRICT;

INSERT INTO release_channels (channel, updated_at) VALUES ('latest', CAST(strftime('%s','now') AS INTEGER) * 1000);
INSERT INTO release_channels (channel, updated_at) VALUES ('nightly', CAST(strftime('%s','now') AS INTEGER) * 1000);

CREATE TABLE client_releases (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL REFERENCES release_channels(channel),
  version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'canary', 'active', 'recalled', 'archived')),
  title TEXT,
  release_notes TEXT,
  mandatory INTEGER NOT NULL DEFAULT 0 CHECK (mandatory IN (0, 1)),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  published_at INTEGER,
  recalled_at INTEGER,
  recall_reason TEXT,
  rollback_target_version TEXT,
  UNIQUE (channel, version)
) STRICT;

CREATE INDEX client_releases_channel_status ON client_releases(channel, status);
CREATE INDEX client_releases_version ON client_releases(version);

CREATE TABLE client_release_artifacts (
  id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES client_releases(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('windows', 'linux')),
  arch TEXT NOT NULL CHECK (arch IN ('x64', 'arm64')),
  package_type TEXT NOT NULL CHECK (package_type IN ('nsis', 'portable_zip', 'deb', 'appimage')),
  filename TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  sha512_base64 TEXT NOT NULL,
  sha256_hex TEXT NOT NULL,
  uploaded_by TEXT NOT NULL,
  uploaded_at INTEGER NOT NULL,
  UNIQUE (release_id, platform, arch, package_type, filename),
  CHECK (
    (platform = 'windows' AND arch = 'x64' AND package_type IN ('nsis', 'portable_zip'))
    OR (platform = 'linux' AND package_type IN ('deb', 'appimage'))
  )
) STRICT;

CREATE INDEX client_release_artifacts_release ON client_release_artifacts(release_id);

CREATE TABLE artifact_uploads (
  id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES client_releases(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  arch TEXT NOT NULL,
  package_type TEXT NOT NULL,
  filename TEXT NOT NULL,
  declared_size_bytes INTEGER NOT NULL CHECK (declared_size_bytes > 0),
  received_bytes INTEGER NOT NULL DEFAULT 0 CHECK (received_bytes >= 0),
  next_part_index INTEGER NOT NULL DEFAULT 0,
  part_size_bytes INTEGER NOT NULL CHECK (part_size_bytes > 0),
  temp_relative_path TEXT NOT NULL,
  expected_sha256_hex TEXT,
  expected_sha512_base64 TEXT,
  status TEXT NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'completed', 'failed', 'cancelled', 'expired')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX artifact_uploads_release ON artifact_uploads(release_id);
CREATE INDEX artifact_uploads_expires ON artifact_uploads(status, expires_at);
```

`client_releases.version` 与各通道指针中的版本必须使用应用语义版本（如 `0.1.2`、`0.2.2-rc.1`），通过 `semver.valid()` 校验；DEB 控制版本可能带有发行修订号（`0.2.1~rc.3-kylin.1`），服务端不把它混作升级比较依据，仅保存在制品 `filename` 与发布备注中，客户端用打包进应用 `package.json` 的版本与策略版本比较。`release_channels.recalled_versions_json` 记录所有被撤回过的版本，`force_rollback_from_json` 记录当前必须从哪些版本强制回退或离开；`policy_json` 预留企业更新策略选项（如 `autoDownload`、`installMode`、`pollIntervalSeconds`、`requiredPackageMatrix`），默认值由服务层校验后写入，不直接信任管理员任意 JSON。`client_hotfixes` 与 `client_hotfix_telemetry` 表在第 4.2 节定义并同属 v5 迁移。

### 2.4 流式分片上传协议与 Nginx 约束

现有 Nginx 只有 `/app/` 配置了 `client_max_body_size 100m`，`location /` 未配置，默认 1m 会在管理端上传 200MB 安装包时直接返回 `413 Request Entity Too Large`；而且即使调大单请求限制，整包缓冲也会占满 Nginx 容器内存并因默认 60s 读超时中断。因此管理端上传采用 8 MiB 固定分片、按序追加、服务端重算全量摘要的分片协议，并为上传路径单独关闭请求缓冲、延长读写超时：

```nginx
# deploy/enterprise-server/nginx-harness.jz.conf（规划增量）
location ^~ /admin/api/uploads/ {
    proxy_pass https://enterprise-server:18088;
    proxy_ssl_server_name on;
    proxy_ssl_name harness.jz;
    proxy_ssl_trusted_certificate /etc/nginx/certs/ca.pem;
    proxy_ssl_verify on;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    client_max_body_size 16m;
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    add_header X-Accel-Buffering "no" always;
}

location ^~ /admin/api/ {
    proxy_pass https://enterprise-server:18088;
    proxy_ssl_server_name on;
    proxy_ssl_name harness.jz;
    proxy_ssl_trusted_certificate /etc/nginx/certs/ca.pem;
    proxy_ssl_verify on;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    client_max_body_size 4m;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
}

location ^~ /updates/ {
    proxy_pass https://enterprise-server:18088;
    proxy_ssl_server_name on;
    proxy_ssl_name harness.jz;
    proxy_ssl_trusted_certificate /etc/nginx/certs/ca.pem;
    proxy_ssl_verify on;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    proxy_buffering off;
    proxy_cache off;
    gzip off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    add_header X-Accel-Buffering "no" always;
}

location ^~ /downloads/ {
    proxy_pass https://enterprise-server:18088;
    proxy_ssl_server_name on;
    proxy_ssl_name harness.jz;
    proxy_ssl_trusted_certificate /etc/nginx/certs/ca.pem;
    proxy_ssl_verify on;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header Range $http_range;
    proxy_set_header If-Range $http_if_range;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    proxy_buffering off;
    proxy_cache off;
    gzip off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

上传接口契约如下，全部挂在管理员守卫 `guardedAdminRoute` 之下，错误统一使用 `serializeEnterpriseError()` 扩展码（如 `release_incomplete`、`upload_offset_mismatch`、`artifact_hash_mismatch`、`invalid_release_transition`）：

| 方法与路径 | 请求 | 响应与行为 |
| --- | --- | --- |
| `GET /admin/api/releases` | 可选 `channel`、`status` | 返回版本列表、每个版本的状态与六类制品完成度、通道当前激活/灰度/强制版本指针 |
| `POST /admin/api/releases` | `{ version, channel, title?, releaseNotes?, mandatory? }` | 校验语义版本与同通道唯一性，创建 `draft` 版本并审计 `release.create` |
| `PATCH /admin/api/releases/:id` | `{ title?, releaseNotes?, mandatory? }` | 仅 `draft` 可改元数据；已发布版本修改说明必须走新版本 |
| `POST /admin/api/releases/:id/uploads` | `{ platform, arch, package_type, filename, size_bytes, sha256Hex?, sha512Base64? }` | 校验平台矩阵与文件名白名单，创建 `artifact_uploads` 记录与 `.tmp/uploads/<uploadId>/part`，返回 `{ uploadId, partSizeBytes, nextPartIndex, expiresAt }` |
| `GET /admin/api/uploads/:uploadId` | 无 | 返回 `receivedBytes`、`nextPartIndex`、`declaredSizeBytes`、`expiresAt`，供断点续传 |
| `PUT /admin/api/uploads/:uploadId/parts/:index` | 原始二进制分片（≤8 MiB），头 `x-chunk-sha256` | 要求 `index == nextPartIndex`，校验分片 SHA-256 后 `pwrite` 到临时文件对应偏移，更新 `receivedBytes` 与 `next_part_index`；冲突返回 `409 upload_offset_mismatch` 并附带服务端期望值；分片可安全重试 |
| `POST /admin/api/uploads/:uploadId/complete` | `{ sha256Hex?, sha512Base64? }` | 校验总字节数等于 `declared_size_bytes`，顺序流式重算 SHA-512（Base64）与 SHA-256（Hex）；与声明值不符则标记失败并删除临时文件；一致则 `fsync`、`rename` 到 `releases/<version>/<platform>/<arch>/<packageType>/<filename>`，事务插入 `client_release_artifacts` 并标记上传完成；返回权威摘要与大小 |
| `DELETE /admin/api/uploads/:uploadId` | 无 | 取消上传并清理临时文件与记录；过期上传由服务端定时清理任务按 `expires_at` 回收 |

管理后台 `admin-ui/src/App.tsx` 在 `NAV` 的“资源”或“运维”分组新增 `{ path: '/admin/releases', label: '版本中心', icon: <CloudUploadOutlined />, page: ReleasesPage }`；新页面 `pages/Releases.tsx` 负责：通道状态卡（当前激活版、灰度版与目标单位、强制最低版本、允许降级、已撤回版本、门户地址与一键复制）、版本列表与六槽位制品完整性矩阵、创建草稿弹窗、拖拽/选择文件后自动按 8 MiB 分片上传的进度与暂停/续传/重试、服务端返回的 SHA-256 与 SHA-512 复制按钮、状态推进按钮（草稿→灰度→激活，附必填说明与二次确认）、以及全局醒目的“紧急撤回并回滚”危险操作区。`api.ts` 扩展 `initUpload`、`uploadPart`、`completeUpload`、`cancelUpload` 等函数，上传分片使用 `fetch` 直接发送 `Blob`，不经过 JSON 序列化；管理端本地不计算整包摘要，只允许用户选填期望值供服务端校验。

### 2.5 发布状态机与灰度流转

状态机定义如下：`draft` 允许上传/删除制品与编辑元数据；`draft → canary` 要求至少存在一套可分发制品，若启用灰度则至少配置一个 `company_id` 或 `client_key_id` 白名单并写入 `canary_version` 与 `canary_company_ids_json`，此时普通客户端仍拿 `active_version`，命中白名单的客户端或已登录且属目标单位的摄像头客户端拿 `canary_version`；`canary → active` 在事务内要求制品矩阵完整（默认要求六类包齐全，可通过通道 `policy_json.requiredPackageMatrix` 管理），把 `active_version` 设为该版本、`status='active'`、清空 `canary_version` 与灰度名单、`allow_downgrade=0`；`active/draft/canary → recalled` 只能走紧急撤回接口，`recalled` 版本永不再进入 feeds 与门户，但制品文件保留用于审计和事故复盘；`recalled → archived` 由定时清理或管理员归档，只有 `archived` 且无引用的制品才允许运维手工清理。任何非法跃迁返回 `409 invalid_release_transition`，并在响应中列出允许的下一状态。所有状态变化与指针变化在同一 SQLite 事务内写入 `admin_audit_logs`，审计 `summary` 只写版本号、目标与原因摘要，不写上传令牌或任何密钥。

---

## 第 3 章 客户端“检查更新”与全平台后台静默下载/原子安装协议对接

### 3.1 动态兼容 Generic Provider 与扩展策略接口

服务端在 `packages/host/enterprise-server/src/http/` 下的 `update-routes.ts` 暴露公开更新面（不要求用户 Bearer，但要求有效 `X-DSH-Client-Key`；若请求带 Bearer 则额外校验账号状态并按公司决定灰度命中）：`GET /updates/policy`、`GET /updates/latest.yml`、`GET /updates/latest-linux.yml`、`GET /updates/latest-linux-arm64.yml`、`GET /updates/nightly.yml`（预留）、`GET /updates/files/<version>/<platform>/<arch>/<packageType>/<filename>` 与 `GET /downloads/*`。其中 `latest*.yml` 直接按 `release_channels` 与 `client_release_artifacts` 动态渲染，`Cache-Control: no-store`、`ETag` 基于序列化内容 SHA-256，支持 `If-None-Match` 返回 304；所有摘要字段与数据库一致，不在另一个文件里二次维护。`GET /updates/policy` 查询参数为 `platform`（`windows|linux`）、`arch`（`x64|arm64`）、`currentVersion`、`channel`（默认 `latest`）、`packageType`（`nsis|portable_zip|deb|appimage`，可选）、`deviceId`（可选随机设备标识，仅用于统计与设备级白名单）与 `companyId`（可选提示）；服务端优先从 Bearer 账号解析权威 `company_id`，无 Bearer 时仅把查询中的 `companyId` 当作灰度命中提示，绝不用于授权或访问控制。响应示例：

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-11-16T08:00:00.000Z",
  "channel": "latest",
  "platform": "linux",
  "arch": "x64",
  "packageType": "appimage",
  "currentVersion": "0.1.3",
  "activeVersion": "0.1.2",
  "targetVersion": "0.1.2",
  "action": "force_rollback",
  "updateAvailable": true,
  "downgradeRequired": true,
  "allowDowngrade": true,
  "faultLock": true,
  "minMandatoryVersion": "0.1.2",
  "recalledVersions": ["0.1.3"],
  "forceRollbackFrom": ["0.1.3"],
  "releaseNotes": "回滚至 0.1.2 稳定版，修复会话持久化损坏问题。",
  "artifacts": [
    {
      "platform": "linux",
      "arch": "x64",
      "packageType": "appimage",
      "filename": "jz-harness-0.1.2-x64.AppImage",
      "url": "https://harness.jz/updates/files/0.1.2/linux/x64/appimage/jz-harness-0.1.2-x64.AppImage",
      "stableUrl": "https://harness.jz/downloads/active/linux/x64/appimage/jz-harness-0.1.2-x64.AppImage",
      "sizeBytes": 214958080,
      "sha512Base64": "…",
      "sha256Hex": "…"
    }
  ],
  "hotfixes": [],
  "feed": {
    "windows": "https://harness.jz/updates/latest.yml",
    "linuxX64": "https://harness.jz/updates/latest-linux.yml",
    "linuxArm64": "https://harness.jz/updates/latest-linux-arm64.yml"
  },
  "portalUrl": "https://harness.jz/downloads/",
  "pollIntervalSeconds": 3600
}
```

`action` 枚举及客户端语义如下表，由服务端根据当前版本、通道指针与名单统一计算，避免客户端各自拼接规则：

| `action` | 触发条件 | 客户端行为 |
| --- | --- | --- |
| `none` | 当前版本不低于激活版且不在故障名单，且无更高激活版 | 不提示普通用户；更新状态保持 `idle` |
| `update_available` | 激活版高于当前版本且无强制要求 | 按用户确认或静默策略下载，安装前保留现有确认流程 |
| `force_update` | `activeVersion > currentVersion` 且 `currentVersion < minMandatoryVersion` 或版本被标记 `mandatory` | 走现有 `DesktopMandatoryUpdatePolicy` 阻塞式强更界面，不可跳过 |
| `force_rollback` | `currentVersion` 命中 `forceRollbackFrom` 或 `recalledVersions` 且目标激活版低于当前版本 | 开启降级路径，进入不可跳过回退界面，阻断工作区写入并自动下载安装稳定版 |
| `block_fault` | 当前版本被撤回但尚无可回退目标（例如管理员只撤回未切换指针） | 仅阻断工作区并展示维护提示与门户地址，仍拉取策略等待下一指针 |

服务端生成的 `latest.yml` 兼容 electron-updater Generic Provider，Windows 只把 NSIS 安装器放入 `files`（避免更新器误选便携 zip），便携 zip 通过策略 `artifacts` 与门户分发；Linux 双架构分别生成 `latest-linux.yml` 与 `latest-linux-arm64.yml`，供 electron-updater 协议兼容、第三方校验与客户端交叉核对，实际 AppImage/DEB 安装仍由本计划的自研原子安装器执行以避免 electron-updater 对 DEB 与权限边界的缺口。示例：

```yaml
# GET /updates/latest.yml（Windows x64，返回当前 active_version=0.1.2）
version: 0.1.2
files:
  - url: https://harness.jz/updates/files/0.1.2/windows/x64/nsis/jizai-harness-win7-0.1.2-setup-x64.exe
    sha512: <base64 sha512 of setup exe>
    size: 123456789
path: jizai-harness-win7-0.1.2-setup-x64.exe
sha512: <base64 sha512 of setup exe>
releaseDate: '2026-11-16T08:00:00.000Z'
```

```yaml
# GET /updates/latest-linux.yml（Linux x64，同结构；arm64 使用 latest-linux-arm64.yml）
version: 0.1.2
files:
  - url: https://harness.jz/updates/files/0.1.2/linux/x64/appimage/jz-harness-0.1.2-x64.AppImage
    sha512: <base64 sha512 of AppImage>
    size: 214958080
path: jz-harness-0.1.2-x64.AppImage
sha512: <base64 sha512 of AppImage>
releaseDate: '2026-11-16T08:00:00.000Z'
```

下载路由统一实现 `GET` 与 `HEAD`，支持 `Range: bytes=start-end` 返回 `206 Partial Content`、`Content-Range`、`Accept-Ranges: bytes`、`Content-Length`、`Content-Disposition` 与基于文件 mtime/大小/摘要的强 `ETag`；对越界范围返回 `416`；对未知版本或已撤回版本返回 `404` 或按策略返回 `410 Gone` 并附最新稳定版门户地址。下载采用流式 `fs.createReadStream(path, { start, end })` 管道，不整包读入内存，配合现有 `DesktopUpdateHttpExecutor` 的空闲超时与自定义断点续传状态文件 `userData/updates/download-state.json`。服务端 `Config` 新增 `releasesDir`、`downloadsDir`、`publicOrigin`、`maxUploadPartBytes`、`maxHotfixBytes`、`hotfixTrustedKeysFile`，在 `index.ts` 校验 `publicOrigin` 必须是 `https://` 且无路径查询凭据，确保生成的 `latest*.yml` 与门户链接不会指向错误入口。

### 3.2 内网自签 CA 在下载器中的信任注入

当前缺口非常明确：`apps/desktop` 只在 `host-process.ts` 给 Host 子进程设置 `NODE_EXTRA_CA_CERTS=<runtime>/enterprise/ca.pem`，Electron 主进程自己的 `net.request`（`DesktopUpdateHttpExecutor` 默认使用）和渲染 session 并不信任内网 CA；`apps/desktop-win7` 虽然通过 `createElectronCertVerifyProc` 校验了 `session.defaultSession` 的浏览器请求，并在 `api-client.js` 的 `https.request` 中传了 `caPem`，但新增更新下载器必须显式沿用同样约束。设计上不采用任何关闭证书校验的全局开关（禁止 `NODE_TLS_REJECT_UNAUTHORIZED=0`、`verify:false` 或 `ignore-certificate-errors`），而是复用严格 CA 白名单校验：

在 `apps/desktop/src/enterprise-ca.ts` 新增 `DesktopEnterpriseTrust` 模块：启动时从 `process.resourcesPath/runtime/enterprise/ca.pem` 读取 PEM（Windows 主流包也由 `enterprise-embed.mjs` 统一写入该位置；若使用 `apps/desktop` Windows 包则在打包脚本中把 `ca.pem` 加入 `extraResources` 到 `runtime/enterprise`），用 `node:crypto` 的 `X509Certificate` 解析全部证书块并缓存；从内嵌 `enterprise.json` 的 `authBase`、`gatewayBase` 与更新源 `publicOrigin` 派生允许目标主机集合；在 `app.whenReady()` 后、任何更新检查前调用 `session.defaultSession.setCertificateVerifyProc()`，回调仅对目标主机执行本地校验（叶子证书有效期、`checkHost`/`checkIP`、链到受信 CA 的签名与 `CA:TRUE` 检查，等价于 `apps/desktop-win7/src/cert-verifier.js` 的 `verifyCertificateForHost()`），通过返回 `0`，失败返回 `-2`，非目标主机返回 `-3` 交回 Chromium/系统默认。校验证书链的逻辑抽成可共享测试向量，放到 `apps/desktop/src/cert-verifier.ts` 并与 win7 的 JS 版保持相同算法与边界测试（过期、主机名不匹配、中间 CA、多根 CA 轮换、空 CA、错误 PEM）。同时 `DesktopUpdateHttpExecutor` 继续负责空闲超时；艺术包元数据与文件下载若在某些 Electron 版本下绕过 session 校验，则在下载器内额外使用 `https.Agent({ ca: caPem, rejectUnauthorized: true, servername: host })` 作为兜底，两条路径都必须保持证书校验开启。证书轮换策略写入运维手册：先在客户端内嵌“旧 CA + 新 CA”双证书束并发布全量客户端，再切换服务端证书，最后下一版移除旧 CA；绝不允许通过运行时热补丁修改受信 CA 根，热补丁签名公钥与 CA 根都只随安装包更新。

`apps/desktop-win7` 的更新客户端 `src/update-client.js` 直接复用 `config-loader.js` 已解析出的 `caPem` 与 `targetHostnames`，所有 `https.request` 显式传入 `ca: caPem`、`rejectUnauthorized: true`、`servername: hostname`，超时设置覆盖连接、首字节与块间空闲；同时保留 `main.js` 已安装的 `defaultSession.setCertificateVerifyProc` 给页面与重定向请求使用。两个客户端都把“证书校验失败”映射为稳定错误码 `ERR_CERT_VERIFY_FAILED` 而不是普通网络失败，避免误判为离线和无限重试，并写入更新日志供诊断。

### 3.3 全平台统一更新状态机与静默下载策略

在保留 `DesktopUpdateCoordinator` 原有公网行为与测试的前提下，将其检查与下载能力抽象为可注入后端：`DesktopUpdateBackend` 暴露 `check(context) -> UpdateCheckResult`、`download(target, onProgress) -> VerifiedArtifact`、`install(artifact) -> void`；现有 `electron-updater` 实现保持默认用于 macOS/Windows 公网通道，新增 `DesktopEnterpriseUpdateBackend` 用于内网通道（由 `package.json` 新增 `dshDesktopUpdateSource: 'enterprise'` 与内网 origin 决定，或由 `app-update.yml` 的 `url` 指向内网 `/updates` 自动识别）。协调器对外状态扩展为 `idle / checking / available / downloading / verifying / ready / installing / error`，并为每个状态附带 `source`、`policyAction`、`rollbackRequired`、`faultLock` 与 `automatic` 布尔标记；错误分类增加 `certificate`、`hash_mismatch`、`privilege_required`、`insufficient_space`、`read_only_target` 与 `rollback_required`。检查时先请求 `/updates/policy`，再用 `latest*.yml` 或策略中的 `artifacts` 交叉核对摘要与文件名，任何不一致直接失败而不进入下载。

`DesktopUpdateCoordinator` 的关键改动点如下：`doCheck()` 不再只接受 `gt(version, currentVersion())`，而是当策略 `action` 为 `force_rollback` 或 `allowDowngrade` 为真且当前版本命中 `forceRollbackFrom`/`recalledVersions` 时接受目标版本低于当前版本；需要降级时在调用 `checkForUpdates()` 前设置 `autoUpdater.allowDowngrade = true` 并允许同主版本的 prerelease 比较，普通升级结束时恢复 `false`；候选版本写入 `candidate` 前校验服务端策略签名或摘要与当前平台制品匹配；`download()` 取消用户确认限制仅当策略明确 `policy_json.autoDownload=true` 或 `rollbackRequired=true` 时允许后台静默启动，常规通道仍保持 `autoDownload=false` 与显式用户确认；`install()` 前仍必须执行 `beforeRestart()` 停止任务与 Host 优雅退出，但回退路径把“阻断工作区写入”作为先决条件而不仅是确认框。`DesktopUpdateSchedule` 复用现有退避与抖动，增加 `DSH_DESKTOP_UPDATE_POLL_INTERVAL_MS` 覆盖与聚焦/恢复触发；重启后 `DesktopUpdateJournal` 继续记录阶段与白名单错误码，新增 `rollback-detected`、`policy-fault-lock`、`hotfix-disabled` 等动作，且绝不记录 URL 查询参数、令牌或原始错误文本。

后台静默下载策略分级：当策略返回 `action=force_rollback` 时，进入阻塞回退界面并自动开始在后台下载目标稳定版，下载与校验全程无弹窗但阻塞界面显示真实进度，校验通过后自动执行安装/替换并重启（若需要提权则弹出系统认证，不视为可跳过的用户确认）；当 `action=force_update` 时沿用现有 `DesktopMandatoryUpdateWindow` 阻塞强更，允许 `beforeRestart()` 在活动任务存在时询问是否停止任务；当 `action=update_available` 且通道 `policy_json.autoDownload=true` 时后台静默下载并在 `ready` 状态提示“退出时安装”或按 `installMode` 静默安装；其余情况保持现有“用户点击检查更新→确认→下载→确认安装”流程。下载目标目录必须检查可用空间（至少包体积 2 倍），磁盘不足时保留旧状态与可读错误，不留下半个文件。

### 3.4 分平台安装落地细则

#### 3.4.1 Windows 安装版（NSIS `.exe`）

适用 `apps/desktop-win7` 的 per-user NSIS 安装器（`apps/desktop-win7/electron-builder.yml`：`oneClick:false`、`perMachine:false`、`allowElevation:false`、`allowToChangeInstallationDirectory:true`）。更新客户端检测到运行形态为非便携（可执行目录无 `portable.flag`），从策略获取 `packageType=nsis` 制品，使用 `%LOCALAPPDATA%\JZHarness\updates\<version>\setup.exe` 或 `userData/updates` 临时路径流式下载，支持 Range 续传与双摘要校验；下载完成后先确认安装器路径位于受控目录、扩展名 `.exe`、大小与摘要匹配，再显示或按强制策略进入安装准备。安装前流程为：停止当前页面的网络请求与托盘交互，写入“更新中”标记避免重复触发，释放单实例锁并正常退出主进程；由主进程在退出前启动一个脱离父进程的 PowerShell 助手 `scripts/update-helper.ps1`（打包进 `resources` 或临时释放到 `userData/updates/helper.ps1`），助手以父进程 PID 为参数循环等待进程退出（带 30 秒超时与失败日志），随后以 `Start-Process -FilePath <setup.exe> -ArgumentList '/S' -Wait -PassThru` 静默安装，安装目录沿用原 per-user 安装路径（不传 `/D=` 或仅在确认路径无空格时按 NSIS 规则作为最后一个参数传入），并通过退出码判断成功与否。安装成功后 helper 重新启动新版本主程序；electron-builder NSIS 在升级完成拉起应用时传入的 `--updated` 参数由 `apps/desktop-win7/src/main.js` 显式识别，用于跳过首次欢迎提示并聚焦主窗口（与 `apps/desktop/src/main.ts` 第 526–527 行现有注释语义一致，实施阶段需要实际验证 win7 使用的 electron-builder 24.13.3 的 NSIS 是否自动传递该参数，若未传递则由 helper 显式追加 `--updated`）。失败路径包括安装器退出码非 0、超时或主程序被用户取消：助手写 `update-result.json` 记录阶段与退出码，不删除旧版本安装目录，重新启动旧版本并让主进程在下一次启动读取本地结果弹出可读错误，绝不静默成功。进程互斥与残留：退出前要确保 Host/托盘/登录窗口全部正常关闭，单实例锁释放；若用户拒绝退出导致进程仍在，helper 等待超时后取消安装并保留安装包供手工重试，不强行杀进程以免损坏会话数据。

#### 3.4.2 Windows 绿色便携版（`.zip`）

便携版通过可执行目录存在 `portable.flag` 识别，`userData` 位于可执行目录旁 `./userData`。由于 Windows 无法在被占用的可执行文件上覆盖写入，便携版采用“旁侧暂存 + 退出后目录替换 + 失败回滚”方案：下载 `portable_zip` 到可执行目录之外的位置（例如 `%LOCALAPPDATA%\JZHarness\portable-updates\<version>\payload.zip`，避免目标目录被整体替换时丢失安装包），校验 SHA-512/SHA-256 后在可执行目录同卷创建 `<installDir>.stage-<version>` 解压暂存目录（新增纯 JS 的受限解压器，拒绝绝对路径、`..`、符号链接与可执行白名单之外的文件，保留 `portable.flag` 由助手重新写入），并核对解压结果与清单。退出前提示用户“将在退出后更新，用户数据保留在 userData”；用户确认后退出，助手等待父进程 PID 消失，将当前应用载荷（`*.exe`、`resources/`、`locales/`、`*.dll`、`version` 等）移动到 `<installDir>.bak-<oldVersion>`，保留 `userData/`、`portable.flag`、`win7-client.config.json`、`ca.pem` 不参与替换，再把暂存目录中的新载荷移入 `<installDir>` 并重新拉起可执行文件；若任一 rename/复制失败，助手逆向恢复 `.bak` 并拉起旧版本，记录结果。可执行目录位于只读介质、网络共享或权限不足时，提前在预检阶段检测可写性与临时文件创建，检测失败则不发强制更新，改为显示“已下载，请解压覆盖到可执行目录”并打开下载目录，附带校验值，绝不出现下载完成但安装静默失败。绿色版不做无提示强制重启，除 `force_rollback`/`force_update` 场景由阻塞界面提示退出应用外，普通版本默认在托盘提示“新版本已下载，退出应用后自动更新”。

#### 3.4.3 麒麟 AppImage 绿色免安装版

适用 `apps/desktop` 中 `resolveLinuxDesktopDistribution()` 识别为 `edition='appimage'` 且来自 `process.env.APPIMAGE` 的真实 AppImage 启动路径；若没有 `APPIMAGE` 环境变量、只是用户解压了 AppImage 目录从 `AppRun` 启动，则不自动替换，改为提示下载新 AppImage 到 `Downloads` 并打开文件所在位置。对真实 `$APPIMAGE`：先用 `lstat`/`realpath` 解析宿主路径并确认其位于用户可写目录且不是 `.mount_*` 挂载内路径，检查目标父目录可写与剩余空间；后台下载到严格同分区、同目录的临时文件 `.jz-harness-<version>-<arch>.AppImage.tmp.<pid>`（`O_CREAT|O_EXCL`、模式 0700），流式计算 SHA-512 与 SHA-256，校验通过后 `fsync` 文件、保留原可执行位（读取原文件 mode 并确保至少 0755），把当前文件 `rename` 为 `<appImagePath>.bak-<oldVersion>`，再把临时文件 `rename` 为 `<appImagePath>`，最后 `fsync` 父目录。原子替换完成后用 `spawn(appImagePath, process.argv.slice(1).filter(参数清理), { detached:true, stdio:'ignore', env:{...process.env, APPIMAGE: appImagePath} })` 拉起新版本，然后当前进程以更新专用退出路径退出（不弹普通关闭确认）；重启后新版本若稳定运行 15 秒由启动标记清理 `.bak`，否则保留 `.bak` 并在下次启动检测到连续启动失败时提示恢复命令，运维也可手工把 `.bak` 改回原名。下载中崩溃或校验失败只删除 `.tmp`，不动原文件；磁盘满、跨分区、`rename` 失败、原路径为符号链接、只读目录等都要映射到稳定错误并给出可读中文提示，不能把失败包装成成功。

#### 3.4.4 麒麟 DEB 系统安装版（`/opt/...` root 属主权限边界）

DEB 版安装在 root 属主的 `/opt/jz-harness`（以及 `/usr/share/applications`、图标目录），普通桌面用户无权直接覆盖，因此更新分为“用户态下载校验”和“特权态安装”两段。第一段在 `apps/desktop/src/deb-updater.ts` 中下载 `packageType=deb` 制品到 `~/.cache/jz-harness/updates/<version>/`（遵循 `linux-portable-storage.ts` 的可写目录解析与所有权约束，目录 0700、文件 0600），流式校验 SHA-512 与 SHA-256，校验失败立即删除。第二段优先调用图形化策略提权：检测 `/usr/bin/pkexec` 存在且当前会话有 `DBUS_SESSION_BUS_ADDRESS`，以参数数组方式启动 `pkexec`，不经 shell 拼接：若新版本 DEB 已安装受控助手 `/usr/lib/jz-harness/apply-update.sh`，则执行 `pkexec /usr/lib/jz-harness/apply-update.sh <绝对路径> <期望sha256>`，助手内部再次执行 `sha256sum` 校验后 `exec /usr/bin/dpkg -i -- "$path"`，防止校验与安装之间文件被替换；对尚未包含该助手的旧版本首次升级，则执行 `pkexec /bin/sh -c 'set -eu; f="$1"; want="$2"; got=$(sha256sum -- "$f" | cut -d" " -f1); [ "$got" = "$want" ] || exit 65; exec /usr/bin/dpkg -i -- "$f"' sh <绝对路径> <期望sha256>`，路径参数通过位置参数传递并严格校验不含换行、空字节、壳元字符。建议随新 DEB 附带 `/usr/lib/jz-harness/apply-update.sh` 与文档化的 Polkit 自定义 action 规划（长期用 `org.deepseek.harness.update` 的 D-Bus 受控助手替代通用 `pkexec` 提权，规则只允许本地活跃会话用户对校验过的路径执行安装）。提权返回码映射：126 表示用户取消或未认证、127 表示未找到命令/无授权代理、65 表示摘要复验失败、其他非 0 表示 `dpkg` 失败并保留 stderr 到诊断日志（只记录脱敏摘要）。任何失败都不得静默：弹出图形化对话框说明原因（权限不足、用户取消、安装器异常、依赖冲突），并提供“重试提权”“打开文件位置”“复制安装命令”（`sudo dpkg -i <已下载路径>` 或 `pkexec dpkg -i ...`）以及“尝试打开软件安装器”（按桌面环境探测 `kylin-software-manager`/`kylin-software-center`，找不到则 `xdg-open` 文件管理器打开 DEB 所在目录）兜底；保留已下载 DEB 供手工安装。安装成功后调用 `/usr/bin/jz-harness` 或 desktop entry 触发重启（当前可执行文件仍在运行，dpkg 替换磁盘文件不会立即杀死进程，但必须重启生效）；若 `dpkg` 提示需要安装依赖或返回配置未完成，明确展示非 0 退出码并建议联系管理员，不把状态置为 `ready`。

---

## 第 4 章 致命 Bug 应急止血双保险机制

### 4.1 止血机制之一：服务端激活指针一键回滚 + 强制降级与故障版熔断锁

#### 4.1.1 管理端一键“紧急撤回并回滚至 V0.1.2”

版本中心页面在激活版本卡片提供醒目的红色按钮“紧急撤回并回滚”，点击后弹出强确认对话框：显示当前激活版本（如 `V0.1.3`）、默认回滚目标（上一个已激活且未撤回版本，如 `V0.1.2`，允许从下拉列表选择其他历史活跃版本）、必填撤回原因，并要求管理员输入当前版本号确认误操作防护。提交 `POST /admin/api/releases/:id/recall`，请求体 `{ reason, rollbackToVersion }`。服务端在 `ReleaseService.recallRelease()` 中执行单个 `BEGIN IMMEDIATE` 事务：校验目标版本存在且具有完整可用制品且不是被撤回版本；把 `client_releases` 中故障版本置 `status='recalled'`、`recalled_at=now`、`recall_reason=reason`、`rollback_target_version=target`；把 `release_channels` 更新为 `active_version=target`、`canary_version=NULL`、`canary_company_ids_json='[]'`、`allow_downgrade=1`，把故障版本幂等追加进 `recalled_versions_json` 和 `force_rollback_from_json`，把 `min_mandatory_version` 提升到回滚目标版本（防止比目标更旧的版本继续停留），更新 `updated_at/updated_by`；清理故障版本的草稿/灰度状态并在同一事务记录 `admin_audit_logs` 的 `release.recall` 审计。事务提交后调用 `switchActiveDownloadLinks(target)` 原子切换 `downloads/active` 软链；即使软链切换失败，后续请求仍从数据库读取正确指针。此接口幂等：重复提交同一故障版本与目标返回当前通道快照，不重复插入 JSON 项。回滚成功后，下一次客户端请求 `/updates/latest*.yml` 立即返回 `0.1.2` 的元数据与制品，`/updates/policy` 对 `currentVersion=0.1.3` 返回 `action=force_rollback`、`allowDowngrade=true`、`faultLock=true`、`targetVersion=0.1.2`，门户首页 `/downloads/` 的所有稳定下载链接同步切到 `0.1.2`。

#### 4.1.2 客户端强制降级与不可跳过阻塞保护

客户端策略解析复用并扩展现有 `DesktopMandatoryUpdatePolicy`：保留它对 `code=40005` 阻塞语义的兼容，同时让企业更新后端直接产出相同的 `DesktopPolicyState` 结构，新增字段 `faultLock: boolean`、`forceRollbackFrom: string[]`、`allowDowngrade: boolean`、`targetVersion?: string`、`rollbackReason?: string`、`portalUrl?: string`。`apps/desktop/src/mandatory-update-policy.ts` 的 `DesktopPolicyIdentity.platform` 扩展为 `'win32' | 'darwin' | 'linux'`，`main.ts` 第 1442 行附近对平台的硬限制改为允许 `linux` 并传入正确 `arch` 与 `channel`；企业策略请求改为带 `X-DSH-Client-Key` 调用本机嵌入的企业服务器 `GET /updates/policy`，或让服务端额外实现兼容路由 `/api/v0/check_client_update` 返回同样信息，二者选一并保留旧公网配置兼容；推荐统一在 `enterprise-server` 增加 `/api/v0/check_client_update` 适配层，把 `force_rollback` 映射为现有 `{ code: 40005, data: { show_content: { title, detail, desktop_app_link }, biz_data: null } }` 并附加扩展字段，这样已有强更窗口和测试认证路径最大化复用。策略请求头与 manifest 内嵌身份一致，请求 `companyId` 只作为灰度提示，不用于授权。

客户端启动顺序改造是阻断写入的关键：在 `apps/desktop/src/main.ts` 的 `new DesktopMandatoryUpdatePolicy(...)` 创建后、`await reconcileBackend()` 启动 Host 与加载工作区之前，先等待一次企业更新策略检查（设置约 3 秒快速超时且复用现有重试/缓存）；若返回 `faultLock:true` 或当前版本命中 `forceRollbackFrom`，则设置 `faultLocked = true`，不启动 Host 后端、不进入工作区，只创建阻塞式 `DesktopMandatoryUpdateWindow`（或原有阻塞覆盖层）显示“当前版本 E 存在严重缺陷，正在自动回退至稳定版 V0.1.2”。若应用已经在工作区运行期间收到策略变为 `force_rollback`，立即调用现有任务锁定 `host.updateTasks('lock')` 并停止 Host（停止前允许最多 10 秒优雅保存/中断），随后强制展示阻塞覆盖层，确保故障版本不再继续写入会话或数据库。阻塞界面不可关闭、无“稍后”跳过按钮（活动任务确认框只在 `action` 为 `force_update` 且确有任务时出现，回退路径的文案与按钮走专门分支，只保留“下载并回退”“重试检查”“复制门户地址”），重复启动或网络失败时保留上一次已知封锁决策（与现有“已知阻塞在传输失败后仍保留”的语义一致）。本地持久化 `userData/update-policy-cache.json` 记录最近一次成功策略响应原文、SHA-256、获取时间与来源 origin；离线时若缓存含 `faultLock` 则继续阻塞并引导用户点击/复制门户地址，待连上服务器取得新的无故障策略或成功安装回退版本后才清除；首次安装尚无任何策略缓存时按正常流程放行，避免服务器故障导致全员锁死。故障版本的数据保护不止界面层：主进程在 `faultLocked` 时拒绝 `DESKTOP_IPC.boot` 请求启动 Host，且不启动后续 workspace 恢复；若未来 Host 已运行，则按上述锁任务并停止。

Linux 客户端的企业更新后端在收到 `force_rollback` 时不依赖 `autoUpdater.allowDowngrade` 的跨平台细节：直接按策略 `targetVersion=0.1.2` 下载 `artifacts` 中匹配当前 `packageType/arch` 的稳定版包（AppImage 走同分区原子替换，DEB 走 `pkexec` 提权），把当前版本号写入下载状态与阻塞界面；`DesktopUpdateCoordinator` 在 `doCheck()` 中同步允许“目标版本低于当前版本”进入 `available` 且状态标记 `rollbackRequired=true`，`install(version)` 仍校验 `version === candidate`，防止 renderer 选择任意版本。`apps/desktop-win7` 的 `UpdateAgent` 直接解析策略并执行 `force_rollback`：下载 `0.1.2` 的 NSIS/zip，NSIS 静默安装旧版本覆盖（per-user 写入不阻止降级，安装前同样退出应用并调用 helper），zip 走便携目录替换；安装完成后新版本启动，首次策略检查返回 `action=none` 才解除阻塞。后续发布 `V0.1.4` 修复版时，管理员只需新建 `0.1.4` 并激活：通道 `allow_downgrade` 可复位为 0，仍保留 `recalled_versions_json=["0.1.3"]`，此时 `0.1.3` 客户端看到 `activeVersion=0.1.4 > 0.1.3`，策略返回 `force_update`（普通升序升级）而非降级；在 `0.1.4` 中管理员可再显式清理 `forceRollbackFrom`。测试需覆盖“回滚目标版本高于部分旧客户端”“回滚后又发布新版本”“重复撤回”“撤回不存在的版本”“撤销撤回（仅管理员显式操作）”等边界。

### 4.2 止血机制之二：免重装全量包的轻量级签名热补丁与启动看门狗自愈

#### 4.2.1 适用边界与不可变基线

热补丁只用于纯前端 UI bundle、Cordis 插件 JS 逻辑或配置策略级紧急 Bug，不用于替换 Electron/Chromium 二进制、Node 原生扩展、证书根、签名公钥或任何需要执行系统权限的脚本；单个热补丁包硬限制默认 20 MiB，可配置但不超过 64 MiB。客户端安装目录、`app.asar`、内置 `resources/dsh` 与运行时基线永远只读不改，热补丁以独立 overlay 目录加载，因此任何时刻删除或禁用 overlay 都能无感回到安装包原始基线，不需要重装 200MB 全量包。产物清单与哈希在服务端与客户端双向核验：服务端入库时要求管理员上传的三件套（`manifest.json`、`manifest.sig`、`hotfix-<targetAppVersion>-<patchId>.tar.gz`）签名与摘要均合法，客户端下载后再次独立验签，服务端数据库被篡改或磁盘被意外写入未签名文件都不会被加载。

#### 4.2.2 离线 Ed25519 密钥、清单格式与签名工具

密钥管理：项目维护者在完全离线的可信工作站生成一对 Ed25519 密钥（`openssl genpkey -algorithm ED25519` 或 Node `generateKeyPairSync('ed25519')`），私钥加密保存并登记序列号 `keyId`，禁止提交仓库、禁止进入 CI 明文变量、禁止放到企业服务器；公钥 PEM 随客户端安装包内嵌到 `resources/runtime/enterprise/hotfix-<keyId>.pub.pem`（并同时配置到服务端 `hotfix-keys.json` 仅用于入库预检，不参与客户端信任）。支持多公钥轮换：客户端内置公钥集合按 `manifest.keyId` 精确匹配，未知 `keyId` 或指纹不匹配直接拒绝。新增离线工具 `scripts/hotfix/build-hotfix.mjs`（计划路径，本轮不创建）接受源码目录、`targetAppVersion`、`patchId`、`minShellVersion`、可选说明与私钥文件路径（`DSH_HOTFIX_SIGNING_KEY_FILE`），校验 `minShellVersion <= targetAppVersion` 且 `patchId` 满足 `^[a-z0-9][a-z0-9.-]{0,31}$`；只允许白名单扩展名（`.js`、`.mjs`、`.cjs`、`.css`、`.json`、`.html`、`.svg`、`.png`、`.woff2` 等纯前端/JS 资源），拒绝符号链接、硬链接、绝对路径、`..`、超过 20MiB、文件名含控制字符；按确定性顺序打包 tar.gz（固定 mtime=0、uid/gid=0、权限位规范化）并计算整包与逐文件 SHA-256；生成规范化 JSON 清单（键按字典序排序、无多余空白、UTF-8、末尾不带换行或固定规则明确），对清单原始字节做域分离 Ed25519 签名：`crypto.sign(null, Buffer.concat([Buffer.from('dsh-hotfix-v1\u0000', 'utf8'), manifestBytes]), privateKey)`，输出 `manifest.sig` 的 Base64 与 `keyId`。清单示例：

```json
{
  "schemaVersion": 1,
  "patchId": "p1",
  "targetAppVersion": "0.1.2",
  "minShellVersion": "0.1.2",
  "keyId": "release-2026-01",
  "createdAt": "2026-11-16T08:00:00.000Z",
  "targets": ["web", "cordis-plugin"],
  "entry": {
    "target": "web",
    "assetsRoot": "web"
  },
  "bundle": {
    "filename": "hotfix-0.1.2-p1.tar.gz",
    "sha256Hex": "64位小写十六进制",
    "sizeBytes": 123456
  },
  "files": [
    {
      "path": "web/assets/app.js",
      "sha256Hex": "64位小写十六进制",
      "sizeBytes": 98765
    },
    {
      "path": "plugins/ui-fix/index.js",
      "sha256Hex": "64位小写十六进制",
      "sizeBytes": 4321
    }
  ]
}
```

注意 `manifest.json` 的字节本身必须与签名时完全一致，服务端存储与下发都保存原始字节及其 SHA-256；客户端先读取下载到的 `manifest.json` 原始 `Buffer`，用 `crypto.verify(null, payload, publicKey, signatureBuffer)` 验证，验证通过后才 `JSON.parse` 并严格校验 schema、必填字段、未知字段、`targetAppVersion === app.getVersion()`、`minShellVersion` 满足 semver、`patchId` 正则、文件路径规范化且不重复不越界、`bundle.sha256Hex` 与实际 tar.gz 文件摘要一致；全部通过后在私有临时目录解压，逐一校验每个文件摘要与大小，拒绝 tar 中任何额外条目、符号链接、硬链接、设备文件或目录穿越，并再次对解压结果做只读权限与所有权检查。任何一步失败都返回稳定失败码（`rejected-signature`、`rejected-manifest`、`rejected-hash`、`rejected-target-version`、`rejected-archive`），记录遥测事件，绝不加载该补丁，已有可用补丁保持原状或回到基线。

#### 4.2.3 服务端热补丁管理模型与接口

在 schema v5 中加入热补丁表（与第 2.3 节同属 v5 迁移），服务端只接受通过入库验签与摘要校验的热补丁；管理员通过版本中心“热补丁”标签页上传三件套（可复用分片上传基础能力或限制小包直接流式上传），提交元数据时服务端调用 `crypto.verify` 使用 `hotfix-keys.json` 中对应 `keyId` 公钥复验 `manifest.sig`，并核对 `bundle.sha256Hex` 与上传文件一致，全部通过才允许创建草稿并发布：

```sql
CREATE TABLE client_hotfixes (
  id TEXT PRIMARY KEY,
  patch_id TEXT NOT NULL,
  target_app_version TEXT NOT NULL,
  min_shell_version TEXT,
  channel TEXT NOT NULL DEFAULT 'latest' CHECK (channel IN ('latest', 'nightly')),
  status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'recalled')),
  mandatory INTEGER NOT NULL DEFAULT 0 CHECK (mandatory IN (0, 1)),
  bundle_filename TEXT NOT NULL,
  bundle_relative_path TEXT NOT NULL,
  bundle_size_bytes INTEGER NOT NULL CHECK (bundle_size_bytes > 0),
  bundle_sha256_hex TEXT NOT NULL,
  manifest_sha256_hex TEXT NOT NULL,
  signature_base64 TEXT NOT NULL,
  key_id TEXT NOT NULL,
  targets_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(targets_json) AND json_type(targets_json) = 'array'),
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  published_at INTEGER,
  recalled_at INTEGER,
  recall_reason TEXT,
  UNIQUE (target_app_version, patch_id)
) STRICT;

CREATE INDEX client_hotfixes_target_status ON client_hotfixes(target_app_version, status);

CREATE TABLE client_hotfix_telemetry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at INTEGER NOT NULL,
  patch_id TEXT NOT NULL,
  target_app_version TEXT NOT NULL,
  current_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'loaded', 'boot-failed', 'quarantined', 'rejected-signature',
    'rejected-manifest', 'rejected-hash', 'rejected-target-version', 'superseded'
  )),
  error_code TEXT,
  boot_attempts INTEGER,
  company_id TEXT,
  client_key_id TEXT,
  device_id_hash TEXT
) STRICT;

CREATE INDEX client_hotfix_telemetry_patch ON client_hotfix_telemetry(patch_id, received_at);
```

热补丁接口：管理员侧 `GET/POST /admin/api/hotfixes`、`POST /admin/api/hotfixes/:id/publish`、`POST /admin/api/hotfixes/:id/recall`、`GET /admin/api/hotfixes/:id/telemetry`（聚合返回最近 24 小时加载/启动失败/隔离计数与最近脱敏事件）；客户端侧 `GET /updates/hotfixes/<targetAppVersion>/manifest.json`、`manifest.sig`、`GET /updates/hotfixes/<targetAppVersion>/<bundle>` 与 `POST /updates/hotfix-telemetry`。`GET /updates/policy` 在 `hotfixes` 数组下发当前 `published` 且 `targetAppVersion` 等于客户端版本的补丁清单（按 `createdAt` 与 `patchId` 排序，客户端只取一个最新兼容补丁；若某补丁最近故障率触达阈值则不再列入），`recall` 后立即从策略消失；客户端下一次策略轮询发现已加载补丁不在列表或状态为 `recalled` 时，下一次启动前或当前会话安全时机移除 overlay、清理激活标记并上报 `superseded`。遥测请求需携带有效 `X-DSH-Client-Key`，客户端生成匿名 `deviceIdHash = sha256(随机deviceId)`，服务端不记录原始 IP 或用户名；管理员页面展示故障率，并支持配置自动熔断阈值（默认：24 小时内至少 5 台不同设备上报且失败率 ≥ 20% 自动把补丁标为 `recalled` 并写审计，同时保留人工立即撤回按钮）。

#### 4.2.4 Overlay 加载路径与各端适配

通过验签的热补丁解压到 `userData/hotfix/<targetAppVersion>/<patchId>/`（目录 0700、文件只读 0400/0444，所有者校验为当前用户），同时写 `userData/hotfix/active.json`（含 `patchId`、`targetAppVersion`、`keyId`、`manifestSha256`、`installedAt`、`activatedAt`、`status`）。冷却与清理：只保留当前目标版本一个 active 目录与最近 3 个历史/隔离目录，旧目录按 LRU 清理；任何目录若不属于当前版本、缺少清单或哈希不符，启动时直接忽略并移入 `userData/hotfix/quarantine/<patchId>-<timestamp>/`。加载路径按端实现并保持基线不变：① `apps/desktop` 的本地 Web 前端当前由 `main.ts` 中 `protocol.handle('dsh-app', ...)` 从 `resources/dsh/node_modules/@deepseek-ai/dsh-web-frontend/dist` 读取，新增 `HotfixWebResolver` 在基线路径之前检查活跃补丁清单中声明的 `web/...` 路径映射，仅允许清单列出的精确路径（按 URL pathname 规范化后匹配，禁止目录通配），命中时用 `fs.createReadStream` 返回并按扩展名设置原 Content-Type，未命中回退基线；② `apps/desktop` 的 Cordis 插件 JS 由桌面 Host 子进程 `apps/desktop/src/host-process.ts` 通过 `runtimeDir/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js` 加载，新增只读环境变量 `DSH_HOTFIX_OVERLAY_ROOT` 与 `DSH_HOTFIX_OVERLAY_MANIFEST`，在 Host 启动引导层（`dsh-desktop-host` 的模块解析前）注入受限解析钩子：仅当插件请求路径命中清单中 `plugins/<pkg>/...` 映射且目标文件哈希已由 shell 验签时映射到 overlay 文件，禁止任意模块路径改写与原生扩展；③ `apps/desktop-win7` 主要界面是远程 `/app/`，本地壳支持 `hotfix/<targetAppVersion>/<patchId>/renderer/*` 覆盖登录页静态资源（`main.js` 的 `LOGIN_HTML_PATH` 与 preload 改为可重定向到经过验签的 overlay 副本，且 preload 必须保持 sandbox/contextIsolation 不变）；远程页面如需 UI 热补丁，优先通过服务端托管 web 资源热更新或 Cordis 插件信号热补丁完成，不向远程页面注入未签名的任意脚本；`win7` 本地登录页 overlay 由主进程单独校验清单后加载，对远程页不开放 DOM 注入入口。

#### 4.2.5 Boot Watchdog 启动自愈状态机

看门狗由客户端主进程在 `app.whenReady()` 后、窗口创建与 Host 启动之前执行，状态持久化在 `userData/hotfix/state.json`，写入方式为同目录临时文件 + `fsync` + `rename`，权限 0600。状态包含 `schemaVersion:1`、`activePatchId`、`targetAppVersion`、`bootAttemptCount`、`bootPhase`（`starting|renderer-ready|workspace-ready|stable`）、`lastAttemptAt`、`lastStableAt`、`quarantined[]` 与 `pendingTelemetry[]`（离线时先落盘，联网后补报）。启动流程与状态转移如下：

```mermaid
stateDiagram-v2
    [*] --> ReadState
    ReadState --> Baseline: 无补丁 / 签名或哈希不符 / 目标版本不匹配
    ReadState --> Quarantine: bootAttemptCount >= 2
    ReadState --> Increment: 有有效补丁且 bootAttemptCount < 2
    Increment --> ApplyOverlay: 写入 bootAttemptCount + 1, bootPhase=starting
    ApplyOverlay --> RendererReady: 窗口 did-finish-load 且收到 boot IPC
    ApplyOverlay --> BootFailed: 加载失败/白屏超时/preload error
    RendererReady --> WorkspaceReady: Host ready 且工作区可进入
    WorkspaceReady --> Stable: 连续稳定运行 15 秒后清零 bootAttemptCount
    Stable --> [*]: 正常退出
    BootFailed --> [*]: 保持计数并上报 boot-failed 遥测
    Quarantine --> Baseline: 移动目录至 quarantine, 清空 activePatchId, 上报 quarantined
    Baseline --> [*]: 加载安装包原始 app.asar/dsh 基线
```

计数语义严格遵循“第 3 次启动自动禁用”：第一次启动有效补丁时读取 `bootAttemptCount=0`，原子写为 `1` 并加载；若补丁导致启动后白屏、渲染进程崩溃或主进程异常退出，计数保持为 `1`；第二次启动读取 `1`，写为 `2` 并再次尝试加载，若仍失败或崩溃，计数保持 `2`；第三次启动读取 `2`，满足 `>=2`，看门狗立即把该补丁目录移动到 `userData/hotfix/quarantine/<patchId>/`，清除 `active.json` 与 `bootAttemptCount`，记录 `quarantined` 遥测，然后以安装包原始基线正常启动，用户无感。为保证成功启动的补丁尽快清零，必须双条件确认：`renderer-ready` 后启动 30 秒启动总超时（超时或收到现有 `DESKTOP_IPC.bootFailed`、`did-fail-load`、`preload-error`、Host `fatal` 都归入 `boot-failed`），进入 `workspace-ready` 后启动 15 秒稳定计时，15 秒内无崩溃且无 boot 失败则原子写 `bootAttemptCount=0`、`bootPhase=stable`、`lastStableAt=now`；若用户在 15 秒内主动正常退出但已到达 `workspace-ready`，在 `before-quit` 中同样视为成功并清零，避免连续快速开关导致误隔离。若第 3 次仍保持计数但用户只开了窗口未进入工作区后关闭，属于启动失败路径继续累计；如果补丁本身只影响某个非启动路径界面，则看门狗不触发，管理员可通过服务端撤回热补丁让其在下一次启动失效。看门狗自身必须在任何补丁加载前读取状态；如果 `state.json` 损坏或不可读，按“无活跃补丁 + 全部补丁隔离”处理并上报 `rejected-manifest`，保证绝不因为状态损坏而锁死基线启动。上报遥测失败不阻塞启动，写入 `pendingTelemetry` 下次补报；客户端日志沿用 `DesktopUpdateJournal` 风格追加 JSONL 事件，不记录堆栈中的敏感路径或用户输入。

---

## 第 5 章 分阶段排期路线图（M1–M4）、风险矩阵与全链路验收测试方案

### 5.1 里程碑与工作分解

以下排期按“先服务端可验证协议，再客户端安装与回滚，再热补丁自愈，最后灰度与混沌演练”推进；人日为单工程师估算，实际排期可按并行人数缩放。每个里程碑都必须能独立演示并通过退出标准后才进入下一阶段，避免把上传、客户端、回滚和热补丁揉成一次性大爆炸发布。

| 里程碑 | 工作项 | 主要代码触点（下一阶段实施，不在本轮修改） | 交付物与退出标准 | 依赖 | 估算人日 |
| --- | --- | --- | --- | --- | --- |
| M1 服务端制品库与协议 | M1-1 Schema v5 与迁移 | `packages/host/enterprise-server/src/db/schema.ts`、新增迁移测试与 v4 fixture | 迁移从 v1/v2/v3/v4 均可到 v5；v4 真实库升级不丢数据；`PRAGMA user_version=5`；审计与发布表查询测试通过 | 确认并行 Worker 未占用 v5 版本号 | 3 |
| M1 服务端制品库与协议 | M1-2 持久化卷与目录管理 | `deploy/enterprise-server/docker-compose.yml`、`docker-entrypoint.mjs`、`load-and-deploy.sh`、`build-offline-bundle.mjs` | `./releases`、`./downloads` 挂载成功；容器重启后制品保留；离线 bundle 可选带制品且 SHA256SUMS 校验通过；镜像体积不因历史包增长 | 运维确认宿主机磁盘配额与备份策略 | 2 |
| M1 服务端制品库与协议 | M1-3 版本/制品/通道服务与分片上传 | `packages/host/enterprise-server/src/services/` 下的 `release-service.ts`、`http/release-routes.ts`、`http/errors.ts`、`index.ts`、`nginx-harness.jz.conf` | 六槽位校验、分片上传/续传/取消/过期清理、边写边算 SHA-512 与 SHA-256、原子 rename、事务入库、草稿/灰度/激活/撤回状态机、审计记录全部具备单测与接口测试；Nginx 大包上传不触发 413 | M1-1 | 7 |
| M1 服务端制品库与协议 | M1-4 `latest*.yml`、策略端点、Range 下载与门户 | `http/update-routes.ts`、`services/update-feed-service.ts`、`http/admin-static.ts` 或新门户路由、公开下载路由 | 三个平台架构的 feed 动态反映激活指针；`/updates/policy` 返回完整策略；`/downloads/` 门户展示六类包并随回滚秒级切换；Range 206 与 ETag/304 测试通过；client key 校验与灰度命中测试通过 | M1-3 | 5 |
| M1 服务端制品库与协议 | M1-5 管理后台版本中心 | `admin-ui/src/App.tsx`、`pages/Releases.tsx`、`api.ts`、组件与样式 | 管理员可创建草稿、分片上传六类包并看进度/摘要、推进灰度/激活、执行紧急撤回并回滚；所有操作有审计与权限错误提示；构建产物 `static/` 离线可用 | M1-3、M1-4 | 6 |
| M2 三端自动更新与一键降级回滚 | M2-1 内嵌 CA 与更新配置统一 | `apps/desktop/src/enterprise-ca.ts`、`host-process.ts`、`enterprise-embed.mjs`、`apps/desktop-win7/src/config-loader.js`、`cert-verifier.js`、打包脚本 | 两端更新请求均使用内网 CA 严格校验，错误证书拒绝且归类 `certificate`；不出现关闭校验开关；与 win7 现有证书测试共用向量通过 | M1-4 | 4 |
| M2 三端自动更新与一键降级回滚 | M2-2 桌面主进程策略与协调器改造 | `apps/desktop/src/update-coordinator.ts`、`update-schedule.ts`、`mandatory-update-policy.ts`、`mandatory-update-window.ts`、`main.ts`、`ipc.ts`、`locale.ts` | `action` 矩阵驱动状态机；`allowDowngrade` 与强制降级可用；`faultLock` 在 Host 启动前阻断写入；阻塞 UI 不可跳过；8 种语言文案补齐；现有公网更新测试不回归 | M2-1 | 6 |
| M2 三端自动更新与一键降级回滚 | M2-3 AppImage 原子替换与 DEB 提权安装 | 新增 `apps/desktop/src/appimage-updater.ts`、`deb-updater.ts`、`update-platform-installer.ts`，接入 `linux-distribution.ts` | AppImage 同分区临时文件、双摘要、保留权限、`rename` 原子替换、`.bak` 备份与失败清理全部有自动化模拟测试；DEB `pkexec` 参数数组、失败兜底对话框、复制命令与安装器引导完整；真机 x64/arm64 手动验收通过 | M2-2 | 6 |
| M2 三端自动更新与一键降级回滚 | M2-4 Windows 安装版与便携版更新代理 | 新增 `apps/desktop-win7/src/update-client.js`、`update-policy.js`、`update-installer.js`、`update-helper.ps1`，接入 `main.js`、托盘/菜单与 `build-win7.js` | Win7/10/11 上均可检查、静默下载、双摘要校验、NSIS 静默升级与 `--updated` 行为验证；便携 zip 旁侧暂存、退出后替换与失败恢复通过；断网/只读目录/进程未退出均有明确提示 | M2-1 | 6 |
| M2 三端自动更新与一键降级回滚 | M2-5 回滚全链路联调与验收 | `packages/host/enterprise-server` 回滚事务、三端客户端、门户、测试脚本 | 预置 V0.1.3 故障、V0.1.2 稳定；点击撤回后 60 秒内三端策略全部命中回退并在重启后回到 0.1.2；故障版本无法进入工作区；门户链接切换正确；重复操作幂等 | M1、M2-1~M2-4 | 4 |
| M3 Ed25519 签名热补丁与看门狗自愈 | M3-1 离线签名工具与公钥内嵌 | `scripts/hotfix/build-hotfix.mjs`、密钥文档、客户端 `resources/runtime/enterprise/hotfix-*.pub.pem` 打包注入 | 工具生成确定性 tar.gz、manifest 与有效 Ed25519 签名；篡改任一字节、错误 keyId、错误目标版本、路径穿越/符号链接包全部被拒绝；私钥不进入仓库/镜像/日志 | 维护者离线生成密钥对并登记 keyId | 4 |
| M3 Ed25519 签名热补丁与看门狗自愈 | M3-2 服务端热补丁表、上传与遥测接口 | `schema.ts` v5 热补丁表、`services/hotfix-service.ts`、`http/update-routes.ts`、`http/admin-routes.ts`、`admin-ui` 热补丁标签页 | 管理员可上传三件套、服务端复验签名与摘要、发布/撤回、查看故障率；自动熔断阈值可配置并触发审计；遥测去标识化且索引与清理策略就绪 | M1、M3-1 | 5 |
| M3 Ed25519 签名热补丁与看门狗自愈 | M3-3 客户端验签、overlay 加载与看门狗 | `apps/desktop/src/hotfix-*.ts`、`main.ts`、`host-process.ts`、`dsh-desktop-host` 引导钩子、`apps/desktop-win7/src/hotfix-*.js`、`main.js` | 验签通过补丁写入 `userData/hotfix/<version>/<patchId>/` 并按白名单加载；原始基线目录始终未改；哨兵计数在 15 秒稳定后清零；连续两次启动失败后第 3 次启动自动隔离回退基线并上报遥测；离线补报可用；篡改文件与错误目标版本绝不加载 | M2-2、M3-1、M3-2 | 8 |
| M3 Ed25519 签名热补丁与看门狗自愈 | M3-4 热补丁应急演练 | 测试用故障补丁（如渲染白屏、插件抛错）、回退记录 | 热点场景 V0.1.2 终端免重装加载补丁修复 UI 缺陷；坏补丁在第 3 次启动无感恢复基线并出现在服务端故障列表；管理员一键撤回后下次启动自动失效 | M3-2、M3-3 | 3 |
| M4 内网灰度演练与混沌故障注入测试 | M4-1 灰度发布与回滚演练环境 | `deploy/enterprise-server/verify/` 扩展与演练脚本、离线 bundle | 在隔离内网环境完成 V0.1.2 → canary（指定单位）→ active → V0.1.4 演练；全流程无公网依赖；六类包均可下载安装；离线服务器重启与容器重启数据/制品不丢 | M1–M3 | 4 |
| M4 内网灰度演练与混沌故障注入测试 | M4-2 混沌与故障注入 | 自动化测试与故障注入脚本（断网、磁盘满、损坏包、TLS 错误、进程强杀、数据库锁、Nginx 限流） | 全部混沌用例通过且符合预期错误分类；无数据损坏、无静默失败、无绕过证书/签名校验；坏包与坏热补丁均不生效；可观测日志与审计可定位 | M4-1 | 5 |
| M4 内网灰度演练与混沌故障注入测试 | M4-3 运维手册与发布门槛固化 | `docs/kylin/` 运维手册、发布 checklist、回滚/热补丁 SOP | 管理员可按文档完成离线部署、版本上传、灰度、一键回滚、热补丁签发与撤回、CA 轮换；发布门槛检查表纳入 CI/人工验收 | M4-1、M4-2 | 2 |

### 5.2 风险矩阵

| 风险 | 概率 | 影响 | 缓解与兜底 | 检测与回滚 |
| --- | --- | --- | --- | --- |
| 内网自签 CA 未被更新器信任或校验过严导致全部检查失败 | 高 | 高 | 复用 win7 已验证的 `cert-verifier` 算法；证书链/主机名/有效期测试向量；发布前在真机验证 `latest.yml` 与策略请求；保留非目标主机回退系统默认 `-3` | 错误码 `certificate` 与诊断日志；管理员可临时关闭自动策略只保留手工门户下载（不关闭 TLS 校验） |
| CA 轮换导致旧客户端断连 | 中 | 高 | 客户端先发“旧 CA + 新 CA”双证书束，再切服务端证书，下一版移除旧 CA；绝不通过热补丁改 CA | 发布前证书有效期监控；回滚服务端证书或推送双 CA 客户端 |
| DEB 更新因无 Polkit 认证代理、用户取消或 dpkg 依赖失败而卡住 | 高 | 中 | 参数数组调用 `pkexec`、封装受控助手、错误码细分、图形化兜底对话框与“复制命令/打开软件安装器”、保留已校验 DEB；新包内集成 `/usr/lib/jz-harness/apply-update.sh` | 界面明确展示失败原因与退出码；用户可手工 `dpkg -i`；版本状态保持旧版不误报成功 |
| AppImage 位于只读目录、跨分区或通过解包 AppRun 启动导致原子替换失败 | 中 | 中 | 预检可写性、同分区 `.tmp`、`O_EXCL`、`realpath` 确认、检测 `.mount_*` 与解包启动回退手动下载；`rename` 失败保留 `.bak` | 失败即删除 `.tmp` 并提示；`.bak` 可手工恢复；启动失败计数辅助发现坏版本 |
| Windows NSIS 升级时旧进程未退出或安装器被杀导致半安装 | 中 | 高 | helper 等待 PID 退出带超时，超时直接取消安装不杀进程；NSIS per-user 不改数据目录；安装退出码与 `update-result.json` 记录；失败重启旧版并提示 | 下次启动读取结果弹窗；安装包保留供重试；安装目录可用 `.bak`/旧安装器修复 |
| 绿色便携版替换目录时误删 `userData`、配置或 `ca.pem` | 中 | 高 | 助手只替换应用载荷白名单，明确排除 `userData/portable.flag/win7-client.config.json/ca.pem`；替换前校验目标目录与 PID；失败逆向恢复 `.bak` | 替换前后清单比对；失败恢复旧载荷并保留日志；手工解压兜底 |
| 服务端被入侵或被误写入未签名热补丁导致供应链 RCE | 低 | 极高 | 客户端内置 Ed25519 公钥强验签；清单绑定精确 `targetAppVersion` 与全文件 SHA-256；拒绝二进制/原生扩展/脚本类型；服务端入库也复验；私钥离线保管不落仓库/镜像 | 验签或摘要失败分类拒绝并上报；隔离目录；轮换 keyId 与紧急撤回全部热补丁 |
| 热补丁本身引发白屏/崩溃，或看门狗误判导致正常补丁被隔离 | 中 | 中 | 双条件清零（workspace-ready + 15 秒稳定，正常退出在 workspace-ready 后也算成功）；第 3 次启动前隔离；只读原始基线永不被改；离线遥测落盘补报；服务端自动故障率熔断 | `state.json` 隔离记录与遥测；管理员可撤回补丁；用户无感回退基线；必要时删除 `userData/hotfix` 即可 |
| 强制回滚时故障版本仍写入损坏数据 | 中 | 高 | 启动前策略检查先于 Host 启动；运行中命中则锁任务并停止 Host；阻塞覆盖层无跳过按钮；离线保留最近故障策略缓存；回滚目标版本哈希强校验 | 策略 `faultLock` 日志与 `DesktopUpdateJournal`；服务端审计；回滚完成后症状消失 |
| Schema v5 迁移与并行 Worker 或其他迁移冲突 | 中 | 高 | 实施前确认迁移版本号占用；迁移只追加表与索引、不改旧表；真实 v4 库升级测试 + 失败回滚测试；代码评审检查迁移链顺序 | 启动失败立即回滚事务并保留旧库文件备份；运维可恢复 `data/enterprise.sqlite` 备份 |
| 大文件上传被 Nginx `client_max_body_size`、超时或缓冲打断 | 高 | 中 | 8 MiB 分片、`proxy_request_buffering off`、专用 location 301s–3600s 超时、断点续传与幂等分片重试、24h 过期清理 | 管理端显示 413/409/超时错误并允许续传；Nginx 配置纳入部署校验；自动化集成测试覆盖 |
| 磁盘写满或制品目录损坏 | 中 | 高 | 上传前检查 `statfs` 可用空间（至少 3 倍包体）；下载前客户端检查 2 倍空间；临时文件失败清理；只读不可变制品与定期容量巡检 | 错误码 `insufficient_space`；保留旧激活版与 `.bak`；运维清理 `archived` 与 `.tmp` 过期文件 |
| 门户链接缓存或软链切换失败导致下载旧/故障版本 | 低 | 高 | 门户 HTML 与策略动态读取数据库并 `Cache-Control: no-store`；软链原子替换失败不影响动态路由；下载 URL 带版本校验 | 回滚演练断言门户与策略在 60 秒内一致；软链重建脚本可重复执行 |
| `electron-updater` 降级行为因平台/版本差异不符合预期 | 中 | 高 | Linux 不依赖 electron-updater 降级，走策略与自研安装器；Windows 显式测试 `allowDowngrade=true` + `forceRollbackFrom` + 新版本覆盖安装；保留现有单测并新增降级单测与真机集成 | 集成测试失败则切到自研下载安装器兜底；保留 V0.1.2 手工门户安装入口 |
| Windows 7 SP1/Electron 22 的 TLS、Node 16 与 PowerShell 能力差异 | 中 | 中 | 更新客户端使用 Electron 22 支持的 Node 16 `https`/`crypto`（Ed25519 与 X509Certificate 可用）；helper 只用 PowerShell 5 兼容语法并在 Win7 实机验证，必要时改用内嵌 Node 执行目录替换；不依赖 `Expand-Archive` 等新 cmdlet | 在 Win7 SP1 x64 真机跑完整冒烟；失败自动走手动下载/离线包兜底 |
| 并行 Worker 修改同一 `main.ts`、`schema.ts`、`admin-ui/App.tsx`、`nginx` 配置造成合并冲突 | 高 | 中 | 本计划实施前先冻结相关文件所有者或按 M1/M2/M3 顺序串行合入；迁移版本号与路由注册点集中在末尾；每次合并后运行全量相关测试；本轮仅新增规划文档不触碰任何文件 | 冲突解决后重跑文档与代码校验；里程碑内小步提交，避免大分支长期共存 |

### 5.3 全链路验收测试方案

验收分为四层：服务端单元与接口测试、客户端单元与状态机测试、真机/沙箱集成测试、混沌与演练验收。每个测试条目都要在 M1–M4 对应退出标准中签收，测试数据不得使用真实生产口令或真实私钥。

| 测试 ID | 层级 | 场景与步骤 | 通过断言 | 归属里程碑 |
| --- | --- | --- | --- | --- |
| SRV-01 | 服务端迁移 | 用真实 v4 结构数据库（含用户、公司、通知、审计记录）启动新版本服务 | 自动迁移到 v5；旧数据字节级保留；重复启动幂等；人为破坏迁移事务后回滚且 `user_version` 不变 | M1 |
| SRV-02 | 服务端存储 | 依次创建草稿、上传六类制品（模拟 200MB 流式/分片），检查目录与数据库 | 六类槽位校验通过；临时文件清理；最终文件权限/路径正确；`sha512_base64` 与 `sha256_hex` 与独立 `sha512sum/sha256sum` 一致；镜像体积未变化 | M1 |
| SRV-03 | 服务端上传异常 | 分片乱序、重复分片、分片摘要错误、断点续传、取消、过期、完整文件摘要与声明不符、磁盘空间不足 | 返回稳定错误码；乱序 409 携带期望偏移；重试幂等；失败不产生 `client_release_artifacts` 行与泄露临时文件；续传成功 | M1 |
| SRV-04 | 服务端状态机 | 测试 draft→canary→active→recalled→archived 及所有非法跃迁、缺制品激活、灰度公司过滤、重置允许降级 | 合法跃迁事务原子且写审计；非法跃迁 409；缺六类包激活被拒并列出缺失槽位；灰度只命中白名单单位；通道指针与 `downloads/active` 一致 | M1 |
| SRV-05 | 服务端协议 | 请求 `/updates/latest.yml`、`latest-linux.yml`、`latest-linux-arm64.yml`、`/updates/policy`、`/downloads/`，带/不带 client key 与 Bearer | YAML 结构可被 electron-updater 解析；策略字段与数据库一致；`action` 矩阵逐项断言正确；门户链接与激活版一致；`Cache-Control: no-store`；仅缺少/错误 client key 被拒且不泄露制品路径 | M1 |
| SRV-06 | 服务端下载 | 对安装包发起 HEAD、全量 GET、`Range: bytes=...`、非法范围、`If-None-Match`、重复下载 | HEAD 与 GET 大小一致；206 返回正确 `Content-Range/Accept-Ranges`；越界 416；304 生效；下载内容 SHA-256 与制品表一致；并发 50 连接下内存稳定 | M1 |
| SRV-07 | 服务端紧急回滚 | 激活 V0.1.3 后调用 recall 回滚到 V0.1.2；立即请求 feed、policy、门户；重复调用；同时并发读写 | 单个事务完成；feed 立即返回 0.1.2；policy 对 0.1.3 返回 `force_rollback`/`allowDowngrade`/`faultLock`，对 0.1.2 返回 `none`；门户六链接切到 0.1.2；重复调用幂等；并发下无半状态 | M1/M2 |
| SRV-08 | 服务端热补丁 | 上传合法三件套、篡改 manifest/sig/tar、错误 keyId、未知 target 版本、重复 patchId、发布/撤回、上报大量失败遥测 | 非法包入库即拒；合法包可发布并按目标版本出现在 policy；撤回后立即消失；遥测聚合正确且自动熔断阈值触发审计；日志不含原始 IP/用户名 | M3 |
| CLI-01 | 桌面协调器单元 | 扩展 `update-coordinator.spec.ts`：普通升级、强制升级、强制降级、`allowDowngrade` 切换、下载失败、回退不可跳过、错误证书、摘要不符、断点续传状态 | 状态转移与 `action` 匹配；仅降级场景设置 `allowDowngrade=true`；候选版本与策略严格绑定；旧测试全部通过；无渲染进程可伪造版本/URL | M2 |
| CLI-02 | 桌面 CA 信任 | 用 win7 测试证书夹具构造自签 CA、目标主机成功链、过期叶证书、错误主机名、未知 CA、多根 CA 轮换、非目标主机 | 目标主机合法证书返回 0；所有异常返回 -2；非目标主机返回 -3；无任何关闭校验配置；更新器与下载器路径均覆盖 | M2 |
| CLI-03 | AppImage 安装器 | 模拟同分区可写、只读目录、跨分区、哈希不符、`rename` 失败、备份恢复、`chmod` 保留、`APPIMAGE` 缺失与解包启动 | 仅在全部校验通过后原子替换；失败原文件不变且清理 `.tmp`；保留执行权限；`.bak` 存在；重启拉起使用正确 AppImage 路径；解包启动不尝试替换 | M2 |
| CLI-04 | DEB 安装器 | 模拟 `pkexec` 不存在、用户取消 126、无授权代理 127、摘要复验 65、dpkg 失败、成功、兜底对话框动作 | 参数始终数组传递无 shell 注入；错误码映射准确；失败展示原因与复制命令/打开位置；成功仅重启应用；下载文件保留且校验值可复制 | M2 |
| CLI-05 | Win7 更新代理 | Win7 SP1/10/11 真机：NSIS 静默升级、`--updated`、旧进程未退出超时、安装失败恢复旧版、便携 zip 替换保留 `userData/portable.flag/config/ca.pem`、只读目录 | 升级后可启动新版本；失败自动回到旧版；便携用户数据与配置不丢；只读场景给出手动兜底不静默；TLS 目标主机证书严格校验 | M2 |
| CLI-06 | 故障写入阻断 | 启动时服务端返回 `force_rollback`；运行中策略切为 `force_rollback`；服务端随后离线 | 启动时不启动 Host、不可进入工作区；运行中及时锁任务/停 Host 并弹出不可跳过界面；离线保留封锁与门户地址；只有成功回退或新无故障策略才解除 | M2 |
| CLI-07 | 热补丁验签与加载 | 合法补丁加载 Web 前端与插件 JS；篡改 sig/manifest/tar/文件、错误目标版本、符号链接包、超大包、非法扩展名、错误 keyId | 合法补丁从 `userData/hotfix` 生效且基线文件哈希未变；所有非法场景拒绝加载、隔离/记日志、不上报敏感信息 | M3 |
| CLI-08 | 看门狗自愈 | 注入启动白屏/崩溃两次，第 3 次启动；正常稳定 15 秒；15 秒内正常退出；`state.json` 损坏；离线遥测补报 | 第 1、2 次保留计数尝试；第 3 次自动隔离并回退原始基线零人工干预；稳定或 workspace-ready 正常退出清零；损坏状态不锁死基线；联网后补报成功 | M3 |
| E2E-01 | 离线部署集成 | 断网环境用 `build-offline-bundle.mjs` 生成 bundle，`load-and-deploy.sh` 启动，完成后台风管控上传 V0.1.2/V0.1.3，三端客户端安装并检查更新 | 无公网访问全程成功；镜像与 bundle 校验通过；三端更新/安装到 V0.1.3；服务器与容器重启后版本、制品、审计仍在 | M1/M2/M4 |
| E2E-02 | 灰度与回滚演练 | 配置指定单位灰度 V0.1.3，验证非白名单仍拿 V0.1.2；全量激活后模拟致命 Bug，点击紧急撤回回滚 V0.1.2；观察三端与门户 | 灰度范围准确；回滚后 60 秒内策略/门户一致；V0.1.3 终端进入阻塞回退并成功降级；V0.1.2 终端不受影响；数据无损坏；审计完整 | M2/M4 |
| E2E-03 | 热补丁故障演练 | V0.1.2 终端加载 P1 修复前端 Bug；另有 P2 故障补丁导致白屏，第 3 次启动隔离；管理员撤回 P1 后下次启动失效 | P1 无需重下全量包即生效；P2 自动回退基线并上报故障；自动熔断可触发；撤回后客户端恢复原基线且无残留 | M3/M4 |
| CHAOS-01 | 混沌故障注入 | 下载中断/断网/404/摘要不符/磁盘满/服务器 500/数据库锁/上传中断/证书错误/进程强杀 | 客户端不崩溃、不误装、不静默失败；错误分类准确可读；临时文件与半成品清理；服务端事务与上传状态可恢复；无安全校验绕过 | M4 |
| CHAOS-02 | 性能与容量 | 50–100 台并发检查与下载 200MB 包、同时管理端上传、策略轮询；运行 24 小时稳定观察 | 服务端内存/文件句柄稳定；Nginx 无 413/502；SQLite WAL 无锁超时；下载速率满足内网带宽分级；日志/审计不异常膨胀 | M4 |

### 5.4 下一阶段实施顺序与协作边界

实施时建议严格按依赖顺序合并：先由 M1 负责人在独立分支完成 schema v5、release/hotfix 表与迁移测试，再合入路由与管理后端，随后合入 Nginx 与部署卷配置，最后合入管理后台页面；M2 在 M1 接口稳定后先完成 CA 与协调器单测，再并行推进 Linux 安装器与 Windows 更新代理，最后统一做一键回滚联调；M3 在 M2 阻塞 UI 稳定后接入热补丁验签与看门狗；M4 只在 M1–M3 全部退出标准通过后占用隔离内网环境演练。考虑到其他并行 Worker 正在需求 7/11/12 上修改同一工作区，实施阶段必须遵守文件级串行或先合并先行者再变基的约定，尤其避免同时改写 `apps/desktop/src/main.ts`、`packages/host/enterprise-server/src/db/schema.ts`、`packages/host/enterprise-server/admin-ui/src/App.tsx`、`deploy/enterprise-server/nginx-harness.jz.conf` 与 `apps/desktop-win7/src/main.js`；所有新能力默认通过独立新文件与窄接口接入，降低交叉冲突面。文档与运维交付物在 M4 同步补齐，但不包含任何关闭证书校验、跳过签名验证或绕过管理员权限的“快捷开关”，这是整套内网更新与应急止血体系的底线。
