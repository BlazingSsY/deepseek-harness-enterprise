# 共用部分的技术方案 —— DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期）

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~shared-D2~~ …`），下面写原因。

跨模块的部分写在这里，只写一次：表结构改动、共用配置、共用代码。每个模块的 `design.md` 引用这里的 `shared-D<n>`，不重复写。

本文统一定义第一批与第二批（`requirements.md` 的"交付批次"）的全部跨模块契约：认证与网关 HTTP 协议、内嵌配置、企业身份状态与事件、服务端 SQLite 表结构、发布组合与服务端 profile、会话格式兼容，以及第二批的系统策略服务（`systemPolicy`）、设置锁定字段视图、权限目录策略标记、沙箱后端诊断接口与客户端跨插件设置页导航。

## 不变约束

共同约束见 [需求中的不变约束](../requirements.md#不变约束)，本文统一定义跨模块契约。

## 实施复杂度边界

一期按单实例内网业务服务实施：一个服务进程、SQLite 本地事务、现有 Cordis 生命周期。数据库约束解决唯一性和原子更新；普通网络失败返回明确错误，由用户重试或重新登录。

- 登录、刷新或改密已在服务端提交，但客户端没有收到响应时，不保证恢复同一令牌或重放同一响应。刷新重试若因旧令牌已轮换被拒绝，重新登录；改密结果不明时用新密码重新登录，仍失败则走管理员重置。不要为此保存明文令牌、增加响应日志、确认协议或补偿事务。
- 保留同一 Host 内共享一个续期 Promise、切号时丢弃旧响应、SQLite 事务与唯一约束。它们用于正常的并行请求和权限隔离；不扩展为跨进程协调、分布式锁或一致性框架。不同 Host 使用独立用户目录。
- 后台重试只用于模型目录同步与进程存活期间的退出吊销。鉴权明确拒绝且尚未开始推理时，允许续期后重试一次；已经开始推理或结果不明的改密请求不自动重放。模型同步只有一个调度定时器，退出吊销不建持久队列。
- 测试验证用户可观察的结果和安全边界，不强制无业务意义的字节一致、写盘次数或内部状态排列。新增故障机制须说明对应需求及现实触发条件；可用重新登录、手动重试或管理员处理恢复的偶发故障，不单独增加恢复子系统。

## shared-D1 enterprise-server ↔ 客户端：错误返回格式与错误码

- 需求：R5、R7、R11、R13、R15、R22、R25、R45

### 谁用

`enterprise-server` 产生，是这份错误码表的唯一负责方。读取方：`account`（身份服务 `packages/credentials/identity-enterprise`，把错误码映射成 R22 的中文提示）、`intranet-gateway`（`dsh-llm-intranet-sync`，按错误码决定刷新令牌、立即重拉或退避）、`model-access`（R45、R52 的提示）。

### 改什么

所有 `{authBase}/*`、`{gatewayBase}/v1/*`、`/admin/api/*` 的非 2xx 响应都用同一个 JSON 体：

```json
{ "error": { "code": "account_locked", "message": "账号已锁定", "field": "username", "retryAfterSeconds": 840 } }
```

- `code`：下表之一，客户端只按 `code` 分支，不解析 `message`。
- `message`：服务端写的中文说明，只用于日志和管理后台显示；不含密码、令牌、内置 key、上游 key、上游地址（R13，enterprise-server-T35、T43 类用例验证）。
- `field`：只在 400 `invalid_request` 时出现，写出出错的请求字段名（例如 `default`、`name`）。
- `retryAfterSeconds`：只在 423 `account_locked` 时出现，整数，剩余锁定秒数。
- `/v1/chat/completions` 在已经开始流式输出之后出错（含上游读流抛错、超时，或上游在 SSE 流内写出含顶层 `"error"` 的 `data:` JSON 帧）时，服务端按行拦截并擦除可能回显的上游 key，统一改发脱敏帧 `data: {"error":{"code":"upstream_error","message":"上游模型服务异常"}}\n\ndata: [DONE]\n\n` 后关闭连接；客户端 `llm-pi-ai` 在传入 `@earendil-works/pi-ai` 的 `onProviderStreamEvent` 回调中检测 `'error' in chunk`，提取该结构化 `error.code` 终止流，避免被底层 `if (!choice) continue` 静默丢弃后误报为可重试的 `'TRANSPORT'` 断流错误。

| `code` | HTTP | 含义 | 客户端怎么处理 |
|---|---|---|---|
| `invalid_credentials` | 401 | 用户名不存在或密码错（两者不区分）；计一次失败 | 提示"用户名或密码错误" |
| `account_locked` | 423 | 达到失败次数上限，在锁定期内 | 提示"账号已锁定"并显示剩余时间 |
| `account_disabled` | 403 | 账号被管理员停用；登录、刷新、模型列表、推理都返回它（R5） | 删本机令牌，回登录界面（R25） |
| `unauthorized` | 401 | 缺少或无效的访问令牌（签名错、用户不存在、`tokenVersion` 不符） | 用刷新令牌续期一次并在同一登录态下重发一次（R11、R24）；续期失败回登录界面 |
| `token_expired` | 401 | 访问令牌已过期 | 用刷新令牌续期后重发一次（发现与推理未吐出首块前均重发 1 次） |
| `refresh_token_invalid` | 401 | 刷新令牌不存在、已轮换、已吊销或已过期 | 删本机令牌，回登录界面 |
| `password_change_required` | 403 | 用受限令牌访问了改密以外的接口 | 显示改密界面 |
| `password_unchanged` | 400 | 新密码与旧密码相同 | 提示重新输入 |
| `client_key_invalid` | 401 | 网关请求缺少或带了无效、已停用的内置 key | 不续期、不重试；`catalogStatus` 置为 `'invalid-client-config'`，显示"客户端配置无效，请联系管理员"并隐藏重试按钮 |
| `model_not_permitted` | 403 | 模型不存在、已下线或当前用户不可见（三者不区分，不暴露模型是否存在） | 立即重拉模型列表（R45）；所选模型不在新列表里时清空选择（R52） |
| `upstream_error` | 502 | 上游失败或超时 | 显示可重试的错误；不重拉列表 |
| `invalid_request` | 400 | 请求体不合法，`field` 写出字段名 | 开发期错误，按原样显示 |
| `method_not_allowed` | 405 | 认证路由不支持该 HTTP 方法，`Allow` 响应头列出支持的方法 | 检查请求方法 |
| `service_unavailable` | 503 | 认证服务正在关闭，无法接纳新的登录尝试 | 显示可重试的错误 |
| `admin_required` | 403 | 非管理员访问 `/admin/api/*` | 只出现在管理后台 |
| `username_taken` | 409 | 新建或导入的用户名已存在 | 只出现在管理后台 |
| `last_client_key` | 409 | 停用最后一把有效内置 key | 只出现在管理后台 |
| `conflict` | 409 | 并发改密或并发修改同一行时后到的一方 | 重新读取后再试 |

### 迁移阶段

| 阶段 | 做什么 | 回滚触发条件 | 检查点 |
|---|---|---|---|
| 1 新增 | 服务端和客户端同一版本上线，没有旧调用方 | 客户端遇到表外 `code` | enterprise-server 与 account、intranet-gateway 的单测都按本表断言 `code` |

### 回滚

全新接口，没有旧数据；回滚即回退两端代码。以后只追加新 `code`，不改已有 `code` 的含义；客户端遇到不认识的 `code` 按 HTTP 状态处理（401 当 `unauthorized`，其余当可重试错误）。

## shared-D2 enterprise-server ↔ account：认证接口

- 需求：R5、R6、R7、R8、R9、R10、R17、R20、R22、R23、R24、R27、R29、R105、R114

### 谁用

`enterprise-server` 提供，令牌和锁定状态的唯一负责方。`account` 的身份服务 `dsh-identity-enterprise`（新包 `packages/credentials/identity-enterprise`）是唯一调用方。本机刷新令牌的负责方是 `account`（见 shared-D5）。

### 改什么

`authBase` 是内嵌配置给出的 HTTPS 地址（shared-D4），服务端把认证路由挂在同端口的 `/auth/` 下，所以部署时 `authBase` 写 `https://<host>/auth`。客户端在 `authBase` 不是 `https:` 时不发请求（R29）；TLS 校验用操作系统证书库（R114，account 模块落实）。认证接口不要求内置 key：内置 key 只标识客户端，登录靠密码和锁定保护，刷新和退出靠刷新令牌本身；R11 只约束网关接口（shared-D3）。

所有请求和响应都是 `application/json; charset=utf-8`。时间字段都是 Unix 毫秒整数。

**令牌集合 `TokenSet`**（登录、刷新、改密成功时返回）：

```json
{
  "userId": "usr_0123456789abcdef0123456789abcdef",
  "accessToken": "JWT_OPAQUE_STRING",
  "accessExpiresAt": 1763600000000,
  "refreshToken": "BASE64URL_43_CHARS",
  "refreshExpiresAt": 1766192000000,
  "mustChangePassword": false,
  "username": "u1001",
  "displayName": "张三",
  "company": "C1",
  "department": "D1"
}
```

`userId` 是服务端生成的稳定用户主键（`usr_` 前缀，客户端直接读取该字段构造 `EnterpriseProfile.userId`，无需解码 JWT），`username` 是工号（Q1），`displayName` 是"账户名"（R3、R8）。响应里永远没有 `password`、密码哈希、上游 key。

**访问令牌**：JWT，`alg` 固定 `HS256`，签名密钥由服务端首次启动时生成并存在数据库 `settings.jwt_secret`（shared-D6），客户端不校验签名、只当不透明字符串。声明：`sub`（用户 id，`usr_` 前缀）、`scope`（`full` 或 `password-change`）、`tv`（用户的 `token_version`）、`iat`、`exp`。默认 15 分钟（R105，`settings.access_ttl_seconds`）。服务端每次校验都按 `sub` 读用户行，比对 `status` 和 `tv`，所以停用、重置密码、角色变更在下一次请求就生效（R5）。

**刷新令牌**：32 字节随机数的 base64url，只存 SHA-256 哈希（shared-D6 `refresh_tokens`）。默认 30 天未使用即过期（R105，`settings.refresh_ttl_seconds`），每次使用都轮换：旧令牌立即作废，返回新令牌（R9）。

| 接口 | 请求 | 成功 | 失败 `code`（shared-D1） |
|---|---|---|---|
| `POST {authBase}/login` | `{"username","password"}` | `mustChangePassword=false` 时 200 `TokenSet`；`mustChangePassword=true` 时 200 `{"userId","accessToken","accessExpiresAt","mustChangePassword":true,"username","displayName","company","department"}`，`accessToken` 的 `scope` 是 `password-change`，没有 `refreshToken` | `invalid_credentials`、`account_locked`、`account_disabled`、`invalid_request` |
| `POST {authBase}/refresh` | `{"refreshToken"}` | 200 `TokenSet`（新的刷新令牌，资料字段是当前值） | `refresh_token_invalid`、`account_disabled` |
| `POST {authBase}/logout` | `{"refreshToken"}` | 204，只吊销这一个刷新令牌（R10）；令牌不存在或已吊销也返回 204，所以客户端的后台重试是幂等的（R27） | `invalid_request` |
| `POST {authBase}/change-password` | 头 `Authorization: Bearer {token}`（`password-change` 或 `full`）；体 `{"oldPassword","newPassword"}` | 200 `TokenSet`，`mustChangePassword=false`；用户 `token_version` 加 1，原受限令牌和该用户其他访问令牌作废 | `account_locked`（锁定期内拒绝猜解旧密码）、`invalid_credentials`（旧密码错，计失败）、`unauthorized`、`account_disabled`、`password_unchanged`、`invalid_request`、`conflict` |

注：管理后台首次改密单独使用 `POST /admin/api/change-password`（要求 `role === 'admin'`，仅返回短期 `scope: 'full'` `accessToken` 与管理员资料，不写 `refresh_tokens` 表，避免管理端产生未受控长期刷新令牌）。不提供 `GET {authBase}/me`：登录和刷新响应已带全部资料字段，客户端缓存最近一次 `TokenSet` 的资料部分供 `account.getProfile` 使用。

锁定（R7）：同一用户连续 `invalid_credentials` 达到 `settings.lock_threshold`（默认 5）次时写 `users.locked_until = now + settings.lock_seconds * 1000`（默认 900 秒 = 900000 ms）；锁定期内登录和改密即使密码正确也返回 423；锁定到期后第一次正确登录把 `failed_attempts` 清零。用户名不存在时不写任何记录。

### 迁移阶段

| 阶段 | 做什么 | 回滚触发条件 | 检查点 |
|---|---|---|---|
| 1 新增 | 服务端新路由与客户端身份服务同版本上线 | 刷新轮换导致正常用户反复回登录界面 | enterprise-server-T6–T31、account 登录与续期用例通过 |

### 回滚

全新接口。回滚时回退客户端到上一版本即回到 DeepSeek 登录；服务端数据库保留不动。

## shared-D3 enterprise-server ↔ intranet-gateway：网关接口

- 需求：R11、R13、R14、R15、R16、R45、R46、R47、R50、R53、R103、R104

### 谁用

`enterprise-server` 提供，模型列表、可见范围、上游 key 的唯一负责方。调用方：`intranet-gateway`（`packages/llm/dsh-llm-intranet-sync`，拉列表和推理），推理请求经 `packages/llm/llm-pi-ai` 发出。`model-access` 只读 intranet-gateway 产出的模型目录，不直接调用网关。

### 改什么

服务端把网关路由挂在同端口的 `/v1/` 下。`gatewayBase` 可以写根地址或以 `/v1` 结尾的地址，由现有的 `gatewayBase()` 归一（定义在 `packages/llm/dsh-llm-intranet-sync/src/config.ts:51-60`，调用点在 `src/discovery.ts:18`；`dsh-llm-intranet-sync` 内部保留 `http:` 兼容以支持本机单测 mock 网关，生产配置文件必须为 `https:` 由 `app-boot` 的 `readEnterpriseConfig` 强制把关）。

**请求凭据（R11、R46）**：每个网关请求都必须同时带

- `Authorization: Bearer ACCESS_TOKEN`，值为当前访问令牌（`scope` 必须是 `full`）
- `X-DSH-Client-Key: CLIENT_KEY`，值为内置 key

服务端先校验内置 key（`client_key_invalid`），再校验用户令牌（`unauthorized`、`token_expired`、`account_disabled`、`password_change_required`）；任一缺失都返回 401 且不访问上游。客户端不得在 401 后改用只带内置 key 的请求重试。内置 key 头由 `llm-pi-ai/request-headers` 等待链添加（`packages/llm/llm-pi-ai/src/index.ts:114`）；Bearer 令牌经 `resolveApiKey` 按请求取当前访问令牌，替换现在的静态值（`packages/llm/dsh-llm-intranet-sync/src/index.ts:86`、`packages/llm/dsh-llm-intranet-sync/src/discovery.ts:26`）。具体改法在 intranet-gateway 的 design.md。

**`GET {gatewayBase}/v1/models`**：

```json
{
  "object": "list",
  "data": [
    {
      "id": "A",
      "object": "model",
      "displayName": "模型 A",
      "contextLength": 64000,
      "maxOutputTokens": 8192,
      "capabilities": { "tools": true, "image": false, "reasoning": true }
    }
  ]
}
```

- 只返回当前用户可见且在线的模型，按 `id` 升序；没有可见模型时 200 和空 `data`（R15、R47）。
- `id` 是管理员设定的模型名，也是推理请求的 `model` 值。`displayName`、`maxOutputTokens` 可缺省；`contextLength` 和 `capabilities` 三个布尔值总是给出（R16、R53）。
- 没有 `default` 字段，也没有任何"默认模型"标记（R50、Q49）。
- 不含上游地址和上游 key（R13）。模型配置不变时返回相同的模型及能力信息，不要求 JSON 字节序列相同；访问记录不属于模型业务状态。
- 现有的列表解析器只认 `contextWindow`、`context_length` 等字段（`packages/llm/llm-pi-ai/src/discovery.ts:207-213`），不认 `contextLength` 和 `capabilities`；intranet-gateway 负责让解析读到这两个字段，见它的 design.md。

**`POST {gatewayBase}/v1/chat/completions`**：OpenAI Chat Completions 兼容（R103）。服务端按 `model` 查模型，用户不可见、不存在、已下线一律 403 `model_not_permitted` 且不访问上游。转发时：

- 保留请求体并将请求体中的 `model` 替换为 `models.upstream_model`，请求头替换为 `Authorization: Bearer UPSTREAM_KEY`（该模型的上游 key），去掉 `X-DSH-Client-Key` 和用户令牌；URL 为该模型的上游地址加 `/chat/completions`。
- 每次请求都现读上游 key，所以管理员更换 key 后下一次请求就用新 key，客户端不用重启（R14）。
- `stream: true` 时按 UTF-8 换行符（`\n`）流式逐行缓冲转发 SSE（不缓冲整段响应）：若检测到上游发出的 `data:` JSON 帧顶层包含 `"error"`，立即拦截并替换为标准脱敏错误帧 `data: {"error":{"code":"upstream_error","message":"上游模型服务异常"}}\n\ndata: [DONE]\n\n` 后结束响应；同时对所有写出帧执行当前模型 `upstream_api_key` 明文子串擦除兜底（R13）。
- 上游非 2xx、连接失败或超时：502 `upstream_error`，不回显上游的响应体、地址、key。

### 迁移阶段

| 阶段 | 做什么 | 回滚触发条件 | 检查点 |
|---|---|---|---|
| 1 新增 | 服务端网关路由与客户端新请求凭据同版本上线 | 流式输出被缓冲或串流 | enterprise-server-T32–T50、intranet-gateway-T11–T14 通过 |

### 回滚

全新接口。回滚即回退两端；客户端回退后 `dsh-llm-intranet-sync` 回到静态 `apiKey`，不能再访问本网关（网关拒绝没有用户令牌的请求），这是预期结果。

## shared-D4 desktop-app → app-boot → 插件：内嵌配置

- 需求：R30、R32、R33、R34、R106、R110

### 谁用

- 写入方：`desktop-app` 的打包脚本（`apps/desktop/scripts/package-kylin.ts`），CI 由 `scripts/kylin-ci.mjs` 和 `.github/workflows/kylin-package.yml:79-87` 传值。
- 读取与校验方：`app-boot`，新文件 `packages/boot/app-boot/src/enterprise-config.ts`，是运行时配置值的唯一负责方。
- 使用方：`account`（`authBase`）、`intranet-gateway`（`gatewayBase`、`clientKey`、`models`），都通过 Cordis 服务 `enterpriseConfig` 读取，不读文件、不读环境变量。

### 改什么

**文件格式**：`enterprise.json`，UTF-8 JSON，打包进 `resources/runtime/enterprise/enterprise.json`（经 `apps/desktop/linux-electron-builder.config.mjs:97-98` 现有的 `runtime` extraResources 一起带上）。

```json
{
  "schema": 1,
  "authBase": "https://sso.intra.test/auth",
  "gatewayBase": "https://gw.intra.test/v1",
  "clientKey": "<REDACTED>",
  "models": [{ "id": "A", "contextLength": 64000, "maxOutputTokens": 8192, "capabilities": { "tools": true, "image": false, "reasoning": true } }]
}
```

- `schema` 必须是 1；`authBase`、`gatewayBase` 必须是 `https:` URL，不含用户信息、查询和片段；`clientKey` 非空；`models` 可缺省，元素字段同 shared-D3 列表项，只用于网关没给能力字段时补齐（R53）。
- 出现其他顶层字段（包括 `defaultModel`）即无效，错误写出字段名（R50、Q49）。

**打包注入（R106、R110）**：

- CI 变量：`DSH_ENTERPRISE_AUTH_BASE`、`DSH_ENTERPRISE_GATEWAY_BASE`、`DSH_ENTERPRISE_CLIENT_KEY`，可选 `DSH_ENTERPRISE_MODELS_JSON`（直接传模型能力清单 JSON 字符串，避免 Docker 容器挂载外路径不可达或写工作区破坏 `kylin-ci.mjs` 的 `git status --porcelain` 检查）或本地 `DSH_ENTERPRISE_MODELS_FILE`（指向本机能力清单 JSON 文件，`DSH_ENTERPRISE_MODELS_JSON` 优先）。仓库根 `.github/workflows/kylin-package.yml`（仅在 `edition == 'enterprise'` 时注入）与 `enterprise/.github/workflows/kylin-package.yml` 保持一致，`docker run` 对每个变量各传一个 `--env`。
- 本地文件：`apps/desktop/enterprise.local.json`，格式同上，写进 `.gitignore`。
- 合并：逐字段取值，CI 变量有值的字段覆盖本地文件的同名字段。
- 打包脚本在 `electron-builder` 之前校验，缺失或无效即以非 0 退出并写出缺失的字段名，不产出安装包；同一输入在 x64、arm64 和重复打包时写出逐字节相同的 `enterprise.json`（键按上面顺序，2 空格缩进，末尾换行）。
- R33 门禁：新 `scripts/verify-enterprise-embed.ts` 挂进 `scripts/run-gates.ts`，拒绝提交 `enterprise.local.json`、`enterprise.json` 以及测试夹具以外的真实地址或 key（测试夹具只用 `*.intra.test` 域名和 `k-` 前缀的假 key）。

**运行时读取（R30、R32、R110）**：

```ts
/** Embedded client configuration after deploy-file overrides; frozen. */
export interface EnterpriseConfig {
  readonly authBase: string
  readonly gatewayBase: string
  readonly clientKey: string
  readonly models: readonly EnterpriseModelCapability[]
}
export type EnterpriseConfigErrorCode = 'missing' | 'invalid'
export class EnterpriseConfigError extends Error {
  readonly code: EnterpriseConfigErrorCode
  readonly path: string
  readonly field: string | undefined
}
export function readEnterpriseConfig(options: { embeddedPath: string; deployPath: string }): EnterpriseConfig
```

- `deployPath` 默认由调用方传 `/etc/dsh-kylin/deploy.yml`；文件不存在或为空时跳过；存在时只允许 `authBase`、`gatewayBase` 两个键，写了 `clientKey` 等其他键即 `invalid` 并写出字段名；覆盖后的地址同样要求 `https:`（R32）。
- 读不到内嵌文件 → `missing`；JSON 或 YAML 解析失败、字段无效 → `invalid`，`path` 和 `field` 写出位置。捕获底层 `JSON.parse` / YAML `SyntaxError` 时**剥离原始异常 `message` 中的原文摘录**，仅保留固定脱敏描述，严防 `clientKey` 附近语法损坏导致密钥片段进入日志或错误详情（R34）。不回退到 DeepSeek 官方地址。
- 错误消息不含 `clientKey` 的值。
- 调用方：① 桌面端由 Electron 主进程在拉起 `DesktopHostProcess` 前预检 `process.resourcesPath/runtime/enterprise/enterprise.json`（失败留在恢复弹窗可无限重试，不拉起 Host 子进程），同时透传 `DSH_DESKTOP_ENTERPRISE_CONFIG` 给 `apps/desktop-host/src/index.ts` 二次把关；② 打包态 CLI（`apps/desktop-host/src/cli.ts:7-33`）将 `join(supportDir, 'enterprise', 'enterprise.json')` 透传给 `runCli` → `runProfile`；③ `dsh web` / `headless` 在企业发行目录存在或显式声明企业模式时读取 `enterprise.json`，其中 `dsh web` 捕获 `EnterpriseConfigError` 时启动最小静态错误响应页展示"客户端配置缺失或已损坏，请联系管理员"（R110，绝不静默进入空模型工作区）；服务端 profile `enterprise-server` 不读取该文件。

**交给插件**：`RunProfileOptions`（`apps/cli/src/profile-boot.ts:247-263`）新增可选字段 `enterprise?: EnterpriseConfig`，`runProfile` 在第一个插件挂载之前、和 `environment` 同一时机把它作为只读服务 `enterpriseConfig` 提供给根 Context。插件用 `inject: ['enterpriseConfig']` 读取。它不是 Cordis 配置字段，所以 profile、home 补丁、`--patch` 都改不了（也为第二批的 R83 留出位置）；界面上不显示任何字段（R34）。`dsh-llm-intranet-sync` 的 `baseUrl`、`apiKey`、`fallbackModels` 配置字段删除（`packages/llm/dsh-llm-intranet-sync/src/config.ts:33-44`），改读 `enterpriseConfig`。

### 迁移阶段

| 阶段 | 做什么 | 回滚触发条件 | 检查点 |
|---|---|---|---|
| 1 读取与校验 | app-boot 新增 `readEnterpriseConfig`，`runProfile` 提供 `enterpriseConfig` | 非企业 profile 启动失败 | `web`、`headless`、`sdk` profile 不传 `enterprise` 时行为不变；app-boot-T1–T20 通过 |
| 2 打包注入 | 打包脚本校验并写 `enterprise.json`；CI 传变量；门禁上线 | 正式流水线打包失败 | desktop-app-T1–T11、T31、T32 通过 |
| 3 插件改读 | `dsh-llm-intranet-sync` 删 `baseUrl`/`apiKey`/`fallbackModels`，改读服务 | 已有部署 patch 里写了 `baseUrl` 导致启动失败 | 发布组合内不再出现 `baseUrl`、`apiKey`（R34） |

### 回滚

阶段 1、2 可单独回退。阶段 3 回退时恢复三个配置字段；已经分发出去的 `enterprise.json` 不需要处理，旧版本不读它。

## shared-D5 account → intranet-gateway、model-access、remotes、client UI：企业身份状态与事件

- 需求：R20、R21、R23、R24、R25、R26、R27、R28、R41、R47、R112

### 谁用

身份状态（是否登录、当前用户资料、访问令牌、本机刷新令牌）的唯一负责方是 `account` 的新插件 `dsh-identity-enterprise`（`packages/credentials/identity-enterprise`），Cordis 服务名 `enterpriseIdentity`。读取方：`intranet-gateway`（取访问令牌、监听登录退出以拉取或撤销模型）、`model-access`（按用户保存选择）、`account-controller`（`account.*` Remote）、`packages/api/remotes`（转发事件）、`ui-settings-account`（登录界面、设置页）。

### 改什么

**提供方 ID**：`packages/credentials/identity-enterprise/src/provider-id.ts` 是 `ENTERPRISE_LLM_PROVIDER_ID = 'intranet' as const` 的唯一定义。Host 和 Client 从 `@deepseek-ai/dsh-identity-enterprise/provider-id` 导入该值。

**类型**：`packages/credentials/identity-enterprise/src/types.ts` 通过 Client 可用的 `@deepseek-ai/dsh-identity-enterprise/types` 发布，仅包含类型与 Cordis 事件声明合并。

```ts
/** Server-assigned user id (`usr_` prefix); opaque to clients. */
export type EnterpriseUserId = Branded<'EnterpriseUserId'>
/** Monotonic sign-in attempt id; independent of `dsh-deepseek-account`. */
export type EnterpriseSignInAttemptId = Branded<'EnterpriseSignInAttemptId'>
export type EnterpriseSignInPhase =
  | 'initializing'
  | 'exchanging'
  | 'committing'
  | 'succeeded'
  | 'cancelled'
  | 'failed'
export type EnterpriseSignInErrorCode =
  | 'invalid-credentials'
  | 'account-locked'
  | 'account-disabled'
  | 'password-unchanged'
  | 'session-expired'
  | 'session-revoked'
  | 'insecure-auth-url'
  | 'tls-cert-error'
  | 'auth-unreachable'
  | 'protocol'
export interface EnterpriseSignInAttemptView {
  readonly attemptId: EnterpriseSignInAttemptId
  readonly phase: EnterpriseSignInPhase
  readonly errorCode?: EnterpriseSignInErrorCode
  readonly retryAfterSeconds?: number
}
/** Profile fields from the latest TokenSet. */
export interface EnterpriseProfile {
  readonly userId: EnterpriseUserId
  readonly username: string
  readonly displayName: string
  readonly company: string
  readonly department: string
}
/** Why the local session ended. */
export type EnterpriseSignOutReason = 'user' | 'expired' | 'disabled' | 'revoked'
export type EnterpriseAccountStatus = 'signed-out' | 'password-change-required' | 'signed-in'
/** `account/watch` snapshot for the enterprise account; carries no links and no tokens. */
export interface EnterpriseAccountView {
  readonly status: EnterpriseAccountStatus
  readonly attempt: EnterpriseSignInAttemptView | null
  readonly profile: EnterpriseProfile | null
  readonly canRetryStartupRefresh?: boolean
}
```

- `userId` 直接取服务端 `TokenSet.userId`（`usr_` 前缀，shared-D2、shared-D6），客户端无需解析 JWT。
- `EnterpriseSignInAttemptView` 独立定义在 `packages/credentials/identity-enterprise/src/types.ts`，不依赖 `@deepseek-ai/dsh-deepseek-account`，原生承载 10 种企业错误码与可选 `retryAfterSeconds`。
- `canRetryStartupRefresh` 仅在启动自动续期遇到认证服务网络/TLS 不可达且本机刷新令牌仍保留待重试时为 `true`（供登录界面渲染"重试"按钮调用 `retryStartupRefresh()`，见 `account-D2`、`account-D5`、`account-T10`）；其余状态下省略或为 `false`。
- `EnterpriseAccountView` 取代 `AccountView` 作为 `account/watch` 的推送值，没有 `links`。测试默认响应 `packages/test-support/client-runtime/src/assembly/remote-default-responses.ts:53` 在 `AccountController` 与 `ui-settings-account` 联合切换步骤（`S32`）同步改为 `{ status: 'signed-out', attempt: null, profile: null }`（account-T46）；同文件 `:21-26` 的 `session/modelCatalog` 默认值在 `S44` 同步改为 `default: null`。

**事件**（在 `src/types.ts` 中用声明合并扩展 `@deepseek-ai/cordis` 的 `Events`，每项写 `@mode`，有参数时逐项写 `@param`）：

| 事件 | 模式 | 参数 | 什么时候发 |
|---|---|---|---|
| `enterprise-identity/signed-in` | `emit` | `profile: EnterpriseProfile` | 登录或改密成功、启动续期成功、切换账号后；intranet-gateway 收到后拉取模型（R41） |
| `enterprise-identity/signed-out` | `emit` | `reason: EnterpriseSignOutReason, previousUsername?: string` | 本机令牌已删除之后（携带退出前用户名供本地审计记录操作人，R95）；intranet-gateway 收到后撤销全部内网模型（R27、R47）；model-access 不清用户保存的选择（Q44） |
| `enterprise-identity/session-expired` | `emit` | 无 | 续期失败（`refresh_token_invalid`、`account_disabled`）导致退出时，紧接在 `signed-out` 之后发；客户端界面据此回登录界面（R25） |

- 这些事件对模型不可见，不进入会话事件流（R100）；按 AGENTS.md"模型可见 ⟺ 写日志"，它们不写会话日志，只写身份服务自己的诊断日志（不含令牌）。
- `packages/api/remotes/src/remote-events.ts` **保留**原有 `@deepseek-ai/dsh-deepseek-account/types` 及两项 `deepseek-account/*` 转发表项（保证不改代码的 `packages/experimental/client-ui-cot-translation` 持续通过 Client `typecheck`），**追加** `{ event: 'enterprise-identity/signed-out', mode: 'emit' }` 和 `{ event: 'enterprise-identity/session-expired', mode: 'emit' }`（account-T45）。转发表与 Host 入口 `packages/api/remotes/src/index.ts` 均使用 `import type` 导入 `@deepseek-ai/dsh-identity-enterprise/types`。
- **客户端 Remote 挂载与 LiveShare 端点分类完备性契约**：
  1. `AccountController` 新增 `account/changePassword`、`account/retryStartupRefresh` 并下线 `account/getBalance`、`account/getUnnotifiedBonuses`、`account/ackBonusNotified` 时，必须同步更新 `packages/experimental/liveshare/src/endpoint-classification.ts:86-96`（新端点标 `'owner-only'`，删已下线三项）；
  2. `dsh-llm-intranet-sync` 新增 `TypertRemoteService('intranetModels')`（`@Remote refresh()`）时，必须在 `packages/llm/dsh-llm-intranet-sync/package.json` 暴露 `./typert` 与 `./remote`、在 `@deepseek-ai/dsh-typert-protocol` 合并 `RemoteErrorDetailsMap`（`'intranet/not-signed-in'`、`'intranet/refresh-failed'`）、在 `packages/api/remotes/src/client/index.ts` 导入并 `$mount(intranetModelsRemote)`，并在 `liveshare/src/endpoint-classification.ts` 登记 `'intranetModels/refresh': 'owner-only'`。
- **包清单与文档**：身份包清单声明两个子路径，`tsconfig.base.json` 映射包入口和两个子路径，`tsconfig.host.json` 与 remotes 两套编译面引用该包。`pnpm-lock.yaml` 同步身份包的 importer 和 remotes 的工作区链接。身份包的 `README.md`、`README.zh.md` 与 `README.i18n.yaml` 记录导入路径，模型体验分类登记在 `scripts/verify-package-readme-model-experience.ts`。
- **产品用法分类**：在 S2 的运行时闭包中，身份包需要在 `scripts/product-package-policy.ts` 中登记为临时 `optional`。S32 随 `web-app` 默认挂载删除该条目，以 `verify-product-use` 检查。
- **Cordis 目录**：在 `scripts/gen-cordis-catalog.ts` 的 `SERVICE_PAGE`、`EVENT_SCOPE_PAGE`、`LINK_MAP` 登记归属。`pnpm run gen-cordis-catalog` 生成 `docs/subsystems/credentials.md`、`docs/subsystems/credentials.zh.md` 中的目录区块及 `packages/extensions/tool-cordis/src/api-catalog.ts`。凭据文档的配对记录为 `docs/subsystems/credentials.i18n.yaml`，分别用 `verify-cordis-catalog` 和 `verify-translation-pairing` 检查目录与配对（Q46）。

**Host 服务方法**（`packages/credentials/identity-enterprise/src/index.ts` 定义抽象 Cordis 服务；供 intranet-gateway、model-access 使用。Remote 方法在 account 的 design.md）：

```ts
interface EnterpriseIdentity {
  /** Current profile, or undefined when signed out. */
  readonly profile: EnterpriseProfile | undefined
  /** A valid `full`-scope access token, refreshed when within 60 s of expiry.
   * @throws EnterpriseIdentityError with code 'signed-out' | 'expired' | 'disabled' | 'network'. */
  accessToken(signal?: AbortSignal): Promise<string>
  /** Called by gateway users after a 401 (`unauthorized`/`token_expired`) or 403 (`account_disabled`) reply; short-circuits to sign-out on `account_disabled`, otherwise refreshes once and signs out on failure. */
  invalidateAccessToken(token: string, serverCode?: 'unauthorized' | 'token_expired' | 'account_disabled'): Promise<void>
}
```

**本机保存（R23）**：只保存刷新令牌、它的过期时间和 `EnterpriseProfile`，用现有本机凭据存储（`packages/credentials/credentials-local`）写成一条记录，文件权限 `0600`；访问令牌只在内存里；密码在登录请求发出后即丢弃，不进日志、不进事件参数。

### 迁移阶段

| 阶段 | 做什么 | 回滚触发条件 | 检查点 |
|---|---|---|---|
| 1 新增身份服务与事件 | 新包、新事件、新类型；Remote 转发表追加两项；重新生成 Cordis 目录 | 远程客户端收不到退出事件 | account-T45、T46、`verify-cordis-catalog` 通过 |
| 2 调用方切换 | `account-controller`、`ui-settings-account`、intranet-gateway 改依赖 `enterpriseIdentity` | 登录后工作区仍被挡住 | account 与 intranet-gateway 的 P0 用例通过 |

### 回滚

两阶段同版本发布。回退后本机留下的企业刷新令牌记录不再被读取，不影响旧版本；需要时由用户删除用户数据目录下的该记录。

## shared-D6 enterprise-server：SQLite 数据库

- 需求：R1、R3、R4、R5、R6、R7、R9、R10、R12、R13、R14、R15、R17、R102、R104、R105

### 谁用

只有 `enterprise-server` 读写，它是全部表的唯一负责方。客户端从不接触这份数据库。

### 改什么

用 Node 自带的 `node:sqlite`（和 `packages/storage/storage-sqlite/src/schema.ts:9` 相同），不新增依赖；WAL 模式；数据库文件和数据目录权限 `0600`/`0700`。不复用 `storage-sqlite` 的单元存储，因为它只存键值单元、没有迁移（`packages/storage/storage-sqlite/src/schema.ts:15-20`），这里要关系表和事务内的计数更新。

版本：常量 `ENTERPRISE_SERVER_SCHEMA_VERSION = 1`，存在 `PRAGMA user_version`。启动时：`0` → 在一个事务里建全部表、写初始管理员、写默认设置并把 `user_version` 设为 1；等于程序版本 → 正常启动；大于程序版本 → 非 0 退出并写出两个版本号，不改文件；小于程序版本 → 按顺序执行迁移函数（第一版没有）。以后每次改表结构加 1，只增不减。启动时以 `BEGIN IMMEDIATE` 建表，两个进程同时启动时只有一个建表成功（enterprise-server-T5）。

```sql
CREATE TABLE users (
  id TEXT PRIMARY KEY,                 -- 'usr_' + 16 random bytes hex
  username TEXT NOT NULL UNIQUE,       -- 工号
  display_name TEXT NOT NULL,          -- 账户名
  company TEXT NOT NULL,
  department TEXT NOT NULL,
  password_hash TEXT NOT NULL,         -- 'scrypt$N$r$p$salt$hash'
  role TEXT NOT NULL CHECK (role IN ('admin','user')),
  status TEXT NOT NULL CHECK (status IN ('active','disabled')),
  must_change_password INTEGER NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,                -- unix ms
  token_version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE models (
  id TEXT PRIMARY KEY,                 -- 对外的模型名，即 /v1/models 的 id
  display_name TEXT,
  upstream_base_url TEXT NOT NULL,
  upstream_api_key TEXT NOT NULL,
  upstream_model TEXT NOT NULL,        -- 转发时替换请求体 model
  context_length INTEGER NOT NULL,
  max_output_tokens INTEGER,
  supports_tools INTEGER NOT NULL,
  supports_image INTEGER NOT NULL,
  supports_reasoning INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('online','offline')),
  visibility TEXT NOT NULL CHECK (visibility IN ('all','departments','users')),
  updated_at INTEGER NOT NULL
);
CREATE TABLE model_grants (
  model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('department','user')),
  value TEXT NOT NULL,                 -- 部门名或 users.id
  PRIMARY KEY (model_id, kind, value)
);
CREATE TABLE client_keys (
  id TEXT PRIMARY KEY,                 -- 'ck_' + 8 random bytes hex
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,       -- SHA-256 hex
  last4 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','disabled')),
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE refresh_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,     -- SHA-256 hex
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  revoked_at INTEGER,
  replaced_by TEXT
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
```

- `settings` 的键：`lock_threshold`（默认 `5`）、`lock_seconds`（默认 `900`）、`access_ttl_seconds`（默认 `900`）、`refresh_ttl_seconds`（默认 `2592000`）、`jwt_secret`（首次启动生成的 32 字节 hex）。四个数值项最小为 1。没有任何默认模型设置项（R50）。
- 部门不单独建表：R3 的公司、部门是用户行上的文本，可见范围按部门名匹配（`model_grants.kind='department'`）。管理员改用户部门后，该用户下一次拉列表就按新部门过滤。
- 密码用 `node:crypto` 的 scrypt 加随机盐（R17）；上游 key 按明文存在只有服务进程能读的数据库里（R13 只要求不出服务器）；内置 key 和刷新令牌只存 SHA-256 哈希，内置 key 明文只在新增时返回一次（R104）。
- 停用用户（R5）：`status='disabled'` 并吊销该用户全部刷新令牌；访问令牌在下一次请求时因 `status` 校验失败。重置密码：`must_change_password=1`、`token_version+1`、吊销全部刷新令牌。
- 过期清理：服务启动时和每小时删除 `revoked_at` 或过期超过 7 天的 `refresh_tokens` 行。

### 迁移阶段

| 阶段 | 做什么 | 回滚触发条件 | 检查点 |
|---|---|---|---|
| 1 建库 | 首次启动建表，`user_version=1` | 建表失败或初始管理员缺失 | enterprise-server-T1–T5 通过 |

### 回滚

第一版没有旧数据。回退服务程序到更早版本时，若早版本的 `ENTERPRISE_SERVER_SCHEMA_VERSION` 更小，它会拒绝启动；回退前先备份数据目录，恢复备份即可。

## shared-D7 组合与 profile：企业客户端组合和 `enterprise-server` profile

- 需求：R1、R40、R47、R50、R61

### 谁用

- 发布组合的负责方：`desktop-app`（桌面加载 `dsh` 安装目录里的组合，`apps/desktop-host/src/index.ts:30-37`）和 Web（`packages/bundle/web-app/cordis.patch.yml`）。
- 加入组合的插件：`dsh-identity-enterprise`（account）、`dsh-llm-intranet-sync`（intranet-gateway）。
- 基础组合 `packages/bundle/base/cordis.patch.yml` 的负责方是 `model-access`（默认模型那一行）。
- 服务端 profile `enterprise-server` 的负责方是 `enterprise-server`。

### 改什么

- 基础组合：删掉 `agent-default-model` 的 `provider: deepseek-official`、`model: deepseek-flash`（`packages/bundle/base/cordis.patch.yml:89-94`），不再写死任何默认模型（R50、Q49）；首次登录时选择为空，由用户在模型选择器里选。为遵守 Q34/Q36 不破坏 `acp` 与 `sdk` 组合，第二批从 `base` 移出官方模型与账号插件时在 `packages/bundle/acp-app/cordis.patch.yml` 与 `packages/bundle/sdk-app/cordis.patch.yml` 显式保留其官方 provider 挂载。
- 企业客户端组合：在桌面和 Web 共用的发布组合（`packages/bundle/web-app/cordis.patch.yml`）里挂载 `dsh-identity-enterprise`（`S32` 挂载）和 `dsh-llm-intranet-sync`（`S43` 挂载，同时为 `ui-settings-intranet` 显式配置 `discoveryNamespace: llm-intranet-sync` 与 `providerId: intranet`），并从 `scripts/product-package-policy.ts:25` 移除 `dsh-llm-intranet-sync` 的过期 `optional` 声明（满足 `verify-product-use`）。`headless` 因显式禁用 `credentials`（`packages/bundle/headless/cordis.patch.yml:39-40`）且满足 `intranet-gateway-T47` 隔离要求，不挂载企业交互身份与同步插件。
- 服务端 profile：新增 bundle 包 `packages/bundle/enterprise-server`（`cordis.patch.yml` 挂载 webserver 与服务端插件），由 `apps/cli/package.json` 依赖，在 `packages/util/official-bundles/src/plugin-manager.ts` 加入 `HIDDEN_BUNDLES`，用 `dsh --profile enterprise-server` 启动；因已进入 `PROFILE_TEMPLATES` 默认闭包，**不写入** `scripts/product-package-policy.ts`（其 `static/**` 静态目录在 `S10` 登记进 `scripts/check-workspace-constraints.ts` 的 `packageFileExtras`）。同步更新双语 `docs/architecture.{md,zh.md,i18n.yaml}` 与 `verify-application-entrypoints`。
- systemd unit 模板 `deploy/enterprise-server/dsh-enterprise-server.service`（默认带 `Environment="NODE_OPTIONS=--use-system-ca"` 以信任内网 CA 访问 HTTPS 上游模型，`Restart=always`、`ExecStart=/usr/bin/env dsh --profile enterprise-server`），由 enterprise-server 的 design.md 细化。

### 迁移阶段

| 阶段 | 做什么 | 回滚触发条件 | 检查点 |
|---|---|---|---|
| 1 基础组合去掉默认模型 | 删除 `packages/bundle/base/cordis.patch.yml:91-94` 的 provider/model | SDK 或 headless 依赖默认模型的用例失败 | `packages/bundle/base/tests/base.spec.ts` 断言没有 provider/model（model-access-T2） |
| 2 客户端组合挂载企业插件 | 桌面和 Web 组合加两个插件 | 非企业构建也要求内嵌配置 | 发布组合启动时只访问内嵌地址（R61） |
| 3 服务端 profile | 新 bundle 和 profile | 服务端 profile 拉起了 agent 插件 | `dsh --profile enterprise-server` 启动后只监听一个端口 |

### 回滚

三阶段可分别回退；阶段 1 回退即恢复两行配置。

## shared-D8 会话格式：保持不变

- 需求：R100

### 谁用

会话格式的负责方是 `sessions`（`packages/core/session`）。本需求所有模块都不改它。

### 改什么

`SESSION_FORMAT_VERSION` 保持 `4`（`packages/core/session/src/types.ts:90`）。shared-D5 的身份事件不进入会话事件流；模型选择仍用现有字段记录；因退出登录中断的对话用现有中断事件，只把提示文字改成"已退出登录"（R112，文字属于 client UI）。

### 迁移阶段

| 阶段 | 做什么 | 回滚触发条件 | 检查点 |
|---|---|---|---|
| 1 不改 | 无数据改动 | 会话快照或 SDK 期望输出出现差异 | sessions-T1、T16 通过 |

### 回滚

没有改动，不需要回滚。

## shared-D9 第二批跨模块契约：系统策略服务 `systemPolicy` 与设置/插件锁定接口

- 需求：R80、R81、R82、R83、R84、R85、R87、R101、R107、R108

### 谁用

唯一负责方：`app-boot`（`packages/boot/app-boot/src/system-policy.ts`，挂为根 Context 只读服务 `systemPolicy`）。读取方：`intranet-gateway`（`lockedGatewayBase`、`allowedModelIds`）、`tool-execution`（`allowedPermissionPresets`、`lockedApprovalPolicy`）、`settings-controller` / `config-editor` / `plugin-manager`（拦截写操作并向 `client-ui` 透出只读锁定元数据）。

### 改什么

- **策略文件格式**（内置 `packages/boot/app-boot/resources/default-policy.yml` 与可选覆盖 `/etc/dsh-kylin/policy.yml`）：使用 `yaml.JSON_SCHEMA`（彻底禁止 `!!js`）解析，支持纯标准 Loader `PatchOptions[]` 数组，或仅含 `{ gatewayBase?: string, allowedModelIds?: readonly string[], patches: readonly PatchOptions[] }` 三个顶层键的对象（出现其他未知顶层键立即抛 `SystemPolicyError`；`allowedPermissionPresets` 与 `lockedApprovalPolicy` 从 `patches` 中针对 `permission`/`approval`/`sandbox-policy` 的锁定项自动提取，不设冗余顶层键；`gatewayBase`/`allowedModelIds` 不塞进插件 `config`，避免 `--dump-config` 与 `--dump-config-schema` 冲突）。
- **服务接口 `SystemPolicy`**：提供 `source: 'embedded' | 'override'`、`sourcePath: string`、`patches: readonly PatchOptions[]`、`lockedPlugins: readonly LockedPluginRule[]`、`lockedConfigPaths: Readonly<Record<string, readonly (readonly string[])[]>>`、`allowedPermissionPresets: readonly string[] | undefined`、`lockedApprovalPolicy: string | undefined`、`lockedGatewayBase: string | undefined`、`allowedModelIds: readonly string[] | undefined`、`isPluginLocked(id, moduleName)`、`isConfigPathLocked(ns, path)`（与 `app-boot-D2` 完全一致）。
- **Remote 锁定元数据**：`SettingsNamespaceView`（`packages/settings/settings/src/types.ts`）新增 `readonly lockedFields?: Readonly<Record<string, { readonly value: JsonValue; readonly source: 'embedded' | 'override' }>>`；在 `packages/api/settings-controller/src/types.ts` 声明合并 `RemoteErrorDetailsMap['settings/policy-locked']: { readonly ns: string; readonly fields: readonly string[]; readonly reason: 'policy-locked'; readonly source: 'embedded' | 'override' }`（写操作仅在试图改变某锁定字段生效值时拒绝，整节保存仅改未锁定字段时放行）；`PluginManager` 的 `ReadOnlyReason`（`packages/boot/plugin-manager/src/types.ts:26`）新增 `'policy-locked'`（同一步补齐 `plugin-manager/src/tools.ts` 与 `ui-plugin-manager/src/client/presentation.ts` 的穷举映射）。

### 迁移阶段

| 阶段 | 做什么 | 回滚触发条件 | 检查点 |
|---|---|---|---|
| 1 策略加载与透出 | 第二批步骤在第一批闭环（S71）之后叠加启用 | 未改动的锁定字段导致整节保存被误拒 | app-boot-T9–T50、client-ui-T1–T15 通过 |

### 回滚

第二批独立于第一批，回退第二批提交即恢复无策略层状态。

## shared-D10 第二批跨模块契约：权限目录策略标记与会话恢复运行时钳制

- 需求：R72、R73、R74、R82、R87、R100

### 谁用

负责方：`tool-execution`（`permission-presets`、`sandbox-policy`、`user-approval`）。读取方：`client-ui`（`ui-permission-presets`）、`sessions`（旧会话恢复与审计）。

### 改什么

- `PermissionCatalog`（`packages/interaction/permission-presets/src/types.ts`）新增 `readonly lockedByPolicy?: boolean`；前端 `ui-permission-presets/src/client/settings-store.ts` 当 `view.value.defaultPreset` 不在 `catalog.defaultOptions`（如升级前补丁残留 `'danger-full-access'`）时回退取 `catalog.defaultPreset`（`'workspace-write'`），不抛异常。
- **执行源头运行时钳制（兼顾 R100 与 R74/R82/R83）**：旧 v4 会话正常解析打开，但 `SandboxPolicyService#resolve` 与 `ApprovalService#effectivePolicy` 对会话日志投影出的历史模式按当前发布组合与 `systemPolicy` 允许集钳制——任何 `'danger-full-access'`（或超出策略允许范围的 `never`）在运行期强制钳制为 `'workspace-write'` + `'ask'`；`tool-bash`、`tool-pwsh`、`tool-executor-ptc` 与 `packages/fs/tool-fs/src/sandbox.ts` 统一禁止提权到 `'danger-full-access'`；`subagent` `captureDelegatedPolicyOverrides(parent)` 保持单参签名且只继承钳制后的安全模式。

### 迁移阶段

| 阶段 | 做什么 | 回滚触发条件 | 检查点 |
|---|---|---|---|
| 1 封堵与钳制 | 发布组合移除并运行期钳制 `danger-full-access` | 含旧预设的历史 v4 会话打不开或设置页报错 | tool-execution-T1–T25、sessions-T1、client-ui-T11 通过 |

### 回滚

回退对应包代码即可，历史会话 JSONL 未被破坏性改写。

## shared-D11 第二批跨模块契约：沙箱后端诊断接口与客户端设置页跳转导航

- 需求：R49、R54、R76

### 谁用

- `SandboxBackendName = 'bwrap' | 'landlock' | 'seatbelt' | 'windows-acl' | 'custom' | 'unavailable'` 与 `SandboxProvider#activeBackend(signal?: AbortSignal): Promise<SandboxBackendName>`：由 `tool-execution`（`packages/sandbox/sandbox` 基类默认返回 `'unavailable'`，`packages/sandbox/sandbox-local` 返回单次探测缓存的后端名）定义并提供，由 `intranet-gateway`（`ui-settings-intranet`）只读异步调用展示（R76）。
- 客户端跨插件打开设置页导航服务 `settingsNavigation`（`openSection(sectionId: string): void`）与 Host 注入的 `enterpriseMode: boolean` 初始标记：由 `ui-settings` 声明契约、`ui-settings-general` 注册实现，供 `ui-model-selection`（R49"进入内网诊断页"）与 `ui-settings-models`（R54 诊断入口）安全调用，且纯展示锁定徽标组件置于 `PLATFORM_MODULES` 白名单包 `@deepseek-ai/dsh-client-ui-primitives` 中以严格遵守 `client bundle purity` 门禁。

### 迁移阶段

| 阶段 | 做什么 | 回滚触发条件 | 检查点 |
|---|---|---|---|
| 1 导航与诊断透出 | 第一批 S48/S49 接入导航与 `enterpriseMode`，第二批 S84/S85 接入 `activeBackend()` | `tsdown.client.ts` 报跨插件 value import 错误 | model-access-T23、T29、intranet-gateway-T51–T54、`build:artifacts` 通过 |

### 回滚

纯内存接口扩展，按步骤回退即可。
