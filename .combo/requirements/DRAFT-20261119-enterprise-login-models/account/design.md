# 技术方案 —— account（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~account-D2~~ …`），下面写原因。

本文覆盖第一批（核心闭环）中 `account` 模块的全部需求：R20–R27、R29、R112、R114。跨模块协议、错误码、内嵌配置、身份类型与事件定义引用 `shared/design.md` 的 `shared-D1`、`shared-D2`、`shared-D4`、`shared-D5`、`shared-D7`、`shared-D8`，不在此重复展开。

## 不变约束

1. R13：上游模型 key 只保存在内网服务器上，任何返回给客户端的响应、安装包和客户端本地文件里都不出现（PRD §5.3）（由 `enterprise-server`、`intranet-gateway` 与 `shared-D3`、`shared-D6` 落实；本模块不接触上游 key）
2. R11：网关只受理同时带有合法用户令牌和内置 key 的请求，只带内置 key 的请求一律拒绝（PRD §5.3、§11）（由 `enterprise-server`、`intranet-gateway` 与 `shared-D3` 落实；本模块通过 `account-D2` 提供用户访问令牌，验证：`account-T8`、`account-T12`）
3. R23：客户端不把密码写入磁盘或日志，本机只保存刷新令牌（PRD §5.2、§11）（落实：`account-D1`、`account-D2`、`shared-D5`；验证：`account-T5`）
4. R15：用户只能看到和使用可见范围内的模型，越权请求被后台拒绝（PRD §5.2、§5.5；Q3）（由 `enterprise-server`、`intranet-gateway` 与 `shared-D3`、`shared-D6` 落实；本模块在退出与切号时立即清理旧会话并发出退出事件触发撤销模型：`account-D3`；验证：`account-T23`、`account-T28`）
5. R33：仓库中提交的文件不含真实的认证地址、网关地址和内置 key（PRD §5.3）（由 `desktop-app`、`app-boot` 与 `shared-D4` 落实；本模块运行时只从 `ctx.enterpriseConfig` 读取，不硬编码地址）
6. R34：用户界面不显示、不要求填写网关地址和 key（PRD §5.3）（落实：`account-D5`、`account-D6`、`shared-D4`；验证：`account-T1`、`account-T18`、`account-T29`）
7. R61：全新安装后使用登录、对话、工具调用的全过程不访问任何公网地址（PRD §5.1）（落实：`account-D1`、`account-D5`、`account-D6`、`account-D7`、`shared-D4`、`shared-D7`；验证：`account-T18`、`account-T35`、`account-T46`；公网插件卸载在第二批由 `app-boot` 落实）
8. R74：发布的桌面、Web、headless 组合中没有 `danger-full-access` 权限预设，任何途径都选不到它（PRD §6.1；Q36）（属于第二批，由 `tool-execution` 落实）
9. R83：被系统策略锁定的字段，用户的 profile、home 补丁和 `--patch` 都改不了（PRD §6.2）（属于第二批，由 `app-boot` 落实）
10. R100：一期改动不改变 agent 循环与会话事件格式，升级前保存的会话在新版本中照常打开（PRD §1.3）（落实：`account-D1`、`account-D3`、`account-D7`、`shared-D5`、`shared-D8`；验证：`account-T24`、`account-T36`）

## 边界

- 这个模块管：企业身份服务 `dsh-identity-enterprise`（登录、首次强制改密、启动续期与刷新轮换、会话过期/停用/吊销处理、退出登录与后台吊销重试、本机刷新令牌读写）、`account.*` Remote 接口与远程事件转发、客户端登录与改密挡板（`shell.overlay`）、"设置 → 账号"资料展示与退出、退出中断对话的中性文案、桌面主进程移除 DeepSeek 登录路径，以及 Host 进程启用操作系统证书库。
- 这个模块不管：服务端用户/锁定/令牌签发与 SQLite 存储（`enterprise-server`）、内嵌配置的打包注入与 `enterpriseConfig` 服务解析（`desktop-app`、`app-boot`）、模型目录拉取/缓存/撤销与推理头注入（`intranet-gateway`、`model-access`）、以及第二批的公网插件卸载与策略锁定（`app-boot`）。
- 允许依赖：`app-boot` 提供的只读 `ctx.enterpriseConfig`（`shared-D4`）、`credentials-local` 提供的 `ctx.credentials` 记录读写、以及 `ctx.agents` 只读列表与取消方法；不直接读取 `enterprise.json` 或环境变量，不直接读写网关模型目录，不调用 `enterprise-server` 的 `/v1/*` 网关接口。
- 这些改动要触发下游复查：`EnterpriseAccountView` / `EnterpriseProfile` / `EnterpriseSignOutReason` 字段变更、`enterprise-identity/*` 事件名或负载变更、`account.*` Remote 签名变更（影响 `intranet-gateway`、`model-access`、`packages/api/remotes`、`packages/test-support/client-runtime` 及 `api-catalog.ts`）。

## account-D1 `dsh-identity-enterprise`（新包）：登录、首次改密、HTTPS 校验与刷新令牌存储

- 需求：R20、R21、R22、R23、R29

### 调用链

```
AccountController#startSignIn          packages/api/account-controller/src/index.ts:66   <- 这里改
  -> EnterpriseIdentity#startSignIn    packages/credentials/identity-enterprise/src/index.ts   <- 新增
    -> assertHttpsAuthBase             packages/credentials/identity-enterprise/src/protocol.ts <- 新增
    -> POST {authBase}/login           (出站 fetch，见 shared-D2)
    -> LocalCredentialProvider#modifyRecord  packages/credentials/credentials-local/src/index.ts:678-711 (复用，0o600)
      -> writeFileAtomic               packages/credentials/credentials-local/src/index.ts:703
```

### 改什么

新建包 `packages/credentials/identity-enterprise`（包名 `@deepseek-ai/dsh-identity-enterprise`），导出 Cordis 服务 `EnterpriseIdentity`（注册名 `enterpriseIdentity`，定义与公共接口见 `shared-D5`）。`static inject = ['credentials', 'enterpriseConfig']`（`enterpriseConfig` 见 `shared-D4`）。不复用 `ctx.authorization`（`packages/credentials/authorization/src/index.ts:209`）和 `DeepSeekAccount`（`packages/credentials/deepseek-account/src/index.ts:32`），原有 `deepseek-account` 与 `deepseek-account-platform` 包留在仓库不动（`card-delta.md` 决定）。

1. **HTTPS 校验（R29）**：在 `startSignIn`、`changePassword`、`refresh`、`logout` 发出网络请求前调用 `assertHttpsAuthBase(this.ctx.enterpriseConfig.authBase)`。校验 `url.protocol === 'https:'` 且不含 `username`/`password`/`search`/`hash`；若不满足（例如 `http://10.0.0.5:8443`），不发起任何 `fetch`，直接将本次尝试置为 `failed`（`errorCode: 'insecure-auth-url'`）。
2. **登录与首次强制改密（R20、R21、shared-D2）**：
   - `startSignIn({ username, password })` 去除 `username` 首尾空白，`password` 原样使用；任一为空直接拒绝。生成单调 `attemptId`（`SignInAttemptId`）和 `AbortController`，推进 `attempt.phase`: `initializing` → `exchanging` → `committing` → `succeeded`（或 `cancelled` / `failed`）。
   - 若正在进行另一次登录，先取消前一次的 `AbortController`；响应返回后比对 `attemptId` 是否仍是当前活跃尝试，过期/已取消的响应直接丢弃，不写凭据（`account-T7`）。
   - 向 `POST {authBase}/login` 提交 `{"username","password"}`（`redirect: 'error'`，超时 15 s）。
   - 响应 `mustChangePassword === true` 时：只在内存保存受限 `accessToken`（`scope: 'password-change'`）、`accessExpiresAt` 和 `profile`，不写磁盘，状态进入 `password-change-required`，通知 `watch` 订阅者显示改密界面。
   - 响应 `mustChangePassword === false` 时：将 `{ version: 1, authBase, refreshToken, refreshExpiresAt, profile }` 作为 `GrantRecord`（`packages/credentials/credentials/src/types.ts:52-57`）经 `ctx.credentials.modifyRecord(KEY, ...)` 写入 `$DSH_HOME/.credentials.yaml`，`KEY = 'identity-enterprise/default'`；在内存保存 `accessToken` 与 `accessExpiresAt`；状态切为 `signed-in`；发出 `enterprise-identity/signed-in`（`profile`）。
   - `changePassword({ oldPassword, newPassword })` 使用内存中的受限（或正式）访问令牌调用 `POST {authBase}/change-password`，成功后按上述 `mustChangePassword === false` 路径落盘刷新令牌并进入 `signed-in`。
3. **错误码到中文提示映射（R22、R29、R114、shared-D1）**：扩展 `EnterpriseSignInErrorCode`，按 `shared-D1` 的 `error.code` 与传输错误映射，客户端只读 `errorCode`（含可选 `retryAfterSeconds`）经 locale 字典渲染：

| 服务端 `error.code` / 传输错误 | `errorCode` | 中文提示（`zh`） |
|---|---|---|
| `invalid_credentials` (401) | `invalid-credentials` | 用户名或密码错误 |
| `account_locked` (423) | `account-locked` | 账号已锁定，请 {minutes} 分钟后再试（由 `retryAfterSeconds` 向上取整为分钟，默认 15） |
| `account_disabled` (403) | `account-disabled` | 账号已停用，请联系管理员 |
| `password_unchanged` (400) | `password-unchanged` | 新密码不能与旧密码相同，请重新输入 |
| `refresh_token_invalid` (401) | `session-revoked` / `session-expired` | 登录已失效，请重新登录 / 登录已过期，请重新登录 |
| 非 HTTPS `authBase` | `insecure-auth-url` | 连接不安全：认证地址不是 HTTPS，已拒绝提交密码 |
| TLS 证书校验失败（`UNABLE_TO_VERIFY_LEAF_SIGNATURE`、`SELF_SIGNED_CERT_IN_CHAIN`、`DEPTH_ZERO_SELF_SIGNED_CERT`、`CERT_HAS_EXPIRED`、`ERR_TLS_CERT_ALTNAME_INVALID` 等） | `tls-cert-error` | 无法连接认证服务：证书校验失败 |
| 连接被拒绝 / DNS / 超时 / 无响应 | `auth-unreachable` | 无法连接认证服务，请检查网络后重试 |
| 其他非 2xx / 响应 JSON 非法 | `protocol` | 登录失败，请稍后重试 |

4. **密码零落盘、零日志（R23）**：
   - `password`、`oldPassword`、`newPassword` 只存在于单次 `fetch` 调用栈中，不存入实例字段、不进入 `SignInAttemptView`、不进入事件参数、不打印到任何日志（包括 debug 级别）。
   - 凭据记录 `identity-enterprise/default` 的 `GrantRecord.payload` 只含 `version`、`authBase`、`refreshToken`、`refreshExpiresAt`、`profile`；访问令牌只在内存。
   - 复用 `LocalCredentialProvider` 的 `writeFileAtomic(..., { mode: 0o600, dirMode: 0o700 })`（`packages/credentials/credentials-local/src/index.ts:703,724`）及启动权限检查 `assertOwnerOnly`（`:127-146`）。
   - 本机若残留旧版 DeepSeek 凭据键 `deepseek-account-platform/default`，因键空间按插件名隔离（`packages/credentials/credentials/src/types.ts:17-29`），本服务完全忽略它，不当作已登录，也不破坏旧会话文件（`account-T36`、R100）。

### 契约

- 接口：HTTP 协议遵循 `shared-D2`，错误体遵循 `shared-D1`；Cordis 服务名 `enterpriseIdentity`，类型遵循 `shared-D5`。
- 事件：登录或改密成功落盘后发出 `enterprise-identity/signed-in`（`mode: emit`，参数 `profile: EnterpriseProfile`）。

### 数据与迁移

复用 `$DSH_HOME/.credentials.yaml` 的 `records` 段，新增键 `identity-enterprise/default`（`GrantRecord`，权限 `0600`），不修改 `credentials-local` 文件格式。旧版 `deepseek-account-platform/default` 保持不动，回滚时互不干扰。

## account-D2 `dsh-identity-enterprise`：启动自动续期、访问令牌单飞互斥与刷新轮换

- 需求：R23、R24、R25

### 调用链

```
Cordis Service.init                    packages/credentials/identity-enterprise/src/index.ts   <- 新增
  -> LocalCredentialProvider#readRecord  packages/credentials/credentials-local/src/index.ts:656-658 (复用)
  -> EnterpriseIdentity#refreshTokenSingleFlight  packages/credentials/identity-enterprise/src/refresh.ts <- 新增
    -> POST {authBase}/refresh         (出站 fetch，见 shared-D2)
    -> LocalCredentialProvider#modifyRecord  packages/credentials/credentials-local/src/index.ts:678-711 (轮换落盘)

intranet-gateway 请求模型/推理
  -> EnterpriseIdentity#accessToken    packages/credentials/identity-enterprise/src/index.ts   <- 新增
    -> (剩余有效期 <= 60 s) EnterpriseIdentity#refreshTokenSingleFlight
```

### 改什么

1. **启动自动续期（R24）**：
   - 在 `[Service.init]()` 读取 `identity-enterprise/default` 记录。若不存在或 `authBase` 与当前 `ctx.enterpriseConfig.authBase` 不一致（后者直接删除旧记录），保持 `signed-out`。
   - 若存在有效记录，异步发起启动续期（不阻塞 Cordis 容器启动，避免认证服务不可达导致 Host 启动超时），启动期间 `watch` 暂不推送 `signed-out`，而是先处于 `initializing` 尝试态，避免界面先闪出登录页再消失（`account-T19`）。
   - 续期成功：轮换落盘新 `refreshToken`、`refreshExpiresAt` 和最新 `profile`，内存写入新 `accessToken` 与 `accessExpiresAt`，状态变为 `signed-in`，发出 `enterprise-identity/signed-in`（`account-T8`）。
   - 续期返回 `refresh_token_invalid` 或 `account_disabled`：删除本机记录，状态变为 `signed-out`，`attempt` 记录失败原因（`session-expired` 或 `account-disabled`），由登录界面展示对应中文提示（`account-T9`）。
   - 续期遇到网络不可达或超时（`auth-unreachable` / `tls-cert-error`）：**保留本机刷新令牌不删除**，状态置为 `signed-out` 且标记 `canRetryStartupRefresh = true`，登录界面提示"无法连接认证服务，请检查网络后重试"并提供"重试"按钮；用户点击重试时调用 `retryStartupRefresh()` 用原刷新令牌再次续期，成功后直接进入工作区（`account-T10`）。
2. **单飞互斥与防旧令牌重放覆盖（R24、R25）**：
   - `refreshInFlight: Promise<string> | undefined` 保证同一时刻最多发出 1 次 `POST {authBase}/refresh`。多个并行请求（例如同时拉模型列表和推理）在访问令牌过期或剩余有效期 ≤ 60 s 时调用 `accessToken()`，全部复用同一个 `refreshInFlight` 承诺（`account-T12`）。
   - 维护内存中的 `sessionGeneration: number` 与当前 `storedRefreshToken` 指纹（SHA-256 前 8 字节，仅用于内存比对，不写日志）。每次续期开始前快照 `(gen, rtFingerprint)`：
     - 续期成功写盘时，在 `modifyRecord` 回调内再次核对当前磁盘记录的 `refreshToken` 仍等于发起续期时的旧令牌且 `gen === this.sessionGeneration`；若已被更新或已退出，放弃覆盖。
     - 续期返回 `refresh_token_invalid` 时，若当前磁盘记录已轮换为新令牌（`rt-2` ≠ 发起时的 `rt-1`），视为重放的旧请求，直接忽略不删盘、不退出（`account-T11`）。

### 契约

- 接口：`EnterpriseIdentity#accessToken(signal?)` 与 `retryStartupRefresh()`；遵循 `shared-D5`。
- 任务：无定时后台轮询；续期按需在启动、距过期 ≤ 60 s 或收到网关 401 时触发。

### 数据与迁移

无新增持久化结构；复用 `account-D1` 的 `identity-enterprise/default` 记录。

## account-D3 `dsh-identity-enterprise`：会话过期/停用/吊销、主动退出、后台吊销重试与任务取消

- 需求：R5、R25、R27、R112

### 调用链

```
网关返回 401/403 (unauthorized / token_expired / account_disabled)
  -> intranet-gateway 调用 EnterpriseIdentity#invalidateAccessToken(token, reasonCode?)
    -> (token_expired / unauthorized) 单飞 refreshTokenSingleFlight -> 失败则 expireSession(reason)
    -> (account_disabled) 直接 expireSession('disabled')
      -> LocalCredentialProvider#deleteRecord  packages/credentials/credentials-local/src/index.ts:713-730
      -> ctx.emit('enterprise-identity/signed-out', reason)
      -> ctx.emit('enterprise-identity/session-expired')

AccountController#signOut              packages/api/account-controller/src/index.ts:90   <- 这里改
  -> EnterpriseIdentity#signOut        packages/credentials/identity-enterprise/src/index.ts   <- 新增
    -> LocalCredentialProvider#deleteRecord  packages/credentials/credentials-local/src/index.ts:713-730
    -> ctx.emit('enterprise-identity/signed-out', 'user')
      -> installEnterpriseTaskCancellation -> agent.cancel({ kind: 'hook', reason: 'enterprise-identity/signed-out' })
      -> intranet-gateway 监听 -> 撤销全部内网模型
    -> RevocationQueue#enqueue(authBase, capturedRefreshToken)  packages/credentials/identity-enterprise/src/logout.ts <- 新增
      -> POST {authBase}/logout        (后台指数退避重试，见 shared-D2)
```

### 改什么

1. **会话过期、停用与吊销（R25）**：
   - `invalidateAccessToken(token, serverCode?)` 先比对 `token === this.currentAccessToken`；若不匹配（例如用户已重新登录，旧在途请求的 401 晚到），立即返回不做任何处理（`account-T17`）。
   - 若 `serverCode === 'account_disabled'`，不尝试刷新，直接进入 `expireSession('disabled')`。
   - 若 `serverCode === 'token_expired'` 或 `'unauthorized'`（或未提供），先通过 `refreshTokenSingleFlight` 尝试续期一次：续期成功则直接返回，调用方重试一次即可完成请求（`account-T14`）；续期失败且原因为 `account_disabled` 或 `refresh_token_invalid`，进入 `expireSession(reason)`（`account-T13`、`account-T15`）。
   - `expireSession(reason)` 使用单飞锁 `this.removing`（参考 `packages/credentials/deepseek-account-platform/src/index.ts:329-342`），并递增 `sessionGeneration`：先删本机记录、清空内存访问令牌和资料、将状态置为 `signed-out` 并在 `attempt` 记录失败原因，然后依次发出 `enterprise-identity/signed-out`（`reason`）和 `enterprise-identity/session-expired`。并发的多个 403 `account_disabled` 短路通知或多个 401 续期失败通知都会被单飞合并，只执行一次凭据清理、只发一次过期事件（`account-T16`）。
2. **主动退出登录（R27）**：
   - `signOut()` 共用 `this.removing` 单飞锁；若当前已为 `signed-out` 且本机无记录，直接返回当前 `EnterpriseAccountView`，不发 `/logout`（`account-T27`）。
   - 取消进行中的登录尝试，读取并捕获当前 `refreshToken` 后立即调用 `ctx.credentials.deleteRecord(KEY)`，递增 `sessionGeneration`，清空内存令牌和资料，发出 `enterprise-identity/signed-out`（`'user'`），推送 `watch` 快照，立即返回 `signed-out`（不等待服务端 `/logout`）。
   - 捕获的 `refreshToken` 交给 `RevocationQueue` 在后台调用 `POST {authBase}/logout`（参考 `packages/credentials/deepseek-account-platform/src/logout.ts:21-37`）。退避策略：初始 1 s、指数翻倍、封顶 60 s、单次请求超时 10 s，服务关闭时随 `AbortSignal` 取消。`/logout` 对不存在或已吊销的令牌返回 204（`shared-D2`），天然幂等；队列只操作入队时捕获的旧令牌，不读取或修改当前已登录的新账号状态（`account-T28`）。
3. **退出时取消运行中任务（R27、R112）**：
   - 在 `packages/credentials/identity-enterprise/src/account-tasks.ts` 提供 `isRunningEnterpriseTask(agent)`（检查 `agent.status === 'running'` 且最新请求上下文来自内网模型路由）与 `installEnterpriseTaskCancellation(ctx)`（参考 `packages/credentials/deepseek-account/src/account-tasks.ts:12-34`）。
   - 监听 `enterprise-identity/signed-out`，对所有运行中的内网任务调用 `agent.cancel({ kind: 'hook', reason: 'enterprise-identity/signed-out' }, { keepInbox: true })`。没有运行中任务时不调用 `agent.cancel`，不修改已完成会话（`account-T25`）。

### 契约

- 任务：后台吊销队列为内存级异步任务，以捕获的 `(authBase, refreshToken)` 为幂等单元；收到 204 即移出队列，连接/5xx 失败按指数退避重试直到成功或 Host 退出。
- 事件：发出 `enterprise-identity/signed-out`（`reason: 'user' | 'expired' | 'disabled' | 'revoked'`）和 `enterprise-identity/session-expired`（无参数），详见 `shared-D5`。

### 数据与迁移

无持久化迁移；后台吊销队列仅驻留内存，不把已退出的刷新令牌重新写回磁盘（符合 R23、R27）。

## account-D4 `account-controller` 与 `remotes`：`account.*` Remote 改造与远程事件转发

- 需求：R20、R21、R22、R25、R26、R27

### 调用链

```
Client UI (ui-settings-account)
  -> ctx.remote.account.*              packages/api/account-controller/src/index.ts:10-120 <- 这里改
    -> ctx.enterpriseIdentity.*        packages/credentials/identity-enterprise/src/index.ts <- 新增

Host ctx.emit('enterprise-identity/signed-out' | 'session-expired')
  -> API_REMOTE_FORWARDED_EVENTS       packages/api/remotes/src/remote-events.ts:35-36     <- 这里改
    -> Client ctx.remote.$on(...)
```

### 改什么

1. **`AccountController`（`packages/api/account-controller/src/index.ts:10-120`）**：
   - `static inject` 从 `['deepseekAccount', 'agents']` 改为 `['enterpriseIdentity', 'agents']`。第一批在桌面与 Web 发布组合（`packages/bundle/web-app/cordis.patch.yml:143-144`、`packages/bundle/web-app/package.json`、`apps/desktop/package.json`，由第一批 `S43` 与 `dsh-llm-intranet-sync` 一并挂载，见 `shared-D7`、`intranet-gateway-D1`）中默认挂载 `dsh-identity-enterprise` 以提供 `enterpriseIdentity` 服务，确保第一批发布组合中 `account-controller` 正常激活。
   - 保留并改造的 `@Remote` 方法：
     - `getState(): Promise<EnterpriseAccountView>`
     - `getProfile(): Promise<EnterpriseProfile | null>`（直接读企业身份服务缓存的最近一次 `TokenSet` 资料，不发额外 HTTP，见 `shared-D2`；未登录返回 `null`）
     - `startSignIn(input: { username: string; password: string }): Promise<EnterpriseAccountView>`
     - `changePassword(input: { oldPassword: string; newPassword: string }): Promise<EnterpriseAccountView>`
     - `cancelSignIn(attemptId: SignInAttemptId): Promise<EnterpriseAccountView>`
     - `retryStartupRefresh(): Promise<EnterpriseAccountView>`
     - `hasRunningAccountTasks(): boolean`（改用 `isRunningEnterpriseTask`）
     - `signOut(): Promise<EnterpriseAccountView>`
     - `watch(signal: AbortSignal): AsyncIterable<EnterpriseAccountView>`
     - `watchExpiry(signal: AbortSignal): AsyncIterable<'session-expired'>`（监听 `enterprise-identity/session-expired`）
   - 删除企业版不再提供的三个方法：`getBalance`（`:34-37`）、`getUnnotifiedBonuses`（`:43-46`）、`ackBonusNotified`（`:54-56`）（`account-T32`）。
2. **远程事件转发表（`packages/api/remotes/src/remote-events.ts:11,35-36`）**：
   - 类型导入由 `@deepseek-ai/dsh-deepseek-account/types` 换成 `@deepseek-ai/dsh-identity-enterprise/types`。
   - 将 `deepseek-account/session-expired`、`deepseek-account/model-sign-in-required` 两行替换为 `{ event: 'enterprise-identity/signed-out', mode: 'emit' }` 和 `{ event: 'enterprise-identity/session-expired', mode: 'emit' }`（`shared-D5`、`account-T45`）。
3. **测试默认响应与目录生成**：
   - `packages/test-support/client-runtime/src/assembly/remote-default-responses.ts:38-42,53`：移除 `account/getBalance`、`account/getUnnotifiedBonuses`、`account/ackBonusNotified`；`account/watch` 默认帧改为 `{ status: 'signed-out', attempt: null, profile: null }`（不含 `links` 与 `platform.deepseek.com`，`account-T46`）。
   - 修改服务和事件后执行 `pnpm run gen-cordis-catalog`，更新 `packages/extensions/tool-cordis/src/api-catalog.ts` 并通过 `verify-cordis-catalog`。
4. **其余受影响调用方**：
   - `packages/web/web-deepseek-api/src/transport.ts:83,110` 与 `packages/web/web-search-deepseek/src/index.ts:118,158` 本身用 `ctx.get('deepseekAccount')` 可选读取，不挂载时自动走无账户分支，无需改动；
   - `packages/client/product-analytics/src/index.ts:34` 与 `packages/experimental/client-ui-cot-translation/src/client/mount.ts:35` 在企业组合中不启用（或第二批卸载），第一批不动其包代码。

### 契约

- 接口：`account` Remote 命名空间方法签名如上；错误通过 `EnterpriseAccountView.attempt.errorCode` 或 `RemoteError` 返回，不携带密码或令牌。
- 事件：`API_REMOTE_FORWARDED_EVENTS` 转发 `enterprise-identity/signed-out` 和 `enterprise-identity/session-expired` 给所有已连接的远程客户端（含 Web 多标签页，`account-T22`、`account-T45`）。

### 数据与迁移

无持久化数据变更；`remote-default-responses.ts` 与 `api-catalog.ts` 随同一提交更新。

## account-D5 `ui-settings-account`：工作区登录挡板与首次强制改密界面（`shell.overlay`）

- 需求：R20、R21、R22、R25、R27、R29

### 调用链

```
ui-settings-account apply              packages/client/ui-settings-account/src/client/index.ts:121-171,278-312 <- 这里改
  -> ctx.remote.account.watch          (订阅 EnterpriseAccountView)
  -> ctx.slots.register('shell.overlay', id: 'enterprise-login')   <- 新增，取代 desktop-onboarding
    -> EnterpriseLoginOverlay          packages/client/ui-settings-account/src/client/EnterpriseLoginOverlay.tsx <- 新增
      -> OnboardingSurface             packages/client/ui-settings-account/src/client/OnboardingSurface.tsx:16-42 (复用)
        -> acquireOverlayInert         packages/client/ui-settings-account/src/client/overlay-inert.ts:9-23 (复用)
      -> ctx.remote.account.startSignIn / changePassword / retryStartupRefresh
```

### 改什么

1. **统一客户端登录挡板（桌面与 Web 共用）**：
   - 移除 `desktop` 分支下的 `DesktopOnboardingController`、`shell.overlay` `desktop-onboarding`（`packages/client/ui-settings-account/src/client/index.ts:278-312`）及 `account.platform-page`（`:324-332`），以及 `BrowserLogin`（`:57`）、`initializeDefaultModel` 调用（`:160-167`，企业版首次登录不写死默认模型且失效选择清理由 Host `session-controller` 监听 `llm/models-updated` 唯一负责，见 R50、`shared-D7`、`model-access-D2`、`model-access-D3`）；同步更新 `packages/client/ui-settings-account/tests/initialization.client.spec.ts`，断言 `EnterpriseAccountView` 登录成功（`status: 'signed-in'`）后不再调用 `remote.session.initializeDefaultModel()` 且账号状态流正常持续读取。
   - 在 `ctx.remoteAccess.whenAccess('account/watch', ...)` 内为桌面与 Web 统一注册 `shell.overlay` 插槽 `enterprise-login`，渲染 `EnterpriseLoginOverlay`。
   - 挡板显示规则：
     - `view === undefined`（首帧未到）：渲染 `OnboardingSurface` 居中加载指示，工作区不可操作，不闪现登录表单（`account-T19`）。
     - `view.status === 'signed-out'`：渲染 `OnboardingSurface` + 用户名/密码表单，侧边栏、会话列表与输入框经 `acquireOverlayInert(appRoot)` 全部置 `inert`（`account-T18`）。
     - `view.status === 'password-change-required'`：渲染 `OnboardingSurface` + 首次强制改密表单（旧密码、新密码、确认新密码，提交调 `changePassword`），改密完成前工作区保持不可用（`shared-D2`）。
     - `view.status === 'signed-in'`：卸载 `OnboardingSurface`，释放 `inert`，直接进入工作区，不弹任何配置向导（`account-T1`）。
2. **表单交互与防抖**：
   - 用户名输入框提交前自动 `trim()`，密码原样提交；任一为空时"登录"按钮禁用，不发请求（`account-T2`）。
   - 提交中（`submitting` 或 `attempt.phase` 为 `initializing`/`exchanging`/`committing`）按钮文案切换为"登录中…"且禁用，防止连点重复提交（`account-T6`）。
   - 失败时按 `attempt.errorCode`（和 `retryAfterSeconds`）从 `settings.account` locale 字典渲染对应中文提示（`account-T3`、`account-T4`、`account-T42`），客户端不崩溃、留在登录页可重试。
   - 若 `view.canRetryStartupRefresh === true`（启动时网络不可达），展示"无法连接认证服务，请检查网络后重试"与"重试"按钮（调用 `retryStartupRefresh()`），同时允许用户展开账号密码表单手动登录（`account-T10`）。
3. **流断连、重推与会话过期处理**：
   - `account/watch` 流异常中断重连期间，不清空已有的 `snapshot.view`，工作区不被误挡；重连收到新帧后按最新状态更新（`account-T20`）。
   - 收到内容相同的 `signed-in` 帧时，保持工作区不卸载不重挂载，保留用户输入内容（`account-T21`）。
   - `AccountMenu.tsx:37-41` 不再把 `session-expired` 仅弹 Toast；改为监听 `enterprise-identity/session-expired`（以及 `account/watch` 切回 `signed-out`），自动关闭打开的设置对话框，由 `EnterpriseLoginOverlay` 挡住工作区并显示过期/停用原因横幅（`account-T13`、`account-T22`、`account-T34`）。

### 契约

- 接口：复用 `shell.overlay` 插槽协议，不改 `ui-slots` 定义。
- 事件：监听 `ctx.remote.$on('enterprise-identity/session-expired', ...)`。

### 数据与迁移

无客户端持久化；登录表单密码仅在组件 `useState` 中保存，提交成功或组件卸载立即清空。

## account-D6 `ui-settings-account`："设置 → 账号"页展示与充值/余额入口清理

- 需求：R26、R27

### 调用链

```
settings.section('account')            packages/client/ui-settings-account/src/client/index.ts:336-352 <- 这里改
  -> AccountSection                    packages/client/ui-settings-account/src/client/AccountSection.tsx:94-241 <- 这里改
    -> ctx.remote.account.getProfile   (读四项资料)
    -> SignOutDialog                   packages/client/ui-settings-account/src/client/SignOutDialog.tsx:8-41 (复用)
      -> ctx.remote.account.hasRunningAccountTasks / signOut
```

### 改什么

1. **移除官方商业化入口**：
   - 在 `packages/client/ui-settings-account/src/client/index.ts` 中移除 `createBonusNoticeController`（`:69-87`）、`account.getBalance` 调用（`:109-113`）、`settings.models.sign-in`（`:313-315`）和 `shell.quota-notice`（`:316-323`）注册；在 `AccountMenu.tsx` 移除 `AccountNoticeStack` 与 `SignInDialog`（`:42-45,54-56`）。
2. **改造 `AccountSection.tsx`（R26、R27）**：
   - 仅在 `view?.status === 'signed-in'` 时注册 `settings.section` `account`（`index.ts:339`），`nav` 中文文案从"账号与余额"改为"账号"（`locales.ts:54`）。
   - 页面只展示四项资料与"退出登录"按钮，移除 `balanceCard`、赠金行、用量与充值链接、外部"更多账号信息"链接（`AccountSection.tsx:185-233`）：
     - 用户名：`profile.username`
     - 账户名：`profile.displayName`
     - 公司：`profile.company`
     - 部门：`profile.department || '—'`（空值显示"—"，`account-T30`）
   - `getProfile()` 失败时，资料区显示"无法获取账号资料"和"重试"按钮，下方"退出登录"按钮保持可用（`account-T31`）。
   - 复用 `SignOutDialog.tsx`：点击"退出登录"先查 `hasRunningAccountTasks()`，弹窗确认后调用 `signOut()`，成功后 `account/watch` 推送 `signed-out`，设置页注销并显示登录挡板（`account-T23`、`account-T29`、`account-T34`）。
   - 更新 `packages/client/ui-settings-account/src/client/locales.ts`，所有新增与修改键覆盖全部 8 种语言，满足 `verify-client-ui-i18n` 与 `verify-locale-metadata`。

### 契约

- 接口：复用 `settings.section` 插槽，id 仍为 `account`，`order: -10`。

### 数据与迁移

无数据变更。

## account-D7 `desktop` 主进程与 `ui-chat`：移除 DeepSeek 登录路径与退出中断文案

- 需求：R20、R112

### 调用链

```
Electron main startup                  apps/desktop/src/main.ts:618-665,1390-1456         <- 这里改
  -> openInitialWindow                 apps/desktop/src/main.ts:1441-1456                 <- 直接 enterWorkspace()
  -> open-url                          apps/desktop/src/main.ts:1474-1477                 <- 忽略 OAuth 深链

退出中断对话渲染
  -> turnErrorDefinition#endFailure    packages/client/ui-chat/src/client/conversation-nodes/turn-error.ts:36-51 <- 这里改
    -> failureMessage                  packages/client/ui-chat/src/client/chat/MessageItem.tsx:56 (复用 code)
      -> locale                        packages/client/ui-chat/src/client/locale.ts:173,375,... <- 这里改
```

### 改什么

1. **桌面主进程移除 DeepSeek 登录与欢迎窗口路径（R20）**：
   - `apps/desktop/src/main.ts:624-665`：移除 `connectDesktopWelcome`、`accountBackend.watch` 中调用 `shell.openExternal(platformLoginUrl(...))`、`showWelcome()` 和 `pendingWelcomeNotice` 的逻辑；桌面启动 Host 就绪后直接进入主窗口（`openInitialWindow` 直接调用 `enterWorkspace()`，`account-T35`）。
   - `apps/desktop/src/main.ts:1390-1439`：移除欢迎窗口的 `startSignIn`/`cancelSignIn`/`copySignInLink`/`saveApiKey` IPC 注册与打开逻辑；保留 `needsWelcome` 返回 `false`（`apps/desktop/src/welcome-api.ts:74-76`）。
   - `apps/desktop/src/main.ts:1474-1477`：`open-url` 保持只处理 `dsh://open` / `dsh://open/`（聚焦已有主窗口，`account-T38`），忽略任何 OAuth 回调深链，不写凭据（`account-T37`）。
   - `apps/desktop-host/src/index.ts:141-143`：`installPlatformSessionPublisher` 内部使用 `ctx.inject(['deepseekAccount'], ...)`（`platform-session.ts:11`），当企业组合不挂载 `deepseekAccount` 时自动不激活，不报错。
2. **退出登录中断对话的文案（R112、R100）**：
   - `packages/client/ui-chat/src/client/conversation-nodes/turn-error.ts:42-43`：`endFailure` 同时识别 `reason.reason === 'enterprise-identity/signed-out'` 与历史会话里的 `'deepseek-account/signed-out'`（保证旧会话兼容，R100），统一返回 `{ message: 'Stopped because you signed out.', code: 'ACCOUNT_SIGNED_OUT' }`。
   - `packages/client/ui-chat/src/client/locale.ts:173`（zh）改为 `'已退出登录'`，`:375`（en）改为 `'Signed out'`，其余 6 种语言同步去掉 "DeepSeek" 字样。`MessageItem.tsx:56,140` 沿用 `code === 'ACCOUNT_SIGNED_OUT'` 不变（`account-T24`）。

### 契约

- 接口：不改变 `TurnEndReason` 结构与 `SESSION_FORMAT_VERSION = 4`（`shared-D8`）；错误码保持 `ACCOUNT_SIGNED_OUT`。

### 数据与迁移

无数据变更；更新对应 keyless 会话快照以反映新取消文案。

## account-D8 Host 启动：启用操作系统证书库（`--use-system-ca`）

- 需求：R114

### 调用链

```
Desktop 主进程启动 Host
  -> DesktopHostProcess#start          apps/desktop/src/host-process.ts:212-224           <- 这里改（加 --use-system-ca）
    -> node --use-system-ca --expose-internals ... dsh-desktop-host/lib/index.js

Web / CLI 启动 Host
  -> package.json scripts / 打包启动脚本  package.json:210,214                              <- 这里改（加 --use-system-ca）
    -> node --use-system-ca --import tsx/esm apps/cli/src/bin.ts web
```

### 改什么

本仓库要求 Node `>=24.9.0`（`package.json:9`、`apps/cli/package.json:182`），Node 24 原生支持 `--use-system-ca`，使 `node:tls` 与内置 `fetch`（undici）在内置 Mozilla 根证书之外自动加载操作系统证书库（Linux `/etc/ssl/certs`、`/etc/pki/tls/certs` 及麒麟系统证书库；macOS Keychain），无需安装包内嵌任何 CA。

1. **桌面 Host**：在 `apps/desktop/src/host-process.ts:212-220` 的 `spawn(this.node, [...])` 参数列表最前加入 `'--use-system-ca'`，使桌面版的所有身份认证请求（`account`）和网关模型/推理请求（`intranet-gateway`）自动信任系统证书库（`account-T40`）。
2. **Web Host 与 CLI**：
   - 在根目录 `package.json:210,214` 的 `dsh`、`start:web` 启动命令加入 `--use-system-ca`。
   - 若通过已发布的 `dsh` 二进制或 systemd 启动，部署/启动脚本通过 `NODE_OPTIONS=--use-system-ca` 或 `node --use-system-ca` 传入（在 `apps/desktop/scripts/linux-launcher.sh:6-8` 的 `ELECTRON_RUN_AS_NODE=1` 分支不吞参数，保持透传）。
3. **安全边界不变**：
   - `packages/boot/app-boot/src/index.ts:137,154` 的 `BOOTSTRAP_NAMES` 保持不变，继续禁止 `.env` 设置 `NODE_EXTRA_CA_CERTS` 和 `NODE_TLS_REJECT_UNAUTHORIZED`。
   - 绝不提供跳过 TLS 校验的选项或降级逻辑；当服务端证书由未安装到系统证书库的 CA 签发或主机名不匹配时，`fetch` 抛出 TLS 错误，由 `account-D1` 映射为 `tls-cert-error`（"无法连接认证服务：证书校验失败"，`account-T41`、`account-T42`）。

### 契约

- 接口：进程启动参数变更，无业务协议变更。

### 数据与迁移

无数据变更。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 身份服务与现有 `DeepSeekAccount` 的关系 | A 新建独立包 `dsh-identity-enterprise` 与独立服务名 `enterpriseIdentity`；B 实现 `DeepSeekAccount` 抽象类并复用 `ctx.authorization` 流程 | A | `DeepSeekAccount` 的方法签名与余额、赠金、浏览器 PKCE 回调强绑定；独立服务把接口压小为 `profile`、`accessToken`、`invalidateAccessToken` 和登录/改密/退出，不污染上游包，也便于第二批整包卸载 `deepseek-account` | R20–R27 |
| 桌面与 Web 登录界面承载位置 | A 放在客户端 `ui-settings-account` 的 `shell.overlay`，桌面与 Web 共用，删除桌面主进程欢迎窗登录路径；B 保留桌面独立欢迎窗，Web 另写一套 | A | 桌面与 Web 共享同一套 React 表单、状态流和 locale，避免双份维护与行为漂移；且复用了已有的 `OnboardingSurface` + `acquireOverlayInert` | R20、R21、R25 |
| 退出登录时服务端吊销策略 | A 本地立即删令牌并回登录页，捕获的刷新令牌入内存退避队列在后台调 `/logout`；B 同步等待 `/logout` 成功后再退出 | A | 断网或认证服务故障时用户仍能立即退出并撤销本机模型，不卡死界面；服务端 `/logout` 幂等返回 204，服务恢复后自动补吊销 | R27 |
| 信任操作系统证书库的方式 | A 给 Host Node 进程传原生 `--use-system-ca`；B 启动时扫描 Linux 常见 CA 路径手工拼接 `NODE_EXTRA_CA_CERTS` 或自定义 `undici` Agent | A | 仓库基线已是 Node >=24.9，`--use-system-ca` 同时覆盖 Linux/macOS 系统证书库且对 `fetch`/`https` 透明生效，零自维护路径代码，不碰 `BOOTSTRAP_NAMES` 安全限制 | R114 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| 本机 `0600` 原子写入与权限校验 | `LocalCredentialProvider#modifyRecord` / `deleteRecord` / `assertOwnerOnly`（`packages/credentials/credentials-local/src/index.ts:127-146,678-730`） | 复用 | — |
| 挡住工作区交互的遮罩层 | `OnboardingSurface` + `acquireOverlayInert`（`packages/client/ui-settings-account/src/client/OnboardingSurface.tsx:16-42`、`overlay-inert.ts:9-23`） | 复用 | — |
| 退出登录二次确认对话框 | `SignOutDialog`（`packages/client/ui-settings-account/src/client/SignOutDialog.tsx:8-41`） | 复用 | — |
| 退出时中断运行中任务模式 | `installAccountTaskCancellation`（`packages/credentials/deepseek-account/src/account-tasks.ts:20-35`） | 参考新写 | 现有实现硬编码了 `deepseek-account` 路由与事件名，在 `identity-enterprise` 按同模式新写 |
| 后台指数退避吊销循环 | `revokeAccount`（`packages/credentials/deepseek-account-platform/src/logout.ts:21-37`） | 参考新写 | 现有实现绑定了 Platform `logoutAccount` 协议与 header，在 `identity-enterprise` 按同模式新写 |
| 通用 HTTP 重试 / 刷新单飞锁 | 无 | 新写 | 搜过 `singleFlight`、`refresh`、`Retryable`，仓库中均按服务局部实现（如 `deepseek-account-platform` 的 `this.removing`） |

## 可观测性

值班或内网排障时会问的问题：

1. 用户连不上认证服务时，是网络不通、证书校验失败，还是非 HTTPS 配置错误？
2. 用户反复被踢回登录页时，是账号被管理员停用、刷新令牌过期/被吊销，还是客户端并发续期导致旧令牌轮换冲突？
3. 断网退出登录后，后台吊销重试是否最终成功？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `enterprise-identity.auth.failed`（`warn`，含 `op`：`login`/`refresh`/`change-password`/`logout`、`errorCode`、`httpStatus`、`authHost`；严禁含密码、令牌、响应体） | 日志 | 问题 1、2 | `packages/credentials/identity-enterprise/src/protocol.ts` | R22、R23、R29、R114 |
| `enterprise-identity.session.ended`（`info`，含 `reason`：`user`/`expired`/`disabled`/`revoked`、`userId`） | 日志 | 问题 2 | `packages/credentials/identity-enterprise/src/index.ts` | R25、R27 |
| `enterprise-identity.revocation.settled`（`info`，含 `outcome`：`ok`/`aborted`、`attempts`；不含令牌） | 日志 | 问题 3 | `packages/credentials/identity-enterprise/src/logout.ts` | R27 |

客户端本地进程不接入集中式指标与告警系统（一期不做遥测上报，见 R62）；上述结构化日志写入 Host 本地日志，由内网排障或现场导出日志定位，无需配置服务端告警。

## 没定、但不改结构的点

- `POST {authBase}/login`、`/refresh`、`/change-password` 的单次请求超时默认设为 15 s、后台 `/logout` 重试上限退避为 60 s，后续可按内网延迟微调默认配置值，不改接口与结构。
- 登录挡板的卡片间距、标题配色等视觉细节在实现 `EnterpriseLoginOverlay` 时遵循 `dsh-client-ui-ux` 既有 token，不改插槽与状态机。
