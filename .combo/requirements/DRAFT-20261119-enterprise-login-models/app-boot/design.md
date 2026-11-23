# 技术方案 —— app-boot（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~app-boot-D2~~ …`），下面写原因。

## 不变约束

1. R13：上游模型 key 只保存在内网服务器上，任何返回给客户端的响应、安装包和客户端本地文件里都不出现（PRD §5.3）（落实：由 `enterprise-server` 和 `intranet-gateway` 落实，本模块在内嵌配置校验与错误消息中不接受、不记录任何上游 key；验证：`app-boot-T1`、`app-boot-T6`）
2. R11：网关只受理同时带有合法用户令牌和内置 key 的请求，只带内置 key 的请求一律拒绝（PRD §5.3、§11）（落实：由 `enterprise-server` 和 `intranet-gateway` 落实，本模块只通过只读服务 `enterpriseConfig` 提供内置 key；验证：`app-boot-T1`）
3. R23：客户端不把密码写入磁盘或日志，本机只保存刷新令牌（PRD §5.2、§11）（落实：由 `account` 落实，本模块不接触密码与刷新令牌；验证：见 `account` 测试计划）
4. R15：用户只能看到和使用可见范围内的模型，越权请求被后台拒绝（PRD §5.2、§5.5；Q3）（落实：由 `enterprise-server` 落实，本模块不内嵌默认模型，也不允许通过补丁绕过策略锁定的可用模型；验证：`app-boot-T1`、`app-boot-T27`）
5. R33：仓库中提交的文件不含真实的认证地址、网关地址和内置 key（PRD §5.3）（落实：由 `desktop-app` 打包注入与门禁落实，本模块运行时只从外部路径读取 `enterprise.json`；验证：见 `desktop-app-T6`–`desktop-app-T8`）
6. R34：用户界面不显示、不要求填写网关地址和 key（PRD §5.3）（落实：`app-boot-D1` 通过只读 Cordis 服务而非可编辑配置字段提供 `enterpriseConfig`，`app-boot-D4` 阻止设置与编辑路由改写锁定项；验证：`app-boot-T41`、`model-access` 测试计划）
7. R61：全新安装后使用登录、对话、工具调用的全过程不访问任何公网地址（PRD §5.1）（落实：`app-boot-D1`、`app-boot-D5`、`app-boot-D6`；验证：`app-boot-T51`–`app-boot-T53`、`app-boot-T58`–`app-boot-T59`）
8. R74：发布的桌面、Web、headless 组合中没有 `danger-full-access` 权限预设，任何途径都选不到它（PRD §6.1；Q36）（落实：由 `tool-execution` 移除预设，本模块在 `app-boot-D2`、`app-boot-D3`、`app-boot-D4` 通过系统策略锁定权限预设并拦截环境变量与 `--permission-mode`；验证：`app-boot-T28`、`app-boot-T34`、`app-boot-T35`、`app-boot-T40`）
9. R83：被系统策略锁定的字段，用户的 profile、home 补丁和 `--patch` 都改不了（PRD §6.2）（落实：`app-boot-D2`、`app-boot-D3`、`app-boot-D4`；验证：`app-boot-T16`–`app-boot-T19`、`app-boot-T21`、`app-boot-T26`–`app-boot-T32`、`app-boot-T40`–`app-boot-T45`）
10. R100：一期改动不改变 agent 循环与会话事件格式，升级前保存的会话在新版本中照常打开（PRD §1.3）（落实：本模块不改 `agent-loop` 与 `SessionEventMap`，引用 `shared-D8`；验证：见 `sessions` 测试计划）

## 边界

- 这个模块管：
  - 第一批：内嵌配置 `enterprise.json` 与 `/etc/dsh-kylin/deploy.yml` 的读取、校验和只读服务 `enterpriseConfig` 注入（R30、R32、R110）；`webworker-runtime` 对 `app-boot` 导出签名的编译期类型校验（Q48）。
  - 第二批：系统策略文件（内嵌默认策略 + `/etc/dsh-kylin/policy.yml` 覆盖）的读取、校验与只读服务 `systemPolicy` 注入（R80、R81、R107）；CLI 与桌面 Host 两条启动路径的策略层叠加、将 `systemPolicy.lockedGatewayBase` 合入 `enterpriseConfig` 与合成后锁定校验（R82–R85、R101、R107、R108）；`ConfigEditor`、`SettingsController`（`describe` 附带 `lockedFields`、写拦截返回 `settings/policy-locked`）、`PluginManager`（`readOnlyReason: 'policy-locked'`）、`headless --permission-mode` 的 Host 侧策略写拦截与锁定元数据暴露（R82–R85、R87）；发布组合卸下官方账号、遥测/统计/反馈、公网搜索、插件源探测与推荐（R60–R65）；构建时移除清单门禁（R111）。
- 这个模块不管：
  - 安装包如何构建和注入 `enterprise.json`、CI secrets 透传、仓库敏感值门禁、Electron 原生错误页 UI、品牌与 `.desktop`（由 `desktop-app` 负责）。
  - 登录流程、令牌存储与刷新（由 `account` 负责）；网关拉取模型与推理请求头（由 `intranet-gateway` 负责）；设置页面置灰与"由管理员配置"文案渲染（由 `client-ui` 负责）；权限预设定义本身与沙箱执行（由 `tool-execution` 负责）。
- 允许依赖：
  - 只依赖 Cordis 基础设施（`@deepseek-ai/cordis`、`@deepseek-ai/cordis-plugin-include`、`@deepseek-ai/cordis-plugin-loader`、`js-yaml`、`yaml`）和 `shared-D4`、`shared-D7` 约定的格式；不反向依赖业务插件实现（如 `identity-enterprise`、`dsh-llm-intranet-sync`）。
- 这些改动要触发下游复查：
  - `EnterpriseConfig`、`EnterpriseConfigError` 的字段或错误码变更（影响 `desktop-app`、`account`、`intranet-gateway`）。
  - `SystemPolicy` 服务接口、`SettingsNamespaceView` 锁定字段元数据、`PluginInfo.readOnlyReason` 新增 `'policy-locked'`（影响 `client-ui`、`tool-execution`、`packages/client/ui-plugin-manager`）。
  - `ProfileContext` 或 `readProfilePatches` 签名变更（影响 `packages/boot/hmr`、`packages/boot/plugin-manager`、`packages/boot/config-editor`、`packages/experimental/webworker-runtime`）。

## app-boot-D1 app-boot / cli / desktop-host：内嵌配置与部署地址读取（第一批）

- 需求：R30、R32、R110

### 调用链

```
桌面 Host 路径：
apps/desktop-host/src/index.ts:23-38   main()
  -> readEnterpriseConfig({ embeddedPath, deployPath })  packages/boot/app-boot/src/enterprise-config.ts   <- 新增
  -> runProfile({ ..., enterprise })                     apps/cli/src/profile-boot.ts:273                  <- 这里改
    -> boot(..., prepare: hostCtx.provide('enterpriseConfig', enterprise))
                                                         apps/cli/src/profile-boot.ts:326-342              <- 这里改
      -> 失败时抛 EnterpriseConfigError，经 main().catch IPC { type: 'fatal', code, ... } 回传主进程
                                                         apps/desktop-host/src/index.ts:149-159            <- 这里改

CLI 路径：
apps/cli/src/bin.ts:32-45             main()
  -> runProfile({ ..., enterprise? }) apps/cli/src/profile-boot.ts:273                                     <- 这里改
    -> 若当前 profile 声明需要内嵌配置，调用 readEnterpriseConfig(...)
    -> hostCtx.provide('enterpriseConfig', enterprise)   apps/cli/src/profile-boot.ts:328                  <- 这里改
```

### 改什么

- 新增 `packages/boot/app-boot/src/enterprise-config.ts` 并从 `packages/boot/app-boot/src/index.ts` 导出 `readEnterpriseConfig`、`EnterpriseConfig`、`EnterpriseModelCapability`、`EnterpriseConfigError`、`EnterpriseConfigErrorCode`，严格遵循 `shared-D4` 定义。
  - `readEnterpriseConfig({ embeddedPath, deployPath })` 同步读取 `embeddedPath`（UTF-8 JSON），校验 `schema === 1`、`authBase` 和 `gatewayBase` 为不含用户信息/查询/片段的 `https:` URL、`clientKey` 为非空字符串、可选 `models` 数组每项字段合法；出现任何未知顶层键（特别是 `defaultModel`）抛出 `EnterpriseConfigError('invalid', embeddedPath, field)`，拒绝任何写死默认模型的企图（R30、Q49）。
  - 读取 `deployPath`（默认 `/etc/dsh-kylin/deploy.yml`）：`ENOENT` 或文件全空白/空文档时跳过；存在且非空时用 `yaml.load(..., { schema: yaml.JSON_SCHEMA })` 解析（拒绝 `!!js`），只允许 `authBase` 与 `gatewayBase` 两个键，出现 `clientKey` 等任意其他键即抛出 `EnterpriseConfigError('invalid', deployPath, field)`；覆盖后的 URL 同样要求 `https:`（R32）。
  - 内嵌文件不存在时抛出 `EnterpriseConfigError('missing', embeddedPath, undefined)`；JSON/YAML 语法错误抛出 `EnterpriseConfigError('invalid', path, undefined)`。任何错误消息中严禁拼入 `clientKey` 原文，也不回退到 DeepSeek 官方地址（R110）。
  - 返回深度 `Object.freeze` 的只读对象，保证同一进程多次调用返回一致结果且不改写磁盘文件。
- 在 `apps/cli/src/profile-boot.ts:247-264` 的 `RunProfileOptions` 新增可选 `enterprise?: EnterpriseConfig`；在 `apps/cli/src/profile-boot.ts:326-342` 的 `boot` `prepare` 回调中，与 `profileContext`、`DSH_LAUNCH_ENVIRONMENT_KEY` 同一时机执行 `hostCtx.provide('enterpriseConfig', options.enterprise)`（存在时），并通过 `@deepseek-ai/cordis` 声明合并注册 `Context.enterpriseConfig?: EnterpriseConfig`。
- 在 `apps/desktop-host/src/index.ts:26-38` 接收主进程传入的内嵌配置路径（环境变量 `DSH_DESKTOP_ENTERPRISE_CONFIG`），在 `runProfile` 前调用 `readEnterpriseConfig({ embeddedPath, deployPath: process.env.DSH_ENTERPRISE_DEPLOY_PATH ?? '/etc/dsh-kylin/deploy.yml' })`；若捕获 `EnterpriseConfigError`，在 `apps/desktop-host/src/index.ts:149-159` 的 `fatal` IPC 消息附带 `{ errorKind: 'enterprise-config', code: error.code, path: error.path, field: error.field }` 供 `desktop-app` 展示"请联系管理员"错误页。
- 没动的相关模块和原因：`enterprise-server` profile 与 `sdk` / `acp` profile 不传 `enterprise`，保持零影响；`packages/llm/dsh-llm-intranet-sync` 的配置字段删除在 `intranet-gateway` 方案中落实。

### 契约

- 接口：与 `shared-D4` 完全一致：`readEnterpriseConfig(options: { embeddedPath: string; deployPath: string }): EnterpriseConfig`；Cordis 只读服务名 `enterpriseConfig`；桌面 Host `fatal` IPC 向下兼容扩展可选字段 `errorKind?: 'enterprise-config'`、`code?: EnterpriseConfigErrorCode`、`path?: string`、`field?: string`。

### 数据与迁移

无持久化数据改动，引用 `shared-D4`。

## app-boot-D2 app-boot：系统策略读取与只读 `systemPolicy` 服务（第二批）

- 需求：R80、R81、R82、R84、R85、R107、R108

### 调用链

```
CLI / Desktop Host 启动：
readSystemPolicy({ embeddedPath, overridePath })  packages/boot/app-boot/src/system-policy.ts    <- 新增
  -> parsePolicyPatchList(binName, file, content) packages/boot/app-boot/src/system-policy.ts    <- 新增（无 !!js）
  -> extractPolicyLocks(patches)                  packages/boot/app-boot/src/system-policy.ts    <- 新增
  -> 挂入 ProfileContext.systemPolicy             packages/boot/app-boot/src/profile-context.ts:25 <- 这里改
  -> hostCtx.provide('systemPolicy', policy)      apps/cli/src/profile-boot.ts:328               <- 这里改
```

### 改什么

- 新增 `packages/boot/app-boot/src/system-policy.ts` 并从 `packages/boot/app-boot/src/index.ts` 导出：
  - 数据来源（R80、R81、R107）：接受 `{ embeddedPath: string; overridePath?: string }`（`overridePath` 默认 `/etc/dsh-kylin/policy.yml`）。先检查 `overridePath`：存在则整份读取并完全取代内嵌策略（不与内嵌策略合并）；`ENOENT` 时读取 `embeddedPath`（安装包内嵌的默认策略 `resources/runtime/enterprise/policy.yml`，在 DEB 与 AppImage 上均强制存在）。若 `overridePath` 存在但不可读、非合法 YAML、不是顶层数组（包括已删除的顶层 `plugins:` 简写）、或含任意 `!!js` 标签，立刻抛出类型化 `SystemPolicyError`（含 `path`、`field`、`reason`），不回退到内嵌策略（R81、R108、Q25）。
  - 策略文件格式：标准 Loader patch 数组（每项为 `{ id, name?, disabled?, config? }`），使用 `yaml.JSON_SCHEMA`（不启用 `entryListSchema` 的 `!!js` 标签）解析，彻底禁止策略文件自身出现 `!!js` 表达式（`app-boot-T13`）。
  - 锁定元数据提取（跨模块批二契约）：从策略 patch 列表编译出冻结的 `SystemPolicy` 对象并作为只读 Cordis 服务 `ctx.systemPolicy` 提供：
    ```ts
    export interface LockedPluginRule {
      readonly id: string
      readonly moduleName?: string
      readonly disabled: boolean
    }
    export interface SystemPolicy {
      readonly source: 'embedded' | 'override'
      readonly sourcePath: string
      readonly patches: readonly PatchOptions[]
      readonly lockedPlugins: readonly LockedPluginRule[]
      /** Locked config paths per plugin id, e.g. `sandbox-policy` -> `['mode']`, `permission` -> `['presets']`. */
      readonly lockedConfigPaths: Readonly<Record<string, readonly (readonly string[])[]>>
      /** Allowed permission preset names when policy restricts `permission.presets` or `sandbox-policy.mode`. */
      readonly allowedPermissionPresets: readonly string[] | undefined
      /** Locked default approval policy when policy pins `approval.policy`. */
      readonly lockedApprovalPolicy: string | undefined
      /** Locked gateway base URL and allowed model ids when policy constrains intranet gateway (R85). */
      readonly lockedGatewayBase: string | undefined
      readonly allowedModelIds: readonly string[] | undefined
      isPluginLocked(id: string, moduleName?: string): LockedPluginRule | undefined
      isConfigPathLocked(ns: string, path: readonly string[]): boolean
    }
    ```
  - **R85 网关地址与可用模型锁定提取**：当策略数组包含针对 `id: 'llm-intranet-sync'` 的规则且其 `config` 声明了 `gatewayBase` 或 `allowedModelIds` 时，`extractPolicyLocks` 校验 `gatewayBase` 为不含用户信息/查询/片段的 `https:` URL（与 `shared-D4` 同规）、`allowedModelIds` 为非空字符串数组（或空数组），将其写入 `SystemPolicy.lockedGatewayBase` / `SystemPolicy.allowedModelIds`，并在 `lockedConfigPaths['llm-intranet-sync']` 中登记 `['baseUrl']`、`['gatewayBase']`、`['allowedModelIds']`（供 `ConfigEditor.edit` 与 `SettingsController` 拒写）；同时**从发给 `readProfilePatches` 的 Cordis patch `config` 中剥离 `gatewayBase` 与 `allowedModelIds` 策略元键**，避免传入 `dsh-llm-intranet-sync` 的严格 Cordis `Config`（已按 `intranet-gateway-D1` 移除 `baseUrl`）。
  - 默认内嵌策略文件（仓库随包模板 `packages/boot/app-boot/resources/default-policy.yml`，由 `desktop-app` 打包进 `resources/runtime/enterprise/policy.yml`）：
    - 锁定 R60–R64 移除清单全部插件为 `disabled: true`（按 `id` 和 `name` 双重标记：`deepseek-account`/`@deepseek-ai/dsh-deepseek-account-platform`、`llm-deepseek`/`@deepseek-ai/dsh-llm-deepseek-api-key`、`llm-deepseek-account`/`@deepseek-ai/dsh-llm-deepseek-account`、`session-telemetry-otel`/`@deepseek-ai/dsh-session-telemetry-otel`、`desktop-product-telemetry`/`@deepseek-ai/dsh-host-product-telemetry-otel`、`product-analytics`/`@deepseek-ai/dsh-client-product-analytics`、`message-feedback`/`@deepseek-ai/dsh-message-feedback`、`web-search-deepseek`/`@deepseek-ai/dsh-web-search-deepseek`、`web-deepseek-api`/`@deepseek-ai/dsh-web-deepseek-api`），并锁定 `ui-plugin-manager` 的 `registryProbeEnabled: false`。
    - 锁定 `sandbox-policy.mode` 为 `'workspace-write'`、`approval.policy` 为 `'ask'`、`permission.presets` 不含 `danger-full-access`（与 `tool-execution` 配合）。
- 没动的相关模块和原因：不增加文件监听（热更新策略需重启进程，`app-boot-T15`）；`client-ui` 如何渲染"由管理员配置"文案由 `client-ui` 消费 `SettingsController.describe` 和 `PluginManager.listPlugins` 落实。

### 契约

- 接口：Cordis 只读服务 `systemPolicy`（`@deepseek-ai/cordis` 声明合并 `Context.systemPolicy?: SystemPolicy`），在第一个插件挂载之前注入，与 `enterpriseConfig` 同生命周期。
  - `client-ui` 通过 `SettingsController.describe` 返回的 `SettingsNamespaceView.lockedFields`（每项含 `{ readonly value: JsonValue; readonly source: 'embedded' | 'override' }`）与 `PluginManager.listPlugins` 的 `readOnlyReason: 'policy-locked'` 读取，无需直接访问文件（R87，均由本模块 `app-boot-D4` 作为 Host 唯一属主产出）。
  - `tool-execution` 的 `permission-presets` 和 `user-approval` 通过 `ctx.get('systemPolicy')` 读取 `allowedPermissionPresets` 和 `lockedApprovalPolicy`，强制限制运行时切预设与审批策略（R82）。
  - R85 运行时消费：`app-boot-D3` 在 `runProfile` 注入 `enterpriseConfig` 前经 `applySystemPolicyToEnterpriseConfig` 将 `systemPolicy.lockedGatewayBase` 覆盖到只读 `enterpriseConfig.gatewayBase`；`intranet-gateway-D6`（`S70`）消费 `ctx.get('systemPolicy')`，以 `lockedGatewayBase` 作为网关基址（双保险）并按 `allowedModelIds` 过滤模型列表与拦截越界推理。

### 数据与迁移

无数据库变更。新增静态文件 `packages/boot/app-boot/resources/default-policy.yml` 和可选系统路径 `/etc/dsh-kylin/policy.yml`。

## app-boot-D3 app-boot / cli / desktop-host / headless：双路径启动接入与合成后锁定校验（第二批）

- 需求：R82、R83、R84、R85、R101、R107、R108

### 调用链

```
CLI 启动路径：
apps/cli/src/profile-boot.ts:224-236        composeProfile()            <- 读取 systemPolicy
  -> apps/cli/src/profile-boot.ts:316-326   runProfile() 组装 ProfileContext { ..., systemPolicy }  <- 这里改
    -> packages/boot/app-boot/src/profile-context.ts:114-131  readProfilePatches()  <- 追加策略层 + 合成后校验

桌面 Host 启动路径：
apps/desktop-host/src/index.ts:30-38        main() 接收策略路径并调用 readSystemPolicy()  <- 这里改
  -> apps/cli/src/profile-boot.ts:273       runProfile({ ..., systemPolicy })             <- 这里改
    -> packages/boot/app-boot/src/profile-context.ts:114-131  readProfilePatches()        <- 走同一合成校验

配置导出与热重载路径：
apps/cli/src/dump-config.ts:51-75           collectConfigDumpLayers()   <- 末尾追加 { label: policy.sourcePath, patches: policy.patches }
packages/boot/hmr/src/index.ts:943          readProfilePatches('dsh', profile)  <- 自动带策略层

环境变量与命令行参数：
packages/boot/app-boot/src/index.ts:236     loadLayeredEnv()            <- 保持拒绝 .env 设置 DSH_*
packages/bundle/headless/src/index.ts:339-346  headless runner 校验 --permission-mode / --approval-policy 是否被 systemPolicy 允许  <- 这里改
```

### 改什么

- **`ProfileContext` 扩展**（`packages/boot/app-boot/src/profile-context.ts:25-42`）：新增可选只读字段 `readonly systemPolicy?: SystemPolicy`。
- **`readProfilePatches` 策略层叠加与防绕过校验**（`packages/boot/app-boot/src/profile-context.ts:114-131`）：
  1. 既有层序保持不变：bundles → profile `cordis.patch.yml` → `$DSH_HOME/cordis.patch.yml` → `--patch` overlays → `resourceStores` → `telemetryPatch`。
  2. 若 `context.systemPolicy !== undefined`，先在所有上述层之后执行 `applySystemPolicyPatches(composedBeforePolicy, context.systemPolicy)`：
     - **剥离锁定字段上的 `!!js` 与下层覆盖（R108、R85）**：对每条策略 patch，若 `disabled` 被锁定，直接以字面量布尔值覆盖目标行 `disabled`；若 `config` 字段被锁定，先取当前合成行的 `config` 对象，将策略中声明的锁定路径以字面量值强制覆盖（替换掉用户层或 base 层写入的 `{ __jsExpr: ... }` 表达式，包括 `packages/bundle/base/cordis.patch.yml:246` 的 `!!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'` 和 `:262` 的 `approval.policy` 表达式，从而让 `DSH_PERMISSION_MODE` 无法绕过锁定预设，`app-boot-T28`、`app-boot-T34`、`app-boot-T36`）；对 `llm-intranet-sync` 行，清除用户层企图注入的 `baseUrl`/`gatewayBase`/`allowedModelIds` 字段，不将其传入插件严格 `Config`（`app-boot-T27`）。
     - **防 `insert` 冒充锁定插件（R84、R108）**：扫描合成后全部行（含嵌套 group），凡是 `row.name` 匹配某条 `disabled: true` 的锁定规则（即使 `row.id` 是用户通过 `--patch` `insert` 伪造的新 id），追加 `{ id: row.id, disabled: true }` 强制禁用（`app-boot-T29`）。
     - **缺失目标校验（`app-boot-T31`）**：策略锁定 `disabled: true` 的 id 在组合中不存在时静默通过（目标本就不存在）；策略锁定 `disabled: false`（强制启用）的 id 在组合中不存在时抛出 `SystemPolicyError`，指出缺失插件 id 并中止启动。
  3. **合成后终检**：对最终 `patches` 再运行一次 `composeEntries([patches])`，断言每个锁定插件的 `disabled` 和每个锁定字段的字面量值与 `systemPolicy` 完全相等且不含 `__jsExpr`；任一不符即抛错中止启动。
  4. **热重载幂等（`app-boot-T14`）**：`readProfilePatches` 每次从干净的 `structuredClone` 重新合成并生成策略 tail patch，不会重复叠加。
- **双路径启动接入与 R85 `enterpriseConfig` 合并（R85、R101、R107）**：
  - 在 `packages/boot/app-boot/src/enterprise-config.ts` 新增纯函数 `applySystemPolicyToEnterpriseConfig(enterprise: EnterpriseConfig, policy?: SystemPolicy): EnterpriseConfig`：当 `policy?.lockedGatewayBase !== undefined` 时返回新的深度冻结 `EnterpriseConfig`（将 `gatewayBase` 覆盖为 `policy.lockedGatewayBase`，优先级高于内嵌 `enterprise.json` 与 `/etc/dsh-kylin/deploy.yml`），确保 R85 在启动注入点即刻生效（`app-boot-T27`）。
  - CLI：`apps/cli/src/profile-boot.ts:224-236` 的 `composeProfile` 与 `:316-326` 的 `runProfile` 读取 `systemPolicy`（当 `options.systemPolicy` 未传入且存在内嵌策略路径或 `/etc/dsh-kylin/policy.yml` 时调用 `readSystemPolicy`），写入 `profileContext.systemPolicy`、在 `hostCtx.provide('enterpriseConfig', ...)` 前应用 `applySystemPolicyToEnterpriseConfig(options.enterprise, policy)` 并 `hostCtx.provide('systemPolicy', policy)`；策略无效时进程非 0 退出并在 stderr 指出文件路径（`app-boot-T18`）。
  - 桌面 Host：`apps/desktop-host/src/index.ts:30-38` 强制要求主进程传入内嵌策略路径（`DSH_DESKTOP_SYSTEM_POLICY`），未传入时直接启动失败并报错（`app-boot-T22`），绝不在无策略状态下继续运行；读取后传入 `runProfile({ ..., enterprise, systemPolicy })`，与 CLI 共享完全相同的 `applySystemPolicyToEnterpriseConfig` 与 `readProfilePatches` 逻辑（`app-boot-T21`、`app-boot-T24`）。
- **`dump-config` 导出策略层（`app-boot-T19`）**：`apps/cli/src/dump-config.ts:51-75` 的 `collectConfigDumpLayers` 在 `patches` 之后追加 `{ label: `system-policy (${policy.sourcePath})`, patches: [...policy.patches] }`，使 `dsh --dump-config` 稳定输出策略层与来源注释。
- **headless `--permission-mode` 与 `--approval-policy` 受策略约束（R82、`app-boot-T35`、`app-boot-T38`）**：在 `packages/bundle/headless/src/index.ts:339-349`，无论首次运行还是 `--session-id` 恢复会话，解析 `permissionMode` 后若 `ctx.get('systemPolicy')?.allowedPermissionPresets` 已定义且不含该预设，立即抛出错误并指出该预设被系统策略禁止（不静默回退）；`approvalPolicy` 同理校验 `lockedApprovalPolicy`。
- 没动的相关模块和原因：`packages/boot/app-boot/src/index.ts:236` 的 `loadLayeredEnv` 已经拒绝 `.env` 设置 `DSH_*`（`app-boot-T37`），无需改动；`vendor/include/src/patch.ts:101-105` 的整键替换语义不变，锁定覆盖通过生成完整的策略 patch 行并做合成后终检完成，避免分叉 vendored Cordis。

### 契约

- 接口：`ProfileContext.systemPolicy?: SystemPolicy` 为可选字段，现有测试与非企业 profile 不传时行为完全不变；`RunProfileOptions` 新增可选 `systemPolicy?: SystemPolicy`。

### 数据与迁移

无数据变更。

## app-boot-D4 app-boot / config-editor / settings-controller / plugin-manager：Host 侧写路由拦截与锁定元数据唯一属主（第二批）

- 需求：R82、R83、R84、R85、R87

### 调用链

```
设置写路由（SettingsForms 不感知策略，保持无耦合）：
SettingsController.update / replace / mutate  packages/api/settings-controller/src/index.ts:116,133,152,187-213 <- 这里改（唯一 Host 属主：校验 systemPolicy 锁定路径与 allowedPermissionPresets，捕获 PolicyLockedError 转 settings/policy-locked）
  -> SettingsForms.write                      packages/settings/settings/src/index.ts:378-420   (不改，保持与策略无耦合)
    -> ConfigEditor.edit                      packages/boot/config-editor/src/index.ts:87-148   <- 这里改（区分策略锁定与 home/overlay 覆盖，抛 PolicyLockedError）

设置读路由：
SettingsNamespaceView                         packages/settings/settings/src/types.ts:22-45     <- 这里改（新增可选 lockedFields）
SettingsController.describe                   packages/api/settings-controller/src/index.ts:98-105  <- 这里改（唯一 Host 属主：从 systemPolicy 附带 lockedFields）

插件管理读写路由：
ReadOnlyReason / PluginInfo                   packages/boot/plugin-manager/src/types.ts:26,38-43,55-58 <- 这里改（唯一 Host 属主：新增 'policy-locked'）
PluginManager.listPlugins                     packages/boot/plugin-manager/src/index.ts:465-481 <- 这里改（唯一 Host 属主：readOnlyReason: 'policy-locked'）
PluginManager.setPluginEnabled                packages/boot/plugin-manager/src/index.ts:832-843 <- 自动经 row.readOnlyReason 拒绝
PluginManager.setBundleEnabled                packages/boot/plugin-manager/src/index.ts:850-856 <- 重载后由 readProfilePatches 保持锁定插件禁用
```

### 改什么

- **唯一 Host 属主边界**：本节（`S22`、`S23`）是 Host 侧 `SettingsNamespaceView.lockedFields`、`SettingsController` 系统策略执行与 `PluginManager` `'policy-locked'` 执行的唯一属主；`client-ui`（`S58`、`S59`）仅在前端消费这些字段与错误码，不再重复修改任何 Host 文件。（注：`packages/api/settings-controller/src/index.ts` 中第一批的 `enterpriseConfig` 模型配置写保护由 `model-access-D5` / `S49` 负责，与本节第二批通用 `systemPolicy` 锁定正交、互不重复。）
- **类型化错误 `PolicyLockedError`**（导出自 `packages/boot/app-boot/src/system-policy.ts`）：携带 `code = 'policy-locked'`、`target`（插件 id 或命名空间）、`paths`（被锁定的字段路径列表）、`source`（`'embedded' | 'override'`）、`sourcePath`。
- **`ConfigEditor.edit`**（`packages/boot/config-editor/src/index.ts:87-148`）：
  - 在写入 `cordis.patch.yml` 之前，检查 `this.ownerContext.profileContext.systemPolicy`：若 `next` 改写了 `entry.options.id` 下任一被策略锁定的路径（含 `llm-intranet-sync` 的 `baseUrl`/`gatewayBase`/`allowedModelIds` 或其他锁定配置路径，与当前策略锁定值不等），或者 `:136-140` 合成后 `effective.config` 与 `next` 差异落入策略锁定字段，立即抛出 `PolicyLockedError`，不修改补丁文件（`app-boot-T41`、`app-boot-T42`、`app-boot-T44`、`app-boot-T45`）。
  - 因为一次提交同时包含锁定与未锁定字段时会在 `writeFileAtomic` 之前整体拒绝，所以保持原子性（`app-boot-T42`）；并发写入已由 `:93` `withFileLock` 和 `:152` `hmr.runExclusive` 串行化（`app-boot-T45`、`client-ui-T5`）。
- **`SettingsNamespaceView` 与 `SettingsController`**（`packages/settings/settings/src/types.ts:22-45`、`packages/api/settings-controller/src/index.ts:98-158,187-268`）：
  - 在 `packages/settings/settings/src/types.ts:22-45` 的 `SettingsNamespaceView` 新增可选只读字段 `lockedFields?: Readonly<Record<string, { readonly value: JsonValue; readonly source: 'embedded' | 'override' }>>`（纯 wire DTO 类型，不引入对 `app-boot` 的运行时依赖）。
  - `SettingsController#describe`（`packages/api/settings-controller/src/index.ts:98-105`）：可选读取 `this.ctx.get('systemPolicy')`；若策略锁定了某命名空间的字段，则在对应的 `SettingsNamespaceView` 上填充 `lockedFields`（键为点分路径如 `'defaultPreset'`）；策略未加载或锁定表为空时不附加该字段，保持返回结构与改动前一致（`app-boot-T43`、`client-ui-T1`、`T2`、`T4`、R87）。
  - `SettingsController#write` 与 `rejected()`（`packages/api/settings-controller/src/index.ts:187-268`）：
    - 在调用 `settings.update/replace/mutate` 前，若 `ctx.get('systemPolicy')` 存在，校验本次写入涉及路径是否命中 `isConfigPathLocked(ns, path)`（以及权限预设修改是否违反 `allowedPermissionPresets`）；同时捕获底层 `ConfigEditor.edit` 抛出的 `PolicyLockedError`；统一转换为 `RemoteError('settings/policy-locked', ..., { ns, fields, reason: 'policy-locked', source })` 并记录一条 `settings.write.policy_locked`（`info`，含 `ns`、`fields`、`op`，不含字段值），不修改设置文档；并发到达的对未锁定字段的写入照常独立成功（`app-boot-T40`、`T42`、`T44`、`client-ui-T3`、`T5`）。
- **`PluginManager`**（`packages/boot/plugin-manager/src/types.ts:26,38-43,55-58`、`packages/boot/plugin-manager/src/index.ts:465-481,832-856`）：
  - `ReadOnlyReason` 联合类型扩展为 `'management-required' | 'unaddressable' | 'policy-locked'`（`PluginInfo.readOnlyReason` 与 `ManagementError.code` 自动复用该联合类型）。
  - `listPlugins()` 在 `:472` 检查 `PROTECTED_PLUGINS` 之后，查询 `this.ctx.get('systemPolicy')?.isPluginLocked(candidate?.id ?? entry.entryId, entry.moduleName)`；命中时返回 `{ ...entry, readOnlyReason: 'policy-locked' as const }`（`app-boot-T46`、`app-boot-T48`、R87）。
  - `setPluginEnabled()`（`:832-843`）在 `:837` `if (row.readOnlyReason !== undefined) throw new ManagementFailure(row.readOnlyReason)` 自动以 `'policy-locked'` 拒绝改写，补丁文件不发生变更（`app-boot-T46`、`app-boot-T48`、`app-boot-T49`）。
  - `setBundleEnabled()`（`:850-856`）启用含已锁定禁用插件的 bundle 时，bundle 内其他未锁定插件照常启用，锁定插件经 `readProfilePatches` 策略层与 `publishAndReload` 保持禁用状态（`app-boot-T47`）；与热重载并发时共享 `hmr.runExclusive`（`app-boot-T50`）。
- 没动的相关模块和原因：`packages/settings/settings/src/index.ts`（`SettingsForms`）不感知企业策略文件，保持核心文档读写与 schema 投影无耦合（通过委托 `configEditor.edit` 自动受 `PolicyLockedError` 保护）；`packages/boot/plugin-manager/src/patch.ts:25` 的 `writePluginEnabled` 只在 `setPluginEnabled` 通过 `readOnlyReason` 校验后才被调用，无需改动。

### 契约

- 接口：
  - `SettingsNamespaceView`（`packages/settings/settings/src/types.ts:22-45`）新增可选字段 `lockedFields?: Readonly<Record<string, { readonly value: JsonValue; readonly source: 'embedded' | 'override' }>>`（策略为空时省略，向后兼容）。
  - `SettingsController.update/replace/mutate` 新增错误码 `settings/policy-locked`，`details` 含 `{ ns, fields, reason: 'policy-locked', source }`。
  - `PluginManager` 的 `ReadOnlyReason` 新增取值 `'policy-locked'`，`listPlugins` 透出 `readOnlyReason: 'policy-locked'`，`setPluginEnabled` 拒绝时返回 `ManagementFailure('policy-locked')`。

### 数据与迁移

无数据变更。

## app-boot-D5 official-bundles / bundle / ui-plugin-manager：发布组合移除公网与官方插件（第二批）

- 需求：R60、R61、R62、R63、R64、R65

### 调用链

```
新用户初始化或升级启动：
apps/desktop/src/project-manager.ts:33,200-203   createPluginProfile() -> WEB_PROFILE = PROFILE_TEMPLATES.web
apps/cli/src/profile-boot.ts:194-200             prepareProfile() -> loadProfile() -> PROFILE_TEMPLATES[name]
  -> packages/util/official-bundles/src/bundles.ts:10-26  PROFILE_TEMPLATES  <- 读取基础与表面 bundle
    -> packages/bundle/base/cordis.patch.yml     <- 卸下官方登录/模型/遥测/公网搜索行
    -> packages/bundle/web-app/cordis.patch.yml  <- 卸下产品统计/反馈行，关闭插件源探测与推荐
    -> packages/client/ui-plugin-manager/src/index.ts:27  registryProbeEnabled 默认改 false
```

### 改什么

- 按 Q34 决定，官方包保留在仓库中以降低上游同步冲突，仅从发布的桌面、Web、headless 组合卸下，并由默认内嵌系统策略双重锁定禁用（R65、R84）：
  - `packages/bundle/base/cordis.patch.yml`：
    - 移除 `deepseek-account`（`:120-123`）、`llm-deepseek`（`:531-532`）、`llm-deepseek-account`（`:534-535`）（R60；企业插件 `dsh-identity-enterprise` 与 `dsh-llm-intranet-sync` 已在第一批 `S43` 挂载于 `packages/bundle/web-app/cordis.patch.yml`，见 `shared-D7`、`intranet-gateway-D1`）。
    - 移除 `session-telemetry-otel`（`:218-232`）（R62）。
    - 移除 `web-search-deepseek`（`:473-476`）、`web-deepseek-api`（`:478-481`），并将 `web`（`:467-471`）的 `searchProvider` 移除（只保留 `fetchProvider: http`，工具列表不再暴露公网搜索工具）（R63）。
  - `packages/bundle/web-app/cordis.patch.yml`：
    - 移除 `desktop-product-telemetry`（`:37-47`）、`product-analytics`（`:49-54`）、`message-feedback`（`:61-64`）（R62）。
    - `ui-plugin-manager`（`:317-318`）显式配置 `registryProbeEnabled: false`，并从 `packages/util/official-bundles/src/bundles.ts:55-72` 的 `OPTIONAL_BUNDLES` 移出 `@deepseek-ai/dsh-personalized-recommendations`（R64）。
  - `packages/client/ui-plugin-manager/src/index.ts:27`：`registryProbeEnabled` 默认值改为 `false`，避免任何未显式覆写的组合在打开插件页时向 npmjs/npmmirror 发起 ping（R64）。
  - 升级兼容（`app-boot-T56`）：旧版本用户目录补丁若曾启用 `web-search` 或 `deepseek-account`，因组合已卸下且默认内嵌策略锁定 `disabled: true`，新版本启动两次均不会恢复这些插件（R65）。
  - 依赖清理（`app-boot-T55`）：`packages/api/session-controller` 的默认模型初始化不再假设 `deepseek-account` 存在（具体改法在 `model-access` 方案中落实，本模块测试覆盖组合缺失 `deepseek-account` 时新建会话不抛错）。
- 没动的相关模块和原因：`sdk`、`sdk-minimal`、`acp` 组合及测试 fixture 不做强制移除（Q34），避免破坏内部自动化与测试夹具。

### 契约

- 接口：无新增对外 API；发布的 `web`（含 `desktop`）和 `headless` 组合启动后，Cordis 插件树与模型可用工具列表中不含上述 4 类移除插件（R60–R64）。

### 数据与迁移

无数据迁移；用户 `$DSH_HOME` 中无需手动合并任何覆盖配置（R65）。

## app-boot-D6 scripts：构建时移除清单门禁（第二批）

- 需求：R111

### 调用链

```
pnpm run doc-sync / CI 静态门禁：
scripts/run-gates.ts:384-401                 ciSharedStaticGates()
  -> scripts/run-gates.ts:387                verify-default-product-isolation
    -> scripts/verify-default-product-isolation.ts:61  verifyDefaultProductIsolation(root)  <- 这里改
      -> 校验 PROFILE_TEMPLATES.web / headless 合成结果不含 FORBIDDEN_SHIPPED_PLUGINS      <- 新增
```

### 改什么

- 扩展 `scripts/verify-default-product-isolation.ts:61`（已注册在 `scripts/run-gates.ts:387` 的 `ciSharedStaticGates` 中）：
  - 定义常量 `FORBIDDEN_SHIPPED_PLUGINS`（包含 R60–R63 全部移除的插件包名与行 id：`@deepseek-ai/dsh-deepseek-account-platform`、`@deepseek-ai/dsh-llm-deepseek-api-key`、`@deepseek-ai/dsh-llm-deepseek-account`、`@deepseek-ai/dsh-session-telemetry-otel`、`@deepseek-ai/dsh-host-product-telemetry-otel`、`@deepseek-ai/dsh-client-product-analytics`、`@deepseek-ai/dsh-message-feedback`、`@deepseek-ai/dsh-web-search-deepseek`、`@deepseek-ai/dsh-web-deepseek-api`、`@deepseek-ai/dsh-personalized-recommendations`）。
  - 仅检查发布的组合：`PROFILE_TEMPLATES.web`（同时服务桌面与 Web）和 `PROFILE_TEMPLATES.headless`（不检查测试 fixture 与 `sdk`/`acp`，满足 `app-boot-T60`）。
  - 对每个发布组合按 `bundlePatchPaths` 合成有效 entry 列表，若出现任一禁用列表中的插件（未禁用状态或作为启用行存在），向 `failures` 追加明确报错（含组合名、bundle 名、插件包名与行 id），导致门禁非 0 退出（`app-boot-T58`、`app-boot-T59`）。
- 没动的相关模块和原因：不新建独立顶层脚本，直接复用已接入 `ciSharedStaticGates` 的 `verify-default-product-isolation`，减少维护面。

### 契约

- 接口：扩展现有静态门禁函数 `verifyDefaultProductIsolation(root)`，返回值结构 `ProductIsolationResult` 不变。

### 数据与迁移

无数据变更。

## app-boot-D7 webworker-runtime：`AppBootFace` 编译期签名对齐（第一批）

- 需求：R30、R110（Q48）

### 调用链

```
pnpm run typecheck：
packages/experimental/webworker-runtime/src/worker-host.ts:225  require('@deepseek-ai/dsh-app-boot')
  -> packages/experimental/webworker-runtime/src/worker-host.ts:350-362  AppBootFace  <- 这里改（增加类型断言约束）
```

### 改什么

- 在 `packages/experimental/webworker-runtime/src/worker-host.ts` 引入 `import type * as AppBootModule from '@deepseek-ai/dsh-app-boot'`（纯类型导入，不产生运行时打包依赖，保持 Worker 模块加载器不变）。
- 增加编译期静态断言：
  ```ts
  type AssertAppBootAssignable<T extends AppBootFace> = T
  type _CheckAppBootFace = AssertAppBootAssignable<typeof AppBootModule>
  ```
- 同步核对 `AppBootFace`（`:350-362`）的 `readProfilePatches`、`loadLayeredEnv`、`loadProfile`、`boot` 参数类型，使 `app-boot` 新增可选参数时不误报（`app-boot-T65`），而一旦给 `readProfilePatches` 等函数新增必填参数或破坏返回值兼容性，`pnpm run typecheck` 立即在 `worker-host.ts` 报错（`app-boot-T63`、`app-boot-T64`）。
- 没动的相关模块和原因：运行时仍通过 `loader.requireFrom(root)('@deepseek-ai/dsh-app-boot')` 从镜像 VFS 加载，不改变 Worker 运行时行为。

### 契约

- 接口：纯编译期类型约束，无运行时接口变化。

### 数据与迁移

无数据变更。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 内嵌配置如何交给插件 | A 新增只读 Cordis 服务 `enterpriseConfig`；B 写成 `cordis.patch.yml` 的普通插件 `config` | A | 接口更小且彻底隔离用户配置面：不是 Cordis 配置字段，profile/home/`--patch` 天生改不了，也不必向设置表单暴露（R34），与 `environment` 快照注入时机一致 | R30、R34 |
| 系统策略如何阻止 `!!js` 和 `insert` 绕过 | A 在 `readProfilePatches` 末尾叠加策略层 + 剥离锁定字段 `__jsExpr` + 按包名禁用 `insert` 行 + 合成后终检；B 修改 `vendor/include/src/patch.ts` 增加锁定机制 | A | 不分叉 vendored Cordis（遵守 `AGENTS.md` vendoring 原则），且所有调用方（CLI、Desktop Host、HMR、ConfigEditor、PluginManager）都经由 `readProfilePatches` 单一出口生效 | R83、R101、R108 |
| `/etc/dsh-kylin/policy.yml` 与内嵌策略的关系 | A 存在时整份覆盖内嵌策略，无效时启动失败；B 与内嵌策略逐项合并，无效时回退内嵌策略 | A | 符合 R81 与 `app-boot-T10`/`T12` 语义：管理员可明确替换整份策略；文件损坏时 fail-loud 防止静默放宽或产生难以排查的半合并状态 | R81 |
| R60–R64 移除方式 | A 从发布组合卸下 + 默认内嵌策略锁定禁用，源码包保留在仓库；B 从仓库删除对应包 | A | 按 Q34 减少上游合并冲突；同时双重防护保证全新安装无残留（R65）且旧补丁无法重新启用（R84），由门禁拦截回退（R111） | R60–R65、R84、R111 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| Patch 列表合成与整键替换 | `composeEntries` / `applyPatches`（`vendor/include/src/patch.ts:47-109`） | 复用 | — |
| 统一 patch 叠加出口 | `readProfilePatches`（`packages/boot/app-boot/src/profile-context.ts:114-131`） | 复用 | — |
| 环境变量分层与 `.env` 引导变量拦截 | `loadLayeredEnv`（`packages/boot/app-boot/src/index.ts:236-257`） | 复用 | — |
| 配置写锁与热重载互斥 | `ConfigEditor.edit` 的 `withFileLock` 与 `hmr.runExclusive`（`packages/boot/config-editor/src/index.ts:93,152`） | 复用 | — |
| 静态门禁注册与发布组合检查 | `verifyDefaultProductIsolation`（`scripts/verify-default-product-isolation.ts:61`）与 `scripts/run-gates.ts:387` | 复用 | — |
| 无 `!!js` 的纯字面量配置/策略解析 | 无（现有 `parsePatchList` 在 `packages/boot/app-boot/src/index.ts:571-589` 固定使用含 `!!js` 的 `entryListSchema`） | 新写 | 搜过 `entryListSchema`、`parsePatchList`、`JSON_SCHEMA`，策略和 `deploy.yml` 必须禁止 `!!js` 表达式 |

## 可观测性

值班或内网管理员排查启动与策略问题时会问的 3 个问题：

1. 某台终端启动失败，是因为内嵌配置缺失/损坏，还是 `/etc/dsh-kylin/policy.yml` 语法错误？
2. 某用户在界面或 CLI 中修改设置/启用插件被拒绝，究竟是哪条策略文件锁定的？
3. 打包后的发布组合里有没有意外重新引入公网或官方插件？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `EnterpriseConfigError` 结构化诊断（含 `code`、`path`、`field`，严禁含 `clientKey`）写入 stderr 与桌面 Host `fatal` IPC | 日志 | 问题 1 | `packages/boot/app-boot/src/enterprise-config.ts`、`apps/desktop-host/src/index.ts:154-156` | R110 |
| `SystemPolicyError` 结构化诊断（含 `sourcePath`、`reason`、`field`）写入 stderr 并以非 0 退出 | 日志 | 问题 1 | `packages/boot/app-boot/src/system-policy.ts`、`apps/cli/src/profile-boot.ts` | R81 |
| `PolicyLockedError` / `settings/policy-locked`（含 `settings.write.policy_locked` `info` 日志，不含字段值）/ `readOnlyReason: 'policy-locked'` 附带 `source`（`embedded`/`override`）与 `sourcePath`；`dsh --dump-config` 标出策略层来源注释 | 日志 | 问题 2 | `packages/boot/config-editor/src/index.ts:138`、`packages/api/settings-controller/src/index.ts:187`、`packages/boot/plugin-manager/src/index.ts:472`、`apps/cli/src/dump-config.ts:51` | R83、R84、R87 |
| `verify-default-product-isolation` CI 静态门禁结果（输出违规组合名与插件名） | 日志 | 问题 3 | `scripts/verify-default-product-isolation.ts:61`、`scripts/run-gates.ts:387` | R111 |

### 告警：无独立线上指标告警

本模块运行在终端本机启动阶段，不向远端上报监控指标（遵守 R61、R62）。启动期致命错误通过桌面原生错误页与 CLI 非 0 退出码即时暴露；发布组合合规性通过 CI 门禁 `verify-default-product-isolation` 阻断合入（上线前通过 `app-boot-T59` 人工注入违规插件验证门禁必会失败）。

## 没定、但不改结构的点

- `dsh --dump-config` 输出策略层注释的具体文案格式（如 `# == system-policy (...)`），待实现时与既有 dump 注释风格对齐。
- `packages/boot/app-boot/resources/default-policy.yml` 中每条锁定项的注释说明文案。
