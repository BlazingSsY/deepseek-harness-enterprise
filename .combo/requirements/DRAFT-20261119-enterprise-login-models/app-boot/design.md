# 技术方案 —— app-boot（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~app-boot-D2~~ …`），下面写原因。

## 不变约束

遵守 [需求中的不变约束](../requirements.md#不变约束)。跨模块契约以 [共用方案](../shared/design.md) 为准；本模块只描述自身改动。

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

打包态桌面 CLI 路径（`dsh` / `local-plugin-install.e2e.ts`）：
apps/desktop-host/src/cli.ts:19-33     runDesktopCli(runtimeDir, supportDir)
  -> 默认定位 join(supportDir, 'enterprise', 'enterprise.json') 写入 DSH_DESKTOP_ENTERPRISE_CONFIG（未显式设置时） <- 这里改
  -> runCli(...) -> 走下方 CLI 路径

CLI / `dsh web` 路径：
apps/cli/src/bin.ts:32-45             main()
  -> runProfile({ ..., enterprise? }) apps/cli/src/profile-boot.ts:273                                     <- 这里改
    -> 当 profile 为 'web' 或 'desktop'（或显式提供 DSH_DESKTOP_ENTERPRISE_CONFIG）时调用 readEnterpriseConfig(...)
    -> `dsh web` 捕获 EnterpriseConfigError 时在目标端口挂载最小静态 R110 错误页（HTTP 503，“请联系管理员”，不含 clientKey）并向 stderr 输出结构化诊断；非 Web 命令直接非 0 退出
    -> hostCtx.provide('enterpriseConfig', enterprise)   apps/cli/src/profile-boot.ts:328                  <- 这里改
```

### 改什么

- 新增 `packages/boot/app-boot/src/enterprise-config.ts` 并从 `packages/boot/app-boot/src/index.ts` 导出 `readEnterpriseConfig`、`EnterpriseConfig`、`EnterpriseModelCapability`、`EnterpriseConfigError`、`EnterpriseConfigErrorCode`，严格遵循 `shared-D4` 定义。
  - `readEnterpriseConfig({ embeddedPath, deployPath })` 同步读取 `embeddedPath`（UTF-8 JSON），校验 `schema === 1`、`authBase` 和 `gatewayBase` 为不含用户信息/查询/片段的 `https:` URL、`clientKey` 为非空字符串、可选 `models` 数组每项字段合法；出现任何未知顶层键（特别是 `defaultModel`）抛出 `EnterpriseConfigError('invalid', embeddedPath, field)`，拒绝任何写死默认模型的企图（R30、Q49）。
  - 读取 `deployPath`（默认 `/etc/dsh-kylin/deploy.yml`）：`ENOENT` 或文件全空白/空文档时跳过；存在且非空时用 `yaml.load(..., { schema: yaml.JSON_SCHEMA })` 解析（拒绝 `!!js`），只允许 `authBase` 与 `gatewayBase` 两个键，出现 `clientKey` 等任意其他键即抛出 `EnterpriseConfigError('invalid', deployPath, field)`；覆盖后的 URL 同样要求 `https:`（R32）。
  - 内嵌文件不存在时抛出 `EnterpriseConfigError('missing', embeddedPath, undefined)`；JSON/YAML 语法错误统一捕获并以固定脱敏消息（如 `Invalid configuration syntax in ${path}`，**绝不拼接 V8 `SyntaxError.message` 原始上下文片段**）抛出 `EnterpriseConfigError('invalid', path, undefined)`。任何错误消息或 `cause` 摘要中严禁出现 `clientKey` 原文或片段，也不回退到 DeepSeek 官方地址（R110）。
  - 返回深度 `Object.freeze` 的只读对象，保证同一进程多次调用返回一致结果且不改写磁盘文件。
- 在 `packages/boot/app-boot/package.json:28-32` 的 `"files"` 数组中加入 `"resources/**"`，**并同步在 `scripts/check-workspace-constraints.ts:207` 的 `packageFileExtras['@deepseek-ai/dsh-app-boot']` 追加 `'resources/**'`**（确保 `pnpm run constraints` 门禁通过且 `npm pack` / `release:pack` 打包产物携带 `resources/` 目录）。
- 在 `apps/desktop-host/src/cli.ts:19-33` 的 `runDesktopCli(runtimeDir, supportDir)` 中：当 `process.env.DSH_DESKTOP_ENTERPRISE_CONFIG` 未设置时，默认解析 `join(supportDir, 'enterprise', 'enterprise.json')` 并传入运行时环境，使已安装桌面包附带的 `dsh` CLI（含 `dsh web`、`dsh plugin` 及 AppImage 抽取冒烟）自动获得内嵌配置路径。
- 在 `apps/cli/src/profile-boot.ts:247-264` 的 `RunProfileOptions` 新增可选 `enterprise?: EnterpriseConfig`；当运行 `'web'` 或 `'desktop'` profile 且未显式传入 `options.enterprise` 时，默认从 `process.env.DSH_DESKTOP_ENTERPRISE_CONFIG ?? resolve(repoOrInstallRoot, 'apps/desktop/enterprise.local.json')` 调用 `readEnterpriseConfig`。若 `dsh web`（非 `--help` / `--dump-config`）启动期捕获 `EnterpriseConfigError`，不进入空模型工作区：向 stderr 输出脱敏结构化诊断，并在目标监听地址挂载仅返回 HTTP 503“企业配置缺失或无效，请联系管理员”（不含任何 `clientKey`）的最小只读错误页（桌面主进程仍走原生错误对话框，见 `desktop-app-D3`）。正常通过时，在 `apps/cli/src/profile-boot.ts:326-342` 的 `boot` `prepare` 回调中执行 `hostCtx.provide('enterpriseConfig', options.enterprise)`，并通过 `@deepseek-ai/cordis` 声明合并注册 `Context.enterpriseConfig?: EnterpriseConfig`。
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

- 新增 `packages/boot/app-boot/src/system-policy.ts` 并从 `packages/boot/app-boot/src/index.ts` 导出 `readSystemPolicy`、`resolveDefaultEmbeddedPolicyPath`、`SystemPolicy`、`SystemPolicyError`、`PolicyLockedError`（引用 `shared-D9`）：
  - 数据来源与内置兜底（R80、R81、R107）：`resolveDefaultEmbeddedPolicyPath()` 通过 `fileURLToPath(new URL('../resources/default-policy.yml', import.meta.url))` 指向随 `@deepseek-ai/dsh-app-boot` 打包的 `resources/default-policy.yml`（已由 `packages/boot/app-boot/package.json#files` 包含 `"resources/**"`）。`readSystemPolicy({ embeddedPath = resolveDefaultEmbeddedPolicyPath(), overridePath = '/etc/dsh-kylin/policy.yml' })` 先检查 `overridePath`：存在则整份读取并完全取代内嵌策略（不与内嵌策略合并）；`ENOENT` 时读取 `embeddedPath`（桌面打包产物同时在 `resources/runtime/enterprise/policy.yml` 放置同源副本并在 DEB 与 AppImage 上强制校验）。若 `overridePath` 存在但不可读、非合法 YAML、含未知顶层键（包括已删除的顶层 `plugins:` 简写）、或含任意 `!!js` 标签，立刻抛出类型化 `SystemPolicyError`（含 `path`、`field`、`reason`），不回退到内嵌策略（R81、R108、Q25）。
  - 策略文件格式（消除将网关元键塞入 `patches[].config` 再剥离的绕行）：使用 `yaml.JSON_SCHEMA`（彻底禁止 `!!js` 标签，`app-boot-T13`）解析，支持两种干净形态：
    1. 纯标准 Loader patch 数组 `[ { id, name?, disabled?, config? }, ... ]`（兼容纯 patch 列表写法）；
    2. 顶层对象 `{ gatewayBase?: string, allowedModelIds?: string[], patches: PatchOptions[] }`（仅允许 `gatewayBase`、`allowedModelIds`、`patches` 三个顶层键；出现 `plugins` 等其他顶层键立即抛 `SystemPolicyError`）。
  - **R85 网关地址与可用模型锁定提取**：当顶层声明了 `gatewayBase` 或 `allowedModelIds` 时，校验 `gatewayBase` 为不含用户信息/查询/片段的 `https:` URL（与 `shared-D4` 同规）、`allowedModelIds` 为字符串数组，写入 `SystemPolicy.lockedGatewayBase` / `SystemPolicy.allowedModelIds`，并在 `lockedConfigPaths['llm-intranet-sync']` 中登记 `['baseUrl']`、`['gatewayBase']`、`['allowedModelIds']`（供 `ConfigEditor.edit` 与 `SettingsController` 拒写）；`policy.patches` 本身只保存合法的 Cordis Loader patch，无需做任何插件私有键剥离。
  - 锁定元数据提取（跨模块第二批契约，对齐 `shared-D9`）：编译出深度冻结的 `SystemPolicy` 对象并作为只读 Cordis 服务 `ctx.systemPolicy` 提供：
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
      readonly lockedConfigPaths: Readonly<Record<string, readonly (readonly string[])[]>>
      readonly allowedPermissionPresets: readonly string[] | undefined
      readonly lockedApprovalPolicy: string | undefined
      readonly lockedGatewayBase: string | undefined
      readonly allowedModelIds: readonly string[] | undefined
      isPluginLocked(id: string, moduleName?: string): LockedPluginRule | undefined
      isConfigPathLocked(ns: string, path: readonly string[]): boolean
    }
    ```
  - 默认内嵌策略文件（仓库随包模板 `packages/boot/app-boot/resources/default-policy.yml`，并由 `desktop-app` 复制到 `resources/runtime/enterprise/policy.yml`）：
    - 锁定 R60–R64 及危险实验能力全部移除清单插件为 `disabled: true`（按 `id` 和 `name` 双重标记）：
      - 官方账号与模型（R60）：`deepseek-account`/`@deepseek-ai/dsh-deepseek-account-platform`、`llm-deepseek`/`@deepseek-ai/dsh-llm-deepseek-api-key`、`llm-deepseek-account`/`@deepseek-ai/dsh-llm-deepseek-account`；
      - 遥测、会话日志上传、产品统计与反馈（R62）：`session-log-deepseek`/`@deepseek-ai/dsh-session-log-deepseek`、`ui-settings-session-log`/`@deepseek-ai/dsh-client-ui-settings-session-log`、`otel`/`@deepseek-ai/dsh-otel`、`session-telemetry-otel`/`@deepseek-ai/dsh-session-telemetry-otel`、`desktop-product-telemetry`/`@deepseek-ai/dsh-host-product-telemetry-otel`、`product-analytics`/`@deepseek-ai/dsh-client-product-analytics`、`message-feedback`/`@deepseek-ai/dsh-message-feedback`、`ui-message-feedback`/`@deepseek-ai/dsh-client-ui-message-feedback`、`command-feedback`/`@deepseek-ai/dsh-command-feedback`；
      - 公网搜索与搜索设置页（R63）：`web-search-deepseek`/`@deepseek-ai/dsh-web-search-deepseek`、`web-deepseek-api`/`@deepseek-ai/dsh-web-deepseek-api`、`web-search-exa`/`@deepseek-ai/dsh-web-search-exa`、`web-search-perplexity`/`@deepseek-ai/dsh-web-search-perplexity`、`ui-settings-web-search`/`@deepseek-ai/dsh-client-ui-settings-web-search`；
      - 插件推荐（`packages/experimental/personalized-recommendations/cordis.patch.yml:1-13` 内的真实推荐插件行）与硬编码 `danger-full-access` 的实验自动审查（R64、R74）：`creation-recommendations`/`@deepseek-ai/dsh-creation-recommendations`、`client-ui-creation-recommendations`/`@deepseek-ai/dsh-client-ui-creation-recommendations`、`plugin-recommendations`/`@deepseek-ai/dsh-plugin-recommendations`、`client-ui-plugin-recommendations`/`@deepseek-ai/dsh-client-ui-plugin-recommendations`、`action-cards`/`@deepseek-ai/dsh-action-cards`、`client-ui-action-cards`/`@deepseek-ai/dsh-client-ui-action-cards`、`auto-review`/`@deepseek-ai/dsh-experimental-auto-review`。
    - 锁定安全执行核心插件为 `disabled: false`（防止用户补丁通过 `disabled: true` 卸掉沙箱与审批防线）：`sandbox`/`@deepseek-ai/dsh-sandbox-local`、`sandbox-policy`/`@deepseek-ai/dsh-sandbox-policy`、`fs-sandbox`/`@deepseek-ai/dsh-fs-sandbox`、`approval`/`@deepseek-ai/dsh-user-approval`、`permission`/`@deepseek-ai/dsh-permission-presets`。
    - 锁定 `tool-web`（含顶层与 `agent-preset` 子树内 `tool-web`）的 `config.search: false`（R63），锁定 `ui-plugin-manager` 的 `config.registryProbeEnabled: false`（R64），锁定 `sandbox-policy.mode` 为 `'workspace-write'`、`approval.policy` 为 `'ask'`、`permission.presets` 仅含 `read-only` 与 `workspace-write`（不含 `danger-full-access`，并在 `S82` 为 `tool-bash`/`tool-pwsh` 新增 `requireApprovalPerCommand` Schema 后，补充锁定交互式 `preset-standard`/`preset-ptc`/`preset-cordis` 子树内 `tool-bash` 与 `tool-pwsh` 的 `requireApprovalPerCommand: true`，不影响无 `preset-*` 的非交互 `headless`）。
- 没动的相关模块和原因：不增加文件监听（热更新策略需重启进程，`app-boot-T15`）；`client-ui` 如何渲染"由管理员配置"文案由 `client-ui` 消费 `SettingsController.describe` 和 `PluginManager.listPlugins` 落实。

### 契约

- 接口：Cordis 只读服务 `systemPolicy`（`@deepseek-ai/cordis` 声明合并 `Context.systemPolicy?: SystemPolicy`），在第一个插件挂载之前注入，与 `enterpriseConfig` 同生命周期。
  - `client-ui` 通过 `SettingsController.describe` 返回的 `SettingsNamespaceView.lockedFields`（每项含 `{ readonly value: JsonValue; readonly source: 'embedded' | 'override' }`）与 `PluginManager.listPlugins` 的 `readOnlyReason: 'policy-locked'` 读取，无需直接访问文件（R87，均由本模块 `app-boot-D4` 作为 Host 唯一属主产出）。
  - `tool-execution` 的 `permission-presets` 和 `user-approval` 通过 `ctx.get('systemPolicy')` 读取 `allowedPermissionPresets` 和 `lockedApprovalPolicy`，强制限制运行时切预设与审批策略（R82）。
  - R85 运行时消费：`app-boot-D3` 在 `runProfile` 注入 `enterpriseConfig` 前经 `applySystemPolicyToEnterpriseConfig` 将 `systemPolicy.lockedGatewayBase` 覆盖到只读 `enterpriseConfig.gatewayBase`；`intranet-gateway-D6`（`S79`）消费 `ctx.get('systemPolicy')`，以 `lockedGatewayBase` 作为网关基址（双保险）并按 `allowedModelIds` 过滤模型列表与拦截越界推理。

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
  2. 若 `context.systemPolicy !== undefined`，先在用户层补丁（profile、`DSH_HOME`、`--patch`、`resourceStores`）做**前置净化**，再在合成结果上执行 `applySystemPolicyPatches(composedBeforePolicy, context.systemPolicy)`：
     - **封堵 4 条补丁绕过路径（R83、R84、R108）**：
       1. **匿名 `insert` 与嵌套子树全覆盖**：递归扫描所有层中的顶层行、`insert` 数组、`cordis:group` 的 `config` 数组、`@deepseek-ai/dsh-agent-preset` 的 `config.plugins` 子树以及 `cordis:include`/`@deepseek-ai/cordis-plugin-include`（对用户层补丁引入的外部 `cordis:include` 若包含或指向被策略禁用的插件，直接抛出 `SystemPolicyError` 拒绝启动；对任何匿名 `insert` 条目在合成前赋予确定性合成 `id: __policy_anon_${layer}_${index}` 或原地标记 `disabled: true`），杜绝挂载期随机赋 `id` 逃逸（`app-boot-T29`）。
       2. **重复 `id` 全量覆盖**：扫描合成树中同一 `id` 或同一 `moduleName` 的全部出现位置（而非仅最后一条），逐一施加禁用或字段覆盖；若用户补丁恶意制造重复核心安全插件 `id` 企图遮蔽策略，直接抛 `SystemPolicyError`。
       3. **整块 `config: !!js` 与锁定字段 `__jsExpr` 剥离**：当某插件存在任何策略锁定配置路径（含顶层与 `agent-preset.config.plugins` 内的 `tool-web.search`、`sandbox-policy.mode`、`approval.policy`、`permission.presets`、`ui-plugin-manager.registryProbeEnabled`）时，若下层将整块 `row.config` 写成 `{ __jsExpr: ... }`，先将其重置为空对象 `{}` 再写入锁定字面量，并递归剥离所有锁定路径上的 `{ __jsExpr: ... }`（包括覆盖 `packages/bundle/base/cordis.patch.yml:250` 与 `:266` 的 `DSH_PERMISSION_MODE` 表达式，使 `DSH_PERMISSION_MODE` 无法绕过锁定预设，`app-boot-T28`、`app-boot-T34`、`app-boot-T36`）；对 `llm-intranet-sync` 行清除用户层企图注入的 `baseUrl`/`gatewayBase`/`allowedModelIds`（`app-boot-T27`）。
       4. **已移除插件零告警跳过与必启插件强校验（`app-boot-T31`）**：当某条 `disabled: true` 锁定规则在 `composedBeforePolicy`（含全部子树）中根本不存在时，**不追加冗余 `{ id, disabled: true }` patch 行**，避免 `vendor/include/src/patch.ts:88` 打印 `"entry ... not found"` 告警；仅当合成树中实际出现了匹配的 `id` 或 `name` 时才原地或追加覆盖为 `disabled: true`。反之，对策略锁定 `disabled: false`（如 `sandbox`、`sandbox-policy`、`fs-sandbox`、`approval`、`permission`）的插件，若用户补丁将其设为 `disabled: true` 则强制覆写回 `disabled: false`，若在发布组合（`web`/`desktop`/`headless`）中缺失该核心插件则抛出 `SystemPolicyError` 中止启动。
  3. **合成后终检**：对最终 `patches` 再运行一次 `composeEntries([patches])` 并递归遍历全部子树（含 `cordis:group` 与 `agent-preset.config.plugins`），断言不存在任何处于启用态的被禁 `id`/`moduleName`、所有 `disabled: false` 核心插件均处于启用态、且每个锁定配置路径的字面量值与 `systemPolicy` 完全相等且不含 `__jsExpr`；任一不符即抛 `SystemPolicyError` 中止启动。
  4. **热重载幂等（`app-boot-T14`）**：`readProfilePatches` 每次从干净的 `structuredClone` 重新合成并生成策略层，不会重复叠加。
- **双路径启动接入与 R85 `enterpriseConfig` 合并（R85、R101、R107）**：
  - 在 `packages/boot/app-boot/src/enterprise-config.ts` 新增纯函数 `applySystemPolicyToEnterpriseConfig(enterprise: EnterpriseConfig, policy?: SystemPolicy): EnterpriseConfig`：当 `policy?.lockedGatewayBase !== undefined` 时返回新的深度冻结 `EnterpriseConfig`（将 `gatewayBase` 覆盖为 `policy.lockedGatewayBase`，优先级高于内嵌 `enterprise.json` 与 `/etc/dsh-kylin/deploy.yml`），确保 R85 在启动注入点即刻生效（`app-boot-T27`）。
  - 打包态桌面 CLI（`apps/desktop-host/src/cli.ts:19-33`）：当 `process.env.DSH_DESKTOP_SYSTEM_POLICY` 未设置时，默认传入 `join(supportDir, 'enterprise', 'policy.yml')`。
  - CLI：`apps/cli/src/profile-boot.ts:224-236` 的 `composeProfile` 与 `:316-326` 的 `runProfile` 对发布组合（`web`、`desktop`、`headless`）默认调用 `readSystemPolicy({ embeddedPath: process.env.DSH_DESKTOP_SYSTEM_POLICY ?? resolveDefaultEmbeddedPolicyPath(), overridePath: process.env.DSH_SYSTEM_POLICY_OVERRIDE ?? '/etc/dsh-kylin/policy.yml' })`（非企业组合如 `sdk`/`acp` 在未显式配置策略路径时不强制加载），写入 `profileContext.systemPolicy`、在 `hostCtx.provide('enterpriseConfig', ...)` 前应用 `applySystemPolicyToEnterpriseConfig(options.enterprise, policy)` 并 `hostCtx.provide('systemPolicy', policy)`；策略无效时进程非 0 退出并在 stderr 指出文件路径（`app-boot-T18`）。
  - 桌面 Host：`apps/desktop-host/src/index.ts:30-38` 强制要求主进程传入内嵌策略路径（`DSH_DESKTOP_SYSTEM_POLICY`），未传入或文件缺失时直接启动失败并报错（`app-boot-T22`），绝不在无策略状态下继续运行；读取后传入 `runProfile({ ..., enterprise, systemPolicy })`，与 CLI 共享完全相同的 `applySystemPolicyToEnterpriseConfig` 与 `readProfilePatches` 逻辑（`app-boot-T21`、`app-boot-T24`）。
- **`dump-config` 导出策略层且不污染 `--dump-config-schema`（`app-boot-T19`）**：`apps/cli/src/dump-config.ts:51-75` 的 `collectConfigDumpLayers` 追加由 `buildSystemPolicyPatchLayer(composeEntries(layersBeforePolicy), policy)` 生成的合成后策略层 `{ label: \`system-policy (\${policy.sourcePath})\`, patches: synthesizedPolicyPatches }`（仅含作用在已存在目标上且保留同节未锁定字段的标准 Cordis patch，不直接塞入未合并的原始 `policy.patches`），使共用 `collectConfigDumpLayers` 的 `--dump-config-schema` 零报错、零告警通过；同时在 `formatConfigDump` 输出头部/尾部附加只读 `# systemPolicy summary` 注释块，稳定展示 `source`、`sourcePath`、`lockedGatewayBase` 与 `allowedModelIds`。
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

- **唯一 Host 属主边界**：本节（`S80`、`S81`）是 Host 侧 `SettingsNamespaceView.lockedFields`、`SettingsController` 系统策略执行与 `PluginManager` `'policy-locked'` 执行的唯一属主；`client-ui`（`S86`、`S87`）在前端消费这些字段与错误码，不再重复修改任何 Host 文件。（注：`packages/api/settings-controller/src/index.ts` 中第一批的 `enterpriseConfig` 模型配置写保护由 `model-access-D5` / `S49` 负责，与本节第二批通用 `systemPolicy` 锁定正交、互不重复。）
- **类型化错误 `PolicyLockedError`**（导出自 `packages/boot/app-boot/src/system-policy.ts`）：携带 `code = 'policy-locked'`、`target`（插件 id 或命名空间）、`paths`（被锁定的字段路径列表）、`source`（`'embedded' | 'override'`）、`sourcePath`。
- **`ConfigEditor.edit`（值感知锁定比对）**（`packages/boot/config-editor/src/index.ts:87-148`）：
  - 在写入 `cordis.patch.yml` 之前，检查 `this.ownerContext.profileContext.systemPolicy`：对 `entry.options.id` 下被策略锁定的每条字段路径，**比对 `next` 中的目标值与策略锁定的生效值（深度 JSON 值相等）**。仅当 `next` 试图改变任一锁定路径的生效值（或向 `llm-intranet-sync` 写入 `baseUrl`/`gatewayBase`/`allowedModelIds`），或者 `:136-140` 合成后 `effective.config` 在锁定字段上与 `next` 不一致时，立即抛出 `PolicyLockedError`，不修改补丁文件（`app-boot-T41`、`app-boot-T42`、`app-boot-T44`、`app-boot-T45`）。当整节保存仅修改了同命名空间下的**未锁定字段**且所有锁定字段保持策略生效值不变时，放行未锁定字段写入（避免整节 `replace` 误杀未锁定字段修改）。
  - 因为一次提交若同时改写了锁定字段值与未锁定字段会在 `writeFileAtomic` 之前整体拒绝，所以保持原子性（`app-boot-T42`）；并发写入已由 `:93` `withFileLock` 和 `:152` `hmr.runExclusive` 串行化（`app-boot-T45`、`client-ui-T5`）。
- **`SettingsNamespaceView` 与 `SettingsController`**（`packages/settings/settings/src/types.ts:22-45`、`packages/api/settings-controller/src/index.ts:98-158,187-268`）：
  - 在 `packages/settings/settings/src/types.ts:22-45` 的 `SettingsNamespaceView` 新增可选只读字段 `lockedFields?: Readonly<Record<string, { readonly value: JsonValue; readonly source: 'embedded' | 'override' }>>`（纯 wire DTO 类型，不引入对 `app-boot` 的运行时依赖）。
  - `SettingsController#describe`（`packages/api/settings-controller/src/index.ts:98-105`）：可选读取 `this.ctx.get('systemPolicy')`；若策略锁定了某命名空间的字段，则在对应的 `SettingsNamespaceView` 上填充 `lockedFields`（键为点分路径如 `'defaultPreset'`）；策略未加载或锁定表为空时不附加该字段，保持返回结构与改动前一致（`app-boot-T43`、`client-ui-T1`、`T2`、`T4`、R87）。
  - `SettingsController#write` 与 `rejected()`（`packages/api/settings-controller/src/index.ts:187-268`）：
    - 在调用 `settings.update/replace/mutate` 前，若 `ctx.get('systemPolicy')` 存在：对 `mutate` 操作拒绝任何针对锁定路径且新值与策略锁定值不等（或 `unset` 锁定路径）的变更；对整节 `replace`/`update` 操作，比对提交对象与策略锁定值，**仅当某锁定字段的值发生实际变更（或权限预设超出 `allowedPermissionPresets`）时拒绝**；同时捕获底层 `ConfigEditor.edit` 抛出的 `PolicyLockedError`；统一转换为 `RemoteError('settings/policy-locked', ..., { ns, fields, reason: 'policy-locked', source })` 并记录一条 `settings.write.policy_locked`（`info`，含 `ns`、`fields`、`op`，不含字段值），不修改设置文档；并发或同节中未改写锁定值的普通字段写入照常成功（`app-boot-T40`、`T42`、`T44`、`client-ui-T3`、`T5`）。
- **`PluginManager` 及穷举消费端同步**（`packages/boot/plugin-manager/src/types.ts:26,38-43,55-58`、`packages/boot/plugin-manager/src/index.ts:465-481,832-856`、`packages/boot/plugin-manager/src/tools.ts:13`、`packages/client/ui-plugin-manager/src/client/presentation.ts:49`）：
  - `ReadOnlyReason` 联合类型扩展为 `'management-required' | 'unaddressable' | 'policy-locked'`（`PluginInfo.readOnlyReason` 与 `ManagementError.code` 自动复用该联合类型）。
  - **剥离 `'include:'` 前缀匹配**：`listPlugins()` 在 `:472` 检查 `PROTECTED_PLUGINS` 之后，先将 `candidate?.id ?? entry.entryId` 去掉前导 `'include:'` 前缀（`rawId = raw.replace(/^include:/u, '')`），再调用 `this.ctx.get('systemPolicy')?.isPluginLocked(rawId, entry.moduleName)`，确保被组合卸下但由用户补丁引入或出现在 include 视图中的插件也能准确命中 `'policy-locked'`（`app-boot-T46`、`app-boot-T48`、R87）。
  - **同一步补齐穷举映射表**：在扩展 `ReadOnlyReason` 的同一步（`S81`）同步在 `packages/boot/plugin-manager/src/tools.ts:13` 的 `ERROR_STEPS` 和 `packages/client/ui-plugin-manager/src/client/presentation.ts:49` 的 `CODE_KEYS`（及 locale 字典）补上 `'policy-locked'` 分支，确保全仓 `pnpm run typecheck` 零中间态编译断裂。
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
  - `packages/bundle/base/cordis.patch.yml`（同步清理 `packages/bundle/base/package.json` 中已卸除插件依赖）：
    - 移除 `session-log-deepseek`（`:43-44`）（R60、R62）。
    - 移除 `deepseek-account`（`:120-123`）、`llm-deepseek`（`:537-538`）、`llm-deepseek-account`（`:540-543`）（R60；企业插件 `dsh-identity-enterprise` 与 `dsh-llm-intranet-sync` 已在第一批挂载于 `packages/bundle/web-app/cordis.patch.yml`，见 `shared-D7`、`intranet-gateway-D1`）。
    - 移除 `otel`（`:202-205`）、`session-telemetry-otel`（`:220-236`）、`command-feedback`（`:328-329`）（R62）。
    - 移除 `web-search-deepseek`（`:477-482`）、`web-deepseek-api`（`:484-487`），将 `web`（`:471-475`）改为仅保留 `fetchProvider: http`（移除 `searchProvider`），**并将 `tool-web`（`:492-496`）显式配置为 `config: { fetch: true, search: false }`**（因为 `packages/web/tool-web/src/index.ts:58-60` 默认 `search: true` 且无 Provider 时仍会向模型暴露 `web_search` 工具，必须显式置 `search: false` 才能从工具列表彻底移除 `web_search`，R63）。
  - `packages/bundle/web-app/cordis.patch.yml` 与 `packages/bundle/web-app/presets/{standard,ptc,cordis}.patch.yml`（同步清理 `packages/bundle/web-app/package.json` 依赖）：
    - 从 `web-app/cordis.patch.yml` 移除 `desktop-product-telemetry`（`:37-48`）、`product-analytics`（`:50-56`）、`message-feedback`（`:63-68`）、`ui-message-feedback`（`:422-425`，避免缺失 Host `messageFeedback` Remote 导致悬空告警）、`ui-settings-session-log`（`:444-445`，移除设置页官方 Session Log 上传开关）、`ui-settings-web-search`（`:465-466`，移除公网搜索设置页）（R60、R62、R63）。
    - 在 `packages/bundle/web-app/presets/standard.patch.yml:118-122`、`ptc.patch.yml` 与 `cordis.patch.yml` 三个 Agent Preset 的 `tool-web` 条目中，全部显式配置 `config: { fetch: true, search: false }`（仅保留内网可用的 `web_fetch`，彻底移除 `web_search`，R63）。
    - `ui-plugin-manager`（`web-app/cordis.patch.yml:323-324`）显式配置 `registryProbeEnabled: false`；从 `packages/util/official-bundles/src/bundles.ts:55,65` 的 `OPTIONAL_BUNDLES` 及 `packages/util/official-bundles/src/plugin-manager.ts:43,51,65,69`（`EXTENSION_BUNDLES`、`MORE_BUNDLES`、`EXPERIMENTAL_BUNDLES`）同步移出 `@deepseek-ai/dsh-personalized-recommendations`（R64）与硬编码注册 `danger-full-access` 的 `@deepseek-ai/dsh-experimental-auto-review`（R74），将两者加入 `bundles.ts:37-40` 的 `RETIRED_BUNDLES`，**并同步从 `apps/cli/package.json` 的 `dependencies` 移除这两个包**（避免残留在 `apps/cli` 默认运行时依赖图中触发 `verify-default-product-isolation` 报错）。
  - `packages/bundle/headless/cordis.patch.yml`：删除 `:45-46` 针对已从 `base` 卸除的 `- id: deepseek-account / disabled: true` 悬空补丁行。
  - **保持非发布内部组合 `acp` / `sdk` 可工作**：在 `packages/bundle/acp-app/cordis.patch.yml` 与 `packages/bundle/sdk-app/cordis.patch.yml`（及其 `package.json`）中显式补回 `llm-deepseek`（`@deepseek-ai/dsh-llm-deepseek-api-key`），使不对外发布的内部 `acp` 与 `sdk` 组合不受 `base` 移除官方模型适配器的影响。
  - **精确维护 `scripts/product-package-policy.ts` 与升级指南/快照**：严格按 `scripts/verify-product-use.ts` 规则，仅登记本次卸除后真正脱离全部默认可达闭包（`PROFILE_TEMPLATES` 含 `acp`/`web`/`headless`/`sdk`/`sdk-minimal`、`apps/desktop`、`api/remotes`）的 **11 个非实验仓库目录**（`category: 'optional'`）：`packages/client/ui-message-feedback`、`packages/client/ui-settings-session-log`、`packages/client/ui-settings-web-search`、`packages/credentials/deepseek-account-platform`、`packages/host/product-telemetry-otel`、`packages/llm/llm-deepseek-account`、`packages/session/session-telemetry`、`packages/session/session-telemetry-otel`、`packages/telemetry/otel`、`packages/web/web-deepseek-api`、`packages/web/web-search-deepseek`（**严禁写入** `packages/experimental/*`，严禁写入仍经保留的 `sdk-minimal` 或 `acp-app`/`sdk-app`/`sdk-minimal` → `llm-deepseek-api-key` → `llm-deepseek/src/host.ts` 处于 `defaults.packages` 默认闭包内的 `packages/session/session-log-deepseek` 与 `packages/identity/anonymous-user-id`，以及仍被 `apps/desktop/src/main.ts` 或 `packages/api/remotes/src/client/index.ts` 默认触达的 `packages/credentials/deepseek-account`、`packages/client/product-analytics`、`packages/feedback/message-feedback`、`packages/feedback/command-feedback`）；同步更新 `docs/upgrade-guide/` 与受影响的组合/工具列表快照。
  - `packages/client/ui-plugin-manager/src/index.ts:27`：`registryProbeEnabled` 默认值改为 `false`，避免任何未显式覆写的组合在打开插件页时向 npmjs/npmmirror 发起 ping（R64）。
  - 升级兼容（`app-boot-T56`）：旧版本用户目录补丁若曾启用 `web-search` 或 `deepseek-account`，因组合已卸下、`tool-web.search` 已锁为 `false` 且默认内嵌策略锁定禁用，新版本启动两次均不会恢复这些插件或 `web_search` 工具（R65）。
  - 依赖清理（`app-boot-T55`）：`packages/api/session-controller` 的默认模型初始化不再假设 `deepseek-account` 存在（具体改法在 `model-access` 方案中落实，本模块测试覆盖组合缺失 `deepseek-account` 时新建会话不抛错）。
- 没动的相关模块和原因：`sdk-minimal` 及测试 fixture 不做强制移除（Q34），`acp` 与 `sdk` 通过显式挂载 `llm-deepseek` 保持既有自动化测试不受破坏。

### 契约

- 接口：无新增对外 API；发布的 `web`（含 `desktop`）和 `headless` 组合启动后，Cordis 插件树与模型可用工具列表中不含上述 4 类移除插件（R60–R64）。

### 数据与迁移

无数据迁移；用户 `$DSH_HOME` 中无需手动合并任何覆盖配置（R65）。

## app-boot-D6 scripts：构建时移除清单门禁（第二批）

- 需求：R111

### 调用链

```
pnpm run hygiene / CI 静态门禁：
scripts/run-gates.ts:384-401                 ciSharedStaticGates()
  -> scripts/run-gates.ts:387                verify-default-product-isolation
    -> scripts/verify-default-product-isolation.ts:61  verifyDefaultProductIsolation(root)  <- 这里改
      -> 校验 PROFILE_TEMPLATES.web（含 web-app/presets/*.patch.yml）与 headless 合成结果不含 FORBIDDEN_SHIPPED_PLUGINS 且 tool-web.config.search === false <- 新增
```

### 改什么

- 扩展 `scripts/verify-default-product-isolation.ts:61`（已注册在 `scripts/run-gates.ts:387` 的 `ciSharedStaticGates` 中，由 `pnpm run hygiene` 调度执行）：
  - 定义常量 `FORBIDDEN_SHIPPED_PLUGINS`（覆盖 R60–R64 与 R74 全部禁止随发布组合启用的真实插件包名：`@deepseek-ai/dsh-deepseek-account-platform`、`@deepseek-ai/dsh-llm-deepseek-api-key`、`@deepseek-ai/dsh-llm-deepseek-account`、`@deepseek-ai/dsh-session-log-deepseek`、`@deepseek-ai/dsh-client-ui-settings-session-log`、`@deepseek-ai/dsh-otel`、`@deepseek-ai/dsh-session-telemetry-otel`、`@deepseek-ai/dsh-host-product-telemetry-otel`、`@deepseek-ai/dsh-client-product-analytics`、`@deepseek-ai/dsh-message-feedback`、`@deepseek-ai/dsh-client-ui-message-feedback`、`@deepseek-ai/dsh-command-feedback`、`@deepseek-ai/dsh-web-search-deepseek`、`@deepseek-ai/dsh-web-deepseek-api`、`@deepseek-ai/dsh-web-search-exa`、`@deepseek-ai/dsh-web-search-perplexity`、`@deepseek-ai/dsh-client-ui-settings-web-search`、`@deepseek-ai/dsh-creation-recommendations`、`@deepseek-ai/dsh-client-ui-creation-recommendations`、`@deepseek-ai/dsh-plugin-recommendations`、`@deepseek-ai/dsh-client-ui-plugin-recommendations`、`@deepseek-ai/dsh-action-cards`、`@deepseek-ai/dsh-client-ui-action-cards`、`@deepseek-ai/dsh-experimental-auto-review`）。
  - 仅检查发布的组合：`PROFILE_TEMPLATES.web`（含 `packages/bundle/web-app/presets/*.patch.yml`，同时服务桌面与 Web）和 `PROFILE_TEMPLATES.headless`（不检查测试 fixture 与 `sdk`/`acp`，满足 `app-boot-T60`）。
  - 对每个发布组合（及 Web Agent Presets）合成有效 entry 列表：
    1. 若出现任一 `FORBIDDEN_SHIPPED_PLUGINS` 中的插件（未禁用状态或作为启用行存在），向 `failures` 追加明确报错（含组合名、bundle/preset 名、插件包名与行 id）；
    2. 对任何未禁用的 `@deepseek-ai/dsh-tool-web` 条目，校验其 `config?.search === false`，若未显式关闭公网搜索同样向 `failures` 追加报错，导致门禁非 0 退出（`app-boot-T58`、`app-boot-T59`）。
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

- 在 `packages/experimental/webworker-runtime/src/worker-host.ts` 引入 `type AppBootModule = typeof import('@deepseek-ai/dsh-app-boot')`（纯类型导入，不产生运行时打包依赖，保持 Worker 模块加载器不变）。
- 将原本手写、在 `strictFunctionTypes` 参数逆变下因 `unknown[]` / `LoadedProfile` 窄化而无法直接与 `typeof AppBootModule` 做双向函数赋值的 `AppBootFace`（`:350-362`），改为直接从 `@deepseek-ai/dsh-app-boot` 真实导出签名 `Pick` 派生：
  ```ts
  type AppBootFace = Pick<
    typeof import('@deepseek-ai/dsh-app-boot'),
    'boot' | 'loadProfile' | 'reportSkippedBundles' | 'readProfilePatches' | 'loadLayeredEnv' | 'PluginPackages'
  >
  ```
- Worker 内部调用点直接按 `AppBootFace` 真实参数与返回值类型校验：当 `app-boot` 给 `readProfilePatches` 等函数新增可选参数时完全兼容不误报（`app-boot-T65`），而一旦新增必填参数、重命名导出或破坏返回值兼容性，`worker-host.ts` 的 `Pick` 或调用点在 `pnpm run typecheck` 下立即编译报错（`app-boot-T63`、`app-boot-T64`），同时彻底避免手写窄化签名导致的 `strictFunctionTypes` 逆变失败。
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

## app-boot-D8 部署与打包配置变更：域名网关内嵌与 `lockedGatewayBase` 存量迁移（变更请求 2026-12-11 追加）

- 需求：R115、R119（变更请求 2026-12-11 追加，详见 requirements.md 末节）
- 边界：本节只追加打包注入值与运维侧策略/部署文件，不改 `packages/boot/app-boot` 与打包脚本源码；域名、证书与真实 key 不进入仓库（R33）。

### 调用链

```
打包期：DSH_ENTERPRISE_AUTH_BASE / DSH_ENTERPRISE_GATEWAY_BASE / enterprise.local.json
  -> enterprise.json 内嵌（域名值，零 IP 字面量）                                      （既有 D1 读取校验，无代码改动）
运行期（存量旧包）：/etc/dsh-kylin/policy.yml 顶层写 gatewayBase: https://harness.jz/v1
  -> systemPolicy.lockedGatewayBase                                                    （既有 D2 R85 提取）
    -> applySystemPolicyToEnterpriseConfig / intranet-gateway-D6 双保险生效            （既有机制）
```

### 改什么

1. **打包内嵌值改为域名（R115）**：本次及后续打包注入 `authBase=https://harness.jz/auth`、`gatewayBase=https://harness.jz/v1`（标准 443，无显式端口）；D1 既有校验（`https:`、不含用户信息/查询/片段、拒绝未知顶层键）不变，`enterprise.json` 全文不出现任何 IP 字面量。
2. **存量 IP+端口旧包迁移（R119）**：旧包不重打，在 `/etc/dsh-kylin/policy.yml` 顶层写 `gatewayBase: https://harness.jz/v1`，经既有 D2 提取为 `SystemPolicy.lockedGatewayBase`，由 D3 注入点与 `intranet-gateway-D6` 双保险把模型列表与推理请求改发域名网关，用户补丁改不回（R85、R108 既有约束）；DEB 场景也可用 `/etc/dsh-kylin/deploy.yml` 只覆盖 `authBase`/`gatewayBase`（R32 既有机制，无锁定强制力，适合自愿迁移）。

### 契约

- 迁移策略文件是运维交付物，不进仓库；`lockedGatewayBase` 值必须是不含用户信息/查询/片段的 `https:` URL（与 `shared-D4` 同规）。

### 数据与迁移

无客户端本地数据变更；迁移不要求重新登录，令牌与刷新令牌照常使用（服务端路由不变，见 `enterprise-server-D7`）。

