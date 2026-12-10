# 技术方案 —— sessions（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~sessions-D2~~ …`），下面写原因。

## 不变约束

遵守 [需求中的不变约束](../requirements.md#不变约束)。跨模块契约以 [共用方案](../shared/design.md) 为准；本模块只描述自身改动。

## 边界

- 这个模块管：保持现有会话格式 v4 与历史迁移链（v3 → v4）零破坏兼容（R100）；新增本地 JSONL 审计日志插件，订阅已有 Cordis 与会话事件并逐条追加写入 `$DSH_HOME` 下的独立 JSONL 文件（R95）；提供默认关闭的对话正文记录配置开关及启动期类型校验（R96）。
- 这个模块不管：远程审计上报与内网审计系统对接（一期暂不做，Q23）；身份登录/退出事件的生产（归 `account` 与 `shared-D5`）；系统策略文件加载与锁定（归 `app-boot`）；会话遥测与产品统计插件的移除（归 `app-boot`，R62）。
- 允许依赖：现有只读事件源（`session/event`、`tools/result`、`authorization/settled`、`plugin-manager/operation`、`settings/document-updated`、`app-boot/config-reload` 以及 `shared-D5` 新增的 `enterprise-identity/signed-in`、`enterprise-identity/signed-out`）；可选只读服务 `ctx.get('enterpriseIdentity')`（仅读取当前 `profile.username`）；路径解析 `dshHomePath`（`packages/util/home-paths/src/index.ts:160`）。
- 这些改动要触发下游复查：新增默认发布组合包 `@deepseek-ai/dsh-session-audit-jsonl` 直接挂载在 `packages/bundle/web-app/cordis.patch.yml`（同时覆盖桌面与 Web）与 `packages/bundle/headless/cordis.patch.yml`（不挂载进 `base` 以免污染 `sdk`/`acp` 自动化组合，且因已被默认 `PROFILE_TEMPLATES` 挂载而**不写入** `scripts/product-package-policy.ts`，遵守 `verify-product-use` 门禁）；不改 `SessionEventMap`，无需改 TS/Python SDK，但需通过 `sessions-T16` 快照比对确认无意外回归。

## sessions-D1 会话格式 v4 兼容与只读回归保障

- 需求：R100

### 调用链

```
打开历史会话（v4 或 v3）
  -> SessionStore 读取头行          packages/session/session-persistence-jsonl/src/format.ts:340  <- 不改（保持版本校验与错误码不变）
    -> v4 直接加载                  packages/core/session/src/types.ts:90                        <- 不改（SESSION_FORMAT_VERSION = 4）
    -> v3 经邻接迁移转为新 v4 文件  packages/session/session-format-v3-to-v4/                    <- 不改（原文件不移动、不覆盖）
```

### 改什么

- 引用 `shared-D8`：本模块不修改 `SESSION_FORMAT_VERSION = 4`（`packages/core/session/src/types.ts:90`）、不增删 `SessionEventMap` 任何成员、不修改 `refuseForeignFormatVersion()`（`packages/session/session-persistence-jsonl/src/format.ts:340`）与截断行恢复错误码。
- 审计日志写入独立的 JSONL 文件（见 `sessions-D2`），不向会话日志写入任何事件；企业身份事件（`shared-D5`）也不进入会话日志。
- 第一批与第二批交付前均执行历史会话夹具回归（v0.2.2-rc.1 夹具打开与继续对话、v3 → v4 迁移逐字节一致性、截断文件错误码一致、并发双窗口打开一致性，验证 `sessions-T1`–`sessions-T5`）以及 `pnpm run test:snapshot -t session-format` 和 TS/Python SDK 期望输出比对（验证 `sessions-T16`）。
- 没动的相关模块和原因：`packages/core/session`、`packages/session/session-persistence-jsonl`、`packages/session/session-format-v3-to-v4`、TS/Python SDK 均无需改动，因为 R100 明确要求一期不改变 agent 循环与会话事件格式。

### 契约

- 接口：`SESSION_FORMAT_VERSION` 恒为 `4`；`SessionEventMap` 成员与既有编码保持完全一致。

### 数据与迁移

引用 `shared-D8`：无会话数据格式变更，无需迁移，也不触碰既有会话文件。

## sessions-D2 本地 JSONL 审计日志插件与事件采集

- 需求：R95

### 调用链

```
各模块发出既有 Cordis 事件（登录、会话、工具、文件、审批、插件、配置）
  -> SessionAuditJsonlService 监听回调     packages/session/session-audit-jsonl/src/index.ts（新包） <- 这里新增
    -> 构造规范审计记录（附 ts、username）
    -> 进程内串行追加队列（单写入链，屏蔽并发交错）
      -> fs.promises.appendFile(dshHomePath('audit', 'audit.jsonl'), line + '\n', { mode: 0o600 })
                                           路径复用 packages/util/home-paths/src/index.ts:160
```

### 改什么

1. **新增独立插件包 `packages/session/session-audit-jsonl`（`@deepseek-ai/dsh-session-audit-jsonl`）**：
   - 在 `tsconfig.base.json`（路径映射）与 `tsconfig.host.json`（项目引用）注册该包，并挂载于企业发布组合 `packages/bundle/web-app/cordis.patch.yml`（覆盖桌面与 Web）和 `packages/bundle/headless/cordis.patch.yml`（同步声明在两个 bundle 的 `package.json#dependencies` 中；**不挂载到 `base`** 以避免污染 `sdk`/`acp`，且**不写入** `scripts/product-package-policy.ts` 以满足 `verify-product-use` 门禁）。所有事件监听通过 `ctx.on(...)` 注册，使插件重载或卸载时自动释放旧监听器，避免同一事件重复写两条（验证 `sessions-T9`）。
2. **事件采集映射与脱敏规则（全部只读订阅既有事件，不改动事件源行为）**：

| 审计种类 `kind` | 订阅事件与来源（`path:line`） | 记录字段与脱敏白名单（严禁含密码、令牌、上游 key） |
|---|---|---|
| `auth` | `enterprise-identity/signed-in`、`enterprise-identity/signed-out`（`shared-D5`）；`authorization/settled`（`packages/credentials/authorization/src/index.ts:57`） | `signed-in` 取 `payload.profile.username`；**`signed-out` 优先取事件载荷 `payload.previousUsername`**（避免状态已置 `null` 丢失退出工号）；`authorization/settled` 严格按白名单仅记录 `{ action: 'settled', provider, credentialRef, outcome }`，绝不记录解析后的凭据值 |
| `model_call` | `session/event`（`packages/core/session/src/index.ts:76`）中 `request/header`（`packages/core/session/src/types.ts:398`）、`assistant/message`（`:349,355`）与异常结束的 `turn/end` | 针对稀疏写入的 `request/header`，首次遇到某 `session` 时**逆向回扫 `session.events` 补齐最近一条 `request/header` 的 `{ provider, model }`**（续聊或 HMR 重载后不丢模型名）；正常完成写 `{ sessionId, turn, step, provider, model, usage, interrupted? }`，LLM 报错未产出 `assistant/message` 而结束的回合在 `turn/end` 补记 `{ sessionId, turn, provider, model, isError: true, errorCode? }` |
| `shell_command` | `tools/result`（`packages/core/tools/src/events.ts:49`），按工具名筛选 `bash`/`pwsh` | `sessionId?`、`callId`、`toolName`、**经 `redactCommandCredentials` 脱敏后的 `command`**（掩码 `Bearer`、`--password/--token/--api-key`、`PASSWORD=/TOKEN=/KEY=`、URL `user:pass@`、`sk-...`、JWT，遵守 R13/R23）、`isError` |
| `file_write` | **仅从 `tools/result` 提取文件变更工具**（`write`、`edit`、`apply_patch`、`str_replace_editor` 的写操作；**不订阅 `fs/observed`** 以免将大量文件读取误记为 `file_write`） | `sessionId?`、`callId`、`operation`（`write`/`edit`/`patch`）、`path`、`isError`（不记录文件内容） |
| `approval` | `session/event` 中 `approval/asked` 与 `approval/decided`（`packages/interaction/user-approval/src/types.ts:44,55`） | `sessionId`、`approvalId`、`toolName`、`callId?`、`outcome` |
| `plugin_change` | `plugin-manager/operation`（`packages/boot/plugin-manager/src/types.ts:424`）中 `phase === 'settled'` | `reason`（`install`/`remove`/`plugin`/`bundle`）、`target`、`enabled?`、`version?`、`changed`、`errorCode?` |
| `policy_change` | `session/event` 中 `permission/preset`（`packages/interaction/permission-presets/src/index.ts:53`）；`settings/document-updated`（`packages/settings/settings/src/types.ts:75`）；`app-boot/config-reload`（`packages/boot/app-boot/src/index.ts:55`） | `source`（`permission-preset`/`settings`/`config-reload`）、`field`/`preset`/`ns` |

3. **文件路径、显式 `chmod` 权限收紧与串行写入**：
   - 默认输出路径通过 `dshHomePath('audit', 'audit.jsonl')` 解析（`packages/util/home-paths/src/index.ts:160`）。首次初始化写入器时，先执行 `fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })` 并显式 `fs.promises.chmod(dir, 0o700)`；追加打开/创建 `audit.jsonl` 后显式执行一次 `fs.promises.chmod(filePath, 0o600)`（因为 `appendFile(..., { mode: 0o600 })` 对已存在的宽松权限文件不会自动收紧权限）。
   - 每行 JSON 必填顶层字段：`ts`（ISO 8601 UTC 字符串）、`username`（优先取事件携带如 `previousUsername` 或 `ctx.get('enterpriseIdentity')?.profile?.username ?? null`）、`kind`、`detail`。
   - 插件内部维护单条 Promise 串行追加队列（`writeChain`），所有回调同步入队、按序 `appendFile`，确保两个会话同一时刻触发事件时写出两条完整可解析的 JSON 行、绝不交错（验证 `sessions-T6`、`sessions-T7`、`sessions-T10`）。
   - 插件卸载（`Service.dispose`）时等待队列中已入队记录刷盘完成再退出。
4. **失败隔离（不中断对话）**：
   - 写入队列捕获全部 I/O 错误（目录只读、权限不足、磁盘满），打印一条包含文件路径和错误码的 Host warning 日志并继续后续队列，绝不向 `session/event` 或 agent 循环抛异常；目录恢复可写后，下一条事件自动恢复写入（验证 `sessions-T8`）。
5. **没动的相关模块和原因**：
   - `packages/session/session-telemetry` 与 `packages/session/session-telemetry-otel`：属于 R62 移除的公网遥测体系，且只覆盖 session ledger 不覆盖登录/插件/策略变更，故不复用也不改动。

### 契约

- 事件：本插件为纯观察者，不发出新的 Cordis 事件，也不注册 waterfall 拦截。
- 文件格式：UTF-8 JSONL，每行单个 JSON 对象，以 `\n` 结尾，权限 `0600`。

### 数据与迁移

本地新增独立追加文件 `$DSH_HOME/audit/audit.jsonl`，不修改任何现有数据库或会话文件，无迁移步骤；回滚即禁用或卸载该插件，已写出的本地日志文件保留不动。

## sessions-D3 对话正文记录开关与配置校验

- 需求：R96

### 调用链

```
Cordis Loader 加载 @deepseek-ai/dsh-session-audit-jsonl
  -> schemastery 校验 static Config     packages/session/session-audit-jsonl/src/index.ts <- 这里新增（类型错立即启动报错）
    -> 运行期捕获本次模型调用配置快照
      -> includeConversationBody === false（默认）-> model_call 仅写模型名与 token 数
      -> includeConversationBody === true         -> model_call 额外附带 prompt 与 response 正文
```

### 改什么

1. **严格配置 Schema（`SessionAuditJsonlService.static Config`）**：
   - `includeConversationBody: z.boolean().default(false)`：严格布尔类型，默认 `false`；若配置为 `"yes"`、`1` 等非布尔值，Cordis/schemastery 启动期直接校验失败并指出字段名 `includeConversationBody` 及期望类型 `boolean`，绝不按真值悄悄开启（验证 `sessions-T13`）。
   - `filePath: z.string()`（可选）：允许部署覆盖默认 `$DSH_HOME/audit/audit.jsonl` 路径（便于测试隔离与运维定制）。
2. **默认不记录对话正文（`includeConversationBody = false`）**：
   - `model_call` 记录仅含 `provider`、`model`、`usage`、`sessionId`、`turn`、`step`、`interrupted?`，绝不包含用户输入提示词与助手回复正文（验证 `sessions-T11`）。
3. **开启后仅记录真实用户正文（`includeConversationBody = true`）**：
   - 仅从 `source?.kind === 'user'` 的真实用户 `user/message`（排除系统钩子、`user-approval`、子 agent 回注等合成消息；按 `sessionId + turn` 暂存内存，turn 结束即释放）和 `assistant/message` 提取文本内容，写入 `detail.prompt` 与 `detail.response`（验证 `sessions-T12`）。
4. **HMR 热重载与对话进行中切换语义（`SettingsForms` `applies: 'live'`）**：
   - 开关变更触发 Cordis 插件热重载时，旧实例在 `Service.dispose` 中立即解绑 `ctx.on` 监听并排空已入队 `writeChain` 后再交接给新实例，来回切换开关不会造成重复记录（验证 `sessions-T14`）。
   - 当一次对话回合进行中途触发配置热重载（旧实例以 `includeConversationBody: false` 接收了 `user/message` 并卸载、新实例以 `includeConversationBody: true` 挂载或并发写同一文件）时，已按旧配置开始的该次调用不补录未捕获的用户提示词且新旧实例写入链串行排空、不交错、不重记（必跑单测验证 `sessions-T15`）。

### 契约

- 配置：`includeConversationBody`（`boolean`，默认 `false`）、`filePath`（可选 `string`，默认 `$DSH_HOME/audit/audit.jsonl`）。

### 数据与迁移

仅影响 `model_call` 审计行是否附加可选字段 `detail.prompt` 与 `detail.response`；消费者按可选字段读取，新旧行兼容。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 审计日志写在哪里 | A：作为新事件类型写进现有会话日志（`SessionEventMap`）；B：独立插件订阅既有事件，写入 `$DSH_HOME/audit/audit.jsonl` | B | 写进 `SessionEventMap` 直接违背 R100，且登录、插件安装卸载、策略变更不属于单个会话；独立 JSONL 插件对会话格式零侵入、接口最小 | R95、R100 |
| 是否复用 `session-telemetry` 框架 | A：作为 `SessionTelemetryBackend` 接入 `session-telemetry`；B：新建独立审计插件直接订阅各事件源 | B | `session-telemetry` 在 R62 中默认移除且只捕获 `session/event` 账本，无法覆盖登录、插件安装卸载与策略变更；独立插件与 R62 互不冲突 | R95、R62 |
| 并发写审计文件的防交错方式 | A：每次回调直接并发调用 `fs.promises.appendFile`；B：进程内单条 Promise 串行队列顺序追加 | B | 避免多会话同时触发大行（如开启正文时）导致操作系统非原子写交错，同时天然提供卸载前 drain 与统一错误收敛点 | R95、R96 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| `$DSH_HOME` 路径解析 | `dshHomePath`（`packages/util/home-paths/src/index.ts:160`） | 复用 | — |
| 会话事件订阅（模型调用、审批、权限预设） | `session/event`（`packages/core/session/src/index.ts:76`）、`assistant/message`（`packages/core/session/src/types.ts:349,355`）、`approval/decided`（`packages/interaction/user-approval/src/types.ts:55`） | 复用 | — |
| 工具结果与文件操作事件 | `tools/result`（`packages/core/tools/src/events.ts:49`）、`fs/observed`（`packages/fs/fs/src/index.ts:92`） | 复用 | — |
| 插件操作与配置变更事件 | `plugin-manager/operation`（`packages/boot/plugin-manager/src/types.ts:424`）、`settings/document-updated`（`packages/settings/settings/src/types.ts:75`）、`app-boot/config-reload`（`packages/boot/app-boot/src/index.ts:55`） | 复用 | — |
| 本地 JSONL 审计日志写入器 | 没有 | 新写 | 搜过 `audit`、`jsonl`、`session-telemetry`，仓库只有会话持久化和遥测上报，没有面向合规审计的独立 JSONL 写入器 |

## 可观测性

值班/运维人员排查本地审计与会话兼容问题时会问的 2 个问题：

1. 客户端本地审计日志是不是因为目录权限或磁盘空间停止写入了？
2. 升级后历史会话打开失败，是不是版本校验或迁移链出了回归？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `audit.write.failed`（`warn`，含 `filePath`、`errorCode`、`kind`；不含对话正文或凭据） | 日志 | 问题 1 | `SessionAuditJsonlService` 串行写入队列 catch 块 | R95 |
| `audit.write.recovered`（`info`，含 `filePath`、`droppedCount`） | 日志 | 问题 1 | `SessionAuditJsonlService` 写入失败后首次恢复成功时 | R95 |
| `audit_dropped_records_total`（进程内丢弃计数，附带在恢复/关闭日志中） | 指标 | 问题 1 | `SessionAuditJsonlService` | R95 |

### 告警：本地审计写入连续失败（Host 侧错误日志告警）

- 意思：客户端无法向 `$DSH_HOME/audit/audit.jsonl` 追加审计记录（例如目录只读或磁盘已满），虽然不阻断用户对话，但存在审计缺失风险。
- 先查：查看 Host 日志中的 `audit.write.failed` 里的 `filePath` 与 `errorCode`（如 `EACCES`/`EROFS`/`ENOSPC`），检查 `$DSH_HOME/audit` 目录权限与剩余磁盘空间。
- 升级给：终端运维 / 客户端支持值班。

每条新告警上线前人为触发一次，确认真的会响。

## 没定、但不改结构的点

- `audit.jsonl` 是否按天/按大小轮转及保留天数（一期单文件追加，后续如加轮转只改写入器内部，不改 JSONL 行格式与事件订阅）。
- 开启 `includeConversationBody: true` 时单条提示词/回复正文的最大截断长度（默认完整记录，后续可加可选上限配置项）。
