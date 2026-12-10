# 技术方案 —— client-ui（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~client-ui-D2~~ …`），下面写原因。

## 不变约束

遵守 [需求中的不变约束](../requirements.md#不变约束)。跨模块契约以 [共用方案](../shared/design.md) 为准；本模块只描述自身改动。

## 边界

- 这个模块管：客户端镜像与设置表单消费 `app-boot-D4` 在 Host 侧透出的 `SettingsNamespaceView.lockedFields`、`PermissionCatalog.lockedByPolicy` 和 `PluginInfo.readOnlyReason: 'policy-locked'`，在平台白名单基础组件包 `@deepseek-ai/dsh-client-ui-primitives`（`SettingsForm`、`SettingsValueField`、`SettingsSecretField`、`AdminLockedBadge`）、`ctx.configForms` 服务、各 `ui-settings-*` 页面、权限预设选择器及插件列表上把锁定项呈只读并显示类型化多语言文案“由管理员配置”（R87）。
- 这个模块不管：系统策略文件的读取、覆盖合并与启动期强制执行，以及 Host 侧 `SettingsNamespaceView.lockedFields`、`SettingsController` 写拦截与 `PluginManager` `'policy-locked'` 判定（均归 `app-boot-D4` 的 `S80`–`S81` 唯一所有，R80–R85、R87）；登录界面与账号设置页（归 `account`，R20–R27）；模型选择器与模型设置页手动入口移除（归 `model-access`，R34、R49–R54）；桌面原生窗口标题/菜单/托盘/关于面板、侧边栏左上角品牌文字与 Web 标题（归 `desktop-app`，R90、R93、R109）。
- 允许依赖：消费 `app-boot-D4` 产出的 `ctx.remote.settings`（含 `lockedFields` 与 `settings/policy-locked`）、`tool-execution-D1` 产出的 `ctx.remote.permissionPresets`（含 `lockedByPolicy`）、`app-boot-D4` 产出的 `ctx.remote.pluginManager`（含 `readOnlyReason: 'policy-locked'`）；本模块不修改任何 Host 侧 `settings-controller` 或 `plugin-manager` 代码；文案通过现有类型化 i18n 字典（符合 `verify-client-ui-i18n`）。
- 这些改动要触发下游复查：`ConfigFormSnapshot` 新增 `lockedFields` 与 `isFieldLocked`（触发消费 `ui-settings` 的各设置页单测复查）；`PermissionSettingsState` / `PermissionSelect` 增加锁定态（触发 `ui-permission-presets` 既有测试复查）；`ui-plugin-manager` 增补 `'policy-locked'` 映射与未知原因兜底。

## client-ui-D1 客户端设置镜像与表单状态透传：消费 `lockedFields` 与 `settings/policy-locked`

- 需求：R87

### 调用链

```
Host 侧锁定元数据与写拦截（唯一属主：app-boot-D4 / S80，本模块不修改）：
  SettingsNamespaceView.lockedFields        packages/settings/settings/src/types.ts:22-45      (app-boot-D4 定义)
  SettingsController#describe / #write      packages/api/settings-controller/src/index.ts:97-213 (app-boot-D4 实现)

客户端消费（通过 Cordis 服务 ctx.configForms 透出，零跨插件运行时导入）：
  SettingsDescribeMirror#load               packages/client/ui-settings/src/client/settings-mirror.ts:17-38,73-119 <- 这里改（保留 lockedFields，刷新镜像时透传）
    -> ConfigFormController / ConfigFormSnapshot packages/client/ui-settings/src/client/config-form.ts:50-130 & config-form-types.ts <- 这里改（透出 lockedFields、isFieldLocked、policyLockedError）
```

### 改什么

1. **消费 `app-boot-D4`（`S80`，Host 唯一属主）产出的字段级锁定元数据**：
   - `SettingsNamespaceView.lockedFields?: Readonly<Record<string, { readonly value: JsonValue; readonly source: 'embedded' | 'override' }>>`（`packages/settings/settings/src/types.ts:22-45`）与 `SettingsController#describe` / `#write`（`packages/api/settings-controller/src/index.ts:97-213`，返回 `settings/policy-locked` 错误）均由 `app-boot-D4`（`S80`）唯一实现并覆盖 `client-ui-T1`–`T5`；本模块不重复修改任何 Host 设置控制器或 `packages/settings/settings` 文件。
2. **客户端镜像与表单状态透传（`packages/client/ui-settings/src/client/settings-mirror.ts:17-38,73-119`、`packages/client/ui-settings/src/client/config-form.ts:50-120`）**：
   - `SettingsDescribeMirror` 完整保留服务端返回的 `namespace.lockedFields`。
   - `ConfigFormSnapshot` 透出当前命名空间的 `lockedFields`（默认空对象）及 `isFieldLocked(field)` 辅助查询。
   - 收到 `settings/document-updated`（`packages/settings/settings/src/types.ts:75`）刷新镜像时，更新 `lockedFields` 与服务端基准值，同时保留用户对未锁定字段正在编辑的本地草稿（验证 `client-ui-T10`）。
   - `ConfigFormController` 提交写请求若收到 `RemoteError('settings/policy-locked', ...)`，向表单视图暴露类型化策略锁定状态并触发镜像重读以回退控件值（配合 `client-ui-D2` 验证 `client-ui-T8`）。
3. **没动的相关模块和原因**：
   - `packages/settings/settings` 与 `packages/api/settings-controller`：Host 侧类型、描述附带与写拦截全部归 `app-boot-D4`（`S80`）唯一负责，避免跨模块双属主。

### 契约

- 接口：直接消费 `app-boot-D4` 定义的 `SettingsNamespaceView.lockedFields` 与 `settings/policy-locked` 错误码；客户端 `ConfigFormSnapshot` 新增只读 `lockedFields` 与 `isFieldLocked(path)`。
- 事件：复用现有 `settings/document-updated`，不新增 Remote 转发事件。

### 数据与迁移

无持久化数据改动；锁定状态全部在运行时由 `app-boot` 的 `systemPolicy` 派生。

## client-ui-D2 平台基础控件包 `ui-primitives` 锁定徽标与各设置页只读态接入

- 需求：R87

### 调用链

```
设置页面渲染字段（遵守 tsdown.client.ts:845-856 PLATFORM_MODULES 客户端打包纯净度门禁）：
  -> 纯 React 徽标与表单原语（PLATFORM_MODULES 白名单包）
       packages/client/ui-primitives/src/AdminLockedBadge.tsx（新增）
       packages/client/ui-primitives/src/settings-form/fields.tsx:15-150（SettingsValueField / SettingsSecretField 增加 locked / lockedLabel）
       packages/client/ui-primitives/src/settings-form/SettingsForm.tsx:18-74 & form-model.ts（全锁禁用保存按钮 + policyLockedError 提示）
       packages/client/ui-primitives/src/index.ts:84-92 <- 从白名单包导出 AdminLockedBadge 与锁定属性
  -> Cordis 服务层与各设置页消费（仅类型导入 ui-settings，运行时从 ui-primitives 导入组件 + ctx.configForms 取状态）：
       packages/client/ui-settings-shell/src/client/*
       packages/client/ui-settings-agent-loop/src/client/*
       packages/client/ui-settings-subagent/src/client/*
       packages/client/ui-settings-general/src/client/*
       packages/client/ui-settings-models/src/client/ModelsSection.tsx:417,447
```

### 改什么

1. **在 `PLATFORM_MODULES` 白名单包 `@deepseek-ai/dsh-client-ui-primitives` 中实现 `AdminLockedBadge` 并扩展 `SettingsForm` 原语（严禁从 `ui-settings/client` 跨插件运行时导出组件）**：
   - `packages/client/tsdown.client.ts:845-856` 的 `client bundle purity` 门禁禁止客户端插件之间做运行时跨包导入，仅允许导入 `PLATFORM_MODULES` 白名单包（含 `@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-locale` 等），且全仓通用设置表单控件（`SettingsForm`、`SettingsValueField`、`SettingsSecretField`、`SettingsFormModel`）本来就位于 `packages/client/ui-primitives/src/settings-form/`。
   - 在 `packages/client/ui-primitives/src/AdminLockedBadge.tsx` 新增无 Cordis 依赖的纯展示徽标组件 `AdminLockedBadge({ label }: { label: string })` 并从 `packages/client/ui-primitives/src/index.ts` 导出。
   - 扩展 `packages/client/ui-primitives/src/settings-form/fields.tsx` 的 `SettingsFieldProps`（新增可选 `locked?: boolean`、`lockedLabel?: string`）：当 `locked === true` 时，输入控件强制 `disabled={true}`、隐藏/禁用“重置”按钮，并在标题栏旁渲染 `<AdminLockedBadge label={lockedLabel} />`；点击禁用控件不触发任何 `onEdit`/`onReset` 或远端请求（验证 `client-ui-T6`、`client-ui-T9`）。
   - 扩展 `packages/client/ui-primitives/src/settings-form/form-model.ts` 与 `SettingsForm.tsx`：接入 `lockedFields` 过滤可编辑草稿，当整节所有字段均被策略锁定时 `SettingsForm` 保存按钮禁用（验证 `client-ui-T7`）；当保存返回 `settings/policy-locked` 时展示 `labels.policyLocked`（“由管理员配置”）错误提示并重读镜像回退控件值（验证 `client-ui-T8`）。
2. **多语种字典与各 `ui-settings-*` 页面接入**：
   - 在共享 `@deepseek-ai/dsh-client-locale`（全部 8 个语种 `locales/*.ts`）或各设置页类型化 `locales.ts` 中新增锁定标注键（中文：`"由管理员配置"`，英文：`"Configured by administrator"`）及策略拒写提示键，确保 `pnpm run verify-client-ui-i18n` 与 `client bundle purity` 双门禁通过。
   - 在消费 `ctx.configForms` 与 `SettingsForm` 的各设置页面包——`ui-settings`（schema 驱动页）、`ui-settings-shell`、`ui-settings-agent-loop`、`ui-settings-subagent`、`ui-settings-general` 以及 `ui-settings-models`（`ModelsSection.tsx:417,447`）——统一把 `snapshot.isFieldLocked(field)` 与 `AdminLockedBadge` / `SettingsValueField` `locked` 属性接通。
3. **没动的相关模块和原因**：
   - `packages/client/ui-primitives/src/FishLogo.tsx`：本期不更换鲸鱼图标（Q24），保持原样（左上角品牌文字改名归 `desktop-app-D4` / `S88` 处理）。

### 契约

- 接口：`@deepseek-ai/dsh-client-ui-primitives` 导出 `AdminLockedBadge` 及扩展后的 `SettingsFieldProps`/`SettingsFormProps`；`ctx.configForms` 通过 `ConfigFormSnapshot` 暴露 `lockedFields` 与 `isFieldLocked(path)`，无任何非白名单跨插件运行时导入。

### 数据与迁移

纯前端展示与本地草稿状态，无持久化数据改动。

## client-ui-D3 权限预设选择器与插件列表锁定展示

- 需求：R87

### 调用链

```
对话输入框权限选择器 / 设置页默认权限行
  -> PermissionSelect                 packages/client/ui-permission-presets/src/client/PermissionSelect.tsx:77-81,175-182 <- 这里改（读取锁定态，禁用触发器并显示徽标）
  -> PermissionRow                    packages/client/ui-permission-presets/src/client/PermissionRow.tsx:41-64,91-101     <- 这里改（读取 defaultPreset 锁定态，禁用并显示徽标）
    -> PermissionPresetSettingsController packages/client/ui-permission-presets/src/client/settings-store.ts:30-37,110-140  <- 这里改（从 describe.lockedFields 派生 lockedByPolicy）

插件管理页面
  -> PluginManager#listPlugins        packages/boot/plugin-manager/src/index.ts:465-481        (由 app-boot-D4 / S81 唯一实现，返回 readOnlyReason: 'policy-locked')
  -> ReadOnlyReason 类型              packages/boot/plugin-manager/src/types.ts:26,38-43,55-58 (由 app-boot-D4 / S81 唯一扩展)
    -> ui-plugin-manager 展示文案     packages/client/ui-plugin-manager/src/client/presentation.ts:49-64,82-101 <- 这里改（映射 'policy-locked' -> "由管理员配置" + 未知原因兜底）
```

### 改什么

1. **权限预设选择器、设置行与旧配置值安全回退（`packages/client/ui-permission-presets/src/client/`）**：
   - **升级前 `danger-full-access` 旧值防崩溃回退（R100、R74）**：在 `packages/client/ui-permission-presets/src/client/settings-store.ts:44-54` 的 `permissionDefaultOf(view, catalog)` 中，当升级前用户补丁残留 `view.value.defaultPreset === 'danger-full-access'`（或其他已被当前目录/策略移除的预设名）而不在 `options` 列表中时，**不再直接 `throw new Error('permission catalog does not advertise its current default')`**，而是回退取 `catalog.defaultPreset`（`workspace-write`）作为展示 `currentValue`（仅当 `catalog.defaultPreset` 自身也不在 `options` 中时才抛错），防止打开通用设置页时整行崩溃。
   - `PermissionPresetSettingsController`（`settings-store.ts:30-37,110-140`）在 `PermissionSettingsState` 增加 `lockedByPolicy: boolean`，由 `permission` 命名空间的 `lockedFields?.['defaultPreset'] !== undefined` 或 `catalog.lockedByPolicy === true` 派生；当 `lockedByPolicy` 为 `true` 时，`PermissionRow`（`PermissionRow.tsx:91-101`）禁用下拉按钮并渲染来自 `@deepseek-ai/dsh-client-ui-primitives` 的 `AdminLockedBadge`（“由管理员配置”）。
   - 会话内 `PermissionSelect`（`PermissionSelect.tsx:77-81,175-182`）除受现有 `locked`（对话运行中）控制外，同时感知策略锁定（当 `catalog.options.length <= 1` 且由系统策略锁定或 `catalog.lockedByPolicy === true` 时）：禁用触发器、关闭菜单、不发切换命令、显示 `AdminLockedBadge`（验证 `client-ui-T11`、`client-ui-T14`）。
   - 若用户切换预设与策略锁定并发发生，服务端拒绝后选择器捕获失败、刷新目录与投影状态，回显锁定后的预设并标注“由管理员配置”（验证 `client-ui-T15`）。
2. **插件列表策略锁定展示与未知原因兜底（`packages/client/ui-plugin-manager/src/client/presentation.ts:49-64,82-101`）**：
   - 直接消费 `app-boot-D4`（`S81`，Host 唯一属主，已在 `S81` 同步补齐 `'policy-locked'` 基础键映射）产出的 `readOnlyReason: 'policy-locked'`，本模块不重复修改 `packages/boot/plugin-manager/*`。
   - 在 `packages/client/ui-plugin-manager/src/client/presentation.ts` 与插件行组件中完善 `'policy-locked'` 禁用展示（开关与卸载按钮均禁用并显示“由管理员配置”），并对界面不认识的 `readOnlyReason` 值走通用只读兜底文案（如 `t('reasonReadOnlyFallback')`）及 `plugin_manager.ui.unknown_readonly_reason` 诊断告警，既禁用操作又不抛错（验证 `client-ui-T12`、`client-ui-T13`）。
3. **没动的相关模块和原因**：
   - `packages/boot/plugin-manager/*`：已由 `app-boot-D4`（`S81`）作为唯一 Host 属主实现，本模块只读消费。
   - `packages/client/ui-permission-presets/src/client/presentation.ts`：预设显示名映射逻辑无需改动。

### 契约

- 接口：消费 `app-boot-D4` 扩展的 `ReadOnlyReason`（新增 `'policy-locked'`）；前端对未知 `readOnlyReason` 做安全兜底（符合 merge-extensible / 向前兼容原则）。
- 接口：消费 `tool-execution-D1` 协同 `app-boot` 返回的 `PermissionCatalog.lockedByPolicy?: boolean`，缺省按 `false` 处理。

### 数据与迁移

无持久化数据改动。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 客户端如何获知字段是否被系统策略锁定 | A：新建独立的 `systemPolicy.describe()` Remote 接口，各前端页面自行拉取并按字段名拼接；B：直接消费 `app-boot-D4` / `tool-execution-D1` 在现有 `settings.describe()`、`permissionPresets.catalog()`、`pluginManager.listPlugins()` 返回对象上就地附加的只读锁定标记 | B | 复用现有单次 `SettingsDescribeMirror` 与目录/列表拉取，不增加额外 RPC 往返，也不存在“配置值与锁定状态分属两次请求导致视图撕裂”的竞态 | R87 |
| 锁定字段的写保护与 Host 属主划分 | A：由 `client-ui` 另行修改 `SettingsController` 与 `PluginManager`；B：Host 侧 `SettingsController`/`PluginManager` 策略执行收归 `app-boot-D4`（`S80`–`S81`）唯一所有，`client-ui` 仅做前端消费与只读/徽标展示 | B | 消除 Host 文件双属主冲突，保证 `ConfigEditor` / `SettingsController` / `PluginManager` 策略语义单一真相，前端响应 `settings/policy-locked` 与 `lockedFields` | R87、R83 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| 客户端设置单镜像与失效重读 | `SettingsDescribeMirror`（`packages/client/ui-settings/src/client/settings-mirror.ts:73-119`） | 复用 | — |
| 命名空间表单串行写入与 revision 校验 | `ConfigFormController`（`packages/client/ui-settings/src/client/config-form.ts:50-120`） | 复用并扩展 | — |
| 插件只读原因枚举与文案表 | `ReadOnlyReason`（`packages/boot/plugin-manager/src/types.ts:26`，由 `app-boot-D4` 扩展）、`CODE_KEYS`（`packages/client/ui-plugin-manager/src/client/presentation.ts:49-64`） | 复用并扩展前端映射 | — |
| 权限预设设置状态存储 | `PermissionPresetSettingsController`（`packages/client/ui-permission-presets/src/client/settings-store.ts:57-140`） | 复用并扩展 | — |
| 字段级“由管理员配置”徽标组件 | 没有 | 新写 | 搜过 `ui-settings` 与 `ui-primitives`，现有只有整页只读横幅（`ModelsSection.tsx:417`），无字段级策略锁定徽标 |

## 可观测性

值班/支持人员排查界面锁定与设置保存失败时会问的 2 个问题：

1. 用户反馈某设置项无法修改或保存报错，是系统策略锁定导致的，还是设置文件只读/版本冲突？
2. 是否有客户端版本与 Host 的 `readOnlyReason` 枚举不一致导致触发兜底文案？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `settings.write.policy_locked`（由 `app-boot-D4`/`S80` 在 Host `SettingsController#write` 记录，`info`，含 `ns`、`fields`、`op`，不含字段值） | 日志 | 问题 1 | `packages/api/settings-controller/src/index.ts`（`app-boot-D4` 落实） | R87 |
| `plugin_manager.ui.unknown_readonly_reason`（客户端诊断 `warn`，含 `reason`） | 日志 | 问题 2 | `packages/client/ui-plugin-manager/src/client/presentation.ts` | R87 |

### 告警：策略锁定写入异常高频（Host 诊断日志监控）

- 意思：同一客户端短时间内频繁触发 `settings.write.policy_locked`，通常表示某页面漏判了 `lockedFields` 未禁用控件，或客户端脚本在循环改写锁定字段。
- 先查：按日志中的 `ns` 与 `field` 定位对应设置页面，核对 `settings.describe()` 是否返回了该字段的 `lockedFields` 以及前端是否正确绑定了禁用态。
- 升级给：客户端前端维护负责人。

每条新告警上线前人为触发一次，确认真的会响。

## 没定、但不改结构的点

- “由管理员配置”徽标的具体配色、图标样式与紧凑宽度下的折行/tooltip 呈现（按 `dsh-client-ui-ux` 与 `dsh-responsive-ui` 落地，不改数据结构与接口）。
- 英文 locale 下精确措辞（`"Configured by administrator"` vs `"Managed by administrator"`）。
