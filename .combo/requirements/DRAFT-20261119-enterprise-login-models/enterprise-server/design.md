# 技术方案 —— enterprise-server（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~enterprise-server-D2~~ …`），下面写原因。

## 不变约束

1. R13：上游模型 key 只保存在内网服务器上，任何返回给客户端的响应、安装包和客户端本地文件里都不出现（PRD §5.3）（落实：`enterprise-server-D3`、`enterprise-server-D5`、`shared-D3`、`shared-D6`；验证：`enterprise-server-T35`、`enterprise-server-T40`、`enterprise-server-T44`、`enterprise-server-T69`、`enterprise-server-T76`）
2. R11：网关只受理同时带有合法用户令牌和内置 key 的请求，只带内置 key 的请求一律拒绝（PRD §5.3、§11）（落实：`enterprise-server-D3`、`shared-D3`；验证：`enterprise-server-T33`、`enterprise-server-T43`）
3. R23：客户端不把密码写入磁盘或日志，本机只保存刷新令牌（PRD §5.2、§11）（本模块不负责客户端本机存储，由 `account` 模块与 `shared-D5` 落实；服务端侧不保存、不记录明文密码由 `enterprise-server-D2` 落实，`enterprise-server-T14` 验证）
4. R15：用户只能看到和使用可见范围内的模型，越权请求被后台拒绝（PRD §5.2、§5.5；Q3）（落实：`enterprise-server-D3`、`enterprise-server-D5`、`shared-D3`、`shared-D6`；验证：`enterprise-server-T34`、`enterprise-server-T37`、`enterprise-server-T42`、`enterprise-server-T46`、`enterprise-server-T60`、`enterprise-server-T68`）
5. R33：仓库中提交的文件不含真实的认证地址、网关地址和内置 key（PRD §5.3）（本模块不负责安装包注入，由 `desktop-app` 模块与 `shared-D4` 落实；本模块提交的 `deploy/enterprise-server/enterprise-server.env.example` 只含占位示例）
6. R34：用户界面不显示、不要求填写网关地址和 key（PRD §5.3）（本模块不负责客户端设置界面，由 `model-access` 模块与 `shared-D4` 落实）
7. R61：全新安装后使用登录、对话、工具调用的全过程不访问任何公网地址（PRD §5.1）（本模块不负责客户端打包组合，由 `app-boot` 模块落实；本模块同端口管理网页在 `enterprise-server-D6` 保证静态资源全本地打包、零公网外链）
8. R74：发布的桌面、Web、headless 组合中没有 `danger-full-access` 权限预设，任何途径都选不到它（PRD §6.1；Q36）（属于第二批 `tool-execution` 模块；本模块服务端 profile 不挂载任何工具或权限预设）
9. R83：被系统策略锁定的字段，用户的 profile、home 补丁和 `--patch` 都改不了（PRD §6.2）（属于第二批 `app-boot` 模块；本模块为服务端 profile，不适用客户端系统策略）
10. R100：一期改动不改变 agent 循环与会话事件格式，升级前保存的会话在新版本中照常打开（PRD §1.3）（本模块不挂载也不修改 `agent-loop` 与 `session`，见 `enterprise-server-D1`、`shared-D8`）

## 边界

- 这个模块管：内网后台服务的进程启动与 `enterprise-server` profile 组合、systemd 常驻配置、SQLite 关系库与迁移、用户认证（登录、刷新令牌轮换、退出吊销、首次强制改密、失败锁定）、网关双重鉴权与按可见范围过滤的模型列表、OpenAI 兼容推理代理（含 SSE 流式转发与上游 key 注入）、管理员后台 API（用户与 CSV 批量导入、模型与可见范围、多把内置 key、安全参数设置）以及同端口管理后台 Web 页面。
- 这个模块不管：客户端登录界面与本机刷新令牌存储（`account`）、客户端模型轮询与缓存（`intranet-gateway`）、安装包内嵌配置注入（`desktop-app` / `app-boot`）、客户端模型选择器与默认模型记忆（`model-access`）、TLS 证书签发与内网 CA 管理（运维提供证书或前置反向代理）、插件源与技能管理（二期）、LDAP 对接（不做）。
- 允许依赖：`@deepseek-ai/cordis`、`@deepseek-ai/schemastery`、`@deepseek-ai/cordis-plugin-timer`、`@deepseek-ai/dsh-host-webserver`、`@deepseek-ai/dsh-brand`、`@deepseek-ai/dsh-home-paths` 与 Node 内置模块（`node:sqlite`、`node:crypto`、`node:http`、`node:fs/promises`、`node:path`）；不依赖任何 agent、session、tools、LLM 路由或客户端 UI 包。
- 这些改动要触发下游复查：`shared-D1` 错误码表、`shared-D2` 认证接口响应字段与令牌声明、`shared-D3` 网关鉴权头与 `/v1/models` 模型能力字段（改动需复查 `account`、`intranet-gateway`、`model-access`）。

## enterprise-server-D1 `packages/host/enterprise-server` + `packages/bundle/enterprise-server`：进程启动、profile 组合、数据库初始化与 systemd 常驻

- 需求：R1、R2、R17、R105

### 调用链

```
systemd (dsh-enterprise-server.service)
  -> dsh --profile enterprise-server   apps/cli/src/bin.ts
    -> runProfile                      apps/cli/src/profile-boot.ts:273
      -> normalizeShippedProfile       packages/boot/app-boot/src/profile.ts:598   (读 PROFILE_TEMPLATES['enterprise-server'])
        -> PROFILE_TEMPLATES           packages/util/official-bundles/src/bundles.ts:10   <- 这里改（新增 enterprise-server 模板）
      -> bundle cordis.patch.yml       packages/bundle/enterprise-server/cordis.patch.yml <- 新建（独立组合，不叠 dsh-base）
        -> WebServer#[Service.init]    packages/host/webserver/src/index.ts:528           (复用，绑定单端口 HTTP/HTTPS)
        -> EnterpriseServer#[Service.init]  packages/host/enterprise-server/src/index.ts  <- 新建
          -> openEnterpriseDb          packages/host/enterprise-server/src/db/schema.ts   <- 新建（BEGIN IMMEDIATE 建表、user_version、初始 admin 与 settings）
```

### 改什么

1. **新建服务端插件包 `packages/host/enterprise-server`（`@deepseek-ai/dsh-enterprise-server`）**：
   - `EnterpriseServer` 继承 Cordis `Service`，`inject = ['webServer', 'timer']`，对外不暴露业务给客户端插件。
   - 配置项经 Schemastery 校验（遵守 AGENTS.md"插件不硬编码可调参数"）：
     - `dbPath: string`（必填，默认由 bundle 从 `process.env.DSH_ENTERPRISE_DB_PATH` 或 `dshHomePath('enterprise-server/enterprise.sqlite')` 注入，测试可传 `:memory:` 或临时路径）
     - `bootstrapAdminUsername: string`（默认 `'admin'`）
     - `bootstrapAdminPassword?: string`（首次空库初始化必填；非空库忽略；若空库且未提供则启动失败并报错，不生成弱默认密码）
     - `upstreamTimeoutMs: number`（默认 `30000`）
     - `maxJsonBodyBytes: number`（默认 `2097152`，2 MiB）
     - `maxCsvBodyBytes: number`（默认 `10485760`，10 MiB）
     - `cleanupIntervalMs: number`（默认 `3600000`，1 小时）
     - `adminStaticDir?: string`（默认指向本包内置的 `dist-admin/`）
     - `clock?: () => number`（可选，仅用于测试注入可调时钟，默认 `Date.now`）
   - 生命周期：在 `ctx.effect` 内打开数据库、注册全部路由与 fallback、启动 `refresh_tokens` 过期清理定时器；卸载时按反序停止定时器、摘除路由、关闭 `DatabaseSync`。
2. **新建独立 bundle 包 `packages/bundle/enterprise-server`（`@deepseek-ai/dsh-enterprise-server-bundle`）**：
   - 参照 `packages/bundle/sdk-minimal/cordis.patch.yml:1-3`，不叠加 `dsh-base`，只插入 3 行：`@deepseek-ai/cordis-plugin-timer`、`@deepseek-ai/dsh-host-webserver`、`@deepseek-ai/dsh-enterprise-server`。
   - `webserver` 配置从环境变量读取 `DSH_ENTERPRISE_HOST`（默认 `127.0.0.1`；注意 `WebServer.Config` 在 `packages/host/webserver/src/index.ts:358-366` 拒绝 `0.0.0.0`/`::` 通配地址，部署时填本机内网网卡 IP 或 `127.0.0.1` 配反代）、`DSH_ENTERPRISE_PORT`（默认 `8443`）、可选 `DSH_ENTERPRISE_TLS_CERT` 与 `DSH_ENTERPRISE_TLS_KEY`（两者都提供时启用原生 HTTPS，见 `packages/host/webserver/src/index.ts:89-94,369-372`）。
3. **注册 shipped profile 与门禁同步**：
   - `packages/util/official-bundles/src/bundles.ts:10` 的 `PROFILE_TEMPLATES` 新增 `'enterprise-server': { bundles: ['@deepseek-ai/dsh-enterprise-server-bundle'] }`。
   - `apps/cli/package.json:23` 的 `dependencies` 新增 `@deepseek-ai/dsh-enterprise-server-bundle`。
   - `docs/architecture.md:43` 的 shipped profiles 列表补充 `enterprise-server`。
   - `scripts/product-package-policy.ts:18` 的 `PRODUCT_PACKAGE_POLICY` 登记 `packages/host/enterprise-server` 与 `packages/bundle/enterprise-server`（`category: 'optional'`，原因：仅由 `enterprise-server` 服务端 profile 挂载）。
   - 不新增任何 `package.json#bin` 或 `#!` 可执行脚本，`scripts/verify-application-entrypoints.ts:182` 的门禁直接通过。
4. **systemd unit 模板与环境文件示例**：
   - 新建 `deploy/enterprise-server/dsh-enterprise-server.service`：`Type=simple`、`User=dsh-server`、`UMask=0077`、`WorkingDirectory=/var/lib/dsh-enterprise-server`、`EnvironmentFile=/etc/dsh-enterprise-server/env`、`ExecStart=/usr/bin/env dsh --profile enterprise-server`、`Restart=always`、`RestartSec=3`、`WantedBy=multi-user.target`。
   - 新建 `deploy/enterprise-server/enterprise-server.env.example`：仅含变量名与占位说明（不含真实地址、密码或 key，满足 R33）。
5. **没动的相关模块和原因**：`packages/host/webserver` 和 `packages/storage/storage-sqlite` 不做任何修改，前者直接复用，后者只支持 KV 单元存储、不适合本服务的关系表与事务更新。

### 契约

- 启动与退出：空库首次启动建表、写入 `must_change_password=1` 的初始管理员与默认 `settings`（`shared-D6`）后开始监听；`PRAGMA user_version > ENTERPRISE_SERVER_SCHEMA_VERSION` 时立即以非 0 退出码退出、在 stderr 打印库版本与程序版本且不修改文件（`enterprise-server-T3`）；两进程并发启动同一数据目录与端口时，靠 `BEGIN IMMEDIATE` 与 `WebServer` 端口独占保证只有一个进程成功启动（`enterprise-server-T5`）。
- 任务：启动时和每 `cleanupIntervalMs`（默认 1 小时）清理 `revoked_at` 或 `last_used_at` 超过过期时间加 7 天的 `refresh_tokens` 行；任务幂等，失败记录日志但不退出进程。

### 数据与迁移

全部表结构、索引、默认值与版本规则见 `shared-D6`，此处不重复。打开文件前参照 `packages/storage/storage-sqlite/src/schema.ts:42-49` 以 `0700` 创建父目录、`open(path, 'wx', 0o600)` 创建库文件，避免首次建库权限过宽。

## enterprise-server-D2 `packages/host/enterprise-server`：公共认证路由、密码存储、令牌签发与锁定

- 需求：R5、R6、R7、R8、R9、R10、R17、R105

### 调用链

```
POST /auth/{login,refresh,logout,change-password}
  -> WebServer#match                      packages/host/webserver/src/index.ts:655
    -> AuthRouter#handle                  packages/host/enterprise-server/src/http/auth-routes.ts    <- 新建
      -> AuthService#{login,refresh,logout,changePassword}
                                          packages/host/enterprise-server/src/services/auth-service.ts <- 新建
        -> verifyPassword / hashPassword  packages/host/enterprise-server/src/crypto/password.ts     <- 新建
        -> signJwt / verifyJwt            packages/host/enterprise-server/src/crypto/jwt.ts          <- 新建
        -> EnterpriseDb (BEGIN IMMEDIATE) packages/host/enterprise-server/src/db/repository.ts       <- 新建
```

### 改什么

1. **路由注册**：通过 `webServer.register({ kind: 'exact', path, handler })`（`packages/host/webserver/src/index.ts:445`）在 `ctx.effect` 内注册 `/auth/login`、`/auth/refresh`、`/auth/logout`、`/auth/change-password` 四条路由，另注册 `{ kind: 'prefix', path: '/auth', handler }` 兜底返回 JSON 404，避免落入管理页面 fallback。
2. **密码存储与校验（R17）**：
   - 使用 `node:crypto` 的 `scrypt`（`N=16384, r=8, p=1`，16 字节随机盐，64 字节派生密钥），格式 `scrypt$16384$8$1$<saltHex>$<hashHex>`，比对用 `crypto.timingSafeEqual`。
   - 用户名不存在时仍执行一次固定哑哈希的 `scrypt`，避免时间侧信道区分用户名是否存在（`enterprise-server-T7`）。
   - 请求体解析后不打印请求体或密码字段；任何日志器均屏蔽 `password`、`oldPassword`、`newPassword`、`refreshToken`、`accessToken` 字段（`enterprise-server-T14`、`enterprise-server-T20`）。
3. **登录与失败锁定（R7、R8、R5、R6）**：
   - 校验次序：先解析 JSON 校验 `username`、`password` 非空（否则 400 `invalid_request`）→ 查 `users` → 用户不存在返回 401 `invalid_credentials` 且不写库 → `status === 'disabled'` 返回 403 `account_disabled` → 检查 `locked_until !== null && locked_until > now`，在锁定期内返回 423 `account_locked` 与 `retryAfterSeconds = Math.ceil((locked_until - now) / 1000)` → 校验密码。
   - 密码错误：在 `BEGIN IMMEDIATE` 事务中执行 `failed_attempts = failed_attempts + 1`，读当前 `settings.lock_threshold` 和 `settings.lock_seconds`，达到上限则写 `locked_until = now + lock_seconds * 1000`（防止并发登录丢失失败计数，`enterprise-server-T13`、`enterprise-server-T53`），返回 401 `invalid_credentials`。
   - 密码正确：在 `BEGIN IMMEDIATE` 事务中清零 `failed_attempts = 0, locked_until = NULL`。若 `must_change_password === 1`，只签发 `scope: 'password-change'` 的 JWT，不写 `refresh_tokens`，响应不含 `refreshToken`（`enterprise-server-T11`）；否则签发 `scope: 'full'` JWT + 新 `refresh_tokens` 行，返回完整 `TokenSet`（`shared-D2`）。
4. **刷新轮换与并发保护（R9、R5、R105）**：
   - 计算提交 `refreshToken` 的 SHA-256 哈希；在 `BEGIN IMMEDIATE` 事务内查 `refresh_tokens` 关联 `users`：
     - 不存在或 `revoked_at !== null` → 401 `refresh_token_invalid`（`enterprise-server-T16`、`T20`）。
     - `user.status !== 'active'` → 403 `account_disabled`（`enterprise-server-T19`）。
     - `last_used_at + refresh_ttl_seconds * 1000 <= now` → 401 `refresh_token_invalid`（过期同样吊销，不签新令牌，`enterprise-server-T18`）。
     - 合法 → 原子更新旧行 `revoked_at = now, replaced_by = newId` 并插入新行，签发新 `accessToken` 与 `refreshToken`（`enterprise-server-T15`、`T21`）。
5. **退出吊销与并发退出/刷新（R10）**：
   - `POST /auth/logout` 校验 `refreshToken` 非空字符串（缺字段 400 `invalid_request`，`enterprise-server-T25`）。
   - 在 `BEGIN IMMEDIATE` 事务内按 `token_hash` 查找：若不存在或已吊销直接 204（幂等，`enterprise-server-T23`、`T24`）；若存在，将本行及沿 `replaced_by` 链派生的后继行一并标记 `revoked_at = now`，确保并发 `logout` 与 `refresh` 结束后不存在仍可用的刷新令牌（`enterprise-server-T26`），且只影响本设备、不影响同一用户其他行（`enterprise-server-T22`）。
6. **强制改密与主动改密（R6）**：
   - 校验 `Authorization: Bearer <jwt>`（允许 `scope` 为 `password-change` 或 `full`），比对 `status === 'active'` 和 `tv === user.token_version`。
   - `oldPassword === newPassword` 返回 400 `password_unchanged`（`enterprise-server-T28`）；`oldPassword` 校验失败按登录规则计一次 `failed_attempts` 并返回 401 `invalid_credentials`（`enterprise-server-T29`）。
   - 在 `BEGIN IMMEDIATE` 事务内二次核对 `user.token_version === claims.tv`（并发改密时后到方返回 409 `conflict`，`enterprise-server-T31`），更新 `password_hash`、`must_change_password = 0`、`token_version = token_version + 1`，吊销该用户既有 `refresh_tokens`，签发新的 `scope: 'full'` `TokenSet`（`enterprise-server-T27`、`T30`）。

### 契约

- 接口：全部请求/响应字段、JWT 声明、刷新令牌格式与错误码严格遵守 `shared-D1` 与 `shared-D2`。
- 内部类型：用户 ID 使用 `Branded<'EnterpriseUserId'>`（`packages/util/brand/src/index.ts:18`），客户端密钥 ID 使用 `Branded<'ClientKeyId'>`，避免跨函数误传裸 `string`。

### 数据与迁移

读写 `users`、`refresh_tokens`、`settings` 三张表，结构见 `shared-D6`，无新增表或列。

## enterprise-server-D3 `packages/host/enterprise-server`：网关双重鉴权、模型列表与流式推理代理

- 需求：R5、R11、R12、R13、R14、R15、R16、R103、R104

### 调用链

```
GET /v1/models | POST /v1/chat/completions
  -> WebServer#match                      packages/host/webserver/src/index.ts:655
    -> GatewayRouter#handle               packages/host/enterprise-server/src/http/gateway-routes.ts  <- 新建
      -> authenticateGatewayRequest       packages/host/enterprise-server/src/http/gateway-guard.ts   <- 新建（先验内置 key，再验用户 JWT）
      -> ModelService#listVisibleForUser  packages/host/enterprise-server/src/services/model-service.ts <- 新建（只读 SQL）
      -> ProxyService#proxyChatCompletion packages/host/enterprise-server/src/services/proxy-service.ts <- 新建（现读上游 key + 流式透传）
        -> fetch(upstreamUrl)             Node global fetch
```

### 改什么

1. **网关路由注册**：在 `ctx.effect` 内通过 `webServer.register`（`packages/host/webserver/src/index.ts:445`）注册 `exact` 路由 `/v1/models`、`/v1/chat/completions`，并注册 `prefix` 路由 `/v1` 返回 JSON 404。
2. **双重鉴权中间件（R11、R5、R104）**：
   - 第一步校验 `X-DSH-Client-Key`：缺头或查 `client_keys WHERE key_hash = sha256(key) AND status = 'active'` 无命中 → 401 `client_key_invalid`，直接中止（`enterprise-server-T33`、`T75`）。
   - 第二步校验 `Authorization: Bearer <jwt>`：缺头或签名无效 → 401 `unauthorized`；`exp <= now` → 401 `token_expired`；查 `users`：`status !== 'active'` → 403 `account_disabled`（`enterprise-server-T43`、`T58`）；`token_version !== tv` → 401 `unauthorized`；`scope !== 'full'` → 403 `password_change_required`（`enterprise-server-T11`）。
   - 保持 `GET /v1/models` 严格只读：不在此路由更新 `client_keys.last_used_at`（满足 `enterprise-server-T38` 不写任何数据的要求）；`last_used_at` 仅在 `POST /v1/chat/completions` 鉴权通过后按节流（每把 key 至少间隔 60 秒）更新。
3. **模型列表 `GET /v1/models`（R12、R15、R16、R13）**：
   - 单条只读 SQL 查询 `models`：`status = 'online'` 且满足三选一可见范围：`visibility = 'all'`，或 `visibility = 'departments'` 且 `model_grants` 存在 `(model_id, 'department', user.department)`，或 `visibility = 'users'` 且 `model_grants` 存在 `(model_id, 'user', user.id)`；按 `models.id ASC` 排序。
   - 序列化为 `shared-D3` 规定的 OpenAI list 响应，仅输出 `id`、`object`、`displayName`（非空时）、`contextLength`、`maxOutputTokens`（非空时）、`capabilities`；绝不输出 `default`、`upstream_base_url`、`upstream_api_key`、`upstream_model`（`enterprise-server-T32`、`T35`、`T37`）。
4. **推理代理 `POST /v1/chat/completions`（R103、R13、R14、R15）**：
   - 读取并校验 JSON 请求体（受 `maxJsonBodyBytes` 限制），提取 `model` 字段（缺或非字符串返回 400 `invalid_request`, `field: 'model'`）。
   - 按 `model` 与当前 `user` 做可见范围与 `status = 'online'` 校验；不存在、已下线或无权限统一返回 403 `model_not_permitted`，不访问上游（`enterprise-server-T42`、`T46`）。
   - 每次请求现读该模型行的 `upstream_base_url`、`upstream_api_key`、`upstream_model`（不缓存上游 key，管理员改 key 后下一次请求立即生效，`enterprise-server-T45`）。
   - 构造上游请求：目标地址 `${upstream_base_url.replace(/\/+$/, '')}/chat/completions`，请求体原样保留仅将 `model` 替换为 `upstream_model`；请求头只发 `Content-Type: application/json`、`Accept`（透传或按 `stream` 设为 `text/event-stream`）和 `Authorization: Bearer ${upstream_api_key}`，不透传客户端的 `Authorization`、`X-DSH-Client-Key`、`Cookie`。
   - 超时与取消：绑定 `req.on('close', ...)` 与 `upstreamTimeoutMs` 到同一个 `AbortController`，客户端断开立即取消上游请求，避免资源泄漏。
   - **流式转发（`stream: true`）**：上游返回 2xx 后立即写 `200` 与 `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`、`X-Accel-Buffering: no`，调用 `res.flushHeaders()`；循环 `reader.read()` 收到一块立刻 `res.write(chunk)` 并在返回 `false` 时等待 `drain`，全程不缓冲整段响应（`packages/host/webserver/src/index.ts:248` 的 gzip 过滤器已跳过 `text/event-stream`；`enterprise-server-T40`、`T48`）。若流式输出已开始后上游中断或报错，写 `data: {"error":{"code":"upstream_error","message":"上游模型服务异常"}}\n\ndata: [DONE]\n\n` 后结束响应。
   - **非流式转发（`stream: false` 或缺省）**：上游 2xx 时透传状态码 `200` 与 JSON 响应体（`enterprise-server-T41`）。
   - **上游错误处理（R13）**：上游返回非 2xx、连接失败或超时，一律返回 502 `upstream_error`（`shared-D1`），响应头与响应体绝不包含上游原始错误体、上游地址或上游 key（`enterprise-server-T44`）。

### 契约

- 接口：严格遵守 `shared-D1` 与 `shared-D3`；并发多条流式请求各自持有独立的 `AbortController` 与 `ReadableStreamDefaultReader`，不共享缓冲区（`enterprise-server-T48`）。

### 数据与迁移

只读 `models`、`model_grants`、`users`、`client_keys`（仅 `POST /v1/chat/completions` 节流更新 `client_keys.last_used_at`），表结构见 `shared-D6`。

## enterprise-server-D4 `packages/host/enterprise-server`：管理后台接口——管理员登录、用户管理与 CSV 批量导入

- 需求：R2、R3、R4、R5、R6、R7、R17、R102

### 调用链

```
POST /admin/api/login | /admin/api/users/*
  -> WebServer#match                      packages/host/webserver/src/index.ts:655
    -> AdminRouter#handle                 packages/host/enterprise-server/src/http/admin-routes.ts   <- 新建
      -> authenticateAdminRequest         packages/host/enterprise-server/src/http/admin-guard.ts    <- 新建（校验 full JWT + role === 'admin'）
      -> UserAdminService                 packages/host/enterprise-server/src/services/user-admin-service.ts <- 新建
      -> parseUserCsv                     packages/host/enterprise-server/src/csv/user-csv.ts        <- 新建（RFC 4180 解析）
        -> EnterpriseDb (BEGIN IMMEDIATE) packages/host/enterprise-server/src/db/repository.ts
```

### 改什么

1. **管理员登录与鉴权（R2）**：
   - `POST /admin/api/login`：复用 `AuthService#login` 的密码校验与锁定逻辑（管理员同样受失败锁定保护，`enterprise-server-T53`），额外要求 `user.role === 'admin'`；普通用户提交正确密码返回 403 `admin_required` 且不签发令牌（`enterprise-server-T50`）。支持同一管理员多端并发登录（`enterprise-server-T52`）。
   - 其余 `/admin/api/*` 路由统一过 `authenticateAdminRequest`：要求 `Authorization: Bearer <jwt>`，`scope === 'full'`、`status === 'active'`、`token_version === tv` 且 `role === 'admin'`；过期返回 401 `token_expired`（`enterprise-server-T51`），非管理员返回 403 `admin_required`（`enterprise-server-T50`）。
2. **用户 CRUD、重置密码、停用启用与解锁（R3、R4、R5、R6、R7）**：
   - `GET /admin/api/users`：返回用户列表（支持 `?q=` 按用户名/账户名/公司/部门过滤），字段含 `id`、`username`、`displayName`、`company`、`department`、`role`、`status`、`mustChangePassword`、`lockedUntil`、`createdAt`、`updatedAt`，不含 `password_hash`。
   - `POST /admin/api/users`：校验 `username`、`displayName`、`company`、`department`、`password` 五个必填非空字符串（缺任一项返回 400 `invalid_request` 与对应 `field`，`enterprise-server-T55`），`role` 可选默认 `'user'`；哈希密码后以 `must_change_password = 1` 写入，捕获 `UNIQUE` 冲突返回 409 `username_taken`（`enterprise-server-T54`、`T56`、`T62`），成功返回 201。
   - `PATCH /admin/api/users/:id`：可修改 `displayName`、`company`、`department`、`role`；用户不存在返回 404 `not_found`；改部门后该用户下次请求 `/v1/models` 即按新部门生效（`enterprise-server-T60`）。
   - `POST /admin/api/users/:id/reset-password`：校验新 `password` 非空；在 `BEGIN IMMEDIATE` 事务内写入新哈希、`must_change_password = 1`、`token_version = token_version + 1`、`failed_attempts = 0`、`locked_until = NULL`，并吊销该用户全部 `refresh_tokens`（`enterprise-server-T57`）。
   - `POST /admin/api/users/:id/status`：请求体 `{"status":"active"|"disabled"}`。停用时在 `BEGIN IMMEDIATE` 事务内检查：若目标是管理员且当前 `status='active' AND role='admin'` 的数量 `<= 1`，拒绝并返回 409 `last_admin`（`enterprise-server-T61`）；否则更新 `status='disabled'` 并吊销该用户全部 `refresh_tokens`（`enterprise-server-T58`）。
   - `POST /admin/api/users/:id/unlock`：清零 `failed_attempts = 0, locked_until = NULL`（`enterprise-server-T59`）。
3. **CSV 批量导入（R102）**：
   - `POST /admin/api/users/import`：接受 `Content-Type: text/csv`（或 `application/json` `{ "csv": "..." }`），大小受 `maxCsvBodyBytes` 限制。
   - `parseUserCsv` 去除可选 UTF-8 BOM，按 RFC 4180 解析双引号转义与 `\r\n`/`\n`。校验表头必须包含 `username`、`displayName`、`company`、`department`、`password` 五列（列顺序不限，忽略首尾空白）；缺少任一列直接返回 400 `invalid_request` 且 `field` 写明缺的列名，不创建任何用户（`enterprise-server-T65`）。
   - 跳过纯空行；只有表头时返回 200 `{ created: 0, failed: 0, errors: [] }`（`enterprise-server-T65`）。
   - 逐行独立插入（单行出错不影响其余行）：缺必填字段记 `{ line, username, code: 'invalid_request', field }`；`UNIQUE` 冲突记 `{ line, username, code: 'username_taken' }`；成功行写入 `must_change_password = 1`。返回 200 `{ created, failed, errors }`（`enterprise-server-T63`、`T64`、`T66`、`T67`）。

### 契约

- 接口：除 `shared-D1` 已列出的错误码外，管理后台专用接口额外使用 `last_admin`（409，停用最后一个活跃管理员）与 `not_found`（404，目标资源不存在）；两者仅出现在 `/admin/api/*`，不会出现在客户端接口。

### 数据与迁移

读写 `users`、`refresh_tokens` 表，结构见 `shared-D6`。

## enterprise-server-D5 `packages/host/enterprise-server`：管理后台接口——模型管理、内置 key 与系统设置

- 需求：R7、R12、R13、R14、R15、R16、R104、R105

### 调用链

```
/admin/api/{models,client-keys,settings}/*
  -> WebServer#match                      packages/host/webserver/src/index.ts:655
    -> AdminRouter#handle                 packages/host/enterprise-server/src/http/admin-routes.ts
      -> authenticateAdminRequest         packages/host/enterprise-server/src/http/admin-guard.ts
      -> ModelAdminService                packages/host/enterprise-server/src/services/model-admin-service.ts  <- 新建
      -> ClientKeyService                 packages/host/enterprise-server/src/services/client-key-service.ts   <- 新建
      -> SettingsService                  packages/host/enterprise-server/src/services/settings-service.ts     <- 新建
        -> EnterpriseDb (BEGIN IMMEDIATE) packages/host/enterprise-server/src/db/repository.ts
```

### 改什么

1. **模型管理（R12、R13、R14、R15、R16）**：
   - `GET /admin/api/models` 与 `GET /admin/api/models/:id`：返回模型配置与 `grants`（部门名数组或用户 ID 数组），绝不回显 `upstreamApiKey`，只返回 `upstreamApiKeySet: true` 与 `upstreamApiKeyLast4`（末 4 位掩码，不足 4 位返回 `****`；`enterprise-server-T69`）。
   - `POST /admin/api/models`：严格白名单校验请求字段（出现 `default` 等未允许字段立即返回 400 `invalid_request` 与 `field: 'default'`，`enterprise-server-T73`）。校验：`id` 非空、`upstreamBaseUrl` 为合法 `http:`/`https:` URL、`upstreamApiKey` 非空、`upstreamModel` 非空（缺省取 `id`）、`contextLength` 为正整数、`maxOutputTokens` 可选正整数、`capabilities`（`tools`/`image`/`reasoning` 布尔值）、`status`（`online`|`offline`，默认 `online`）、`visibility`（`all`|`departments`|`users`）、当 `visibility !== 'all'` 时 `grants` 为非空字符串数组（`enterprise-server-T71`）。在 `BEGIN IMMEDIATE` 事务内写入 `models` 与 `model_grants`，主键冲突返回 409 `model_exists`（`enterprise-server-T68`、`T72`），成功返回 201。
   - `PATCH /admin/api/models/:id`：同样拒绝 `default` 等未知字段（`enterprise-server-T73`）；请求体未传 `upstreamApiKey` 时保留原值不变（`enterprise-server-T70`）；传入非空 `upstreamApiKey` 时立即更新（`enterprise-server-T45`）；在 `BEGIN IMMEDIATE` 事务内同步更新 `models` 与重建 `model_grants`，保证并发修改原子落盘（`enterprise-server-T74`）。
   - `DELETE /admin/api/models/:id`：删除模型及级联 `model_grants`，不存在返回 404 `not_found`。
2. **内置 key 管理（R104、R13）**：
   - `GET /admin/api/client-keys`：返回全部 key 的 `id`、`name`、`last4`、`status`、`createdAt`、`lastUsedAt`，不含明文与哈希（`enterprise-server-T76`）。
   - `POST /admin/api/client-keys`：校验 `name` 非空（否则 400 `invalid_request`, `field: 'name'`，`enterprise-server-T85`）；生成 `dsh_ck_` + 32 字节随机 base64url，只把 SHA-256 `key_hash` 与 `last4` 写入 `client_keys`，在 201 响应中一次性返回明文 `key`（`enterprise-server-T76`）。支持多把有效 key 并存（`enterprise-server-T75`）。
   - `POST /admin/api/client-keys/:id/disable`：在 `BEGIN IMMEDIATE` 事务内查找 `id`（不存在返回 404 `not_found`，`enterprise-server-T85`）；若已 `disabled` 直接返回 200（幂等，`enterprise-server-T78`）；统计 `status='active'` 数量，若 `<= 1` 返回 409 `last_client_key`（`enterprise-server-T77`、`T79`）；否则更新为 `disabled` 返回 200（`enterprise-server-T75`）。
3. **系统设置（R7、R105）**：
   - `GET /admin/api/settings`：返回 `{ lockThreshold, lockSeconds, accessTtlSeconds, refreshTtlSeconds }`，永不返回 `jwt_secret`。
   - `PATCH /admin/api/settings`：只接受上述四个键，出现其他键返回 400 `invalid_request`；每个值必须是 `>= 1` 的安全整数（否则 400 `invalid_request` 与对应 `field`，`enterprise-server-T82`、`T86`）；在 `BEGIN IMMEDIATE` 事务内写入 `settings` 表，立即对后续登录和令牌签发生效（`enterprise-server-T80`、`T81`、`T83`、`T84`）。

### 契约

- 接口：管理后台模型接口额外使用 `model_exists`（409，模型 ID 已存在）与 `not_found`（404，资源不存在）；`last_client_key`（409）与 `invalid_request`（400）遵守 `shared-D1`。

### 数据与迁移

读写 `models`、`model_grants`、`client_keys`、`settings` 四张表，结构见 `shared-D6`。

## enterprise-server-D6 `packages/host/enterprise-server`：同端口管理后台 Web 页面

- 需求：R2、R3、R4、R7、R12、R15、R102、R104、R105

### 调用链

```
GET / | GET /admin/* | GET /assets/*
  -> WebServer#responderFor               packages/host/webserver/src/index.ts:650
    -> fallback handler                   packages/host/webserver/src/index.ts:477  (由 EnterpriseServer 注册)
      -> serveAdminStatic                 packages/host/enterprise-server/src/http/admin-static.ts <- 新建
```

### 改什么

1. **静态资源托管**：在 `ctx.effect` 内通过 `webServer.registerFallback`（`packages/host/webserver/src/index.ts:477`）托管编译后的管理后台静态目录（`dist-admin/`）。
   - 不复用 `packages/host/frontend-static`，因为该插件在 `packages/host/frontend-static/src/index.ts:31` 强依赖 Web GUI 的 `connection` 服务（Typert 浏览器会话连接），而服务端 profile 不挂载 `connection`。
   - 安全与缓存：仅受理 `GET`/`HEAD`（其余 405）；路径归一后校验严格位于 `adminStaticDir` 之内，越界返回 403；静态资源带 `Cache-Control: no-cache` 与弱 ETag；非静态扩展名路径回退返回 `index.html`（SPA 路由）；所有 JS/CSS/字体均打包在 `dist-admin/` 内，不加载任何外部 CDN（满足 R61）。
2. **管理后台页面功能（纯中文，轻量前端源码位于 `packages/host/enterprise-server/admin-ui/`）**：
   - **登录与首次改密**：表单调用 `POST /admin/api/login`，令牌仅存浏览器 `sessionStorage`；返回 `mustChangePassword: true` 时弹出强制改密表单调用 `POST /auth/change-password`；任何管理接口返回 401 时清掉 `sessionStorage` 并跳回登录页（`enterprise-server-T49`、`T51`）。
   - **用户管理**：列表、搜索、新增用户（五字段表单）、编辑资料、重置密码、停用/启用、手动解锁、CSV 文件上传导入并按行展示 `errors`（行号与原因）。
   - **模型管理**：列表、新增/编辑（模型 ID、显示名、上游地址、上游模型名、只写不回显的上游 key 输入框并提示"留空保持原 key"、上下文长度、最大输出、tools/image/reasoning 开关、在线/下线状态、可见范围三选一及部门/用户列表编辑器）；界面无默认模型开关。
   - **内置 key 管理**：列表（名称、末 4 位、状态、最近使用时间）、新增 key（弹窗一次性展示明文与复制按钮，关闭后不可再查）、停用按钮。
   - **系统设置**：锁定次数、锁定时长（秒）、访问令牌有效期（秒）、刷新令牌有效期（秒）的查看与保存。

### 契约

- 接口：根路径 `/` 返回 200 `text/html; charset=utf-8`，包含"用户管理""模型管理"导航入口（`enterprise-server-T49`）；管理页面不直接接触数据库，全部写操作通过 `/admin/api/*` 完成。

### 数据与迁移

无数据改动，仅只读托管包内静态文件。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 服务端启动方式 | A 新建独立可执行 bin（`apps/enterprise-server`）；B 做成独立 Cordis bundle + `dsh --profile enterprise-server` | B | 遵守 `docs/architecture.md:43` 与 `scripts/verify-application-entrypoints.ts:27` 只允许 `dsh` 启动受支持 Node 应用的规则；直接复用 `dsh` 启动器、信号关停和 `webserver`，且不叠加 `dsh-base`，零 agent 负担 | R1 |
| SQLite 数据访问层 | A 复用 `packages/storage/storage-sqlite` 的 KV 单元存储；B 在插件内直接使用 Node 内置 `node:sqlite`（`DatabaseSync`）建关系表 | B | `storage-sqlite` 仅提供文档 KV 单元且无版本迁移（`packages/storage/storage-sqlite/src/schema.ts:15-20`）；本服务需要关系连接（`model_grants`）、唯一索引和 `BEGIN IMMEDIATE` 原子计数与令牌轮换，直接用 `node:sqlite` 无额外依赖且接口更浅 | R1、R7、R9、R15 |
| JWT 与密码哈希实现 | A 引入 `jsonwebtoken`、`bcrypt`/`argon2` 等第三方依赖；B 全部使用 Node 内置 `node:crypto`（HS256 HMAC-SHA256 + `scrypt` + `timingSafeEqual`） | B | 零新增供应链依赖与原生编译风险（避免麒麟 Linux x64/arm64 交叉编译原生 addon）；HS256 签验与 `scrypt` 逻辑不超过 120 行，可控且易单测 | R8、R17、R105 |
| 同端口管理网页托管 | A 复用 `packages/host/frontend-static`；B 在 `enterprise-server` 内注册轻量静态 fallback 到 `webServer.registerFallback` | B | `frontend-static` 硬注入 Web GUI 的 `connection` 服务（`packages/host/frontend-static/src/index.ts:31`），引入它会拉进整套客户端远程连接协议；自写 ~60 行静态托管直接挂 `webServer.registerFallback` 更小且无冗余依赖 | R2 |
| `client_keys.last_used_at` 更新时机 | A 每次网关请求都写库更新；B 仅在 `POST /v1/chat/completions` 上按 60 秒节流更新，`GET /v1/models` 严格只读 | B | 满足 `enterprise-server-T38`（`GET /v1/models` 不写任何数据），同时减少高频模型轮询对 SQLite 的写锁竞争 | R16、R104 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| 单端口 HTTP/HTTPS 监听、路由与 SSE 跳过压缩 | `WebServer`（`packages/host/webserver/src/index.ts:357,445,477,248`） | 复用 | — |
| `dsh --profile` 启动、信号优雅关停、bundle 解析 | `runProfile`（`apps/cli/src/profile-boot.ts:273`）、`PROFILE_TEMPLATES`（`packages/util/official-bundles/src/bundles.ts:10`） | 复用 | — |
| 定时清理任务调度 | `@deepseek-ai/cordis-plugin-timer`（`ctx.timer`） | 复用 | — |
| 跨边界不透明 ID 品牌类型 | `Branded<B>`（`packages/util/brand/src/index.ts:18`） | 复用 | — |
| 独立于 `dsh-base` 的最小 bundle 写法 | `packages/bundle/sdk-minimal/cordis.patch.yml:1-3` | 参考模式 | 每个 profile 的插件清单不同，新建 `packages/bundle/enterprise-server` |
| SQLite 数据存储 | `SqliteStorageBackend`（`packages/storage/storage-sqlite/src/index.ts:57`）、`openDatabase`（`packages/storage/storage-sqlite/src/schema.ts:60`） | 未复用实现，沿用 `node:sqlite` 与 `0700`/`0600` 建库手法 | 仅支持 KV 文档且无迁移，无法支撑关系查询与 `BEGIN IMMEDIATE` 事务 |
| 同端口静态页托管 | `frontend-static`（`packages/host/frontend-static/src/index.ts:31`） | 未复用 | 硬依赖 Web GUI 的 `connection` 服务（Typert Peer），服务端不挂载该服务 |
| 密码慢哈希与 JWT 签验 | 无 | 新写（基于 `node:crypto`） | 搜过仓库 `scrypt`、`bcrypt`、`argon2`、`jsonwebtoken`、`jwt`，无现成服务端认证实现 |
| RFC 4180 CSV 解析器 | 无 | 新写（轻量解析器） | 搜过仓库 `csv-parse`、`papaparse`，未引入 CSV 依赖；需求仅需标准 5 列用户表头解析 |

## 可观测性

值班人员半夜会问的 4 个问题：

1. 后台认证或网关推理是不是正在大面积失败，导致全员登录不上或对话中断？
2. 失败是上游模型服务挂了、内置 key 配置错了，还是大量账号被锁定/停用？
3. 推理流式转发是不是变慢、超时或频繁中途断流？
4. 有没有针对内网账号的异常高频爆破登录或越权探测？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `enterprise.auth.event`（含 `action`: `login`/`refresh`/`logout`/`change_password`、`result`: `ok`/`rejected`/`error`、`code`、`userId`；绝不含密码与令牌原文） | 日志 | 问题 1、2、4 | `AuthService`（`packages/host/enterprise-server/src/services/auth-service.ts`） | R7、R8、R9、R10、R17 |
| `enterprise.gateway.request`（含 `route`、`modelId`、`userId`、`clientKeyId`、`status`、`code`、`stream`、`durationMs`、`ttfbMs`；绝不含请求正文、上游地址与上游 key） | 日志 | 问题 1、2、3、4 | `GatewayRouter` / `ProxyService`（`packages/host/enterprise-server/src/services/proxy-service.ts`） | R11、R13、R15、R103 |
| `enterprise.admin.audit`（含 `adminUserId`、`action`、`targetId`、`result`、`code`；绝不含密码与上游 key） | 日志 | 问题 2 | `AdminRouter`（`packages/host/enterprise-server/src/http/admin-routes.ts`） | R2、R4、R5、R12、R102、R104 |
| `enterprise_http_requests_total{surface,result,code}`（`surface` 为 `auth`/`gateway`/`admin`，`result` 为 `ok`/`rejected`/`error`） | 指标 | 问题 1、2 | `EnterpriseServer` 路由包装层 | R8、R11、R103 |
| `enterprise_upstream_ttfb_ms`、`enterprise_upstream_duration_ms`（按 `modelId` 分桶直方图） | 指标 | 问题 3 | `ProxyService#proxyChatCompletion` | R103 |
| `enterprise_auth_lockouts_total`（触发账号锁定的计数） | 指标 | 问题 4 | `AuthService#login` | R7 |
| `enterprise_gateway_5xx_ratio`：连续 5 分钟 `surface="gateway"` 的 502/5xx 占比高于 5%（且样本数 >= 20） | 告警 | 问题 1、2、3 | 运维监控规则（基于 `/metrics` 或结构化日志采集） | R103、R14 |
| `enterprise_auth_lockout_spike`：5 分钟内 `enterprise_auth_lockouts_total` 增量超过 20 次 | 告警 | 问题 4 | 运维监控规则 | R7 |
| `enterprise_server_down`：systemd 进程非 `active` 或本地健康探针 `GET /healthz` 连续 3 次非 200 | 告警 | 问题 1 | systemd + 运维探针 | R1 |

> 说明：新增匿名只读健康检查端点 `GET /healthz`（返回 `200 {"ok":true}`，执行一次轻量的 `SELECT 1` 确认 SQLite 可读，不返回任何业务数据或版本细节），供 systemd/反代/监控探活。

### 告警：`enterprise_gateway_5xx_ratio`

- 意思：网关转发推理的 502/5xx 比例异常升高，用户对话可能正在大面积失败。
- 先查：查 `enterprise.gateway.request` 日志里 `code="upstream_error"` 集中在哪些 `modelId`；确认是某个模型的上游地址不可达、上游 key 过期失效，还是上游响应超时（看 `ttfbMs` 与 `durationMs`）。
- 升级给：内网模型运维 / 平台值班（若为上游 key 过期，管理员可在后台直接更换上游 key，无需重启客户端）。

### 告警：`enterprise_auth_lockout_spike`

- 意思：短时间内大量账号触发登录失败锁定，可能是密码爆破、脚本误配或批量改密后旧客户端重试。
- 先查：查 `enterprise.auth.event` 中 `code="account_locked"` 与 `code="invalid_credentials"` 的来源分布与受影响 `userId`；必要时由管理员在后台检查异常账号并手动解锁误锁用户。
- 升级给：内网安全值班与管理员。

### 告警：`enterprise_server_down`

- 意思：后台服务进程退出或数据库不可访问，全员无法登录、刷新令牌和调用模型。
- 先查：执行 `systemctl status dsh-enterprise-server` 和 `journalctl -u dsh-enterprise-server -n 100`，排查是否因数据库 `user_version` 不匹配、磁盘满、TLS 证书过期或端口冲突导致重启循环。
- 升级给：内网服务器运维值班。

每条新告警上线前人为触发一次，确认真的会响。

## 没定、但不改结构的点

- `dsh-enterprise-server` 生产环境是否由前置 Nginx 终结 TLS（本机监听 `127.0.0.1`）或直接由 `WebServer` 配置 `tls.certFile`/`tls.keyFile` 监听内网网卡 IP，两种方式均已由配置支持，部署时由内网运维决定。
- 密码最小长度或复杂度策略的具体阈值（当前仅要求非空且改密时不能与旧密码相同，后续可作为配置项加进 `EnterpriseServer.Config` 或 `settings`）。
- 后台日志的落盘轮转周期与保留天数（由 systemd `journald` 或运维日志收集配置决定）。
- 指标暴露形式（先写结构化 JSON 日志供采集，是否在同一端口或仅 `127.0.0.1` 挂 `/metrics` 按运维监控体系定）。
