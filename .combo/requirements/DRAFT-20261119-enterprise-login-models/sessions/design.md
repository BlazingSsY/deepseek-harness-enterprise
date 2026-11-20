# 技术方案 —— sessions（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~sessions-D2~~ …`），下面写原因。

## 不变约束

1. R13：上游模型 key 只保存在内网服务器上，任何返回给客户端的响应、安装包和客户端本地文件里都不出现（PRD §5.3）（由 `enterprise-server`、`intranet-gateway` 与 `shared-D3`/`shared-D6` 落实；本模块审计日志不记录任何 key）
2. R11：网关只受理同时带有合法用户令牌和内置 key 的请求，只带内置 key 的请求一律拒绝（PRD §5.3、§11）（由 `enterprise-server`、`intranet-gateway` 与 `shared-D3` 落实，本模块不发网关请求）
3. R23：客户端不把密码写入磁盘或日志，本机只保存刷新令牌（PRD §5.2、§11）（由 `account` 与 `shared-D5` 落实；本模块审计日志仅记录登录状态与用户名，绝不记录密码或令牌，落实：`sessions-D2`）
4. R15：用户只能看到和使用可见范围内的模型，越权请求被后台拒绝（PRD §5.2、§5.5；Q3）（由 `enterprise-server`、`intranet-gateway` 与 `shared-D3` 落实，本模块仅被动记录已发生的模型调用事件）
5. R33：仓库中提交的文件不含真实的认证地址、网关地址和内置 key（PRD §5.3）（由 `desktop-app`、`app-boot` 与 `shared-D4` 落实，本模块不存部署配置）
6. R34：用户界面不显示、不要求填写网关地址和 key（PRD §5.3）（由 `model-access`、`app-boot` 与 `shared-D4` 落实，本模块不提供 UI）
7. R61：全新安装后使用登录、对话、工具调用的全过程不访问任何公网地址（PRD §5.1）（由 `app-boot` 与 `shared-D4`/`shared-D7` 落实；本模块审计日志只写本机 `$DSH_HOME`，不发起任何网络上报）
8. R74：发布的桌面、Web、headless 组合中没有 `danger-full-access` 权限预设，任何途径都选不到它（PRD §6.1；Q36）（由 `tool-execution` 落实，本模块仅记录策略变更事件）
9. R83：被系统策略锁定的字段，用户的 profile、home 补丁和 `--patch` 都改不了（PRD §6.2）（由 `app-boot` 落实；本模块审计插件配置项同样受系统策略约束）
10. R100：一期改动不改变 agent 循环与会话事件格式，升级前保存的会话在新版本中照常打开（PRD §1.3）（落实：`sessions-D1`、`shared-D8`；验证：`sessions-T1`、`sessions-T2`、`sessions-T3`、`sessions-T4`、`sessions-T5`、`sessions-T16`）

## 边界

- 这个模块管：保持现有会话格式 v4 与历史迁移链（v3 → v4）零破坏兼容（R100）；新增本地 JSONL 审计日志插件，订阅已有 Cordis 与会话事件并逐条追加写入 `$DSH_HOME` 下的独立 JSONL 文件（R95）；提供默认关闭的对话正文记录配置开关及启动期类型校验（R96）。
- 这个模块不管：远程审计上报与内网审计系统对接（一期暂不做，Q23）；身份登录/退出事件的生产（归 `account` 与 `shared-D5`）；系统策略文件加载与锁定（归 `app-boot`）；会话遥测与产品统计插件的移除（归 `app-boot`，R62）。
- 允许依赖：现有只读事件源（`session/event`、`tools/result`、`fs/observed`、`authorization/settled`、`plugin-manager/operation`、`settings/document-updated`、`app-boot/config-reload` 以及 `shared-D5` 新增的 `enterprise-identity/signed-in`、`enterprise-identity/signed-out`）；可选只读服务 `ctx.get('enterpriseIdentity')`（仅读取当前 `profile.username`）；路径解析 `dshHomePath`（`packages/util/home-paths/src/index.ts:160`）。
- 这些改动要触发下游复查：新增产品包 `@deepseek-ai/dsh-session-audit-jsonl` 需登记在 `scripts/product-package-policy.ts` 并挂载进发布组合（触发 `app-boot` 与 `verify-product-use` 门禁复查）；不改 `SessionEventMap`，无需改 TS/Python SDK，但需通过 `sessions-T16` 快照比对确认无意外回归。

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
   - 登记到 `scripts/product-package-policy.ts`，并在企业桌面与 Web 发布组合中挂载；所有事件监听通过 `ctx.on(...)` 注册，使插件重载或卸载时自动释放旧监听器，避免同一事件重复写两条（验证 `sessions-T9`）。
2. **事件采集映射（全部只读订阅既有事件，不改动事件源行为）**：

| 审计种类 `kind` | 订阅事件与来源（`path:line`） | 记录字段（不含密码、令牌、上游 key） |
|---|---|---|
| `auth` | `enterprise-identity/signed-in`、`enterprise-identity/signed-out`（`shared-D5`）；`authorization/settled`（`packages/credentials/authorization/src/index.ts:57`） | `action`（`signed-in`/`signed-out`/`settled`）、`reason?`、`outcome?` |
| `model_call` | `session/event`（`packages/core/session/src/index.ts:76`）中 `request/header`（`packages/core/session/src/types.ts:398`）与 `assistant/message`（`packages/core/session/src/types.ts:349,355`） | `sessionId`、`turn`、`step`、`provider`、`model`、`usage`（token 计数）、`interrupted?`（正文受 `sessions-D3` 开关控制） |
| `shell_command` | `tools/result`（`packages/core/tools/src/events.ts:49`），按工具名筛选 `bash`/`pwsh` | `sessionId?`、`callId`、`toolName`、`command`（请求命令字符串）、`isError` |
| `file_write` | `fs/observed`（`packages/fs/fs/src/index.ts:92`）的写入结果或 `tools/result` 中的文件写/改/删工具结果 | `sessionId?`、`callId?`、`operation`（`write`/`edit`/`delete`）、`path`、`isError`（不记录文件内容） |
| `approval` | `session/event` 中 `approval/asked` 与 `approval/decided`（`packages/interaction/user-approval/src/types.ts:44,55`） | `sessionId`、`approvalId`、`toolName`、`callId?`、`outcome` |
| `plugin_change` | `plugin-manager/operation`（`packages/boot/plugin-manager/src/types.ts:424`）中 `phase === 'settled'` | `reason`（`install`/`remove`/`plugin`/`bundle`）、`target`、`enabled?`、`version?`、`changed`、`errorCode?` |
| `policy_change` | `session/event` 中 `permission/preset`（`packages/interaction/permission-presets/src/index.ts:53`）；`settings/document-updated`（`packages/settings/settings/src/types.ts:75`）；`app-boot/config-reload`（`packages/boot/app-boot/src/index.ts:55`） | `source`（`permission-preset`/`settings`/`config-reload`）、`field`/`preset`/`ns` |

3. **文件路径、权限与串行写入**：
   - 默认输出路径通过 `dshHomePath('audit', 'audit.jsonl')` 解析（`packages/util/home-paths/src/index.ts:160`），首次写入前以 `mode: 0o700` 确保目录存在，文件以 `mode: 0o600` 追加写入。
   - 每行 JSON 必填顶层字段：`ts`（ISO 8601 UTC 字符串）、`username`（优先取事件携带或 `ctx.get('enterpriseIdentity')?.profile?.username ?? null`）、`kind`、`detail`。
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
3. **开启后记录正文（`includeConversationBody = true`）**：
   - 从同轮次 `user/message`（仅在开关为 `true` 时按 `sessionId + turn` 暂存内存摘要，turn 结束即释放）和 `assistant/message` 提取文本内容，写入 `detail.prompt` 与 `detail.response`（验证 `sessions-T12`）。
4. **重载与运行中切换语义**：
   - 开关在插件重载时生效，旧实例 `ctx.on` 监听随 `dispose` 释放，来回切换开关不会造成重复记录（验证 `sessions-T14`）。
   - 单次模型调用在开始时捕获当前开关值，避免半程状态撕裂（验证 `sessions-T15`）。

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
