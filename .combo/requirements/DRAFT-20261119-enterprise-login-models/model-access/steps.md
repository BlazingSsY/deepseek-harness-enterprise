# 实施步骤 —— model-access（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S44 `base` 组合去默认模型、`prompt`/`fork`/`headless` 空选择适配与首次登录留空

- 状态：做完
- 类型：入口
- 依赖：S35、S42
- 预计会改的文件：
  - `packages/bundle/base/cordis.patch.yml`
  - `packages/bundle/headless/src/index.ts`
  - `packages/core/agent-default-model/package.json`
  - `packages/core/agent-default-model/tsconfig.json`
  - `packages/core/agent-default-model/src/index.ts`
  - `packages/api/session-controller/package.json`
  - `packages/api/session-controller/tsconfig.json`
  - `packages/api/session-controller/src/index.ts`
  - `packages/api/session-controller/src/types.ts`
  - `packages/api/session-controller/src/catalog.ts`
  - `packages/api/session-controller/src/commands.ts`
  - `packages/api/session-controller/src/agent.ts`
  - `packages/client/ui-model-selection/src/client/directory.ts`
  - `packages/experimental/client-ui-prompt-enhance/src/index.ts`
  - `packages/experimental/liveshare/src/client/viewer-model.tsx`
  - `packages/test-support/client-runtime/src/assembly/remote-default-responses.ts`
  - `packages/api/session-controller/tests/session-models.host.spec.ts`
  - `packages/bundle/base/tests/base.spec.ts`
  - `packages/bundle/headless/tests/headless.spec.ts`
  - `apps/web/tests/default-model.e2e.ts`
- 需求：R34、R40、R49、R50、R51
- 用例：model-access-T1、model-access-T2、model-access-T3、model-access-T4、model-access-T5、model-access-T6
- 方案：model-access-D1、model-access-D2、shared-D7
- 做完的标准：model-access-T1～T5 单测及受删除 `base` 默认模型波及的 `headless` / `apps/web/tests/*.e2e.ts` 回归全部通过；`SessionCommands#prompt` 在 `admit` 入口显式调用 `requireModel` 拦截未选模型，`SessionCommands#fork`、`headless/src/index.ts`、`client-ui-prompt-enhance/src/index.ts`、`ui-model-selection/src/client/directory.ts` 与 `liveshare/src/client/viewer-model.tsx` 同步完成 `undefined`/`null` 安全处理，`remote-default-responses.ts` 的 `modelCatalog.default` 改为 `null`，全仓 Host/Client `pnpm run typecheck` 通过。

## S45 `session.selectModel` 与 `agentDefaultModel` 按用户记住所选模型

- 状态：做完
- 类型：入口
- 依赖：S27、S44
- 预计会改的文件：
  - `packages/core/agent-default-model/package.json`
  - `packages/core/agent-default-model/tsconfig.json`
  - `packages/core/agent-default-model/src/user-store.ts`
  - `packages/core/agent-default-model/src/index.ts`
  - `packages/api/session-controller/src/commands.ts`
  - `packages/api/session-controller/src/index.ts`
  - `packages/core/agent-default-model/tests/agent-default-model.spec.ts`
  - `packages/api/session-controller/tests/session-models.host.spec.ts`
  - `packages/api/session-controller/tests/agent.host.spec.ts`
- 需求：R28、R51
- 用例：model-access-T7、model-access-T9、model-access-T10、model-access-T11
- 方案：model-access-D1
- 做完的标准：model-access-T7、T9、T10、T11 单测全部通过；按 `userId` 原子写入 `$DSH_HOME/user-state/model-selections.json`，退出登录保留用户条目，并发改选串行提交以最后一次生效，写盘失败不阻断当前会话。

## S46 所选模型下线后清空选择（含活跃会话持久投影隔离）并提示重选

- 状态：做完
- 类型：入口
- 依赖：S37、S42、S45
- 预计会改的文件：
  - `packages/api/session-controller/src/index.ts`
  - `packages/api/session-controller/src/catalog.ts`
  - `packages/api/session-controller/src/commands.ts`
  - `packages/client/ui-model-selection/src/client/directory.ts`
  - `packages/client/ui-model-selection/src/client/locales.ts`
  - `packages/client/ui-model-selection/tests/catalog.client.spec.ts`
  - `packages/client/ui-model-selection/tests/model-select.client.spec.tsx`
  - `packages/api/session-controller/tests/session-models.host.spec.ts`
- 需求：R50、R51、R52
- 用例：model-access-T8、model-access-T12、model-access-T13、model-access-T14、model-access-T15、model-access-T16
- 方案：model-access-D2、model-access-D3
- 做完的标准：model-access-T8、T12～T16 单测全部通过；`projected.next === null` 判空正确，Host 与客户端同时对活跃会话已下线模型锁定清空态（模型重上线后在用户显式重选前绝不自动恢复，`T13`），`locales.ts` 覆盖全部 8 语种并通过 `verify-client-ui-i18n`。

## S47 切换用户后模型目录隔离与恢复各自选择

- 状态：做完
- 类型：入口
- 依赖：S30、S37、S45
- 预计会改的文件：
  - `packages/api/session-controller/src/catalog.ts`
  - `packages/api/session-controller/src/index.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`
  - `packages/core/agent-default-model/src/index.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
  - `packages/api/session-controller/tests/session-models.host.spec.ts`
- 需求：R15、R28、R48、R51
- 用例：model-access-T17、model-access-T18、model-access-T19、model-access-T20、model-access-T21
- 方案：model-access-D1、model-access-D2
- 做完的标准：model-access-T17～T21 单测通过；切换账号后 `session.modelCatalog` 只展示新用户可见模型且不沿用上一用户缓存，上一用户晚到响应被丢弃，同一用户重登恢复各自选择。

## S48 设置页跳转导航接口、模型选择器刷新按钮与分级空状态

- 状态：做完
- 类型：入口
- 依赖：S42、S46
- 预计会改的文件：
  - `packages/client/ui-settings/src/client/contract/slots.ts`
  - `packages/client/ui-settings-general/src/client/index.ts`
  - `packages/client/ui-model-selection/package.json`
  - `packages/client/ui-model-selection/tsconfig.json`
  - `packages/client/ui-model-selection/src/client/index.ts`
  - `packages/client/ui-model-selection/src/client/provider-order.ts`
  - `packages/client/ui-model-selection/src/client/catalog.ts`
  - `packages/client/ui-model-selection/src/client/ModelSelect.tsx`
  - `packages/client/ui-model-selection/src/client/locales.ts`
  - `packages/client/ui-model-selection/tests/model-select.client.spec.tsx`
  - `packages/client/ui-model-selection/tests/catalog.client.spec.ts`
  - `packages/client/ui-model-selection/tests/browser-plugin.client.spec.ts`
- 需求：R34、R40、R43、R49
- 用例：model-access-T22、model-access-T23、model-access-T24、model-access-T25、model-access-T26、model-access-T27
- 方案：model-access-D4、shared-D11
- 做完的标准：model-access-T22～T27 单测通过；`settingsNavigation.openSection('intranet')` 跨插件跳转、`ModelSelect` 与 `/model` 弹窗空状态（`never-fetched` / `invalid-client-config` / `ok`）、内联下线提示及 8 语种字典全部到位，且通过 `client bundle purity` 与 `verify-client-ui-i18n`。

## S49 "设置 → 模型"页同步 `enterpriseMode` 注入、只读视图与 Host 写保护

- 状态：做完
- 类型：入口
- 依赖：S16、S43、S48
- 预计会改的文件：
  - `packages/client/ui-settings-models/package.json`
  - `packages/client/ui-settings-models/tsconfig.json`
  - `packages/client/ui-settings-models/src/index.ts`
  - `packages/client/ui-settings-models/src/onboarding-config.ts`
  - `packages/client/ui-settings-models/src/client/index.ts`
  - `packages/client/ui-settings-models/src/client/ModelsSection.tsx`
  - `packages/client/ui-settings-models/src/client/locales.ts`
  - `packages/api/settings-controller/package.json`
  - `packages/api/settings-controller/tsconfig.json`
  - `packages/api/settings-controller/src/index.ts`
  - `packages/api/settings-controller/src/credentials.ts`
  - `packages/api/settings-controller/tests/settings-controller.host.spec.ts`
  - `packages/api/settings-controller/tests/credentials-controller.host.spec.ts`
  - `packages/client/ui-settings-models/tests/components.client.spec.tsx`
  - `packages/client/ui-settings-models/tests/apply.client.spec.ts`
  - `packages/client/ui-settings-models/tests/store.client.spec.ts`
- 需求：R34、R49、R54、R61
- 用例：model-access-T28、model-access-T29、model-access-T30、model-access-T31
- 方案：model-access-D5、shared-D11
- 做完的标准：model-access-T28～T31 单测通过；Host 注入 `enterpriseMode: true` 使浏览器 `apply(ctx)` 同步跳过 `WelcomeNotice`（《预览版说明》弹窗）与 `DeepSeekOnboardingDialog` 两项引导注册，模型页只读展示并支持跳内网诊断页，Host 侧拒绝写模型配置与凭据，8 语种字典完整且非企业模式回归全绿。
