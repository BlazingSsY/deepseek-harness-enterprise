# 技术方案 —— client-ui（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~client-ui-D2~~ …`），下面写原因。

## 不变约束

1. R13：上游模型 key 只保存在内网服务器上，任何返回给客户端的响应、安装包和客户端本地文件里都不出现（PRD §5.3）（由 `enterprise-server`、`intranet-gateway` 与 `shared-D3`/`shared-D6` 落实，本模块不接触上游 key）
2. R11：网关只受理同时带有合法用户令牌和内置 key 的请求，只带内置 key 的请求一律拒绝（PRD §5.3、§11）（由 `enterprise-server`、`intranet-gateway` 与 `shared-D3` 落实，本模块不发网关请求）
3. R23：客户端不把密码写入磁盘或日志，本机只保存刷新令牌（PRD §5.2、§11）（由 `account` 与 `shared-D5` 落实，本模块不处理登录凭据）
4. R15：用户只能看到和使用可见范围内的模型，越权请求被后台拒绝（PRD §5.2、§5.5；Q3）（由 `enterprise-server`、`intranet-gateway` 与 `shared-D3` 落实，本模块不控制模型可见范围）
5. R33：仓库中提交的文件不含真实的认证地址、网关地址和内置 key（PRD §5.3）（由 `desktop-app`、`app-boot` 与 `shared-D4` 落实，本模块不保存部署地址与凭据）
6. R34：用户界面不显示、不要求填写网关地址和 key（PRD §5.3）（由 `model-access`、`app-boot` 与 `shared-D4` 落实；本模块通用设置只读展示遵循同样原则，不新增任何网关/key 输入控件）
7. R61：全新安装后使用登录、对话、工具调用的全过程不访问任何公网地址（PRD §5.1）（由 `app-boot` 与 `shared-D4`/`shared-D7` 落实，本模块仅通过本地 Host Remote 通信，不发起外部网络请求）
8. R74：发布的桌面、Web、headless 组合中没有 `danger-full-access` 权限预设，任何途径都选不到它（PRD §6.1；Q36）（由 `tool-execution` 落实；本模块 `PermissionSelect`/`PermissionRow` 直接渲染 Host 下发目录，验证：`tool-execution-T15`、`client-ui-T11`）
9. R83：被系统策略锁定的字段，用户的 profile、home 补丁和 `--patch` 都改不了（PRD §6.2）（策略合并与强制锁定由 `app-boot` 落实；本模块在 Remote 写入接口拦截锁定字段并在界面呈只读与“由管理员配置”标注，落实：`client-ui-D1`、`client-ui-D2`、`client-ui-D3`；验证：`client-ui-T1`、`client-ui-T3`、`client-ui-T6`、`client-ui-T11`、`client-ui-T12`）
10. R100：一期改动不改变 agent 循环与会话事件格式，升级前保存的会话在新版本中照常打开（PRD §1.3）（落实：`shared-D8`；本模块不改动任何会话事件类型与持久化格式）

## 边界

- 这个模块管：通过 `settingsController` 与 `pluginManager` 的 Remote 接口把 `app-boot` 的系统策略锁定状态透出到客户端，在 `settingsController` 写入端拒绝修改锁定字段，以及在通用设置表单、权限预设选择器、插件列表上把锁定项呈只读并显示类型化多语言文案“由管理员配置”（R87）。
- 这个模块不管：系统策略文件的读取、覆盖合并与启动期强制执行（归 `app-boot`，R80–R85）；登录界面与账号设置页（归 `account`，R20–R27）；模型选择器与模型设置页手动入口移除（归 `model-access`，R34、R49–R54）；桌面原生窗口标题/菜单/托盘/关于面板与 Web 标题构建变量（归 `desktop-app`，R90、R93、R109）。
- 允许依赖：`app-boot` 提供的只读 `systemPolicy` 服务（Host 侧通过可选注入 `ctx.get('systemPolicy')` 查询锁定字段与锁定插件，不直接读策略文件）；客户端通过现有 `ctx.remote.settings`、`ctx.remote.permissionPresets`、`ctx.remote.pluginManager` 消费锁定状态；文案通过现有类型化 i18n 字典（符合 `verify-client-ui-i18n`）。
- 这些改动要触发下游复查：`SettingsNamespaceView` 增加可选 `lockedFields` 字段（触发所有消费 `settings.describe` 的设置页面与 mock 测试复查）；`plugin-manager` 的 `ReadOnlyReason` 联合类型新增 `'policy-locked'`（触发 `ui-plugin-manager` 及相关测试复查）；`PermissionSettingsState` / `PermissionSelect` 增加锁定态（触发 `ui-permission-presets` 既有测试复查）。

## client-ui-D1 设置描述与写入拦截：`settingsController` 透出策略锁定标记并拒绝越权写入

- 需求：R87

### 调用链

```
客户端打开设置页 / 提交修改
  -> SettingsDescribeMirror#load        packages/client/ui-settings/src/client/settings-mirror.ts:73-119
    -> remote.settings.describe()
      -> SettingsController#describe    packages/api/settings-controller/src/index.ts:97-105  <- 这里改（读 ctx.get('systemPolicy')，附加 lockedFields）
        -> settings.describe()          packages/settings/settings/src/index.ts:20-31

客户端绕过界面或并发提交修改
  -> ConfigFormController#mutate        packages/client/ui-settings/src/client/config-form.ts:50-120
    -> remote.settings.update/replace/mutate
      -> SettingsController#write       packages/api/settings-controller/src/index.ts:116-158 <- 这里改（写入前校验目标路径是否命中 systemPolicy 锁定项，命中则拒）
```

### 改什么

1. **描述返回携带字段级锁定信息（`packages/api/settings-controller/src/index.ts:97-105`、`packages/settings/settings/src/types.ts:57-64`）**：
   - 在 `SettingsNamespaceView` 上新增可选字段 `lockedFields?: Readonly<Record<string, { readonly value: JsonValue; readonly source: 'embedded' | 'override' }>>`（与 `app-boot-D4` 一致；键为点分字段路径，例如 `'defaultPreset'`；整节被锁时包含该节所有可见字段键）。
   - `SettingsController#describe()` 可选读取 `ctx.get('systemPolicy')`：若策略锁定了某命名空间的字段，则在对应的 `SettingsNamespaceView` 上填充 `lockedFields`；策略未加载或锁定表为空时不附加该字段，保持返回结构与改动前一致（验证 `client-ui-T1`、`client-ui-T2`、`client-ui-T4`）。
2. **写入接口强制拦截锁定字段（`packages/api/settings-controller/src/index.ts:116-158`）**：
   - `update`、`replace`、`mutate` 在调用底层 `settings` 写入前，统一校验本次改动涉及的路径（`patch` 键、`section` 与现值差异键、`ops[].path`）是否命中 `systemPolicy` 锁定集合。
   - 命中时拒绝整个涉及锁定字段的请求，抛出结构化 `RemoteError('settings/policy-locked', ...)`（携带被锁字段名，不修改设置文档）；同一时刻到达的另一个修改未锁字段的请求照常独立成功（验证 `client-ui-T3`、`client-ui-T5`）。
3. **客户端镜像与表单状态透传（`packages/client/ui-settings/src/client/settings-mirror.ts:17-38`、`packages/client/ui-settings/src/client/config-form.ts:50-120`）**：
   - `ConfigFormSnapshot` 透出当前命名空间的 `lockedFields`（默认空对象）及 `isFieldLocked(field)` 辅助查询。
   - 收到 `settings/document-updated`（`packages/settings/settings/src/types.ts:75`）刷新镜像时，更新 `lockedFields` 与服务端基准值，同时保留用户对未锁定字段正在编辑的本地草稿（验证 `client-ui-T10`）。
4. **没动的相关模块和原因**：
   - `packages/settings/settings` 核心文档读写与 schema 投影本身不感知企业策略文件，保持无耦合，由 `settingsController` 在 API 边界结合 `systemPolicy` 标注与拦截。

### 契约

- 接口：`settings.describe()` 返回的 `SettingsNamespaceView` 仅新增可选字段 `lockedFields?: Readonly<Record<string, { readonly value: JsonValue; readonly source: 'embedded' | 'override' }>>`（与 `app-boot-D4` 一致），旧客户端可忽略，向后兼容。
- 接口：`settings.update` / `replace` / `mutate` 在命中锁定字段时返回 `RemoteError`，错误码 `'settings/policy-locked'`，`details` 包含 `{ ns, field, reason: 'policy-locked' }`。
- 事件：复用现有 `settings/document-updated`，不新增 Remote 转发事件。

### 数据与迁移

无持久化数据改动；锁定状态全部在运行时由 `app-boot` 的 `systemPolicy` 派生。

## client-ui-D2 通用设置表单只读态与“由管理员配置”徽标

- 需求：R87

### 调用链

```
设置页面渲染字段
  -> SettingsDescribeMirror / ConfigFormController   packages/client/ui-settings/src/client/config-form.ts:50-120
    -> 共用锁定标注组件 & 表单控件                   packages/client/ui-settings/src/client/（新增 AdminLockedBadge / 表单字段只读封装） <- 这里改
    -> 模型设置页只读状态联动                        packages/client/ui-settings-models/src/client/ModelsSection.tsx:417,447 <- 这里改（字段级锁定复用同一徽标）
```

### 改什么

1. **共用徽标与类型化文案（`packages/client/ui-settings/src/client/`）**：
   - 在 `ui-settings` 的类型化 locale 字典中新增锁定标注键（中文：`"由管理员配置"`，英文：`"Configured by administrator"`）和写入被拒错误提示键，确保通过 `verify-client-ui-i18n` 门禁，禁止组件内硬编码字符串。
   - 提供共用只读徽标组件 `AdminLockedBadge` 与字段包装逻辑：当某字段命中 `lockedFields` 时，对应输入/开关/下拉控件置为 `disabled` / `readOnly`，并在标签旁渲染 `AdminLockedBadge`；点击禁用控件不触发任何 `mutate`/`update` 请求（验证 `client-ui-T6`、`client-ui-T9`）。
2. **整节全锁与并发失配恢复**：
   - 当某设置节内全部可编辑字段均被锁定时，所有控件均只读并各自显示“由管理员配置”，该节保存按钮禁用（验证 `client-ui-T7`）。
   - 若页面打开时字段尚未锁定、提交瞬间策略生效导致服务端返回 `settings/policy-locked`，表单立即显示“由管理员配置”错误提示，并触发镜像重读使控件回退到服务端当前值（验证 `client-ui-T8`）。
3. **模型设置页复用（`packages/client/ui-settings-models/src/client/ModelsSection.tsx:417,447`）**：
   - 在已有整文档 `!state.writable` 只读判断基础上，合并字段级 `lockedFields` 判定并展示同一“由管理员配置”徽标，与 `model-access` 的 R54 只读展示保持视觉一致。
4. **没动的相关模块和原因**：
   - `packages/client/ui-brand-official`、`packages/client/ui-primitives/src/FishLogo.tsx`、`BrandWordmark.tsx`：本期不更换图标（Q24），保持原样。

### 契约

- 接口：`ui-settings` 对外导出 `AdminLockedBadge` 及 `isFieldLocked(view, path)` 辅助函数，供各 `ui-settings-*` 与 `ui-permission-presets` 复用，保证文案与视觉 token 统一（遵循 `dsh-client-ui-ux`）。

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
  -> PluginManager#listPlugins        packages/boot/plugin-manager/src/index.ts:465-481        <- 这里改（命中 systemPolicy 锁定插件时返回 readOnlyReason: 'policy-locked'）
  -> ReadOnlyReason 类型              packages/boot/plugin-manager/src/types.ts:26,38-43,55-58 <- 这里改（新增 'policy-locked'）
    -> ui-plugin-manager 展示文案     packages/client/ui-plugin-manager/src/client/presentation.ts:49-64,82-101 <- 这里改（映射 'policy-locked' -> "由管理员配置" + 未知原因兜底）
```

### 改什么

1. **权限预设选择器与设置行（`packages/client/ui-permission-presets/src/client/`）**：
   - `PermissionPresetSettingsController`（`settings-store.ts:30-37,110-140`）在 `PermissionSettingsState` 增加 `lockedByPolicy: boolean`，由 `permission` 命名空间的 `lockedFields?.['defaultPreset'] !== undefined` 派生；当 `lockedByPolicy` 为 `true` 时，`PermissionRow`（`PermissionRow.tsx:91-101`）禁用下拉按钮并显示“由管理员配置”徽标。
   - 会话内 `PermissionSelect`（`PermissionSelect.tsx:77-81,175-182`）除受现有 `locked`（对话运行中）控制外，同时感知策略锁定（当 `catalog.options.length <= 1` 且由系统策略锁定或 `catalog.lockedByPolicy === true` 时）：禁用触发器、关闭菜单、不发切换命令、显示“由管理员配置”徽标（验证 `client-ui-T11`、`client-ui-T14`）。
   - 若用户切换预设与策略锁定并发发生，服务端拒绝后选择器捕获失败、刷新目录与投影状态，回显锁定后的预设并标注“由管理员配置”（验证 `client-ui-T15`）。
2. **插件列表策略锁定与未知原因兜底（`packages/boot/plugin-manager` + `packages/client/ui-plugin-manager`）**：
   - `packages/boot/plugin-manager/src/types.ts:26` 的 `ReadOnlyReason` 扩展为 `'management-required' | 'unaddressable' | 'policy-locked'`（与 `app-boot-D4` 一致）。
   - `PluginManager#listPlugins()`（`packages/boot/plugin-manager/src/index.ts:465-481`）在检查 `PROTECTED_PLUGINS` 之后、返回 `patchId` 之前，查询 `ctx.get('systemPolicy')?.isPluginLocked(candidate?.id ?? entry.entryId, entry.moduleName)`；命中时返回 `{ ...entry, readOnlyReason: 'policy-locked' as const }`，使启用开关与卸载按钮不可用。
   - `packages/client/ui-plugin-manager/src/client/presentation.ts:49-64,82-101` 的 `CODE_KEYS` 新增 `'policy-locked': 'reasonPolicyLocked'`（中文“由管理员配置”）；同时在渲染 `readOnlyReason` 处对不认识的值走通用只读兜底文案（如 `t('reasonReadOnlyFallback')`），既禁用操作又不抛错（验证 `client-ui-T12`、`client-ui-T13`）。
3. **没动的相关模块和原因**：
   - `packages/client/ui-permission-presets/src/client/presentation.ts`：预设显示名映射逻辑无需改动。

### 契约

- 接口：`ReadOnlyReason` 联合类型新增 `'policy-locked'`（与 `app-boot-D4` 一致）；前端对未知 `readOnlyReason` 做安全兜底（符合 merge-extensible / 向前兼容原则）。
- 接口：`PermissionCatalog`（由 `tool-execution` 协同 `app-boot` 返回）新增可选布尔字段 `lockedByPolicy?: boolean`，缺省按 `false` 处理。

### 数据与迁移

无持久化数据改动。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 客户端如何获知字段是否被系统策略锁定 | A：新建独立的 `systemPolicy.describe()` Remote 接口，各前端页面自行拉取并按字段名拼接；B：在现有 `settings.describe()`、`permissionPresets.catalog()`、`pluginManager.listPlugins()` 返回对象上就地附加只读锁定标记 | B | 复用现有单次 `SettingsDescribeMirror` 与目录/列表拉取，不增加额外 RPC 往返，也不存在“配置值与锁定状态分属两次请求导致视图撕裂”的竞态 | R87 |
| 锁定字段的写保护放在哪一层 | A：只靠前端禁用控件；B：前端禁用 + `SettingsController` 写入端强制校验拒绝 | B | 必须防御绕过界面或并发提交（`client-ui-T3`、`client-ui-T5`、`client-ui-T8`），保证后端也是单一真相 | R87、R83 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| 客户端设置单镜像与失效重读 | `SettingsDescribeMirror`（`packages/client/ui-settings/src/client/settings-mirror.ts:73-119`） | 复用 | — |
| 命名空间表单串行写入与 revision 校验 | `ConfigFormController`（`packages/client/ui-settings/src/client/config-form.ts:50-120`） | 复用并扩展 | — |
| 插件只读原因枚举与文案表 | `ReadOnlyReason`（`packages/boot/plugin-manager/src/types.ts:26`）、`CODE_KEYS`（`packages/client/ui-plugin-manager/src/client/presentation.ts:49-64`） | 复用并扩展 | — |
| 权限预设设置状态存储 | `PermissionPresetSettingsController`（`packages/client/ui-permission-presets/src/client/settings-store.ts:57-140`） | 复用并扩展 | — |
| 字段级“由管理员配置”徽标组件 | 没有 | 新写 | 搜过 `ui-settings` 与 `ui-primitives`，现有只有整页只读横幅（`ModelsSection.tsx:417`），无字段级策略锁定徽标 |

## 可观测性

值班/支持人员排查界面锁定与设置保存失败时会问的 2 个问题：

1. 用户反馈某设置项无法修改或保存报错，是系统策略锁定导致的，还是设置文件只读/版本冲突？
2. 是否有客户端版本与 Host 的 `readOnlyReason` 枚举不一致导致触发兜底文案？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `settings.write.policy_locked`（`info`，含 `ns`、`field`、`op`；不含字段值） | 日志 | 问题 1 | `SettingsController#write`（`packages/api/settings-controller/src/index.ts`） | R87 |
| `plugin_manager.ui.unknown_readonly_reason`（客户端诊断 `warn`，含 `reason`） | 日志 | 问题 2 | `packages/client/ui-plugin-manager/src/client/presentation.ts` | R87 |

### 告警：策略锁定写入异常高频（Host 诊断日志监控）

- 意思：同一客户端短时间内频繁触发 `settings.write.policy_locked`，通常表示某页面漏判了 `lockedFields` 未禁用控件，或客户端脚本在循环改写锁定字段。
- 先查：按日志中的 `ns` 与 `field` 定位对应设置页面，核对 `settings.describe()` 是否返回了该字段的 `lockedFields` 以及前端是否正确绑定了禁用态。
- 升级给：客户端前端维护负责人。

每条新告警上线前人为触发一次，确认真的会响。

## 没定、但不改结构的点

- “由管理员配置”徽标的具体配色、图标样式与紧凑宽度下的折行/tooltip 呈现（按 `dsh-client-ui-ux` 与 `dsh-responsive-ui` 落地，不改数据结构与接口）。
- 英文 locale 下精确措辞（`"Configured by administrator"` vs `"Managed by administrator"`）。
