# 实施步骤 —— intranet-gateway（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S35 `dsh-llm-intranet-sync` 改读 `enterpriseConfig` 与 `enterpriseIdentity` 并删除手动凭据字段

- 状态：做完
- 类型：入口
- 依赖：S16、S27
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/package.json`
  - `packages/llm/dsh-llm-intranet-sync/tsconfig.json`
  - `packages/llm/dsh-llm-intranet-sync/src/config.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/discovery.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/index.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts`
- 需求：R34、R42、R48
- 用例：intranet-gateway-T1、intranet-gateway-T2、intranet-gateway-T3、intranet-gateway-T4
- 方案：intranet-gateway-D1
- 做完的标准：intranet-gateway-T1～T4 及同包全部测试通过；`Config` 拒绝 `baseUrl`、`apiKey`、`fallbackModels`、`models` 并报出字段名，同步更新 `discovery.ts` 参数签名与 `loader-composition.spec.ts` 配置入参；`pnpm run typecheck` 通过。

## S36 请求双凭据（用户令牌 + `X-DSH-Client-Key`）、401 续期重发、SSE 流错误提取与模型能力合并

- 状态：做完
- 类型：入口
- 依赖：S29、S35
- 预计会改的文件：
  - `packages/llm/llm/src/types.ts`
  - `packages/llm/llm/src/index.ts`
  - `packages/llm/llm-pi-ai/src/discovery.ts`
  - `packages/llm/llm-pi-ai/src/provider-support.ts`
  - `packages/llm/llm-pi-ai/src/adapter.ts`
  - `packages/llm/llm-pi-ai/src/stream.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/discovery.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/index.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
  - `packages/llm/llm-pi-ai/tests/adapter.spec.ts`
- 需求：R11、R24、R34、R46、R53
- 用例：intranet-gateway-T11、intranet-gateway-T12、intranet-gateway-T13、intranet-gateway-T14、intranet-gateway-T15、intranet-gateway-T36、intranet-gateway-T37、intranet-gateway-T38、intranet-gateway-T39
- 方案：intranet-gateway-D2、shared-D1、shared-D3
- 做完的标准：intranet-gateway-T11～T15 与 T36～T39 单测通过；推理与发现均携带双凭据，未吐出首块前收到 401 `token_expired`/`unauthorized` 经闭包 `usedToken` 续期后自动重发 1 次；`LlmRuntime#discoverModels` 透传 `reasoning`，`readListing` 对非法 `maxOutputTokens` 回调告警，`configuredModels` 去掉写死的 `"内网 "` 前缀；`llm-pi-ai` 捕获 SSE 流内 `'error' in chunk`；`registerModelDiscovery` 将未登录/过期映射为鉴权错误。

## S37 插件启动、登录拉取与退出撤销模型

- 状态：做完
- 类型：入口
- 依赖：S27、S30、S36
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/index.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
- 需求：R28、R41、R47
- 用例：intranet-gateway-T6、intranet-gateway-T7、intranet-gateway-T8、intranet-gateway-T9、intranet-gateway-T10
- 方案：intranet-gateway-D3
- 做完的标准：intranet-gateway-T6、intranet-gateway-T7、intranet-gateway-T8、intranet-gateway-T9、intranet-gateway-T10 单测通过；未登录不发请求且 `IntranetAdapter#listModels()` 返回 `[]`（不抛 `NO_ADAPTER`、不产生 `catalog.failures`），已登录启动与登录事件立即拉取并做 single-flight 去重（`catalogStatus` 首次转为 `'ok'` 时即使 0 模型也发出 `llm/models-updated`），退出登录立即清空目录、发出 `llm/models-updated` 并丢弃在途晚到响应。

## S38 按固定间隔定时拉取模型列表

- 状态：做完
- 类型：入口
- 依赖：S37
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
- 需求：R42、R43、R44、R48
- 用例：intranet-gateway-T16、intranet-gateway-T17、intranet-gateway-T18、intranet-gateway-T19、intranet-gateway-T20
- 方案：intranet-gateway-D3
- 做完的标准：intranet-gateway-T16、intranet-gateway-T17、intranet-gateway-T18、intranet-gateway-T19、intranet-gateway-T20 单测通过；按 `refreshIntervalMs` 单活定时拉取，仅在模型列表实质变化时发出 `llm/models-updated`，失败保留当前列表并记不含令牌与 key 的警告日志，与在途请求或手动刷新并发时复用同一次拉取。

## S39 网关不可用时按退避间隔探测与恢复重拉

- 状态：做完
- 类型：入口
- 依赖：S37
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
- 需求：R42、R44、R46、R47
- 用例：intranet-gateway-T21、intranet-gateway-T22、intranet-gateway-T23、intranet-gateway-T24、intranet-gateway-T25
- 方案：intranet-gateway-D3
- 做完的标准：intranet-gateway-T21～T25 单测通过；唯一 `syncTimer` 统一调用 `sync()`（共享在途 Promise，按结果选择正常或退避间隔）；收到 401 `token_expired`/`unauthorized` 在 `sync()` 内续期成功后立即重发 1 次并恢复正常定时器（不死锁停摆），收到 401 `client_key_invalid` 置 `catalogStatus` 为 `'invalid-client-config'` 并停止重试。

## S40 推理返回模型不存在或未授权时立即重拉

- 状态：做完
- 类型：入口
- 依赖：S37
- 预计会改的文件：
  - `packages/llm/llm-pi-ai/src/stream.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/index.ts`
  - `packages/llm/llm-pi-ai/tests/adapter.spec.ts`
  - `packages/llm/llm-pi-ai/tests/auth.spec.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
- 需求：R15、R45
- 用例：intranet-gateway-T26、intranet-gateway-T27、intranet-gateway-T28、intranet-gateway-T29、intranet-gateway-T30
- 方案：intranet-gateway-D4
- 做完的标准：intranet-gateway-T26、intranet-gateway-T27、intranet-gateway-T28、intranet-gateway-T29、intranet-gateway-T30 单测通过；`packages/llm/llm-pi-ai/tests/adapter.spec.ts` 与 `packages/llm/llm-pi-ai/tests/auth.spec.ts` 回归通过；403 `model_not_permitted` 与 404 `model_not_found` 归类为 `MODEL_NOT_FOUND` 并触发 single-flight 立即重拉，5xx 与超时不触发重拉。

## S41 按用户保存与回退上次成功模型列表

- 状态：做完
- 类型：入口
- 依赖：S37
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/package.json`
  - `packages/llm/dsh-llm-intranet-sync/tsconfig.json`
  - `packages/llm/dsh-llm-intranet-sync/src/model-cache.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
- 需求：R28、R48、R49
- 用例：intranet-gateway-T31、intranet-gateway-T32、intranet-gateway-T33、intranet-gateway-T34、intranet-gateway-T35
- 方案：intranet-gateway-D3
- 做完的标准：intranet-gateway-T31～T35 单测通过；校验 `userId` 字符集后按用户分文件以 `0600` 权限原子写入，列表未变时不重复广播 `llm/models-updated`；首次拉取失败有缓存置 `'cached'`、无缓存或损坏置 `'never-fetched'` 且目录为空。

## S42 Host 刷新模型 Remote（`intranetModels.refresh` / `catalogStatus`）与客户端挂载

- 状态：做完
- 类型：入口
- 依赖：S37
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/package.json`
  - `packages/llm/dsh-llm-intranet-sync/tsconfig.json`
  - `packages/llm/dsh-llm-intranet-sync/src/index.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`
  - `packages/typert/protocol/src/index.ts`
  - `packages/api/remotes/package.json`
  - `packages/api/remotes/tsconfig.client.json`
  - `packages/api/remotes/src/client/index.ts`
  - `packages/experimental/liveshare/package.json`
  - `packages/experimental/liveshare/tsconfig.json`
  - `packages/experimental/liveshare/src/endpoint-classification.ts`
  - `scripts/gen-cordis-catalog.ts`
  - `packages/extensions/tool-cordis/src/api-catalog.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
  - `packages/api/remotes/tests/remote-events.host.spec.ts`
- 需求：R43、R47、R48
- 用例：intranet-gateway-T41、intranet-gateway-T42、intranet-gateway-T43、intranet-gateway-T44、intranet-gateway-T45
- 方案：intranet-gateway-D3、shared-D5
- 做完的标准：intranet-gateway-T41～T45 单测通过；`dsh-llm-intranet-sync/package.json` 导出 `./typert` 与 `./remote`（通过 `check-workspace-constraints`），`api/remotes` 客户端 `$mount(intranetModelsRemote)`，`liveshare` 登记 `'intranetModels/refresh': 'owner-only'`，`pnpm run build:artifacts`、`verify-cordis-catalog` 与 `pnpm run typecheck` 通过。

## S43 发布组合默认挂载 `dsh-llm-intranet-sync` 并对齐诊断 `discoveryNamespace` 与 `providerId`

- 状态：做完
- 类型：入口
- 依赖：S32、S42
- 预计会改的文件：
  - `packages/bundle/web-app/cordis.patch.yml`
  - `packages/bundle/web-app/package.json`
  - `scripts/product-package-policy.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts`
- 需求：R20、R33、R34、R40、R46、R47
- 用例：intranet-gateway-T46、intranet-gateway-T47、intranet-gateway-T48、intranet-gateway-T49
- 方案：intranet-gateway-D1、shared-D7
- 做完的标准：intranet-gateway-T46～T49 与 `loader-composition.spec.ts` 全部通过；`web-app`（桌面与 Web 共用，已在 `S32` 挂载 `dsh-identity-enterprise`）默认挂载 `dsh-llm-intranet-sync`，`ui-settings-intranet` 同时显式配置 `discoveryNamespace: llm-intranet-sync` 与 `providerId: intranet`（断言探测可达不报 `not-configured`）；从 `scripts/product-package-policy.ts` 移除 `dsh-llm-intranet-sync` 旧 `optional` 声明使 `verify-product-use` 通过；`headless`、`sdk`、`sdk-minimal`、`acp` 保持不挂载。

## ~~S56~~ 内网诊断页报告与展示当前沙箱隔离方式（第二批）

按 RL-28/RL-29 将第二批步骤排至第一批收口 `S71` 之后，由 `S85` 承接。

## ~~S70~~ `dsh-llm-intranet-sync` 消费系统策略 `lockedGatewayBase` 与 `allowedModelIds`（第二批）

按 RL-28/RL-29 将第二批步骤排至系统策略服务步骤 `S75` 之后，由 `S79` 承接。

## S79 `dsh-llm-intranet-sync` 消费系统策略 `lockedGatewayBase` 与 `allowedModelIds`（第二批）

- 状态：做完
- 类型：入口
- 依赖：S41、S75
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/src/index.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
- 需求：R85
- 用例：intranet-gateway-T56、intranet-gateway-T57、intranet-gateway-T58、intranet-gateway-T59
- 方案：intranet-gateway-D6、shared-D9
- 做完的标准：intranet-gateway-T56～T59 单测通过；可选注入 `ctx.get('systemPolicy')` 时，`lockedGatewayBase` 覆盖网关基址，`allowedModelIds` 过滤发现结果与离线缓存列表（交集为空返回 `[]` 且不报错），对策略外模型发起 `prepareCall`/`stream` 立即抛 `LlmError(..., 'MODEL_NOT_FOUND')` 且不发网络请求。

## S85 内网诊断页报告与展示当前沙箱隔离方式（第二批）

- 状态：做完
- 类型：入口
- 依赖：S43、S84
- 预计会改的文件：
  - `packages/client/ui-settings-intranet/package.json`
  - `packages/client/ui-settings-intranet/tsconfig.json`
  - `packages/client/ui-settings-intranet/src/types.ts`
  - `packages/client/ui-settings-intranet/src/index.ts`
  - `packages/client/ui-settings-intranet/src/client/IntranetSection.tsx`
  - `packages/client/ui-settings-intranet/src/client/locales.ts`
  - `packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts`
- 需求：R34、R46、R76
- 用例：intranet-gateway-T51、intranet-gateway-T52、intranet-gateway-T53、intranet-gateway-T54
- 方案：intranet-gateway-D5、shared-D11
- 做完的标准：intranet-gateway-T51～T54 与 `diagnostics.host.spec.ts` 全部通过；消费 S84 实现的 `SandboxProvider#activeBackend()` 与 `SandboxBackendName`，补齐 8 语种字典，导出报告不含用户令牌、内置 key 和网关地址。
