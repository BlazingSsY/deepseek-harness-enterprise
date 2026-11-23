# 共用部分的技术方案 —— DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期）

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~shared-D2~~ …`），下面写原因。

跨模块的部分写在这里，只写一次：表结构改动、共用配置、共用代码。每个模块的 `design.md` 引用这里的 `shared-D<n>`，不重复写。

本文只覆盖第一批（`requirements.md` 的"交付批次"）：后台服务、客户端登录、内嵌配置、自动发现模型。第二批的系统策略文件 `/etc/dsh-kylin/policy.yml`、审计 JSONL、权限预设锁定（R72–R74）、公网插件卸载（R60–R65、R111）、品牌（R87）不在本文设计，第二批开始时再追加 `shared-D<n>`。

## 不变约束

1. R13：上游模型 key 只保存在内网服务器上，任何返回给客户端的响应、安装包和客户端本地文件里都不出现（PRD §5.3）
2. R11：网关只受理同时带有合法用户令牌和内置 key 的请求，只带内置 key 的请求一律拒绝（PRD §5.3、§11）
3. R23：客户端不把密码写入磁盘或日志，本机只保存刷新令牌（PRD §5.2、§11）
4. R15：用户只能看到和使用可见范围内的模型，越权请求被后台拒绝（PRD §5.2、§5.5；Q3）
5. R33：仓库中提交的文件不含真实的认证地址、网关地址和内置 key（PRD §5.3）
6. R34：用户界面不显示、不要求填写网关地址和 key（PRD §5.3）
7. R61：全新安装后使用登录、对话、工具调用的全过程不访问任何公网地址（PRD §5.1）
8. R74：发布的桌面、Web、headless 组合中没有 `danger-full-access` 权限预设，任何途径都选不到它（PRD §6.1；Q36）
9. R83：被系统策略锁定的字段，用户的 profile、home 补丁和 `--patch` 都改不了（PRD §6.2）
10. R100：一期改动不改变 agent 循环与会话事件格式，升级前保存的会话在新版本中照常打开（PRD §1.3）

各条在本文的落实位置：R13 → shared-D3、shared-D6；R11 → shared-D3；R23 → shared-D5；R15 → shared-D3、shared-D6；R33 → shared-D4；R34 → shared-D4；R61 → shared-D4、shared-D7；R100 → shared-D8。R74、R83 属于第二批，本文不落实。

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
- `/v1/chat/completions` 在已经开始流式输出之后出错时，不改 HTTP 状态，改发一段 `data: {"error":{...}}` 后发 `data: [DONE]`，格式与上面相同。

| `code` | HTTP | 含义 | 客户端怎么处理 |
|---|---|---|---|
| `invalid_credentials` | 401 | 用户名不存在或密码错（两者不区分）；计一次失败 | 提示"用户名或密码错误" |
| `account_locked` | 423 | 达到失败次数上限，在锁定期内 | 提示"账号已锁定"并显示剩余时间 |
| `account_disabled` | 403 | 账号被管理员停用；登录、刷新、模型列表、推理都返回它（R5） | 删本机令牌，回登录界面（R25） |
| `unauthorized` | 401 | 缺少或无效的访问令牌（签名错、用户不存在、`tokenVersion` 不符） | 用刷新令牌续期一次；续期失败回登录界面 |
| `token_expired` | 401 | 访问令牌已过期 | 用刷新令牌续期后重发一次 |
| `refresh_token_invalid` | 401 | 刷新令牌不存在、已轮换、已吊销或已过期 | 删本机令牌，回登录界面 |
| `password_change_required` | 403 | 用受限令牌访问了改密以外的接口 | 显示改密界面 |
| `password_unchanged` | 400 | 新密码与旧密码相同 | 提示重新输入 |
| `client_key_invalid` | 401 | 网关请求缺少或带了无效、已停用的内置 key | 不续期、不重试；显示"客户端配置无效，请联系管理员" |
| `model_not_permitted` | 403 | 模型不存在、已下线或当前用户不可见（三者不区分，不暴露模型是否存在） | 立即重拉模型列表（R45）；所选模型不在新列表里时清空选择（R52） |
| `upstream_error` | 502 | 上游失败或超时 | 显示可重试的错误；不重拉列表 |
| `invalid_request` | 400 | 请求体不合法，`field` 写出字段名 | 开发期错误，按原样显示 |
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
  "accessToken": "<JWT>",
  "accessExpiresAt": 1763600000000,
  "refreshToken": "<43 字符 base64url>",
  "refreshExpiresAt": 1766192000000,
  "mustChangePassword": false,
  "username": "u1001",
  "displayName": "张三",
  "company": "C1",
  "department": "D1"
}
```

`username` 是工号（Q1），`displayName` 是"账户名"（R3、R8）。响应里永远没有 `password`、密码哈希、上游 key。

**访问令牌**：JWT，`alg` 固定 `HS256`，签名密钥由服务端首次启动时生成并存在数据库 `settings.jwt_secret`（shared-D6），客户端不校验签名、只当不透明字符串。声明：`sub`（用户 id，`usr_` 前缀）、`scope`（`full` 或 `password-change`）、`tv`（用户的 `token_version`）、`iat`、`exp`。默认 15 分钟（R105，`settings.access_ttl_seconds`）。服务端每次校验都按 `sub` 读用户行，比对 `status` 和 `tv`，所以停用、重置密码在下一次请求就生效（R5）。

**刷新令牌**：32 字节随机数的 base64url，只存 SHA-256 哈希（shared-D6 `refresh_tokens`）。默认 30 天未使用即过期（R105，`settings.refresh_ttl_seconds`），每次使用都轮换：旧令牌立即作废，返回新令牌（R9）。

| 接口 | 请求 | 成功 | 失败 `code`（shared-D1） |
|---|---|---|---|
| `POST {authBase}/login` | `{"username","password"}` | `mustChangePassword=false` 时 200 `TokenSet`；`mustChangePassword=true` 时 200 `{"accessToken","accessExpiresAt","mustChangePassword":true,"username","displayName","company","department"}`，`accessToken` 的 `scope` 是 `password-change`，没有 `refreshToken` | `invalid_credentials`、`account_locked`、`account_disabled`、`invalid_request` |
| `POST {authBase}/refresh` | `{"refreshToken"}` | 200 `TokenSet`（新的刷新令牌，资料字段是当前值） | `refresh_token_invalid`、`account_disabled` |
| `POST {authBase}/logout` | `{"refreshToken"}` | 204，只吊销这一个刷新令牌（R10）；令牌不存在或已吊销也返回 204，所以客户端的后台重试是幂等的（R27） | `invalid_request` |
| `POST {authBase}/change-password` | 头 `Authorization: Bearer <password-change 或 full 令牌>`；体 `{"oldPassword","newPassword"}` | 200 `TokenSet`，`mustChangePassword=false`；用户 `token_version` 加 1，原受限令牌和该用户其他访问令牌作废 | `invalid_credentials`（旧密码错，计失败）、`unauthorized`、`password_unchanged`、`invalid_request`、`conflict` |

不提供 `GET {authBase}/me`：登录和刷新响应已带全部资料字段，客户端缓存最近一次 `TokenSet` 的资料部分供 `account.getProfile` 使用，少一个接口。

锁定（R7）：同一用户连续 `invalid_credentials` 达到 `settings.lock_threshold`（默认 5）次时写 `users.locked_until = now + settings.lock_seconds`（默认 900）；锁定期内即使密码正确也返回 423；锁定到期后第一次正确登录把 `failed_attempts` 清零。用户名不存在时不写任何记录。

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

服务端把网关路由挂在同端口的 `/v1/` 下。`gatewayBase` 可以写根地址或以 `/v1` 结尾的地址，由现有的 `gatewayBase()` 归一（`packages/llm/dsh-llm-intranet-sync/src/discovery.ts:18`）。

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
- 不含上游地址和上游 key（R13）。同一用户两次请求在数据不变时逐字节相同，接口不写数据。
- 现有的列表解析器只认 `contextWindow`、`context_length` 等字段（`packages/llm/llm-pi-ai/src/discovery.ts:207-213`），不认 `contextLength` 和 `capabilities`；intranet-gateway 负责让解析读到这两个字段，见它的 design.md。

**`POST {gatewayBase}/v1/chat/completions`**：OpenAI Chat Completions 兼容（R103）。服务端按 `model` 查模型，用户不可见、不存在、已下线一律 403 `model_not_permitted` 且不访问上游。转发时：

- 只保留请求体，替换为 `Authorization: Bearer UPSTREAM_KEY`（该模型的上游 key），去掉 `X-DSH-Client-Key` 和用户令牌；URL 为该模型的上游地址加 `/chat/completions`。
- 每次请求都现读上游 key，所以管理员更换 key 后下一次请求就用新 key，客户端不用重启（R14）。
- `stream: true` 时逐段原样转发 `data:` 段，收到一段就写出一段，最后 `data: [DONE]`；不缓冲整段响应。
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

- CI 变量：`DSH_ENTERPRISE_AUTH_BASE`、`DSH_ENTERPRISE_GATEWAY_BASE`、`DSH_ENTERPRISE_CLIENT_KEY`，可选 `DSH_ENTERPRISE_MODELS_FILE`（指向能力清单 JSON 文件）。工作流从 `secrets.*` 读取，`docker run` 对每个变量各一个 `--env`。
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
- 读不到内嵌文件 → `missing`；JSON 或 YAML 解析失败、字段无效 → `invalid`，`path` 和 `field` 写出位置。不回退到 DeepSeek 官方地址。
- 错误消息不含 `clientKey` 的值。
- 调用方：桌面 Host（`apps/desktop-host/src/index.ts:30-37`，路径取 `process.resourcesPath` 下的 `runtime/enterprise/enterprise.json`）出错时进程以约定退出码结束，桌面主进程显示错误页（desktop-app 的 design.md）；CLI 的 `apps/cli/src/profile-boot.ts` 只在 profile 声明需要时读取（服务端 profile `enterprise-server` 不需要）。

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

**类型**（`packages/credentials/identity-enterprise/src/types.ts`，新文件）：

```ts
/** Server-assigned user id (`usr_` prefix); opaque to clients. */
export type EnterpriseUserId = Branded<'EnterpriseUserId'>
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
/** `account/watch` snapshot for the enterprise account; carries no links and no tokens. */
export interface EnterpriseAccountView {
  readonly status: 'signed-out' | 'password-change-required' | 'signed-in'
  readonly attempt: SignInAttemptView | null
  readonly profile: EnterpriseProfile | null
  readonly canRetryStartupRefresh?: boolean
}
```

- `userId` 取访问令牌的 `sub`；服务端以 `usr_` 前缀生成（shared-D6）。
- `SignInAttemptView` 复用现有类型（`packages/credentials/deepseek-account/src/types.ts:25`），`phase` 只会出现 `initializing`、`exchanging`、`committing`、`succeeded`、`cancelled`、`failed`；`errorCode` 增加企业登录的失败原因，取值和中文映射在 account 的 design.md。
- `canRetryStartupRefresh` 仅在启动自动续期遇到认证服务网络/TLS 不可达且本机刷新令牌仍保留待重试时为 `true`（供登录界面渲染“重试”按钮调用 `retryStartupRefresh()`，见 `account-D2`、`account-D5`、`account-T10`）；其余状态下省略或为 `false`。
- `EnterpriseAccountView` 取代 `AccountView` 作为 `account/watch` 的推送值，没有 `links`（不再有 `usageUrl`、`topUpUrl`，`packages/credentials/deepseek-account/src/types.ts:33-35`）。测试默认响应 `packages/test-support/client-runtime/src/assembly/remote-default-responses.ts:53` 改为 `{ status: 'signed-out', attempt: null, profile: null }` 并按这个类型声明（account-T46）。

**事件**（`dsh-identity-enterprise` 用声明合并加到 `@deepseek-ai/cordis` 的 `Events`，每个都写 `@mode` 和 `@param` JSDoc）：

| 事件 | 模式 | 参数 | 什么时候发 |
|---|---|---|---|
| `enterprise-identity/signed-in` | `emit` | `profile: EnterpriseProfile` | 登录或改密成功、启动续期成功、切换账号后；intranet-gateway 收到后拉取模型（R41） |
| `enterprise-identity/signed-out` | `emit` | `reason: EnterpriseSignOutReason` | 本机令牌已删除之后；intranet-gateway 收到后撤销全部内网模型（R27、R47）；model-access 不清用户保存的选择（Q44） |
| `enterprise-identity/session-expired` | `emit` | 无 | 续期失败（`refresh_token_invalid`、`account_disabled`）导致退出时，紧接在 `signed-out` 之后发；客户端界面据此回登录界面（R25） |

- 这些事件对模型不可见，不进入会话事件流（R100）；按 AGENTS.md"模型可见 ⟺ 写日志"，它们不写会话日志，只写身份服务自己的诊断日志（不含令牌）。
- `packages/api/remotes/src/remote-events.ts:35-36` 的 `API_REMOTE_FORWARDED_EVENTS` 把 `deepseek-account/session-expired`、`deepseek-account/model-sign-in-required` 两行换成 `{ event: 'enterprise-identity/signed-out', mode: 'emit' }` 和 `{ event: 'enterprise-identity/session-expired', mode: 'emit' }`（account-T45）。`signed-in` 不转发：客户端经 `account/watch` 推送拿到登录状态。
- 旧事件 `deepseek-account/session-expired` 的声明（`packages/credentials/deepseek-account/src/types.ts:93`）留在包里不删，企业组合里没有插件发它；它的监听方改到新事件，名单在 account 的受影响老代码表。
- 改了服务和事件后运行 `pnpm run gen-cordis-catalog`，由现有门禁 `verify-cordis-catalog`（`scripts/run-gates.ts:843`）检查（Q46）。

**服务方法**（供 intranet-gateway、model-access 使用；Remote 方法在 account 的 design.md）：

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
| 1 新增身份服务与事件 | 新包、新事件、新类型；Remote 转发表替换两行；重新生成 Cordis 目录 | 远程客户端收不到退出事件 | account-T45、T46、`verify-cordis-catalog` 通过 |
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

- 基础组合：删掉 `agent-default-model` 的 `provider: deepseek-official`、`model: deepseek-flash`（`packages/bundle/base/cordis.patch.yml:89-94`），不再写死任何默认模型（R50、Q49）；首次登录时选择为空，由用户在模型选择器里选。
- 企业客户端组合：在桌面和 Web 的发布组合里挂载 `dsh-identity-enterprise` 和 `dsh-llm-intranet-sync`（`dsh-llm-intranet-sync` 不再带 `baseUrl`、`apiKey` 配置，见 shared-D4），并把 `account-controller` 的依赖改到 `enterpriseIdentity`。DeepSeek 官方模型路由和 `deepseek-account` 插件在第一批只是不再被默认选中；从发布组合卸下属于第二批的 R60、R111。
- 服务端 profile：新增 bundle 包 `packages/bundle/enterprise-server`（`cordis.patch.yml` 挂载 webserver 与服务端插件），由 `apps/cli/package.json` 依赖，用 `dsh --profile enterprise-server` 启动；不挂载 agent、会话、工具、模型路由插件。`docs/architecture.md:43` 的启动规则不变，只在已发布 profile 列表里加上 `enterprise-server`，并同步 `verify-application-entrypoints`（不新增可执行入口）。
- systemd unit 模板 `deploy/enterprise-server/dsh-enterprise-server.service`（`Restart=always`、`ExecStart=… dsh --profile enterprise-server`），由 enterprise-server 的 design.md 细化。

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
