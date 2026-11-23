# 实施步骤 —— model-access（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S44 `base` 组合去默认模型与 `session.initializeDefaultModel` 首次登录留空

- 状态：没开始
- 类型：入口
- 依赖：S35、S42
- 预计会改的文件：
  - `packages/bundle/base/cordis.patch.yml`
  - `packages/core/agent-default-model/src/index.ts`
  - `packages/api/session-controller/src/index.ts`
  - `packages/api/session-controller/src/types.ts`
  - `packages/api/session-controller/src/catalog.ts`
  - `packages/api/session-controller/src/commands.ts`
  - `packages/api/session-controller/src/agent.ts`
  - `packages/api/session-controller/tests/session-models.host.spec.ts`
  - `packages/bundle/base/tests/base.spec.ts`
- 需求：R34、R40、R49、R50、R51
- 用例：model-access-T1、model-access-T2、model-access-T3、model-access-T4、model-access-T5、model-access-T6
- 方案：model-access-D1、model-access-D2
- 做完的标准：model-access-T1、model-access-T2、model-access-T3、model-access-T4、model-access-T5 单测通过；`packages/api/session-controller/tests/session-models.host.spec.ts` 与 `packages/bundle/base/tests/base.spec.ts` 回归通过；`base` 组合无写死默认模型，`session.initializeDefaultModel` 为兼容幂等空操作，`ModelCatalog` 支持 `default: ModelSelection | null`、消费 S42 的 `intranetModels.catalogStatus()` 并声明可选 `clearedSelection`，首次登录 `currentSelection()` 为空且未选模型发消息被 `requireModel` 拦截，model-access-T6 在 Kylin 测试环境验收通过。

## S45 `session.selectModel` 与 `agentDefaultModel` 按用户记住所选模型

- 状态：没开始
- 类型：入口
- 依赖：S27、S44
- 预计会改的文件：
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
- 做完的标准：model-access-T7、model-access-T9、model-access-T10、model-access-T11 单测通过；`packages/core/agent-default-model/tests/agent-default-model.spec.ts` 与 `packages/api/session-controller/tests/session-models.host.spec.ts` 全部通过；按 `userId` 原子写入 `$DSH_HOME/user-state/model-selections.json`，退出登录保留用户条目，重复相同选择不写盘，并发改选串行提交以最后一次生效，写盘失败不阻断当前会话。

## S46 所选模型下线后清空选择并提示重选

- 状态：没开始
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
- 需求：R49、R50、R51、R52
- 用例：model-access-T8、model-access-T12、model-access-T13、model-access-T14、model-access-T15、model-access-T16
- 方案：model-access-D2、model-access-D3
- 做完的标准：model-access-T8、model-access-T12、model-access-T13、model-access-T14、model-access-T15、model-access-T16 单测通过；Host 侧 `SessionController` 监听 `llm/models-updated`（受 `intranetModels.catalogStatus() === 'ok'` 门控）作为唯一清理方幂等清空已下线选择并在 `ModelCatalog.clearedSelection` 透出被清空模型，客户端 `ModelDirectory` 从运行期变化与 `clearedSelection` 两条路径统一清空当前选择并去重展示“{model} 已不可用，请重新选择模型”，模型重新上线前不自动恢复，列表为空时发送消息返回 `session/model-unavailable`。

## S47 切换用户后模型目录隔离与恢复各自选择

- 状态：没开始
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
- 做完的标准：model-access-T17、model-access-T18、model-access-T19、model-access-T20、model-access-T21 单测通过；切换账号后 `session.modelCatalog` 只展示新用户可见模型且不沿用上一用户缓存，上一用户晚到拉取响应被丢弃，同一用户退出重登后目录无重复项且自动恢复上次保存的选择。

## S48 模型选择器刷新按钮与"无法连接模型服务"空状态

- 状态：没开始
- 类型：入口
- 依赖：S42、S46
- 预计会改的文件：
  - `packages/client/ui-model-selection/src/client/provider-order.ts`
  - `packages/client/ui-model-selection/src/client/catalog.ts`
  - `packages/client/ui-model-selection/src/client/ModelSelect.tsx`
  - `packages/client/ui-model-selection/src/client/locales.ts`
  - `packages/client/ui-model-selection/tests/model-select.client.spec.tsx`
  - `packages/client/ui-model-selection/tests/catalog.client.spec.ts`
  - `packages/client/ui-model-selection/tests/browser-plugin.client.spec.ts`
- 需求：R34、R40、R43、R49
- 用例：model-access-T22、model-access-T23、model-access-T24、model-access-T25、model-access-T26、model-access-T27
- 方案：model-access-D4
- 做完的标准：model-access-T22、model-access-T23、model-access-T24、model-access-T25、model-access-T26、model-access-T27 单测通过；`intranet-gateway` 排在 provider 列表首位，手动刷新按钮进行中禁用并与 `llm/models-updated` 合并单次目录更新，`never-fetched` 空状态显示“无法连接模型服务”、重试按钮与诊断入口且不含网关地址、内置 key 或写死模型。

## S49 "设置 → 模型"页只读与 Host 写保护

- 状态：没开始
- 类型：入口
- 依赖：S16、S35、S43
- 预计会改的文件：
  - `packages/client/ui-settings-models/src/client/index.ts`
  - `packages/client/ui-settings-models/src/client/ModelsSection.tsx`
  - `packages/client/ui-settings-models/src/client/locales.ts`
  - `packages/api/settings-controller/src/index.ts`
  - `packages/api/settings-controller/src/credentials.ts`
  - `packages/api/settings-controller/tests/settings-controller.host.spec.ts`
  - `packages/api/settings-controller/tests/credentials-controller.host.spec.ts`
  - `packages/client/ui-settings-models/tests/components.client.spec.tsx`
  - `packages/client/ui-settings-models/tests/apply.client.spec.ts`
  - `packages/client/ui-settings-models/tests/store.client.spec.ts`
- 需求：R34、R49、R54
- 用例：model-access-T28、model-access-T29、model-access-T30、model-access-T31
- 方案：model-access-D5
- 做完的标准：model-access-T28、model-access-T29、model-access-T30、model-access-T31 单测通过；企业模式下模型页只读展示 `session.modelCatalog()`、不挂载 `DeepSeekOnboardingDialog` 及编辑/新增控件、不调用 `remote.llm.discoverModels`，Host 侧 `SettingsController#write` 与 `CredentialsController#set`/`#unset` 按 `ctx.get('enterpriseConfig')` 门控拒绝经 `remote.settings.update`/`replace`/`mutate` 与 `remote.credentials.set`/`unset` 写入模型 provider 配置和凭据，非企业模式回归全绿。
