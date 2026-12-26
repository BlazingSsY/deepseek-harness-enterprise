# 模型接入与选择（model-access）

<!-- combo:card
{
  "module": "model-access",
  "checked_commit": ":/sync application updates and offline plugin sources",
  "checked_at": "2026-11-19",
  "paths": [
    "packages/llm/deepseek-llm-api-extensions",
    "packages/llm/llm-deepseek-account",
    "packages/llm/llm-deepseek-api-key",
    "packages/llm/llm-deepseek",
    "packages/llm/llm-pi-ai",
    "packages/llm/llm-retry",
    "packages/llm/llm",
    "packages/llm/plugin-package-inventory-deepseek",
    "packages/llm/token-meter",
    "packages/core/agent-default-model",
    "packages/client/ui-model-selection",
    "packages/client/ui-settings-models",
    "packages/api/session-controller"
  ]
}
-->

面向客户端用户和各模型插件：注册模型服务（provider 路由），列出可用模型，在模型选择器和 `/model` 命令里选模型，保存默认模型；设置页的 Models 区编辑 provider 配置、API key 引用和模型列表。

## 做什么

`ctx.llm`（`LlmRuntime`）是按 provider 路由划分的注册表，每条路由只由一个 `LlmAdapter` 负责；它负责列出 provider 与模型、设置页的模型探测和调用前解析模型信息（`packages/llm/llm/src/index.ts:354-718`）。Host 端 `session-controller` 把各 provider 的 `listModels()` 汇总成按 provider 分组的 `ModelCatalog` 发给客户端（`packages/api/session-controller/src/catalog.ts:20`），模型选择器和 `/model` 共用它。默认模型存在 `agent-default-model` 插件的 Config 里，用户选模型后在后台写回（`packages/core/agent-default-model/src/index.ts:67-93`）。

## 入口

### Remote 命名空间 llm

- 种类：Typert Remote（`LlmRuntime` 直接暴露，`packages/llm/llm/src/index.ts:363`）
- 代码：`packages/llm/llm/src/index.ts`（`listProviders` `:482`、`listConfigurableProviders` `:554`、`discoverModels` `:642`）
- 做什么：列出已注册与可配置的 provider；`discoverModels(settingsNs, request)` 供设置表单一次性探测模型，未注册时报 `NO_DISCOVERY`，缺 provider 和 baseURL 时报 `INVALID_DISCOVERY`。`listModels` 不经 Remote 暴露

### Remote 命名空间 session（模型部分）

- 种类：Typert Remote
- 代码：`packages/api/session-controller/src/index.ts`（`selectModel` `:313`、`initializeDefaultModel` `:322-333`、`modelCatalog` `:340`），`src/commands.ts:149-163`
- 做什么：`modelCatalog` 返回 `ModelCatalog`；`selectModel` 校验模型存在后切换，并在后台保存为默认；`initializeDefaultModel` 只在没有任何 provider API key 时，把 `deepseek-account` 的第一个模型存为默认，没有模型时报 `session/provider-models-unavailable`

### Cordis 服务 ctx.llm

- 种类：Cordis 服务（`LlmRuntime`，`packages/llm/llm/src/index.ts:57-60`）
- 代码：`registerAdapter(providers, adapter)` `:401`（全有或全无，重复路由报 `DUPLICATE_ADAPTER`，句柄带 `replace`）；`registerConfigurableProviders` `:495`；`registerModelDiscovery(settingsNs, discover)` `:569`；`listModels(provider)` `:718`（元数据非法报 `INVALID_CATALOG`）；`resolveModelInfo` `:760`、`resolveCallConfig` `:898`、`prepareCall` `:960`；抽象 `LlmAdapter` `:208`
- 做什么：模型插件在这里注册路由、可配置 provider 和探测函数；发出 `llm/adapters-updated`（`packages/llm/llm/src/types.ts:24`）

### Cordis 服务 ctx.agentDefaultModel

- 种类：Cordis 服务
- 代码：`packages/core/agent-default-model/src/index.ts`（`currentSelection` `:67`、`saveSelection` `:82`）
- 做什么：读写默认模型 `{provider, model, reasoningEffort?}`；未显式选模型的 Agent 跟随它（`packages/api/session-controller/src/agent.ts:468-470`）

### 事件 llm/models-updated

- 种类：Cordis 事件，经 `packages/api/remotes/src/remote-events.ts:46-47` 转发到客户端
- 代码：声明 `packages/llm/llm/src/types.ts:30`；DeepSeek listing 缓存变化时发出（`packages/llm/llm-deepseek/src/host.ts:32`）
- 做什么：客户端收到它或 `llm/adapters-updated`、设置、凭据事件后调用 `catalog.refresh()` 重新拉 `session.modelCatalog`（`packages/client/ui-model-selection/src/client/service.ts:54-58`）

### 模型选择器与 /model 命令

- 种类：Client 命令与 UI 插槽
- 代码：`packages/client/ui-model-selection/src/client/index.ts`（命令 `model` `:129-134`；`conversation.input.model` `:172-180`）
- 做什么：选择当前会话的模型；带地址的子智能体会话不显示

### 设置页 settings.section「models」与 settings.onboarding

- 种类：Client UI 插槽
- 代码：`packages/client/ui-settings-models/src/client/index.ts:136-158`
- 做什么：`settings.section` id `models`（order 10，子插槽 `settings.models.provider-card`、`settings.models.footer`）；`settings.onboarding` 的 `welcome-notice`（仅非 desktop）和 `deepseek-official`（子插槽 `settings.models.sign-in`）

### 与地址、key、模型相关的 Config 字段

- 种类：插件 Config
- 代码：`packages/core/agent-default-model/src/index.ts:51-55`（`provider`、`model` 必填）；`packages/llm/llm-pi-ai/src/config.ts:104-132,384-386`（`providers` dict，键是路由名，字段 `apiKeyEnv`、`displayName`、`api`、`baseURL`、`models`、`modelOverrides`）；`packages/llm/llm-deepseek-api-key/src/config.ts:25`（`apiKeyEnv` 默认 `DEEPSEEK_API_KEY`）；`packages/llm/llm-deepseek/src/listing-config.ts:7-25`（`modelsTimeoutMs` 5000、`modelsMaxAgeMs` 600000）
- 做什么：部署方或设置页通过这些字段决定连哪里、用哪个 key 引用、有哪些模型

## 代码位置

### packages/llm

- `llm/src/`：注册表、adapter 协议、错误类型、事件与模型信息类型、调用配置与重试策略
- `llm-pi-ai/src/`：通用 OpenAI 兼容及多协议 adapter，自定义 provider 和网关从这里接入；含设置页 `GET {baseURL}/models` 探测和内置目录
- `llm-deepseek/src/`：DeepSeek 协议的共享传输层，含带凭据范围的 `/models` listing 缓存、版本门槛和内置目录
- `llm-deepseek-api-key/src/`：官方路由 `deepseek-official`
- `llm-deepseek-account/src/`：账号路由 `deepseek-account`，token 来自 `deepseekAccount.resolveToken(url)`
- `llm-retry/`、`token-meter/`、`deepseek-llm-api-extensions/`、`plugin-package-inventory-deepseek/`：请求重试、token 计量与定价、DeepSeek 请求扩展字段、插件包清单

### packages/api/session-controller/src

- `catalog.ts`：汇总 `ModelCatalog`、判断模型是否可用、判断是否配了 provider key
- `commands.ts`：选模型与发送前校验

### packages/core/agent-default-model

- `src/index.ts`：默认模型服务

### packages/client/ui-model-selection/src/client

- 模型目录（single-flight 加单调 generation）、按会话的选择状态、选择器组件、provider 排序

### packages/client/ui-settings-models/src/client

- provider 与 key 编辑、模型列表编辑与「获取模型」、首次欢迎与引导

## 术语

### provider（路由）

`GenerateOptions.provider` 的字符串键，如 `deepseek-official`、`deepseek-account`，或 pi-ai `providers` 的键；它是注册键（`.agents/notes/implemented/architecture/2026-07-14-provider-routed-llm-adapters.md:23`）。别叫它：adapter、模型 id

### adapter

`LlmAdapter` 实例，一个实例可以负责多条路由，pi-ai 用一个 adapter 负责所有已配置路由（`packages/llm/llm-pi-ai/src/index.ts:315`）。别叫它：provider

### configurable provider

可通过配置激活的路由条目，未注册时也存在，带 `settingsNs` 和 `settingsPath`（`packages/llm/llm/src/types.ts:252-263`）。别叫它：已注册 provider

### settingsNs

设置命名空间，作为探测函数的键，因为正在新建的 provider 还没有路由名。别叫它：provider

### 模型选择（model selection）

`{provider, model, reasoningEffort?}` 三元组（`packages/core/agent-default-model/src/index.ts:34-41`），没有单字符串格式。别叫它：model ref、`provider/model`

### discovery、listModels 与 listing

`discoverModels` 是设置表单的一次性探测，结果不保存；`listModels` 是选择器实际使用的模型来源；listing 是 DeepSeek provider 内部带缓存的 `/models` 拉取。别叫它：三者互相代称

### catalog

pi-ai 的内置模型目录，或 Host 发给客户端的 `ModelCatalog`；后者用于 `selectModel` 和发送前校验（`packages/api/session-controller/src/commands.ts:353-357`）。别叫它：模型配置

### credential ref（apiKeyEnv）

只是凭据引用名，每次请求经 `ctx.credentials.resolve(ref)` 解析（`packages/llm/llm-pi-ai/src/index.ts:222`）。别叫它：API key

## 决定

### 2026-07-14 一条路由只由一个 adapter 负责

重复注册报 `DUPLICATE_ADAPTER`，同时加载两个负责同一路由的插件属于配置错误，没有回退（`.agents/notes/implemented/architecture/2026-07-14-provider-routed-llm-adapters.md:23-25`）。状态：有效

### 2026-07-30 路由替换由注册表原子完成

`replace` 先完整校验再一次切换，失败时旧路由继续服务；一次请求只读一个配置快照（`.agents/notes/implemented/architecture/2026-07-30-credential-boundaries-and-atomic-registration.md`，代码 `packages/llm/llm-pi-ai/src/index.ts:296-320`）。状态：有效

### 2026-09-24 账号路由的模型来自账号 GET /models

首次访问懒加载，最多等 `modelsTimeoutMs`；超过 `modelsMaxAgeMs` 后访问时后台刷新；失败或空结果保留上次成功的列表；缓存在内存，按 endpoint 和 token 指纹区分；按 `client_requirements["deepseek-harness"].min_version` 做版本门槛（`.agents/notes/implemented/architecture/2026-09-24-deepseek-account-remote-model-catalog.md:13-14`）。状态：有效

### 2026-10-22 官方路由也跟随 listing，但自定义 models 会关掉它

只在 origin 为 `https://api.deepseek.com` 且 `models` 等于内置目录时请求 listing；写了自定义 `models` 就整体覆盖并停止请求（`.agents/notes/implemented/architecture/2026-10-22-deepseek-official-model-listing.md`）。状态：有效

### 现行代码（无对应决策记录） 只有 DeepSeek 路由会定期拉远端模型

`llm-pi-ai` 的 `listModels` 只读配置或内置目录，不请求 `/models`（`packages/llm/llm-pi-ai/src/adapter.ts:345`）；它的 `GET {baseURL}/models` 只给设置表单探测用，未选协议时按 `openai-completions` 请求（`packages/llm/llm-pi-ai/src/discovery.ts:294-300`）。带周期刷新的远端 listing 只在 `llm-deepseek` 的 `ModelListingCache` 里。状态：有效

### 现行代码（无对应决策记录） 缺 key 的路由不提供模型

pi-ai 遇到 `MISSING_CREDENTIAL` 时 `listModels` 返回 `[]`（`packages/llm/llm-pi-ai/src/adapter.ts:341-344`）；账号路由未登录时也返回 `[]`。目录丢弃空分组，单个 provider 的失败单独记录（`packages/api/session-controller/src/catalog.ts:54-71`）；选择器显示「暂无可用模型」，发送时报 `session/model-unavailable`「Select an available model before sending a message.」。状态：有效

### 现行代码（无对应决策记录） 默认模型必填，自动初始化写死 deepseek-account

`agent-default-model` 的 `provider`、`model` 是必填 Config，不会自动挑选；`initializeDefaultModel` 只认 `deepseek-account`，且只在 `hasProviderApiKey` 为假时执行（`packages/api/session-controller/src/index.ts:322-333`，`src/catalog.ts:98-112`）。保存经 `configEditor.edit` 串行执行，没有 entry 或 editor 时不保存，`selectModel` 不等保存完成。状态：有效

### 现行代码（无对应决策记录） 选择器 provider 顺序写死

`deepseek-account` 第一、`deepseek-official` 第二，其余在后（`packages/client/ui-model-selection/src/client/provider-order.ts:8-12`）。状态：有效

## 现有测试

### llm 核心与 pi-ai

- 位置：`packages/llm/llm/tests/`、`packages/llm/llm-pi-ai/tests/`
- 覆盖：按文件名判断为注册表与拓扑事件、调用配置、重试策略；pi-ai 的探测、配置、动态配置、鉴权、目录、真实组合（`loader-composition.spec.ts`）
- 怎么跑：`pnpm exec vitest run packages/llm/llm packages/llm/llm-pi-ai`

### DeepSeek 路由

- 位置：`packages/llm/llm-deepseek/tests/`、`packages/llm/llm-deepseek-api-key/tests/`、`packages/llm/llm-deepseek-account/tests/`
- 覆盖：按文件名判断为 listing 与缓存、内置目录、账号路由、官方路由、配置与额度
- 怎么跑：`pnpm exec vitest run packages/llm/llm-deepseek packages/llm/llm-deepseek-api-key packages/llm/llm-deepseek-account`

### 默认模型与目录

- 位置：`packages/core/agent-default-model/tests/agent-default-model.spec.ts`、`packages/api/session-controller/tests/session-models.host.spec.ts`
- 覆盖：读取与持久化默认模型；目录按 provider 分组、拒绝未列出的模型、跟随默认变化、保存受阻时仍可切换（读过用例名）
- 怎么跑：`pnpm exec vitest run packages/core/agent-default-model packages/api/session-controller/tests/session-models.host.spec.ts`

### 客户端

- 位置：`packages/client/ui-model-selection/tests/`、`packages/client/ui-settings-models/tests/`
- 覆盖：按文件名判断为目录刷新、选择器、设置页 store、provider 表单、模型列表、引导与欢迎
- 怎么跑：`pnpm exec vitest run packages/client/ui-model-selection packages/client/ui-settings-models`

### e2e

- 位置：`packages/llm/*/tests/*.e2e.ts`
- 覆盖：真实 API 调用，部分需要 key
- 怎么跑：`pnpm exec vitest run --config vitest.e2e.config.ts packages/llm`

## 改动记录

| 日期 | 改了什么 | 原因 |
|---|---|---|
| 2026-11-19 | 建立卡片 | 企业内网定制版一期需求开始前梳理模块 |
