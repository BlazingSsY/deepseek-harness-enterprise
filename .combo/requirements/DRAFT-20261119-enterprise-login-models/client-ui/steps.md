# 实施步骤 —— client-ui（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## ~~S57~~ `SettingsController#describe` 返回策略锁定字段与写拦截

不要的原因：Host 侧 `SettingsNamespaceView.lockedFields` 类型定义、`SettingsController#describe` 锁定元数据透出与写拦截（以及单测 `client-ui-T1`–`T5`）已收归 `app-boot-D4`（`S80`）唯一负责，消除 `packages/api/settings-controller/src/index.ts` 双属主；本模块改为仅负责前端消费。

## ~~S58~~ 设置页面只读封装与"由管理员配置"徽标

不要的原因：属第二批交付（Q43），修正为在 `PLATFORM_MODULES` 白名单包 `ui-primitives` 中导出 `AdminLockedBadge` 并补齐全部 `ui-settings-*` 页面后，后移为 `S86`。

## ~~S59~~ 权限预设选择器与插件列表策略锁定展示

不要的原因：属第二批交付（Q43），补齐 `settings-store.ts` 旧配置值防崩溃回退后，后移为 `S87`。

## S86 `ui-primitives` 策略锁定徽标、`ctx.configForms` 锁定快照与各设置页只读接入（第二批）

- 状态：做完
- 类型：入口
- 依赖：S49、S80
- 预计会改的文件：
  - `packages/client/ui-primitives/src/AdminLockedBadge.tsx`
  - `packages/client/ui-primitives/src/settings-form/fields.tsx`
  - `packages/client/ui-primitives/src/settings-form/SettingsForm.tsx`
  - `packages/client/ui-primitives/src/settings-form/form-model.ts`
  - `packages/client/ui-primitives/src/index.ts`
  - `packages/client/locale/src/locales/en.ts`（及全部 8 个语种字典文件）
  - `packages/client/ui-settings/src/client/settings-mirror.ts`
  - `packages/client/ui-settings/src/client/config-form-types.ts`
  - `packages/client/ui-settings/src/client/config-form.ts`
  - `packages/client/ui-settings/src/client/locales.ts`
  - `packages/client/ui-settings-general/src/client/`（接通锁定字段只读徽标）
  - `packages/client/ui-settings-shell/src/client/`（接通 `SettingsForm` 锁定字段只读徽标）
  - `packages/client/ui-settings-agent-loop/src/client/`（接通 `SettingsForm` 锁定字段只读徽标）
  - `packages/client/ui-settings-subagent/src/client/`（接通 `SettingsForm` 锁定字段只读徽标）
  - `packages/client/ui-settings-models/src/client/ModelsSection.tsx`
  - `packages/client/ui-primitives/tests/settings-form.client.spec.tsx`
  - `packages/client/ui-settings/tests/config-form.client.spec.ts`
- 需求：R87
- 用例：client-ui-T6、client-ui-T7、client-ui-T8、client-ui-T9、client-ui-T10
- 方案：client-ui-D1、client-ui-D2、shared-D9
- 做完的标准：client-ui-T6–T10 对应的单测全部通过；`AdminLockedBadge` 与 `SettingsForm`/`SettingsValueField` 锁定属性从 `PLATFORM_MODULES` 白名单包 `@deepseek-ai/dsh-client-ui-primitives` 导出，零非白名单跨插件运行时导入（客户端构建通过 `client bundle purity` 检查与 `pnpm run verify-client-ui-i18n`）；`ConfigFormSnapshot` 透出 `lockedFields` 与 `isFieldLocked`；各 `ui-settings-*` 页面锁定字段只读并显示"由管理员配置"，整节全锁时禁用保存按钮，收到 `settings/document-updated` 时保留未锁字段草稿。

## S87 权限预设选择器（含旧配置值回退）与插件列表策略锁定展示（第二批）

- 状态：做完
- 类型：入口
- 依赖：S81、S83、S86
- 预计会改的文件：
  - `packages/client/ui-permission-presets/src/client/settings-store.ts`
  - `packages/client/ui-permission-presets/src/client/PermissionRow.tsx`
  - `packages/client/ui-permission-presets/src/client/PermissionSelect.tsx`
  - `packages/client/ui-permission-presets/src/client/locales.ts`
  - `packages/client/ui-plugin-manager/src/client/presentation.ts`
  - `packages/client/ui-plugin-manager/src/client/locales.ts`
  - `packages/client/ui-permission-presets/tests/permission-select.client.spec.tsx`
  - `packages/client/ui-permission-presets/tests/settings-store.client.spec.ts`
  - `packages/client/ui-plugin-manager/tests/components.client.spec.tsx`
- 需求：R74、R87、R100
- 用例：client-ui-T11、client-ui-T12、client-ui-T13、client-ui-T14、client-ui-T15
- 方案：client-ui-D3
- 做完的标准：client-ui-T11–T15 对应的单测全部通过；`permissionDefaultOf` 在旧补丁残留 `defaultPreset: 'danger-full-access'` 时安全回退到 `catalog.defaultPreset`（`workspace-write`）不抛错；`PermissionSelect` 与 `PermissionRow` 在策略锁定时禁用切换并展示 `AdminLockedBadge`（"由管理员配置"）；`ui-plugin-manager` 展示 `'policy-locked'` 禁用态并对未知 `readOnlyReason` 走通用只读兜底文案且不报错，`pnpm run verify-client-ui-i18n` 与现有测试全绿。
