# 账号与凭据（account）

<!-- combo:card
{
  "module": "account",
  "checked_commit": ":/sync application updates and offline plugin sources",
  "checked_at": "2026-11-19",
  "paths": [
    "packages/credentials",
    "packages/identity",
    "packages/api/account-controller",
    "packages/client/ui-settings-account"
  ]
}
-->

给客户端用户和各插件用：保存和解析凭据，提供需要人参与的授权流程、DeepSeek 账户登录与登出，以及桌面首次启动引导。

## 做什么

配置里只写凭据引用名，值由 `ctx.credentials` 的 provider 在运行时解析；默认 provider 把值存在 `$DSH_HOME/.credentials.yaml`（`packages/credentials/credentials-local/src/index.ts:2-6`）。`ctx.authorization` 是需要人参与才能取得凭据的流程注册表（`packages/credentials/authorization/src/index.ts:209`）。`DeepSeekAccount` 定义账户服务，`PlatformAccount` 用浏览器 PKCE 登录实现它；`AccountController` 把它暴露给客户端，`ui-settings-account` 提供登录与登出对话框、设置页账户区块和桌面首次引导。

## 入口

### Remote 命名空间 account

- 种类：Typert Remote（Host 服务）
- 代码：`packages/api/account-controller/src/index.ts`（`AccountController`，`:10-13`，`inject = ['deepseekAccount','agents']`）
- 做什么：转发 `getState`、`getProfile`、`getBalance`、`getUnnotifiedBonuses`、`ackBonusNotified`、`startSignIn`、`cancelSignIn`、`hasRunningAccountTasks`、`signOut`、`watch` 给账户服务，本身不保存状态

### HTTP GET /oauth/callback

- 种类：HTTP（登录期间临时注册的 exact 路由）
- 代码：`packages/credentials/deepseek-account-platform/src/index.ts:523-560`（`PlatformAccount`）
- 做什么：接收浏览器 PKCE 回调，校验 state 与 code（`:548`）后换取 token 并存成 grant 记录

### Cordis 服务 ctx.credentials

- 种类：Cordis 服务（抽象 `CredentialProvider`）
- 代码：`packages/credentials/credentials/src/index.ts:171-256`；实现 `LocalCredentialProvider`（`packages/credentials/credentials-local/src/index.ts:517`）
- 做什么：引用接口 `resolve`、`describe`、`set`、`unset`；记录接口 `readRecord`、`describeRecord`、`listRecords`、`modifyRecord`、`deleteRecord`；发出 `credentials/reference-updated`、`credentials/record-updated`

### Cordis 服务 ctx.authorization

- 种类：Cordis 服务（`AuthorizationService`，注入 `credentials`）
- 代码：`packages/credentials/authorization/src/index.ts:189-283`
- 做什么：`registerFlow`、`list`、`describe`、`cancel`、`begin`，管理授权尝试的生命周期

### Cordis 服务 deepseekAccount

- 种类：Cordis 服务（抽象 `DeepSeekAccount`）
- 代码：`packages/credentials/deepseek-account/src/index.ts:32-117`；实现 `PlatformAccount`（`packages/credentials/deepseek-account-platform/src/index.ts:84-85`，注册授权流程 `:138`）
- 做什么：账户状态、登录、登出；仅 Host 可用的 `resolveToken`、`rejectToken`、`getPlatformSession`、`getDeviceIdentity` 供模型路由取 token；发出 `deepseek-account/session-expired`、`deepseek-account/signed-out`、`deepseek-account/model-sign-in-required`

### 首次引导 shell.overlay「desktop-onboarding」

- 种类：Client UI 插槽
- 代码：`packages/client/ui-settings-account/src/client/index.ts:297-299`；组件 `src/client/DesktopOnboarding.tsx`
- 做什么：桌面首次启动引导；进度存在 settings 的 `ui-settings-account` 命名空间（`src/onboarding-settings.ts:5`）

### 设置页 settings.section「account」及其他账户插槽

- 种类：Client UI 插槽
- 代码：`packages/client/ui-settings-account/src/client/index.ts:313-341`
- 做什么：`settings.section` id `account`（order -10，仅在账户状态为 `credential-stored` 时注册）、`settings.models.sign-in`（向模型设置页注入登录入口）、`shell.quota-notice`、`shell.overlay` `account.platform-page`、`settings.launcher`；都要求 `account/watch` 访问权限

## 代码位置

### packages/credentials

- `credentials/src/`：服务定义，凭据引用与凭据键的品牌类型和校验、抽象 provider、事件
- `credentials-local/src/`：文件型 provider：分层解析、严格解析、写锁、文件监视、权限检查、旧格式迁移
- `authorization/src/`：授权流程注册表、错误类型、尝试生命周期
- `deepseek-account/src/`：账户服务定义与视图类型、Platform 请求头、运行中账户任务的判定与取消
- `deepseek-account-platform/src/`：PKCE 登录与 token、协议与 origin 校验、profile/余额/赠金、登出

### packages/identity/anonymous-user-id

- `src/`：读取或创建 `$DSH_HOME/.anonymous-user-id`，供遥测与反馈使用

### packages/api/account-controller

- `src/`：账户 Remote 控制器

### packages/client/ui-settings-account

- `src/index.ts`：Host 插件，向页面注入联系方式与赠金重试配置
- `src/client/`：登录与登出对话框、账户区块、首次引导、平台页、额度提示及其状态模块
- `locales/`、`assets/`：多语言文案与资源

## 术语

### CredentialRef（凭据引用）

配置里写的环境变量形式的名称，运行时解析出值（`.agents/notes/implemented/architecture/2026-08-13-credential-records-and-authorization-flows.md:19`）。别叫它：凭据值、key

### CredentialKey（凭据键）

记录键，格式 `<scope>/<id>`，scope 是所属插件的注册名，例如 `deepseek-account-platform/default`（`packages/credentials/credentials/src/index.ts:64-75`）。别叫它：凭据引用、provider 名

### CredentialRecord（凭据记录）

`api-key | grant` 联合类型，不分层，存在与否就是全部事实。别叫它：引用

### 授权流程（AuthorizationFlow）

插件注册的、需要询问人才能取得凭据的流程（`packages/credentials/authorization/src/index.ts:209`）。别叫它：登录服务

### DeepSeekAccount 与 PlatformAccount

前者是抽象服务定义（`ctx.deepseekAccount`），后者是 DeepSeek Platform 协议的实现。别叫它：把实现叫成服务定义

### 账户状态（AccountView.status）

只有 `signed-out` 和 `credential-stored` 两种（`packages/credentials/deepseek-account/src/types.ts:38-42`），后者只表示凭据已存储。别叫它：logged-in、已登录

### PlatformSession

仅限 Host 的 origin 与 token 快照，不经 RPC 暴露（`packages/credentials/deepseek-account/README.md:10`）。别叫它：用户会话、Session

### anonymous user id

按 harness home 生成的随机 UUID，用于遥测与反馈（`packages/identity/anonymous-user-id/src/index.ts:1-9`）。别叫它：账户 ID、用户 ID

## 决定

### 2026-07-30 凭据只归 provider，不进 process.env

凭据文档只归 provider 所有，任何界面都不把它加载进 `process.env`；`0600` 只挡其他 OS 用户，不对模型隔离（`.agents/notes/implemented/architecture/2026-07-30-credential-boundaries-and-atomic-registration.md:15-19`）。状态：有效

### 2026-08-13 凭据记录按插件名划分作用域，由授权流程写入

新增 record 键空间，key 以插件注册名为 scope；授权流程自己写入记录，seam 拒绝没有观察到提交就结束的流程；`modify` 持锁做网络刷新，所以锁等待时长单独配置（`.agents/notes/implemented/architecture/2026-08-13-credential-records-and-authorization-flows.md:19-38`）。状态：有效

### 2026-10-09 凭据解析优先级

`.credentials.yaml` > 继承的环境变量 > cwd `.env` > `$DSH_HOME/.env`，保存时写入胜出的那一层（`.agents/notes/implemented/architecture/2026-10-09-stored-credential-precedence.md:15-24`）。状态：有效

### 2026-10-12 headless 组合不挂载凭据与账户插件

headless bundle 禁用 `credentials`、`authorization`、`deepseek-account`，不读 `.credentials.yaml`（`.agents/notes/implemented/architecture/2026-10-12-headless-environment-auth.md:11-13`）。状态：有效

### 2026-09-14 DeepSeek 账户用 PKCE 加本地回环回调登录

S256 challenge，登录时临时注册 `/oauth/callback`，回调 origin 只接受 loopback，不支持反向代理；本地取消是权威结果；token 只发往配置的 `inferenceOrigin` 并拒绝重定向（`.agents/notes/implemented/architecture/2026-09-14-deepseek-account-login.md:15-17`）。状态：有效

### 2026-09-17 账户路由与官方 key 路由互不回退，登出取消运行中的账户任务

`deepseek-official` 与 `deepseek-account` 是两条独立路由；登出时取消正在运行的账户任务（`.agents/notes/implemented/architecture/2026-09-17-account-provider-signout.md:13-15`）。登出只删本地记录，不通知颁发方（`packages/credentials/authorization/README.md:149`）。状态：有效

### 现行代码（无对应决策记录） 凭据文件权限过宽时拒绝启动

`.credentials.yaml` 带 group 或 other 权限位时抛错并提示 `chmod 600`，Windows 跳过（`packages/credentials/credentials-local/src/index.ts:136-143`）；目录以 `0o700` 创建。诊断不引用密钥所在的源码行（`packages/credentials/credentials-local/README.md:161-163`）。状态：有效

## 现有测试

### credentials 与 authorization

- 位置：`packages/credentials/credentials/tests/credentials.spec.ts`、`packages/credentials/authorization/tests/authorization.spec.ts`
- 覆盖：引用与键的校验、seam 行为；流程注册、begin、cancel
- 怎么跑：`pnpm exec vitest run packages/credentials/credentials/tests packages/credentials/authorization/tests`

### credentials-local

- 位置：`packages/credentials/credentials-local/tests/`（`local`、`records`、`migration`、`watcher`、`drain`、`review-fixes`）
- 覆盖：分层解析、记录读写、旧格式迁移、热重载、释放
- 怎么跑：`pnpm exec vitest run packages/credentials/credentials-local/tests`

### deepseek-account 与 deepseek-account-platform

- 位置：`packages/credentials/deepseek-account/tests/`、`packages/credentials/deepseek-account-platform/tests/`
- 覆盖：账户任务、请求头；登录、授权回调、赠金、详情、诊断、登出
- 怎么跑：`pnpm exec vitest run packages/credentials/deepseek-account/tests packages/credentials/deepseek-account-platform/tests`

### account-controller

- 位置：`packages/api/account-controller/tests/`（`controller`、`signout-impact`）
- 覆盖：Remote 方法转发、登出对运行中任务的影响
- 怎么跑：`pnpm exec vitest run packages/api/account-controller/tests`

### ui-settings-account

- 位置：`packages/client/ui-settings-account/tests/`（28 个 `*.client.spec.ts(x)`）
- 覆盖：登录与登出对话框、首次引导、浏览器登录、额度提示、平台页、访问权限撤销等
- 怎么跑：`pnpm exec vitest run packages/client/ui-settings-account/tests`

### anonymous-user-id

- 位置：`packages/identity/anonymous-user-id/tests/anonymous-user-id.spec.ts`
- 覆盖：读取或创建匿名 ID
- 怎么跑：`pnpm exec vitest run packages/identity/anonymous-user-id/tests`

## 改动记录

| 日期 | 改了什么 | 原因 |
|---|---|---|
| 2026-11-19 | 建立卡片 | 企业内网定制版一期需求开始前梳理模块 |
