# 技术方案 —— intranet-gateway（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~intranet-gateway-D2~~ …`），下面写原因。

## 不变约束

遵守 [需求中的不变约束](../requirements.md#不变约束)。跨模块契约以 [共用方案](../shared/design.md) 为准；本模块只描述自身改动。

## 边界

- 这个模块管：`dsh-llm-intranet-sync` 的内嵌配置读取、发布组合默认挂载、登录/启动/定时/手动/退避/越权触发的模型列表拉取、双凭据注入（用户访问令牌 + 内置 key）、模型能力解析与合并、按用户持久化的上次成功模型列表、Host 手动刷新 Remote；以及第二批的内网诊断页“沙箱”方式展示与沙箱后端查询接口、消费 `systemPolicy.lockedGatewayBase` / `allowedModelIds` 执行网关地址与可用模型列表锁定（R85）。
- 这个模块不管：后台网关服务端的鉴权、可见范围与上游转发（归 `enterprise-server`）；登录界面、令牌刷新与退出流程（归 `account`）；默认模型、按用户记忆模型选择、所选模型下线清空与选择器 UI（归 `model-access`）；`enterprise.json` 的打包注入与启动校验、策略文件解析（归 `desktop-app` 与 `app-boot`）；`web-fetch-intranet`（本期不改）。
- 允许依赖：`app-boot` 提供的只读 Cordis 服务 `enterpriseConfig`（`shared-D4`）及第二批可选服务 `systemPolicy`（`app-boot-D2`）；`account` 提供的 `enterpriseIdentity` 服务与事件（`shared-D5`）；`llm` 注册表与 `llm-pi-ai` 传输层；`sandbox` 服务接口（第二批）。不直接读 `enterprise.json`、`policy.yml` 或凭据存储文件，不写用户选择。
- 这些改动要触发下游复查：`intranetModels.refresh` Remote 签名或错误码、`catalogStatus()` 返回值（影响 `model-access` 的 `session.modelCatalog` 与选择器）；`LlmDiscoveredModel` 新增 `reasoning` 字段（影响 `llm` 与 `llm-pi-ai`）；`SandboxProvider#activeBackend()`（影响 `sandbox-local` 与 `ui-settings-intranet`）；`IntranetReport` 新增 `sandbox` 字段（影响诊断页导出消费者）。

## intranet-gateway-D1 dsh-llm-intranet-sync：内嵌配置接入与发布组合默认挂载

- 需求：R20、R33、R34、R40、R42、R47、R48（对齐 `shared-D4`、`shared-D7`）

### 调用链

```
runProfile / desktop-host 启动              apps/cli/src/profile-boot.ts:247-263
  -> provide('enterpriseConfig', ...)       packages/boot/app-boot/src/enterprise-config.ts (shared-D4)
  -> Cordis 挂载 dsh-identity-enterprise    packages/bundle/web-app/cordis.patch.yml:143-144   <- 这里改（默认挂载，满足 account-controller 与同步插件的 enterpriseIdentity 注入）
  -> Cordis 挂载 dsh-llm-intranet-sync      packages/bundle/web-app/cordis.patch.yml:311-312   <- 这里改（默认挂载）
    -> Config(input) 校验                   packages/llm/dsh-llm-intranet-sync/src/config.ts:33-44   <- 这里改
      -> apply(ctx, input) 读取服务          packages/llm/dsh-llm-intranet-sync/src/index.ts:49-53    <- 这里改
```

### 改什么

1. `packages/llm/dsh-llm-intranet-sync/src/config.ts:9-44`：
   - 删除 `baseUrl`、`apiKey`、`fallbackModels`、`models` 四个配置字段（能力兜底统一从只读 `ctx.enterpriseConfig.models` 读取，防止用户补丁覆写模型能力；`Config` 用严格对象校验拒绝残留的 `fallbackModels`、`baseUrl`、`apiKey`、`models` 并报出字段名，验证 `intranet-gateway-T3`）。
   - 新增可配置字段：`refreshIntervalMs`（正整数，默认 `1_800_000`，即 30 分钟）、`probeInitialBackoffMs`（正整数，默认 `5_000`）、`probeMaxBackoffMs`（正整数，默认 `1_800_000`）。保留 `providerId`（默认 `ENTERPRISE_LLM_PROVIDER_ID = 'intranet'`，见 `shared-D5`）、`displayName`、`discoveryTimeoutMs`（默认 `3_000`）、`defaultContextWindow`（默认 `131_072`）、`defaultMaxTokens`（默认 `16_384`）、`headers`。
2. `packages/llm/dsh-llm-intranet-sync/src/index.ts:49-53,106`：
   - `inject` 改为 `['llm', 'enterpriseConfig', 'enterpriseIdentity']`。
   - 删去激活时的 `assertUsableApiKey` 静态 key 校验；从 `ctx.enterpriseConfig` 读取 `gatewayBase`、`clientKey`、`models`，经既有 `gatewayBase()`（`packages/llm/dsh-llm-intranet-sync/src/config.ts:51-60`，内部保留 `http:` 以支持本机单测 mock 网关）规范化为以 `/v1` 结尾的网关基址。
   - 若部署组合缺少 `enterpriseConfig` 服务，Cordis 注入阶段即报错激活失败，不弹出任何地址或 key 配置界面。
3. 发布组合挂载、命名空间与 `providerId` 对齐（落实 `shared-D7` 阶段 2）：
   - `dsh-identity-enterprise` 已在 `S32` 挂载进 `packages/bundle/web-app/cordis.patch.yml:143-144`；本模块 `S43` 在 `packages/bundle/web-app/cordis.patch.yml:311-312` 旁新增 `dsh-llm-intranet-sync` 挂载项（`id: llm-intranet-sync`、`name: '@deepseek-ai/dsh-llm-intranet-sync'`，不写 `baseUrl`、`apiKey`），并在同文件 `:317-318` 的 `ui-settings-intranet` 条目同时显式设置 **`config: { discoveryNamespace: llm-intranet-sync, providerId: intranet }`**，消除 `ui-settings-intranet` 默认 `discoveryNamespace: 'dsh-llm-intranet-sync'` 与默认 `providerId: 'intranet-gateway'` 失配导致的 `'not-configured'` 报错。
   - 在 `packages/bundle/web-app/package.json` 的 `dependencies` 中声明 `@deepseek-ai/dsh-llm-intranet-sync`（`workspace:*`；不写入只承载 Electron 主进程的 `apps/desktop/package.json`），并从 `scripts/product-package-policy.ts:25` 移除 `dsh-llm-intranet-sync` 的旧 `optional` 声明（满足 `verify-product-use`）。
   - `headless`（显式 `credentials: { disabled: true }`，无交互身份存储）、`sdk`、`sdk-minimal`、`acp` 组合保持不挂载 `dsh-identity-enterprise` 与 `dsh-llm-intranet-sync`（满足 `intranet-gateway-T47`）。
4. 没动的相关模块和原因：`packages/web/web-fetch-http/src/intranet.ts`（内网抓取本期无需求变更）；`packages/llm/dsh-llm-intranet-sync/src/config.ts:51-60` 的 `gatewayBase()` 保留复用。

### 契约

- 配置：`dsh-llm-intranet-sync` 的 Cordis `Config` 不再接受 `baseUrl`、`apiKey`、`fallbackModels`；出现这些字段时配置校验失败并在错误消息中点名该字段。`refreshIntervalMs`、`probeInitialBackoffMs`、`probeMaxBackoffMs` 均为正整数毫秒。
- 组合：发布组合（desktop、web-app）中同时挂载一行 `dsh-identity-enterprise` 与一行 `dsh-llm-intranet-sync`，`account-controller` 与 `dsh-llm-intranet-sync` 均能注入 `enterpriseIdentity` 正常激活；用户补丁重复 `insert` 时由 Loader 去重或拒绝重复条目，避免注册两个 `intranet-gateway` adapter（`DUPLICATE_ADAPTER`）。

### 数据与迁移

内嵌配置的文件格式、注入与校验归 `shared-D4`，本模块只读 `enterpriseConfig` 服务，无自有配置文件迁移。

## intranet-gateway-D2 dsh-llm-intranet-sync 与 llm-pi-ai：双凭据注入、脱敏发现与模型能力解析

- 需求：R11、R34、R46、R53（对齐 `shared-D1`、`shared-D3`、`shared-D4`、`shared-D5`）

### 调用链

```
模型发现：
  dsh-llm-intranet-sync#fetchModels        packages/llm/dsh-llm-intranet-sync/src/index.ts:60-65     <- 这里改
    -> enterpriseIdentity.accessToken()    packages/credentials/identity-enterprise (shared-D5)
    -> probeIntranetModels(params, signal) packages/llm/dsh-llm-intranet-sync/src/discovery.ts:16-36 <- 这里改（直接 fetch、解析 error.code、URL 脱敏、首次出现去重、允许空列表）
      -> readBounded(response, 'intranet gateway') packages/llm/llm-pi-ai/src/discovery.ts:130-165   <- 导出复用（经 provider-support.ts）
      -> readListing(body, onInvalid)      packages/llm/llm-pi-ai/src/discovery.ts:181-230           <- 这里改并导出（解析 contextLength/capabilities）
    -> configuredModels(discovered, embed) packages/llm/dsh-llm-intranet-sync/src/index.ts:18-41     <- 这里改（反转优先级）

模型目录列举（不触发网络与 accessToken）：
  session-controller#buildModelCatalog     packages/api/session-controller/src/catalog.ts:27-63
    -> IntranetAdapter#listModels(provider) packages/llm/dsh-llm-intranet-sync/src/index.ts:86       <- 新增覆写（未登录/空目录返 []，离线缓存直读当前快照，不调 PiAiAdapter#listModels）

模型推理：
  IntranetAdapter#prepareCall / #stream    packages/llm/dsh-llm-intranet-sync/src/index.ts:86        <- 委托内层 PiAiAdapter
    -> PiAiAdapter#streamWithSnapshot      packages/llm/llm-pi-ai/src/adapter.ts:398-468
      -> resolveApiKey(provider, profile)  packages/llm/dsh-llm-intranet-sync/src/index.ts:86        <- 这里改（取当前用户令牌）
      -> prepareHeaders (waterfall)        packages/llm/llm-pi-ai/src/context-adapter.ts:24
        -> ctx.on('llm-pi-ai/request-headers') packages/llm/dsh-llm-intranet-sync/src/index.ts       <- 新增监听（附加 X-DSH-Client-Key）
```

### 改什么

1. **推理请求双凭据与 `IntranetAdapter#listModels` 覆写（R46、R11、R47、R48）**：
   - `packages/llm/dsh-llm-intranet-sync/src/index.ts:86`：在 `createContextAdapter` 返回的 `PiAiAdapter` 外包装一层 `IntranetAdapter`（继承 `LlmAdapter`）：
     - **`resolveApiKey`**：内层 `PiAiAdapter` 的 `resolveApiKey` 改为异步调用 `ctx.enterpriseIdentity.accessToken()`，仅在推理（`prepareCall` / `stream`）与每次 `llm-retry` 重试时动态获取当前用户有效访问令牌。
     - **覆写 `providerInfo(provider)`**：始终返回 `{ id: config.providerId, name: config.displayName }`，不依赖 `currentProfiles` 非空。
     - **覆写 `listModels(provider)`**：**不调用** `PiAiAdapter#listModels()`（`packages/llm/llm-pi-ai/src/adapter.ts:337-354` 在 `currentProfiles` 为空时会抛 `NO_ADAPTER`，且会无条件 `await resolveApiKey()` 并把 `EnterpriseIdentityError('signed-out' | 'network')` 抛给 `packages/api/session-controller/src/catalog.ts:54-63` 变成 `catalog.failures`）。改为直接读取 `IntranetSyncController` 当前不可变模型列表快照：
       - 未登录（`ctx.enterpriseIdentity.profile === undefined`）、`never-fetched` 或合法 0 模型用户（`currentProfiles` 为空 `Map`）时直接返回 `Promise.resolve([])`；
       - 已登录且有模型时（含在线 `'ok'` 与离线缓存 `'cached'`），直接返回分离后的 `LlmModelInfo[]`，**不触发** `enterpriseIdentity.accessToken()`（随后 `buildModelCatalog` 调 `ctx.llm.resolveModelInfo` 时走 `PiAiAdapter#resolveModel`，`adapter.ts:356-384` 不调用 `resolveApiKey()`，离线缓存可完整呈现上下文窗口、模态与推理配置）。
     - **请求头 waterfall**：在 `apply()` 中通过 `ctx.on('llm-pi-ai/request-headers', (request, headers, next) => ...)` 注册监听（声明于 `packages/llm/llm-pi-ai/src/index.ts:114`）：仅当 `request.provider === config.providerId` 时设置 `headers.set('x-dsh-client-key', ctx.enterpriseConfig.clientKey)`，最后必须 `return next()`，不截断后续监听。
     - **推理 401 闭包捕获与单次续期重试（对齐 `shared-D1` 与 `account-T14`）**：`IntranetAdapter#prepareCall` / `#stream` 每次调用在闭包内记录当次 `resolveApiKey` 返回的 `usedToken`；若在**尚未向调用方吐出任何有效文本或工具增量块**前收到终态 `'AUTH'` 且错误码为 401 `unauthorized` / `token_expired`（非 `client_key_invalid`），`await ctx.enterpriseIdentity.invalidateAccessToken(usedToken, serverCode)`；若续期完成后仍为同一 `userId` 登录态且新令牌不同于 `usedToken`，用新令牌重试一次底层调用（最多 1 次，且全程携带双凭据，绝不降级为只带内置 key 重试）；若收到 403 `account_disabled` 则短路调用 `invalidateAccessToken(usedToken, 'account_disabled')` 退回登录页。
     - **SSE 流内结构化错误提取**：在 `packages/llm/llm-pi-ai` 传入 `@earendil-works/pi-ai` 的 `onProviderStreamEvent` 回调中检测 `'error' in chunk`，主动提取服务端写出的 `data: {"error":{...}}` 错误码终止流，避免被 `pi-ai` 的 `if (!choice) continue` 丢弃后误判为 `'TRANSPORT'` 断流重试。
2. **发现请求双凭据、错误码解析与 URL 脱敏（R46、R34、R13）**：
   - `packages/llm/llm-pi-ai/src/discovery.ts:130-230` 与 `packages/llm/llm-pi-ai/src/provider-support.ts:1-7`：导出 `readBounded(response, label)` 与 `readListing(body, onInvalidCapability?)` 供 `dsh-llm-intranet-sync` 复用；保留 `discoverModels()` 对普通用户自配 provider 的既有行为不变，不破坏既有单测。
   - `packages/llm/dsh-llm-intranet-sync/src/discovery.ts:16-36`：`probeIntranetModels` 改为接收 `{ baseURL, accessToken, clientKey, headers, discoveryTimeoutMs, onInvalidCapability? }`，直接发起 `GET ${baseURL}/models`（携带 `Accept: application/json`、`Authorization: Bearer <accessToken>`、`X-DSH-Client-Key: <clientKey>`、`attributionHeaders()` 及配置 `headers`），结合 `AbortSignal.timeout(discoveryTimeoutMs)` 与调用方 `signal`：
     - **非 2xx 错误体解析与脱敏**：遇到 `!response.ok` 时，限长读取响应体（上限 64 KiB，读/解析失败静默降级为 `serverCode = undefined`），按 `shared-D1` 解析 `body?.error?.code`（如 `'unauthorized'`、`'token_expired'`、`'client_key_invalid'`、`'account_disabled'`），抛出新增的 `IntranetDiscoveryError extends LlmError`（携带 `code: 'DISCOVERY_FAILED'`、`failure.status: response.status` 及 `readonly serverCode?: string`），错误消息使用固定脱敏文案（如 `intranet gateway request failed (HTTP ${response.status})`）；网络异常、超时、响应超长（`readBounded(response, 'intranet gateway')`）与非法 JSON 同样使用固定脱敏文案，**绝不**在 `LlmError.message` 中拼接原始 `baseURL` / `url`、用户令牌或内置 key（彻底消除 `llm-pi-ai/src/discovery.ts:336-361` 泄露网关 URL 与丢弃错误体的问题，满足 R34 与 `intranet-gateway-T43`）。
     - **首次出现去重与合法空列表**：修改 `packages/llm/dsh-llm-intranet-sync/src/discovery.ts:33-35`——
       - 删除 `new Map(models.map(...))` 后者覆盖前者的写法，改为按 `id` **保留首次出现**（`const seen = new Set<string>()` 顺序收集，满足 `intranet-gateway-T39`）；
       - 删除 `if (unique.length === 0) throw new LlmError(..., 'INTRANET_DISCOVERY_EMPTY')`，网关返回 HTTP `200 { "data": [] }` 时正常返回 `[]`（满足 `shared-D3`、`enterprise-server-T37`、`model-access-T18`，且与 `packages/client/ui-settings-intranet/src/index.ts:110` 的 `empty-catalog` 分支对齐）。
   - `ctx.llm.registerModelDiscovery`（`packages/llm/dsh-llm-intranet-sync/src/index.ts:88-100`）：显式探测（如内网诊断页触发）同样从 `ctx.enterpriseIdentity.accessToken()` 与 `ctx.enterpriseConfig.clientKey` 取双凭据，不接受客户端覆盖 `baseURL` 或 `apiKey`；捕获 `EnterpriseIdentityError('signed-out' | 'expired' | 'disabled')` 时映射为带脱敏说明的 `LlmError(..., 'MISSING_CREDENTIAL' | 'INVALID_CREDENTIAL')`，使诊断页准确归类为 `'authentication'` 而非网关 `'unavailable'`。
3. **模型能力解析与合并（R53）**：
   - `packages/llm/llm/src/types.ts:341-352` 与 `packages/llm/llm/src/index.ts:623-630`：`LlmDiscoveredModel` 新增可选字段 `reasoning?: boolean`，并在 `LlmRuntime#discoverModels` 白名单拷贝中透传 `reasoning`。
   - `packages/llm/llm-pi-ai/src/discovery.ts:181-230`：`readListing(body, onInvalidCapability?)` 在 `capacity(...)` 参数列表最前面补充 `entry?.contextLength`（忽略 `<= 0` 或非有限数并回调 `onInvalidCapability(id, 'contextLength')`），对显式提供但非法的 `maxOutputTokens` 同样回调 `onInvalidCapability(id, 'maxOutputTokens')`；识别 `entry?.capabilities` 对象：`capabilities.image === true` 时生成 `inputModalities: ['text', 'image']`，`capabilities.image === false` 时生成 `inputModalities: ['text']`；`capabilities.reasoning` 为布尔值时写入 `reasoning`。非法能力值忽略并记录 `intranet.capability.invalid` warn 日志，不阻断同批次其他模型（`intranet-gateway-T38`）。
   - `packages/llm/dsh-llm-intranet-sync/src/index.ts:18-41`：`configuredModels(discovered, embeddedModels)` 去掉写死的 `"内网 "` 前缀（直接取网关 `displayName` → 内嵌 `displayName` → `id`），并反转覆盖方向——
     - 同名模型在 `discovered` 中重复出现时只保留首次出现的条目（`!models.has(model.id)`，与 `probeIntranetModels` 保持一致）。
     - 每个字段按 **网关返回 > 内嵌 `enterpriseConfig.models` 同 `id` 条目 > 默认值（`defaultContextWindow = 131072`、`defaultMaxTokens = 16384`、仅文本输入、非推理）** 取值；只有当网关和内嵌清单都未给出 `reasoning` 布尔值时，才回退正则 `/r1|reasoner/i`。
     - 内嵌清单中不在 `discovered` 里的模型不自动注册到目录（只用于补齐已发现模型的能力字段，不凭空捏造模型）。

### 契约

- 接口：符合 `shared-D3` 网关接口；`GET {gatewayBase}/v1/models` 与 `POST {gatewayBase}/v1/chat/completions` 均同时携带 `Authorization: Bearer <accessToken>` 和 `X-DSH-Client-Key: <clientKey>`；`IntranetDiscoveryError extends LlmError` 携带可选 `serverCode?: string` 且错误消息绝不含网关 URL 或凭据；`probeIntranetModels` 在 `200 { data: [] }` 时返回 `[]`。
- 类型扩展：`LlmDiscoveredModel` 增加可选 `reasoning?: boolean`，向后兼容所有既有 discovery 实现；`@deepseek-ai/dsh-llm-pi-ai/provider-support` 增补导出 `readBounded` 与 `readListing`。

### 数据与迁移

无持久化变更。

## intranet-gateway-D3 dsh-llm-intranet-sync：动态发现生命周期、定时拉取、退避探测与按用户缓存

- 需求：R41、R42、R43、R44、R47、R48（对齐 `shared-D1`、`shared-D5`）

### 调用链

```
触发入口（4 类）：
  1. 启动 / enterprise-identity/signed-in  packages/llm/dsh-llm-intranet-sync/src/index.ts:49-101  <- 这里改
  2. 定时器 syncTimer    packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts <- 新增
  3. Remote intranetModels.refresh()       packages/llm/dsh-llm-intranet-sync/src/index.ts         <- 新增
  4. 推理 403/404 回调（见 D4）            packages/llm/dsh-llm-intranet-sync/src/index.ts         <- 新增
    -> IntranetSyncController#sync(reason) packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts
      -> probeIntranetModels(...)          packages/llm/dsh-llm-intranet-sync/src/discovery.ts:16
      -> UserModelCache#write(userId, ...) packages/llm/dsh-llm-intranet-sync/src/model-cache.ts   <- 新增（写磁盘）
      -> currentProfiles = resolveProfiles packages/llm/dsh-llm-intranet-sync/src/index.ts:75-87   <- 这里改（原子切换引用）
      -> ctx.emit('llm/models-updated', providerId)  packages/llm/llm/src/types.ts:30
```

### 改什么

1. **新增状态控制器 `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`**（参考 `packages/llm/llm-deepseek/src/listing-cache.ts:165-201` 的 single-flight + 定时器模式）：
   - 持有当前 `userId`、单调递增的 `generation`、`inflight: Promise<SyncOutcome> | undefined`、`currentModels: readonly LlmModelInfo[]`、`currentProfiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>`（`resolveRouteModels` 在 `packages/llm/llm-pi-ai/src/catalog.ts:901-904` 拒绝空 `models: []`，因此当模型列表为空——未登录、`never-fetched` 或合法 0 模型用户——时 `currentProfiles` 保持为空 `new Map()`，`IntranetAdapter#listModels()` 直接返回 `currentModels` 即 `[]`；非空时调用 `resolveProfiles` 整体替换 `currentProfiles`，正在进行的推理持有旧快照不受影响）、`catalogStatus: 'signed-out' | 'never-fetched' | 'ok' | 'cached'`。
   - 统一 `sync(reason)` 入口：
     - 未登录（`enterpriseIdentity.profile === undefined`）：不发网络请求，直接返回未登录结果。
     - single-flight 去重：若同 `generation` 下已有 `inflight`，直接复用该 Promise（满足 `intranet-gateway-T9`、`T19`、`T20`、`T29`、`T30`、`T44`、`T45`）。
     - 响应到达后先比对 `generation`；若期间发生退出或切换用户（`generation` 已递增），直接丢弃响应（满足 `intranet-gateway-T10`、`model-access-T21`）。
     - 比较新旧模型摘要（`id`、显示名、上下文窗口、最大输出、模态、推理配置），在模型列表实质变化，或 `catalogStatus` 首次从 `'signed-out' | 'never-fetched' | 'cached'` 转为 `'ok'` 时替换 `currentModels`/`currentProfiles` 并发出 `ctx.emit('llm/models-updated', config.providerId)`（保证合法 0 模型用户首次登录后也触发 `session-controller` 核对并清空已下线的旧选择，同时已处于 `'ok'` 态且列表未变的定时拉取不发事件，满足 `intranet-gateway-T16`、`T17`、`model-access-T8`、`T18`）。
2. **登录与退出联动（R41、R47）**：
   - 插件 `apply()` 注册 `ctx.llm.registerAdapter([config.providerId], adapter)` 时初始 `currentModels` 为 `[]`、`currentProfiles` 为空 `Map`；若激活时 `ctx.enterpriseIdentity.profile` 已存在，立即触发一次 `sync('startup')`；未登录时不发任何网关请求，`IntranetAdapter#listModels()` 返回 `[]` 且不产生 `catalog.failures`。
   - 订阅 `enterprise-identity/signed-in`（`shared-D5`）：若 `profile.userId` 变化或当前状态为 `signed-out`，递增 `generation`、清空上一用户内存列表、重置退避状态并立即触发 `sync('sign-in')`。
   - 订阅 `enterprise-identity/signed-out`（`shared-D5`）：递增 `generation`、取消在途请求与所有定时器、将 `currentModels` 置 `[]`、`currentProfiles` 置空 `Map`、`catalogStatus` 置为 `'signed-out'`、发出 `ctx.emit('llm/models-updated', config.providerId)`。
   - `ctx.effect` 卸载清理：取消 `AbortController`、清除定时与退避句柄、等待在途 Promise 结束，确保插件重载不残留重复定时器（`intranet-gateway-T4`）。
3. **统一调度（R42、R44）**：
   - 只持有一个 `syncTimer` 和失败次数。成功后按 `refreshIntervalMs`（默认 30 分钟）调度；网络/5xx 失败时保留当前目录，按 `min(probeInitialBackoffMs * 2^attempt, probeMaxBackoffMs, refreshIntervalMs)` 调度重试。启动、手动刷新、定时触发均调用同一 `sync()`，共享在途 Promise；退出和卸载时取消请求并清除定时器。
   - 401 `token_expired` / `unauthorized`：通过身份服务续期，在本次 `sync()` 内立即重试一次，然后按最终结果调度；不递归调用 `sync()`。403 `account_disabled`：交由身份服务退出。401 `client_key_invalid`：置 `catalogStatus = 'invalid-client-config'`、停止调度并提示联系管理员（`intranet-gateway-T21`–`T25`）。
4. **按用户上次成功列表缓存（R48）**：
   - 新增 `packages/llm/dsh-llm-intranet-sync/src/model-cache.ts`：先校验 `userId` 匹配 `/^[A-Za-z0-9_-]+$/` 防御路径穿越，文件路径为 `dshCachePath('intranet-models', `${userId}.json`)`（复用 `packages/util/home-paths/src/index.ts:170`）。
   - 格式：`{ "schema": 1, "models": LlmDiscoveredModel[] }`；不含任何令牌、内置 key、上游 key 或网关地址。
   - 写入：仅在模型列表发生实质变化时以 `0600` 权限写同目录临时文件后 `rename` 原子替换（无需维护额外内存原始字节快照）；每个 `userId` 独立文件互不覆盖（`intranet-gateway-T35`）。
   - 读取：仅当启动或登录后首次拉取失败时读取当前 `userId` 的缓存文件；若读取成功则注册缓存列表并将 `catalogStatus` 置为 `'cached'`（不带 `(离线兜底)` 后缀，无写死模型）；若文件不存在或 JSON 损坏，记录 warn 日志、保持目录为空并将 `catalogStatus` 置为 `'never-fetched'`（`intranet-gateway-T32`、`T33`）。
5. **Host 手动刷新 Remote（R43）与客户端接线**：
   - 在 `dsh-llm-intranet-sync` 中注册 Cordis/Typert Remote 服务 `intranetModels`（`TypertRemoteService`），并在 `package.json` 暴露 `./typert` 与 `./remote`、在 `@deepseek-ai/dsh-typert-protocol` 合并 `RemoteErrorDetailsMap`（`intranet/not-signed-in`、`intranet/refresh-failed`）、在 `packages/api/remotes/src/client/index.ts` 导入并 `$mount(intranetModelsRemote)`、在 `packages/experimental/liveshare/src/endpoint-classification.ts` 登记 `'intranetModels/refresh': 'owner-only'`（`shared-D5`）：
     - `@Remote async refresh(signal: AbortSignal): Promise<{ modelCount: number }>`：未登录时抛 `RemoteError('intranet/not-signed-in', ...)` 不发请求；已登录时调用 `controller.sync('manual', signal)`；失败抛 `RemoteError('intranet/refresh-failed', ...)`（消息为结构化分类说明，不含网关地址和 key），同时保留当前目录。
     - 内部方法 `catalogStatus(): 'signed-out' | 'never-fetched' | 'invalid-client-config' | 'ok' | 'cached'` 供 `session-controller` 的 `buildModelCatalog` 读取（见 `model-access-D2`）。

### 契约

- 接口：新增 Typert Remote `intranetModels.refresh(signal): Promise<{ modelCount: number }>`；错误码 `intranet/not-signed-in`、`intranet/refresh-failed`。
- 任务：仅一个可取消的 `syncTimer`（`.unref()`），成功用正常间隔，失败用退避间隔；停止条件见上文，不另建探测循环。
- 事件：
  - 订阅 `enterprise-identity/signed-in`、`enterprise-identity/signed-out`（`shared-D5`）。
  - 仅在模型列表实质变化或退出清空时发出 `llm/models-updated`（`packages/llm/llm/src/types.ts:30`），经 `packages/api/remotes/src/remote-events.ts:47` 转发客户端。

### 数据与迁移

本模块自有本机缓存文件 `$DSH_HOME/cache/intranet-models/<userId>.json`（`schema: 1`，权限 `0600`，`intranet-gateway` 是唯一读写方）。无旧文件需要迁移；文件损坏或版本不符时按空缓存处理并在下次成功拉取后覆盖。

## intranet-gateway-D4 llm-pi-ai 与 dsh-llm-intranet-sync：模型不存在或越权时立即重拉

- 需求：R45（对齐 `shared-D1`、`shared-D3`）

### 调用链

```
推理流错误返回（HTTP 403 model_not_permitted 或 404 model_not_found）
  -> classifyPiAiError(message)            packages/llm/llm-pi-ai/src/stream.ts:42-68             <- 这里改
    -> mapStopReason(...)                  packages/llm/llm-pi-ai/src/stream.ts:123-126
      -> toStreamChunks(...)               packages/llm/llm-pi-ai/src/stream.ts:144-160
        -> IntranetAdapter 包装层观察终态   packages/llm/dsh-llm-intranet-sync/src/index.ts:86     <- 这里改
          -> IntranetSyncController#sync('model-rejected')
            -> ctx.emit('llm/models-updated', providerId)
```

### 改什么

1. `packages/llm/llm-pi-ai/src/stream.ts:42-68`：`classifyPiAiError(message)` 在 `401|403 -> AUTH` 之前新增一条判定：
   - 当错误文本包含 `model_not_permitted` 或 `model_not_found`（含 404 + `model_not_found` / `model does not exist`）时，返回新错误码 `'MODEL_NOT_FOUND'`（常量导出）。
   - 其他 401 与非模型权限的 403 仍归 `'AUTH'`；5xx 仍归 `'SERVER'`，超时仍归 `'TIMEOUT'`（满足 `intranet-gateway-T27`、`T28`）。
2. `packages/llm/dsh-llm-intranet-sync/src/index.ts:86`：在 `createContextAdapter` 返回的 adapter 外包一层轻量代理，拦截 `prepareCall` / `stream` 产出的终态 `finish` chunk（以及同步抛出的 `LlmError`）：
   - 当 `failure.code === 'MODEL_NOT_FOUND'`，或网关返回的 403 错误指向模型未授权时，异步触发 `void controller.sync('model-rejected')`（受 single-flight 去重保护，多会话并发被拒只发一次 `GET /v1/models`，满足 `intranet-gateway-T29`、`T30`）。
   - 当 `failure.code === 'AUTH'` 且为 401（`unauthorized` / `token_expired`，非 `client_key_invalid`）或 403 `account_disabled` 时，解析 `error.code` 并通知 `enterpriseIdentity.invalidateAccessToken(usedToken, serverCode)`（`account_disabled` 立即退回登录页，与 403 `model_not_permitted` 区分）。
   - 不吞掉原始推理错误，当前轮仍向会话报告失败；列表更新后发出的 `llm/models-updated` 驱动 `model-access` 清空已下线模型选择。

### 契约

- 错误码：`classifyPiAiError` 新增 `'MODEL_NOT_FOUND'`；不属于重试类错误（`llm-retry` 不应对其重试）。

### 数据与迁移

无数据改动。

## intranet-gateway-D5 ui-settings-intranet 与 sandbox：内网诊断页沙箱方式展示（第二批）

- 需求：R76（第二批；同时保持 R46、R34 脱敏约束）

### 调用链

```
设置 → 内网诊断 点击收集/探测              packages/client/ui-settings-intranet/src/client/IntranetSection.tsx:38-56
  -> remote.intranetDiagnostics.report     packages/client/ui-settings-intranet/src/index.ts:80-116   <- 这里改
    -> ctx.get('sandbox')?.activeBackend() packages/sandbox/sandbox/src/index.ts:174-193              <- 由 tool-execution-D3（S84）定义与实现，本模块只读调用
      -> LocalSandboxProvider#activeBackend packages/sandbox/sandbox-local/src/index.ts:252-267       <- 由 tool-execution-D3（S84）实现
    -> ctx.llm.discoverModels(...)         packages/llm/dsh-llm-intranet-sync/src/index.ts:88-100     <- 已在 D2 改用双凭据
  -> IntranetSection 渲染沙箱卡片          packages/client/ui-settings-intranet/src/client/IntranetSection.tsx:70-89 <- 这里改
```

### 改什么

1. 复用 `tool-execution-D3`（`S84`，唯一属主）在 `packages/sandbox/sandbox/src/index.ts:174-193` 导出的类型 `SandboxBackendName = 'bwrap' | 'landlock' | 'seatbelt' | 'windows-acl' | 'custom' | 'unavailable'` 与 `SandboxProvider` 基类具体方法 `activeBackend(signal?: AbortSignal): Promise<SandboxBackendName>`（基类默认返回 `'unavailable'`，`LocalSandboxProvider` 复用单次探测缓存返回已选后端）；本模块不重复修改 `packages/sandbox/*`。
2. `packages/client/ui-settings-intranet/src/types.ts:8-25`：从 `@deepseek-ai/dsh-sandbox` 导入 `type { SandboxBackendName }`，`IntranetReport` 新增字段 `sandbox: { backend: SandboxBackendName | 'not-configured' }`（不含任何路径、命令参数或环境变量值）。
3. `packages/client/ui-settings-intranet/src/index.ts:80-116`：`IntranetDiagnostics#report` 读取 `ctx.get('sandbox')`，若存在则调用 `await sandbox.activeBackend(signal)` 填入 `result.sandbox.backend`，否则填 `'not-configured'`；`probe: true` 时仍经 `ctx.llm.discoverModels` 触发 `dsh-llm-intranet-sync` 的用户令牌 + 内置 key 探测，报告中绝不出现用户令牌、内置 key 和网关地址（`intranet-gateway-T51`–`T55`）。
4. `packages/client/ui-settings-intranet/src/client/IntranetSection.tsx:70-89` 与同包多语言字典：在“环境/网络/网关”卡片旁新增“沙箱”卡片，按 `report.sandbox.backend` 展示本地化名称（`bwrap`、`Landlock`、`unavailable` 等）。

### 契约

- 接口：直接消费 `tool-execution-D3` 声明的 `SandboxProvider#activeBackend(signal?: AbortSignal): Promise<SandboxBackendName>` 幂等只读查询；`IntranetReport` 新增 `sandbox.backend` 字段，沿用脱敏原则（不泄露路径、凭据、网关地址）。

### 数据与迁移

无持久化改动；诊断导出 JSON 新增 `sandbox` 字段，向后兼容既有 JSON 预览与下载流程。

## intranet-gateway-D6 dsh-llm-intranet-sync：消费系统策略锁定网关地址与可用模型列表（第二批）

- 需求：R85（第二批，对齐 `app-boot-D2`、`app-boot-D3`）

### 调用链

```
启动/拉取模型：
  dsh-llm-intranet-sync#apply              packages/llm/dsh-llm-intranet-sync/src/index.ts:49-87      <- 这里改（可选读 ctx.get('systemPolicy')）
    -> effectiveGatewayBase = systemPolicy?.lockedGatewayBase ?? enterpriseConfig.gatewayBase
    -> IntranetSyncController#applyCatalog packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts  <- 这里改（按 systemPolicy.allowedModelIds 过滤发现结果与离线缓存）
      -> currentProfiles / IntranetAdapter#listModels

推理调用前防绕过：
  IntranetAdapter#prepareCall / #stream    packages/llm/dsh-llm-intranet-sync/src/index.ts:86         <- 这里改（拒绝不在 allowedModelIds 内的模型）
```

### 改什么

1. **网关地址策略锁定消费（R85）**：
   - `packages/llm/dsh-llm-intranet-sync/src/index.ts:49-87` 可选读取 `const policy = ctx.get('systemPolicy')`（第二批服务，第一批未注入时为 `undefined`）。
   - 规范化网关基址时取 `gatewayBase(policy?.lockedGatewayBase ?? ctx.enterpriseConfig.gatewayBase)`（与 `app-boot-D3` 在 `runProfile` 注入 `enterpriseConfig` 前调用 `applySystemPolicyToEnterpriseConfig` 形成双保险，确保无论从 `runProfile` 还是单测直接注入 `systemPolicy`，模型发现与推理请求都只发往策略锁定的网关地址，`intranet-gateway-T56`）。
2. **可用模型列表策略过滤（R85）**：
   - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`：当 `policy?.allowedModelIds !== undefined` 时，构建不可变集合 `allowedSet = new Set(policy.allowedModelIds)`，在将**网关返回列表**或**按用户离线缓存列表**交给 `configuredModels(...)` 与 `resolveProfiles(...)` 之前统一过滤为 `models.filter(m => allowedSet.has(m.id))`（若交集为空，`currentModels` 置为 `[]`、`currentProfiles` 置为空 `Map`，`IntranetAdapter#listModels()` 正常返回 `[]`，满足 `intranet-gateway-T56`、`T57`、`T59`）。
   - `IntranetAdapter#prepareCall` 与 `#stream`：在委托给内层 `PiAiAdapter` 之前，若 `allowedSet !== undefined && !allowedSet.has(options.model)`，立即抛出 `LlmError(\`model "${options.model}" is disallowed by system policy\`, 'MODEL_NOT_FOUND')`，不向网关发起网络请求（`intranet-gateway-T58`）。
3. **不持久化策略过滤结果到用户缓存的原始语义**：缓存文件仍保存网关上次为该用户返回的原始列表，读取回退时实时套用当前 `policy.allowedModelIds` 过滤，确保管理员放宽或收紧策略后重启即生效，无需清缓存。

### 契约

- 依赖：可选注入 `ctx.get('systemPolicy')`（只读，声明于 `app-boot-D2`），不引入第一批对第二批的启动依赖。
- 语义：`systemPolicy.allowedModelIds === undefined` 表示策略未限制模型子集（全部网关授权模型可见）；为字符串数组（含空数组）时仅允许交集内模型可见与调用。

### 数据与迁移

无数据格式或迁移改动。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 手动刷新模型列表的 Host Remote 挂在哪里 | A 新增独立 `intranetModels.refresh` Remote 挂在 `dsh-llm-intranet-sync`；B 复用 `llm.discoverModels` 并让它顺带改写注册表 | A | `llm.discoverModels` 的既有契约是“只探测不改路由”（见模块卡术语）；独立 Remote 接口小，语义单一，不污染设置页探测契约 | R43、R49 |
| 模型列表按用户缓存放哪里 | A 独立每用户 JSON 文件 `$DSH_HOME/cache/intranet-models/<userId>.json`；B 放进 `credentials-local` 凭据库 | A | 模型列表非敏感凭据，按 `userId` 分文件天然隔离、原子替换简单，不和刷新令牌争用凭据文件锁 | R48、R28 |
| 推理请求内置 key 头的注入位置 | A 复用 `llm-pi-ai/request-headers` waterfall；B 在 `PiAiAdapter` 构造参数里新增 `staticHeaders` 字段 | A | `llm-pi-ai` 已提供现成的 `request-headers` waterfall 扩展点，无需改动 `PiAiAdapter` 核心配置面 | R46 |
| 网关发现请求错误体解析、URL 脱敏与列表解析的改造位置 | A 从 `llm-pi-ai/discovery.ts` 导出并复用 `readBounded` 与扩展后的 `readListing`，由 `dsh-llm-intranet-sync` 的 `probeIntranetModels` 直接执行 `fetch`、解析非 2xx `error.code` 并输出脱敏错误文案；B 修改通用 `discoverModels()` 改变其面向自配 provider 的 URL 错误文案 | A | 既复用 `readBounded` 的 4 MiB 限长与 `readListing` 的列表/能力解析，又避免修改通用 `discoverModels()` 破坏自配 provider 诊断单测，同时从源头确保网关 URL 绝不进入错误消息（R34）且准确区分 `client_key_invalid`/`token_expired`/`account_disabled` | R34、R46、R53 |
| 未登录/离线缓存/0 模型时的 `listModels` 实现方式 | A 在 `IntranetAdapter` 包装层覆写 `listModels` 与 `providerInfo`，直接读控制器当前快照而不调 `PiAiAdapter#listModels`；B 修改 `PiAiAdapter#listModels` 吞掉 `NO_ADAPTER` 和所有认证错误 | A | 保持 `PiAiAdapter` 通用失败语义不变，同时避免 `resolveRouteModels` 拒绝空 `models: []` 以及离线时 `listModels` 调 `enterpriseIdentity.accessToken()` 触发 `catalog.failures` | R47、R48 |
| 沙箱方式如何暴露给内网诊断页（第二批） | A 在 `SandboxProvider` 基类加只读 `activeBackend()`；B 让 `ui-settings-intranet` 直接依赖 `sandbox-local` 读私有字段 | A | 保持服务定义与实现分离，不打破 `sandbox` 能力边界，且所有沙箱实现可统一上报 | R76 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| 网关基址规范化（根地址 / `/v1` 归一） | `gatewayBase()`（`packages/llm/dsh-llm-intranet-sync/src/config.ts:51-60`） | 复用 | — |
| 推理请求附加自定义 HTTP 头 | `llm-pi-ai/request-headers` waterfall（`packages/llm/llm-pi-ai/src/index.ts:114`、`context-adapter.ts:24`） | 复用 | — |
| `/v1/models` 限长读取与列表解析 | `readBounded()` 与 `readListing()`（`packages/llm/llm-pi-ai/src/discovery.ts:130-230`） | 复用并扩展 | 经 `provider-support.ts` 导出；`readListing` 增补 `contextLength`/`capabilities`；`probeIntranetModels` 直接执行 `fetch` 以解析非 2xx `error.code` 并脱敏 URL（不改通用 `discoverModels`） |
| 模型目录变更通知与远端转发 | `llm/models-updated` 事件（`packages/llm/llm/src/types.ts:30`、`packages/api/remotes/src/remote-events.ts:47`） | 复用 | — |
| 本机缓存目录路径解析 | `dshCachePath()`（`packages/util/home-paths/src/index.ts:170`） | 复用 | — |
| 定时拉取 + single-flight 参考模式 | `ModelListingCache`（`packages/llm/llm-deepseek/src/listing-cache.ts:165-201`） | 参考新写 | 它是 DeepSeek 专用内存缓存，不含按用户磁盘缓存、退避探测与企业事件联动 |
| 沙箱后端探测链与结果缓存 | `LocalSandboxProvider#selectedRunner`（`packages/sandbox/sandbox-local/src/index.ts:160-167,267`） | 复用 | 通过 `SandboxProvider#activeBackend()` 公开只读访问 |

## 可观测性

值班或内网运维排查时最常问的 3 个问题：

1. 客户端为什么拉不到模型列表——是网络不通、认证失效还是内置 key 配置错了？
2. 退避探测和定时拉取是否正常工作，恢复后有没有及时拿到新模型？
3. 用户发消息被拒后有没有触发重拉，或者离线缓存文件有没有损坏？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `intranet.sync.failed`（`warn`，含 `reason`、`code`、`httpStatus`、`attempt`、`nextDelayMs`；不含令牌、内置 key、网关 URL） | 日志 | 问题 1、2 | `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts` | R42、R44、R48 |
| `intranet.sync.completed`（`info/debug`，含 `reason`、`modelCount`、`changed`、`usedCache`；不含令牌和地址） | 日志 | 问题 2、3 | `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts` | R41、R42、R43、R45 |
| `intranet.cache.corrupted`（`warn`，含 `userId` 脱敏摘要与错误码，不含文件内容） | 日志 | 问题 3 | `packages/llm/dsh-llm-intranet-sync/src/model-cache.ts` | R48 |
| `intranet.capability.invalid`（`warn`，含 `modelId`、`field`） | 日志 | 问题 1 | `packages/llm/dsh-llm-intranet-sync/src/index.ts` | R53 |
| 客户端本地诊断报告 `IntranetReport`（诊断导出，新增 `sandbox.backend`，脱敏导出） | 日志 | 问题 1 | `packages/client/ui-settings-intranet/src/index.ts:80-116` | R76 |

本模块运行在客户端 Host 进程中，不接集中指标系统，无独立服务端告警规则（服务端网关错误率告警归 `enterprise-server`）。

## 没定、但不改结构的点

- `probeInitialBackoffMs` 的默认初始值（当前暂定 5000 ms，可经 `Config` 调整，不改退避上限规则）。
- `IntranetSection` 中“沙箱”卡片的展示顺序（放在“网络”与“网关”之间或“网关”之后）。

## intranet-gateway-D7 部署变更：域名接入后的 DNS 解析失败诊断与回退（变更请求 2026-12-11 追加）

- 需求：R120（变更请求 2026-12-11 追加，详见 requirements.md 末节）
- 边界：本节追加部署层诊断口径与两处小代码改动：`dsh-llm-intranet-sync` 新增 `INTRANET_DNS_RESOLUTION_FAILED` 错误分类（`packages/llm/dsh-llm-intranet-sync/src/discovery.ts` 的 `isDnsResolutionFailure`），`ui-settings-intranet` 内网诊断页新增 DNS 归类与 8 语言 `diagnosis.dns` 文案（`packages/client/ui-settings-intranet/src/index.ts` 的 `DNS_DIAGNOSIS_CODES`、`src/client/locales.ts`）；其余发现、拉取与推理链路全部复用既有 D1–D6 机制。

### 调用链

```
内嵌 gatewayBase=https://harness.jz/v1（DNS A 记录 harness.jz -> 10.128.4.9，见 enterprise-server-D7）
  -> 模型列表拉取域名解析失败（getaddrinfo 类“名称解析失败”）
    -> dsh-llm-intranet-sync 抛出 code=INTRANET_DNS_RESOLUTION_FAILED（新增错误分类）
      -> 既有 D3 退避探测 + R48 上次成功列表缓存回退 + R49 免死模型提示
        -> 内网诊断页按 DNS_DIAGNOSIS_CODES 归类为 dns，展示 8 语言 diagnosis.dns 文案（不回显网关 URL 与凭据）
```

### 改什么

- 两处小代码改动：① `dsh-llm-intranet-sync` 的 `probeIntranetModels` 在 `isDnsResolutionFailure` 命中时抛 `code='INTRANET_DNS_RESOLUTION_FAILED'` 的 `LlmError`，使域名解析失败可与其他网关故障区分（退避探测、R48 缓存回退、R49 免死模型提示均沿用既有 D3/D4 机制）；② `ui-settings-intranet` 内网诊断页按 `DNS_DIAGNOSIS_CODES`（`INTRANET_DNS_RESOLUTION_FAILED`、`ENOTFOUND`、`EAI_AGAIN`、`EAI_NONAME`、`ERR_NAME_NOT_RESOLVED`）归类为 `dns` 诊断项，新增 8 语言 `diagnosis.dns` 文案，直接把“名称解析失败”归因为 DNS 侧问题（A 记录缺失、终端未用内网 DNS、试点 hosts 被改），排查指向 `enterprise-server-D7` 的 DNS 模板；客户端侧不新增任何写死的 IP 兜底地址（R33、R115）。

### 契约

- 诊断信息沿用既有脱敏规则：错误消息与诊断报告不含网关 URL、用户令牌与内置 key。

### 数据与迁移

无数据变更。

