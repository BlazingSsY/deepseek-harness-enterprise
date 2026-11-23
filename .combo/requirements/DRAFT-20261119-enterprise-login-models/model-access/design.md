# 技术方案 —— model-access（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~model-access-D2~~ …`），下面写原因。

## 不变约束

1. R13：上游模型 key 只保存在内网服务器上，任何返回给客户端的响应、安装包和客户端本地文件里都不出现（PRD §5.3）（由 `enterprise-server` 与 `intranet-gateway` 模块落实；本模块界面与目录均不接触、不展示任何上游 key）
2. R11：网关只受理同时带有合法用户令牌和内置 key 的请求，只带内置 key 的请求一律拒绝（PRD §5.3、§11）（由 `enterprise-server` 与 `intranet-gateway` 模块落实）
3. R23：客户端不把密码写入磁盘或日志，本机只保存刷新令牌（PRD §5.2、§11）（由 `account` 模块落实；本模块仅读取 `enterpriseIdentity.profile?.userId` 作为选择存储键，不接触密码或刷新令牌）
4. R15：用户只能看到和使用可见范围内的模型，越权请求被后台拒绝（PRD §5.2、§5.5；Q3）（落实：`model-access-D2`、`model-access-D3`，切换用户时目录只显示新用户可见模型，发消息前校验所选模型在当前用户目录内；验证：`model-access-T17`、`model-access-T18`、`model-access-T21`）
5. R33：仓库中提交的文件不含真实的认证地址、网关地址和内置 key（PRD §5.3）（落实：`shared-D4`，由 `app-boot` 与 `desktop-app` 落实；本模块设置页与组合配置均不含地址和 key）
6. R34：用户界面不显示、不要求填写网关地址和 key（PRD §5.3）（落实：`model-access-D4`、`model-access-D5`，模型设置页与选择器不出现网关地址和 key，且 Host 侧拒绝绕过界面写入；验证：`model-access-T6`、`model-access-T24`、`model-access-T28`、`model-access-T30`）
7. R61：全新安装后使用登录、对话、工具调用的全过程不访问任何公网地址（PRD §5.1）（落实：`model-access-D1`、`shared-D7`，基础组合移除写死的 `deepseek-official`/`deepseek-flash`，选择器与模型页不出现官方账号引导；其余公网插件移除由 `app-boot` 落实；验证：`model-access-T2`、`model-access-T27`）
8. R74：发布的桌面、Web、headless 组合中没有 `danger-full-access` 权限预设，任何途径都选不到它（PRD §6.1；Q36）（属于第二批，由 `tool-execution` 模块落实）
9. R83：被系统策略锁定的字段，用户的 profile、home 补丁和 `--patch` 都改不了（PRD §6.2）（属于第二批，由 `app-boot` 模块落实）
10. R100：一期改动不改变 agent 循环与会话事件格式，升级前保存的会话在新版本中照常打开（PRD §1.3）（落实：`shared-D8`，会话内模型选择继续沿用既有事件与投影字段，不改 `SESSION_FORMAT_VERSION`；由 `sessions` 模块验证）

## 边界

- 这个模块管：首次登录不预设模型（Q49）、按用户保存和恢复上次选择的模型（Q44：退出不清除每用户保存的选择）、所选模型下线后清空选择并提示重选、切换用户后的目录衔接、模型选择器（手动刷新按钮、“无法连接模型服务”空状态、诊断入口、`intranet-gateway` 排序）、模型设置页只读化与 Host 侧手动配置写保护。
- 这个模块不管：网关模型列表的拉取、定时、退避、离线缓存、双凭据与 `intranetModels.refresh` 的实现（归 `intranet-gateway`）；登录/退出与令牌生命周期（归 `account`）；网关服务端模型权限与转发（归 `enterprise-server`）；内嵌配置文件读写（归 `app-boot`、`desktop-app`）。
- 允许依赖：`enterpriseIdentity`（只读 `profile?.userId` 与订阅登录退出，见 `shared-D5`）；`enterpriseConfig`（仅判断是否处于企业模式，见 `shared-D4`）；`intranetModels`（调用 `refresh()` 与读 `catalogStatus()`，见 `intranet-gateway-D3`）；既有 `llm` 注册表与 `llm/models-updated` 事件。不直接发网关 HTTP 请求，不直接读写 `intranet-gateway` 缓存文件。
- 这些改动要触发下游复查：`agentDefaultModel.currentSelection()` 返回值改为 `ModelSelection | undefined`（影响 `session-controller`、`agent.ts`、`apps/web/stress-tests/reasoning-chunks.stress.ts`）；`ModelCatalog` 中 `default` 改为 `ModelSelection | null` 且新增可选 `catalogStatus` 与 `clearedSelection`（影响 `ui-model-selection`、`ui-settings-models` 及相关单测）；`session.initializeDefaultModel` 改为幂等空操作（保留签名与 `liveshare` 路由分级兼容，前端 `ui-settings-account` 按 `account-D5` 移除调用）。

## model-access-D1 agent-default-model 与 base 组合：去掉预设默认模型并按用户保存选择

- 需求：R50、R51、R28（对齐 `shared-D5`、`shared-D7`；Q44、Q49）

### 调用链

```
组合加载：
  packages/bundle/base/cordis.patch.yml:90-94        <- 这里改（删除 provider/model 预设）
    -> AgentDefaultModelConfig                       packages/core/agent-default-model/src/index.ts:48-95 <- 这里改

选模型写入：
  session.selectModel                                packages/api/session-controller/src/index.ts:313-316
    -> SessionCommands#selectModel                   packages/api/session-controller/src/commands.ts:149-178
      -> ctx.agentDefaultModel.saveSelection(next)   packages/core/agent-default-model/src/index.ts:82-95 <- 这里改
        -> UserSelectionStore#write(userId, next)    packages/core/agent-default-model/src/user-store.ts  <- 新增（写磁盘）
```

### 改什么

1. `packages/bundle/base/cordis.patch.yml:90-94`：删除 `agent-default-model` 的 `config.provider: deepseek-official` 与 `config.model: deepseek-flash`，不再在组合中写死任何默认模型（满足 `model-access-T2`）。
2. `packages/core/agent-default-model/src/index.ts:24-95`：
   - `Config` 的 `provider`、`model` 改为可选（`z.string().volatile()`，不再 `.required()`）。
   - `currentSelection(): ModelSelection | undefined`：
     - 当存在 `enterpriseIdentity` 服务时：若当前未登录（`profile === undefined`）返回 `undefined`；若已登录，从按用户存储读取 `profile.userId` 对应的选择，未选过返回 `undefined`（不回退到任何写死默认模型，不写进共用 `cordis.patch.yml`）。
     - 当不存在 `enterpriseIdentity` 服务（非企业 profile）时：沿用读取 `config.provider`/`config.model`，任一缺失返回 `undefined`。
   - `saveSelection(next: ModelSelection): Promise<void>`：
     - 企业模式下按当前 `profile.userId` 写入新增的 `packages/core/agent-default-model/src/user-store.ts`（文件路径 `dshHomePath('user-state', 'model-selections.json')`，复用 `packages/util/home-paths/src/index.ts:160`）。
     - 同一用户的连续相同选择跳过写盘（满足 `model-access-T10`）；并发调用沿用串行队列 `this.saves` 顺序提交，保证最后一次生效且不会出现 `provider` 与 `model` 混写（满足 `model-access-T11`）；写入采用临时文件 + `rename` 原子替换。
     - 写盘失败抛出错误给调用方（`commands.ts:163-167` 已有捕获并记 warn 日志，不阻断当前会话使用新模型，满足 `model-access-T9`）。
   - 新增 `clearSelection(): Promise<void>`：清除当前已登录用户保存的选择（若本就为空则直接返回不写盘）；专供所选模型下线时调用（见 `model-access-D3`）。
   - **退出登录行为（Q44）**：订阅 `enterprise-identity/signed-out` 时只清内存态当前引用，**绝不**删除 `model-selections.json` 中该用户的持久化条目，保证同一用户再次登录时恢复上次选择（满足 `model-access-T7`、`T20`）。
3. `packages/api/session-controller/src/agent.ts:464-472`：`agentOptions()` 适配 `currentSelection()` 可能为 `undefined`，无选中时 `provider`/`model` 返回 `undefined`，由发送前校验 `requireModel` 拦截，不进入模型推理。

### 契约

- 接口：`AgentDefaultModelConfig#currentSelection()` 返回 `ModelSelection | undefined`；新增 `clearSelection(): Promise<void>`。`saveSelection(next)` 签名不变，非企业 profile 下行为与现有完全一致。

### 数据与迁移

本模块自有本机持久化文件 `$DSH_HOME/user-state/model-selections.json`（`{ "schema": 1, "byUser": { "<userId>": { "provider": "...", "model": "...", "reasoningEffort"?: "..." } } }`，`agent-default-model` 为唯一读写方）。首次使用自动创建，文件损坏时记 warn 日志并视为空映射；不修改任何旧版 `cordis.patch.yml` 中的用户数据。

## model-access-D2 session-controller：首次登录留空、兼容空操作 `initializeDefaultModel` 与目录状态暴露

- 需求：R40、R49、R50、R51、R28（对齐 `shared-D5`、`account-D5`、`intranet-gateway-D3`）

### 调用链

```
兼容性入口（ui-settings-account 按 account-D5 已不再在登录时调用，仅保留兼容 Remote 签名）：
  remote.session.initializeDefaultModel    packages/api/session-controller/src/index.ts:322-334       <- 这里改（改为幂等空操作）

目录构建与状态暴露：
  remote.session.modelCatalog              packages/api/session-controller/src/index.ts:340-343       <- 这里改（附带 clearedSelection）
    -> buildModelCatalog(this.ctx, ...)    packages/api/session-controller/src/catalog.ts:20-73       <- 这里改
      -> ctx.get('intranetModels')?.catalogStatus()

发消息前校验：
  session.prompt                           packages/api/session-controller/src/commands.ts:353-358    <- 这里改
    -> requireModel(selection)
```

### 改什么

1. **`packages/api/session-controller/src/index.ts:322-334` 的 `initializeDefaultModel()`**：
   - 与 `account-D5` 对齐：`ui-settings-account` 不再在登录成功时调用 `remote.session.initializeDefaultModel()`，彻底消除前端调用与后台异步 `sync('sign-in')` 的竞态以及与 `model-access-D3` 的重复清理。
   - Host 端保留 `@Remote initializeDefaultModel()` 签名（满足 `packages/experimental/liveshare/src/endpoint-classification.ts:102` 路由分级与既有调用兼容），删除写死的 `provider = 'deepseek-account'` 与 `hasProviderApiKey` 分支，改为**纯幂等空操作**（直接返回成功，不写入任何默认模型、不清理选择、不抛 `session/provider-models-unavailable`；满足 `model-access-T1`、`T2`、`T3`、`T4`、`T5`）。
   - 失效选择的核对与清理全部收口至 `model-access-D3` 的 Host `llm/models-updated` 唯一监听方。
2. **`packages/api/session-controller/src/types.ts:133-139` 与 `packages/api/session-controller/src/catalog.ts:20-73`**：
   - `ModelCatalog.default` 类型改为 `ModelSelection | null`（未选中时返回 `null`）。
   - `ModelCatalog` 新增两个可选只读字段：
     - `catalogStatus?: 'ok' | 'cached' | 'never-fetched' | 'signed-out'`：`buildModelCatalog` 从 `ctx.get('intranetModels')?.catalogStatus()` 读取填入，使客户端能区分“从未拉取成功（R49）”与“正常但无可用模型”。
     - `clearedSelection?: ModelSelection`：当 Host 的 `llm/models-updated` 监听方刚清空了已不可用的保存选择时由 `SessionController` 附带透出（见 `model-access-D3`），确保即使清理发生在前端挂载 `ModelDirectory` 之前（如重新登录后首次打开新会话，`model-access-T8`），前端仍能拿到被清空的模型名并渲染下线提示。
   - `buildModelCatalog` 只汇总当前已登录用户在 `ctx.llm.listModels()` 中可见的模型；未登录或退出后 `IntranetAdapter#listModels()` 返回 `[]`（无 `catalog.failures`），目录不含上一用户的任何模型（满足 `model-access-T17`、`T18`、`T19`、`T20`）。
3. **`packages/api/session-controller/src/commands.ts:353-358`**：`requireModel` 接收 `Pick<AgentModelSelection, 'provider' | 'model'> | undefined`；为 `undefined` 或 `!await modelAvailable(...)` 时统一抛 `RemoteError('session/model-unavailable', ...)`，阻止未选模型发消息，不向网关发任何请求（满足 `model-access-T1`、`T14`）。

### 契约

- 接口：`session.initializeDefaultModel()` 签名不变，改为幂等空操作且不再抛 `session/provider-models-unavailable`；`session.modelCatalog()` 返回的 `ModelCatalog` 中 `default` 允许为 `null`，新增可选 `catalogStatus` 与 `clearedSelection`。

### 数据与迁移

无自有数据变更；持久化选择复用 `model-access-D1`。

## model-access-D3 session-controller 与 ui-model-selection：所选模型下线后清空选择并提示重选

- 需求：R50、R51、R52（对齐 Q49、`shared-D1`）

### 调用链

```
网关列表更新（启动 / 登录首次拉取 / 定时 / 手动 / 403 重拉）
  -> ctx.emit('llm/models-updated', providerId)   packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts
    -> Host 监听：session-controller 核对已存选择   packages/api/session-controller/src/index.ts        <- 这里改（唯一清理方）
      -> ctx.agentDefaultModel.clearSelection()   packages/core/agent-default-model/src/index.ts
      -> 记录内存 clearedSelection（随 modelCatalog 透出）
    -> Remote 转发 llm/models-updated             packages/api/remotes/src/remote-events.ts:47
      -> ModelDirectoryResolver 触发 refresh()    packages/client/ui-model-selection/src/client/service.ts:55
        -> ModelCatalogDirectory#refresh()        packages/client/ui-model-selection/src/client/catalog.ts:96-99
          -> ModelDirectory#syncInputs()          packages/client/ui-model-selection/src/client/directory.ts:158-196 <- 这里改
```

### 改什么

1. **Host 侧唯一清理方（覆盖登录后首次拉取与运行期下线，避免竞态与双属主）**：
   - 在 `SessionController` 初始化时监听 `llm/models-updated`（**仅在** `ctx.get('intranetModels')?.catalogStatus() === 'ok'` 时执行，离线缓存 `'cached'`、`'never-fetched'` 或未登录 `'signed-out'` 绝不误清；配合 `intranet-gateway-D3` 在 `catalogStatus` 首次转为 `'ok'` 时即使 0 模型也发出 `llm/models-updated`，覆盖登录后记住模型已下线的 `model-access-T8` 以及运行期下线的 `model-access-T12`–`T16`）：
     - 检查 `const saved = ctx.agentDefaultModel.currentSelection()`；若 `saved !== undefined` 且 `!await modelAvailable(ctx, saved)`，调用 `await ctx.agentDefaultModel.clearSelection()`（`clearSelection` 自身幂等，并发或重复事件只清一次，满足 `model-access-T15`、`T16`），记录一条 `model.selection.cleared_offline` 日志，并将内存态 `this.clearedSelection = { provider: saved.provider, model: saved.model }` 存入 `SessionController` 供 `modelCatalog()` 透出。
     - `this.clearedSelection` 的清除时机：用户经 `session.selectModel` 成功选择新模型时置为 `undefined`；收到 `enterprise-identity/signed-out` 时置为 `undefined`；若后续 `llm/models-updated` 时该已清空模型重新上线但用户尚未重选，因为保存的选择已被清空，选择保持为空不自动恢复（满足 `model-access-T13`），且不再新增下线提示。
2. **Client 侧状态与去重提示**：
   - `packages/client/ui-model-selection/src/client/directory.ts:19-36,158-196`：
     - `ModelDirectoryState` 新增 `unavailableNotice: string | null`（记录刚被下线的模型名，用户重新选定模型或关闭提示后清零）。
     - `syncInputs()` 中当 `catalog.value` 就绪后，从两条路径统一识别失效清空：
       - **运行期下线**：上一次有效的 `current`（例如模型 B）不再出现在 `catalog.value.groups` 中且 `catalog.value.default === null`（或不再 routable）；
       - **挂载前 Host 已清空（`model-access-T8`）**：`catalog.value.default === null` 且 `projected.next === undefined` 且 `catalog.value.clearedSelection !== undefined`。
     - 命中上述任一路径时，将 `current` 置为 `null`、`routable` 置为 `false`，并仅在 `lastNotifiedOfflineKey !== \`${cleared.provider}/${cleared.model}\`` 时设置 `unavailableNotice`（中文文案：“{model} 已不可用，请重新选择模型”），防止同一次下线触发定时+手动两次刷新或首次挂载+刷新时重复弹窗（满足 `model-access-T8`、`T12`、`T15`、`T16`）。
     - 若下线后列表整体为空，同时展示下线提示与连接/空状态提示，不自动改选（满足 `model-access-T14`）。
     - 发送消息收到 `session/model-unavailable` 时走同一清空与提示路径。

### 契约

- 事件：复用既有 `llm/models-updated` 事件链，不新增会话事件（遵守 R100）。

### 数据与迁移

无额外持久化；清理操作通过 `model-access-D1` 的 `clearSelection()` 完成。

## model-access-D4 ui-model-selection：模型选择器刷新按钮、无法连接空状态与 provider 排序

- 需求：R40、R43、R49（对齐 R34、`intranet-gateway-D3`）

### 调用链

```
用户打开选择器 / 点击刷新 / 点击重试
  -> ModelSelect 组件                      packages/client/ui-model-selection/src/client/ModelSelect.tsx:580-615 <- 这里改
    -> orderModelProviders(groups)         packages/client/ui-model-selection/src/client/provider-order.ts:8-12  <- 这里改
    -> remote.intranetModels.refresh()     packages/llm/dsh-llm-intranet-sync/src/index.ts (intranet-gateway-D3)
    -> catalog.refresh()（合并单次更新）    packages/client/ui-model-selection/src/client/catalog.ts:47-99       <- 这里改
```

### 改什么

1. `packages/client/ui-model-selection/src/client/provider-order.ts:8-12`：`orderModelProviders` 将 `intranet-gateway` 排在第 0 位（优先于 `deepseek-account`、`deepseek-official` 及其他 provider，满足 `model-access-T27`）。
2. `packages/client/ui-model-selection/src/client/ModelSelect.tsx:580-615` 与 `packages/client/ui-model-selection/src/client/locales.ts:12-36`：
   - **手动刷新按钮（R43）**：在选择器顶部区域新增刷新按钮，点击调用 `remote.intranetModels.refresh()`；维护 `refreshing` 状态，进行中禁用按钮防止重复点击（满足 `model-access-T22`、`T25`）。
   - **合并更新防闪烁**：当 `refresh()` 返回与远端转发的 `llm/models-updated` 同时到达时，`ModelCatalogDirectory#refresh()`（`catalog.ts:96-99`）通过微任务合并或复用同代际 `inflight` 请求，确保只拉取一次 `session.modelCatalog()`、选择器只重绘一次（满足 `model-access-T26`）。
   - **无法连接空状态（R49、R34）**：当 `state.status === 'ready'` 且 `choices.length === 0` 且 `catalogStatus === 'never-fetched'` 时，空状态不显示泛化的 `empty.models`，改为显示本地化文案“无法连接模型服务”、重试按钮（触发 `remote.intranetModels.refresh()`）和“打开内网诊断”按钮（导航到设置页 `id: 'intranet'`）；所有文本与 DOM 属性均不含网关地址、内置 key 或写死的 `deepseek-r1`/`deepseek-v3`（满足 `model-access-T23`、`T24`）。
   - **未选中与下线提示**：当 `state.current === null` 时触发器显示 `trigger.fallback`（“请选择模型”）；存在 `state.unavailableNotice` 时在选择器上方及对话输入提示区展示“{model} 已不可用，请重新选择模型”。
   - 同步补齐 `locales.ts` 中 `zh` 与 `en`（及其他语言键集校验）的新增文案键。

### 契约

- 接口：前端通过 `remote.intranetModels?.refresh()` 调用刷新（可选判断以兼容非企业组合）；点击诊断入口调用现有设置导航切至 `settings.section` id `intranet`。

### 数据与迁移

无数据改动。

## model-access-D5 ui-settings-models 与 Host 写保护：设置模型页只读与手动配置移除

- 需求：R34、R54（对齐 `shared-D4`）

### 调用链

```
用户打开 设置 → 模型
  -> ui-settings-models 插件注册           packages/client/ui-settings-models/src/client/index.ts:136-160       <- 这里改
    -> ModelsSection 渲染                  packages/client/ui-settings-models/src/client/ModelsSection.tsx:570-690 <- 这里改
    -> ProviderEditor（企业模式不挂载）     packages/client/ui-settings-models/src/client/ProviderEditor.tsx:418-540

绕过界面直接写配置防护（第一批，按 ctx.get('enterpriseConfig') 门控）：
  remote.settings.update/replace/mutate -> SettingsController#write   packages/api/settings-controller/src/index.ts:187-213       <- 这里改（拒绝写模型 provider 命名空间）
  remote.credentials.set/unset          -> CredentialsController#set/unset packages/api/settings-controller/src/credentials.ts:99-118 <- 这里改（企业模式拒绝远端凭据写入）
```

### 改什么

1. **前端模型设置页只读（R54、R34）**：
   - `packages/client/ui-settings-models/src/client/index.ts:136-160`：企业模式下不注册 `DeepSeekOnboardingDialog`（`:153-159`），避免引导官方登录或填写 API key；订阅 `llm/models-updated` 同步刷新只读视图。
   - `packages/client/ui-settings-models/src/client/ModelsSection.tsx:570-690`：企业模式下（由 `session.modelCatalog()` 驱动，不调 `remote.llm.discoverModels`，满足 `model-access-T31`）：
     - 直接以只读列表展示当前用户可见的模型（模型名、上下文窗口、能力标记），不渲染 `addCard`（添加目录/自定义 provider）、`ProviderEditor`、`ApiKeyInput`、`baseUrl` 输入框和 `ModelListEditor`（满足 `model-access-T28`）。
     - 当目录为空且 `catalogStatus === 'never-fetched'` 时，展示“无法连接模型服务”和进入“设置 → 内网诊断”的入口，不弹出任何 provider 表单或 key 输入框（满足 `model-access-T29`）。
     - 页面文本和 DOM 属性中绝不出现网关地址和内置 key。
2. **Host 侧写保护（R54、R34，第一批按 `ctx.get('enterpriseConfig') !== undefined` 门控）**：
   - `packages/api/settings-controller/src/index.ts:187-213`（`SettingsController#write`）：当 `this.ctx.get('enterpriseConfig') !== undefined` 时，拒绝任何针对模型 provider 命名空间的 `update`/`replace`/`mutate`（`namespace` 为 `'llm-intranet-sync'`、`'intranet-gateway'`、`'llm-pi-ai'`、`'llm-deepseek'`，或命中 `this.ctx.get('llm')?.listConfigurableProviders()` 返回的任意 `settingsNs`），直接抛出 `RemoteError('settings/rejected', 'Model provider configuration is managed by the enterprise deployment', { ns: namespace })` 并记录 `model.config.write_rejected`（`warn`，不含请求体明文），不修改设置文档。此门控仅保护企业模式模型配置，与第二批 `app-boot-D4`（`S22`）在同文件追加的通用 `systemPolicy` 锁定校验（`settings/policy-locked`）正交、互不冲突。
   - `packages/api/settings-controller/src/credentials.ts:99-118`（`CredentialsController#set` 与 `#unset`）：当 `this.ctx.get('enterpriseConfig') !== undefined` 时，拒绝所有远端凭据写入/删除调用（企业模式无前端手动维护 API key 入口，且 `dsh-identity-enterprise` 在 Host 内直调 `ctx.credentials`，不经此 Remote），抛出 `RemoteError('credential/rejected', 'Model provider credentials are managed by the enterprise deployment', { ref: request.ref })` 并记录 `model.config.write_rejected`（`warn`，不含凭据明文）；非企业模式行为完全不变（满足 `model-access-T30`）。
   - 同时 `dsh-llm-intranet-sync` 的 `Config` 已移除 `baseUrl`/`apiKey`（见 `intranet-gateway-D1`），形成双层防护。

### 契约

- 接口：企业模式下（存在 `enterpriseConfig` 服务），`remote.settings.update/replace/mutate` 对模型 provider 命名空间返回 `RemoteError('settings/rejected', ...)`，`remote.credentials.set/unset` 返回 `RemoteError('credential/rejected', ...)`；非企业模式无变化；模型页不调用 `remote.llm.discoverModels`。

### 数据与迁移

无数据改动。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 按用户保存模型选择的存储位置 | A 独立文件 `$DSH_HOME/user-state/model-selections.json`；B 继续写进 `cordis.patch.yml` 并加按用户字典 | A | `cordis.patch.yml` 是全机/profile 级配置，不适合存多用户状态且在第二批会受策略保护；独立用户态文件接口干净、互不干扰 | R51 |
| 所选模型下线后由哪一端负责清空持久化选择 | A Host 侧 `session-controller` 监听 `llm/models-updated` 统一清空，Client 侧只读状态并去重提示；B 每个客户端窗口各自调 Remote 清空 | A | 多窗口同时在线时，Host 侧作为唯一写入方天然避免竞态和重复写盘，客户端只需响应目录快照 | R52 |
| 首次登录无默认模型时如何表达“未选中” | A `currentSelection()` 返回 `ModelSelection \| undefined`、`ModelCatalog.default` 允许为 `null`；B 用哨兵空字符串 `{ provider: '', model: '' }` | A | 显式类型区分未选与已选，借助 TypeScript 编译器检查所有调用点，避免空字符串穿透到 `llm.resolveCallConfig` | R50、Q49 |
| 退出登录是否清空本机保存的用户模型选择 | A 不清空，按 `userId` 保留，下次同一用户登录直接恢复；B 退出时清空该用户选择 | A | 遵循 Q44 决策与 R51 验收标准（U1 退出、U2 登录再切回 U1，U1 仍默认上次选择） | R51、R28 |
| 模型设置页在企业模式下的只读实现方式 | A 由 `ModelsSection` 识别只读企业目录模式，直接渲染只读模型列表并隐藏全部编辑/新增组件，配合 Host 侧写拒绝；B 仅把现有 `ProviderEditor` 全部 `disabled` | A | `disabled` 表单仍会暴露 `baseUrl`、`apiKey` 等字段结构，违反 R34 与 R54；直接切只读视图代码路径更短、绝不泄露字段 | R34、R54 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| 默认模型串行保存队列 | `AgentDefaultModelConfig#saves`（`packages/core/agent-default-model/src/index.ts:49,91-93`） | 复用 | — |
| 发送前模型可用性拦截 | `SessionCommands#requireModel`（`packages/api/session-controller/src/commands.ts:353-358`）与 `modelAvailable`（`catalog.ts:81-91`） | 复用并扩展 | 扩展处理 `selection === undefined` |
| 客户端共享目录与代际防竞态 | `ModelCatalogDirectory`（`packages/client/ui-model-selection/src/client/catalog.ts:15-107`） | 复用并扩展 | 增加刷新合并防重复重绘 |
| 事件驱动目录自动刷新 | `ModelDirectoryResolver` 订阅 `llm/models-updated`（`packages/client/ui-model-selection/src/client/service.ts:55`） | 复用 | — |
| 用户数据根目录解析 | `dshHomePath()`（`packages/util/home-paths/src/index.ts:160`） | 复用 | — |
| 按用户模型选择磁盘存储 | 没有 | 新写 | 搜过 `agentDefaultModel`、`model-selections`、`user-state`，现有实现只写进 profile 的 `configEditor` |

## 可观测性

值班或排查用户“选不了模型 / 默认模型丢失”问题时最常问的 3 个问题：

1. 用户选的模型为什么没有被记住——是写盘失败、文件损坏还是模型下线被清除了？
2. 为什么新会话没有选中模型——是首次登录未选、所选模型下线被清空，还是网关从未拉取成功？
3. 客户端是否尝试过绕过界面修改受保护的内网模型配置？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `model.selection.save_failed`（`warn`，含 `userId` 脱敏摘要、`provider`、`model`、错误码） | 日志 | 问题 1 | `packages/api/session-controller/src/commands.ts:164`、`packages/core/agent-default-model/src/user-store.ts` | R51 |
| `model.selection.cleared_offline`（`info`，含 `provider`、`model`、`reason: 'offline'`） | 日志 | 问题 1、2 | `packages/api/session-controller/src/index.ts` | R52、R50 |
| `model.selection.store_corrupted`（`warn`，含文件路径脱敏标识与错误码） | 日志 | 问题 1 | `packages/core/agent-default-model/src/user-store.ts` | R51 |
| `model.config.write_rejected`（`warn`，含操作名与目标命名空间/凭据引用名，不含请求体明文） | 日志 | 问题 3 | `packages/api/settings-controller/src/index.ts`、`packages/api/settings-controller/src/credentials.ts` | R34、R54 |

本模块运行在客户端 Host 与浏览器进程中，无独立服务端指标和告警（网关侧指标与告警归 `enterprise-server`）。

## 没定、但不改结构的点

- 模型选择器顶部刷新按钮的图标样式与悬停提示文案细节（不改变触发的 Remote 与防重复点击状态机）。
- 只读模型设置页中每个模型卡片展示的具体排版顺序（上下文长度、图片、推理标签的排列方式）。
