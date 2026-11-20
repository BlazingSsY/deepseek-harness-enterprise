# 实施步骤 —— client-ui（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S57 `SettingsController#describe` 返回策略锁定字段与写拦截

- 状态：没开始
- 类型：入口
- 依赖：S22
- 预计会改的文件：
  - `packages/settings/settings/src/types.ts`
  - `packages/api/settings-controller/src/index.ts`
  - `packages/api/settings-controller/tests/settings-controller.host.spec.ts`
- 需求：R87
- 用例：client-ui-T1、client-ui-T2、client-ui-T3、client-ui-T4、client-ui-T5
- 方案：client-ui-D1
- 做完的标准：client-ui-T1、client-ui-T2、client-ui-T3、client-ui-T4、client-ui-T5 对应的单测通过；`SettingsNamespaceView` 透出可选 `lockedFields`，`SettingsController#describe` 按 `ctx.get('systemPolicy')` 标注锁定字段，策略为空时不附带该字段，`update`/`replace`/`mutate` 命中锁定字段时抛出 `RemoteError('settings/policy-locked', ...)` 且不影响并发写入未锁字段。

## S58 设置页面只读封装与"由管理员配置"徽标

- 状态：没开始
- 类型：入口
- 依赖：S57
- 预计会改的文件：
  - `packages/client/ui-settings/src/client/settings-mirror.ts`
  - `packages/client/ui-settings/src/client/config-form.ts`
  - `packages/client/ui-settings/src/client/AdminLockedBadge.tsx`
  - `packages/client/ui-settings/src/client/locale.ts`
  - `packages/client/ui-settings/src/client/index.ts`
  - `packages/client/ui-settings-models/src/client/ModelsSection.tsx`
  - `packages/client/ui-settings/tests/admin-locked-badge.client.spec.tsx`
- 需求：R87
- 用例：client-ui-T6、client-ui-T7、client-ui-T8、client-ui-T9、client-ui-T10
- 方案：client-ui-D1、client-ui-D2
- 做完的标准：client-ui-T6、client-ui-T7、client-ui-T8、client-ui-T9、client-ui-T10 对应的单测通过；`ConfigFormSnapshot` 透出 `lockedFields` 与 `isFieldLocked`，共用 `AdminLockedBadge` 与只读表单封装经类型化 i18n 字典展示"由管理员配置"（通过 `verify-client-ui-i18n`），整节全锁时禁用保存按钮，并发收到 `settings/document-updated` 时保留未锁字段草稿。

## S59 权限预设选择器与插件列表策略锁定展示

- 状态：没开始
- 类型：入口
- 依赖：S23、S52、S58
- 预计会改的文件：
  - `packages/client/ui-permission-presets/src/client/settings-store.ts`
  - `packages/client/ui-permission-presets/src/client/PermissionRow.tsx`
  - `packages/client/ui-permission-presets/src/client/PermissionSelect.tsx`
  - `packages/boot/plugin-manager/src/types.ts`
  - `packages/boot/plugin-manager/src/index.ts`
  - `packages/client/ui-plugin-manager/src/client/presentation.ts`
  - `packages/client/ui-permission-presets/tests/permission-select.client.spec.tsx`
  - `packages/client/ui-permission-presets/tests/settings-store.client.spec.ts`
  - `packages/boot/plugin-manager/tests/manager.spec.ts`
  - `packages/client/ui-plugin-manager/tests/components.client.spec.tsx`
- 需求：R87
- 用例：client-ui-T11、client-ui-T12、client-ui-T13、client-ui-T14、client-ui-T15
- 方案：client-ui-D3
- 做完的标准：client-ui-T11、client-ui-T12、client-ui-T13、client-ui-T14、client-ui-T15 对应的单测通过；`PermissionSelect` 与 `PermissionRow` 在策略锁定时禁用切换并展示"由管理员配置"，`ReadOnlyReason` 新增 `'policy-locked'` 并由 `PluginManager#listPlugins` 返回，前端对未知 `readOnlyReason` 走通用只读兜底文案且不报错，现有 `ui-plugin-manager` 与 `ui-permission-presets` 测试全绿。
