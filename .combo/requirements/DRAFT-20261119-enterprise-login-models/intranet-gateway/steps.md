# 实施步骤 —— intranet-gateway（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S35 `dsh-llm-intranet-sync` 改读 `enterpriseConfig` 并删除手动凭据字段

- 状态：没开始
- 类型：入口
- 依赖：S16
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/src/config.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/index.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
- 需求：R34、R42、R48
- 用例：intranet-gateway-T1、intranet-gateway-T2、intranet-gateway-T3、intranet-gateway-T4
- 方案：intranet-gateway-D1
- 做完的标准：intranet-gateway-T1、intranet-gateway-T2、intranet-gateway-T3、intranet-gateway-T4 单测通过；`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts` 全部通过；`Config` 拒绝 `baseUrl`、`apiKey`、`fallbackModels` 并报出字段名，默认 `refreshIntervalMs` 为 `1_800_000` ms，插件重载后只保留单个定时器。

## S36 请求双凭据（用户令牌 + `X-DSH-Client-Key`）、脱敏发现与模型能力合并

- 状态：没开始
- 类型：入口
- 依赖：S28、S35
- 预计会改的文件：
  - `packages/llm/llm/src/types.ts`
  - `packages/llm/llm-pi-ai/src/discovery.ts`
  - `packages/llm/llm-pi-ai/src/provider-support.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/discovery.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/index.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
  - `packages/llm/llm-pi-ai/tests/adapter.spec.ts`
- 需求：R11、R34、R46、R53
- 用例：intranet-gateway-T11、intranet-gateway-T12、intranet-gateway-T13、intranet-gateway-T14、intranet-gateway-T15、intranet-gateway-T36、intranet-gateway-T37、intranet-gateway-T38、intranet-gateway-T39
- 方案：intranet-gateway-D2
- 做完的标准：intranet-gateway-T11、intranet-gateway-T12、intranet-gateway-T13、intranet-gateway-T14、intranet-gateway-T15、intranet-gateway-T36、intranet-gateway-T37、intranet-gateway-T38、intranet-gateway-T39 单测通过；模型发现与推理请求同时携带 `Authorization: Bearer <accessToken>` 与 `X-DSH-Client-Key`，401 后不降级重试；`probeIntranetModels` 复用导出的 `readBounded`/`readListing`，解析非 2xx 响应体 `error.code` 抛出脱敏且不含网关 URL 的 `IntranetDiscoveryError`，按 `id` 首次出现去重，且 `200 { data: [] }` 正常返回 `[]`（不再抛 `INTRANET_DISCOVERY_EMPTY`）；`IntranetAdapter` 覆写 `listModels`/`providerInfo` 直接读内存快照不调 `accessToken()`；模型能力按网关返回 > 内嵌清单 > 默认值合并，非法能力值记警告日志且不阻断同批其他模型注册。

## S37 插件启动、登录拉取与退出撤销模型

- 状态：没开始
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

- 状态：没开始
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

- 状态：没开始
- 类型：入口
- 依赖：S37
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
- 需求：R42、R44、R46、R47
- 用例：intranet-gateway-T21、intranet-gateway-T22、intranet-gateway-T23、intranet-gateway-T24、intranet-gateway-T25
- 方案：intranet-gateway-D3
- 做完的标准：intranet-gateway-T21、intranet-gateway-T22、intranet-gateway-T23、intranet-gateway-T24、intranet-gateway-T25 单测通过；单活指数退避探测上限不超过 `refreshIntervalMs`，恢复成功即更新目录并切回正常定时间隔，收到 401 停止退避并交由账号模块处理，退出登录时丢弃在途响应并停止所有探测与定时。

## S40 推理返回模型不存在或未授权时立即重拉

- 状态：没开始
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

- 状态：没开始
- 类型：入口
- 依赖：S37
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/src/model-cache.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
- 需求：R28、R48、R49
- 用例：intranet-gateway-T31、intranet-gateway-T32、intranet-gateway-T33、intranet-gateway-T34、intranet-gateway-T35
- 方案：intranet-gateway-D3
- 做完的标准：intranet-gateway-T31、intranet-gateway-T32、intranet-gateway-T33、intranet-gateway-T34、intranet-gateway-T35 单测通过；按 `userId` 分文件以 `0600` 权限原子写入且内容未变时不重复写盘，首次拉取失败时回退缓存并置 `catalogStatus` 为 `cached`（`IntranetAdapter#listModels()` 直接读缓存快照不触发 `accessToken()`，无写死兜底模型），无缓存或文件损坏时目录为空、记警告日志并置 `never-fetched`。

## S42 Host 刷新模型 Remote（`intranetModels.refresh` / `catalogStatus`）

- 状态：没开始
- 类型：入口
- 依赖：S37
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/src/index.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
  - `packages/api/remotes/tests/remote-events.host.spec.ts`
- 需求：R43、R47、R48
- 用例：intranet-gateway-T41、intranet-gateway-T42、intranet-gateway-T43、intranet-gateway-T44、intranet-gateway-T45
- 方案：intranet-gateway-D3
- 做完的标准：intranet-gateway-T41、intranet-gateway-T42、intranet-gateway-T43、intranet-gateway-T44、intranet-gateway-T45 单测通过；`intranetModels.refresh` 未登录返回 `intranet/not-signed-in`，失败返回不含网关地址与 key 的 `intranet/refresh-failed` 并保留当前目录，并发或重复调用复用单次 `GET /v1/models`；`catalogStatus()` 准确反映目录状态；`pnpm run verify-cordis-catalog` 通过。

## S43 发布组合默认挂载 `dsh-identity-enterprise` 与 `dsh-llm-intranet-sync`

- 状态：没开始
- 类型：入口
- 依赖：S27、S35、S37
- 预计会改的文件：
  - `packages/bundle/web-app/cordis.patch.yml`
  - `packages/bundle/web-app/package.json`
  - `apps/desktop/package.json`
  - `packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts`
- 需求：R20、R33、R34、R40、R47
- 用例：intranet-gateway-T46、intranet-gateway-T47、intranet-gateway-T48、intranet-gateway-T49
- 方案：intranet-gateway-D1、shared-D7
- 做完的标准：intranet-gateway-T46、intranet-gateway-T47、intranet-gateway-T48、intranet-gateway-T49 单测通过；`packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts` 全部通过；desktop 与 web-app 组合默认同时挂载 `dsh-identity-enterprise` 与 `dsh-llm-intranet-sync`（`packages/bundle/web-app/package.json` 与 `apps/desktop/package.json` 声明两包依赖，`account-controller` 与 `dsh-llm-intranet-sync` 均成功注入 `enterpriseIdentity` 激活）且补丁不含 `baseUrl`/`apiKey`，headless 与 SDK 组合不挂载，缺少内嵌配置时激活报错，用户补丁重复 `insert` 不注册两个 adapter。

## S56 内网诊断页报告与展示当前沙箱隔离方式（第二批）

- 状态：没开始
- 类型：入口
- 依赖：S55
- 预计会改的文件：
  - `packages/client/ui-settings-intranet/src/types.ts`
  - `packages/client/ui-settings-intranet/src/index.ts`
  - `packages/client/ui-settings-intranet/src/client/IntranetSection.tsx`
  - `packages/client/ui-settings-intranet/src/client/locales.ts`
  - `packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts`
- 需求：R34、R46、R76
- 用例：intranet-gateway-T51、intranet-gateway-T52、intranet-gateway-T53、intranet-gateway-T54
- 方案：intranet-gateway-D5
- 做完的标准：intranet-gateway-T51、intranet-gateway-T52、intranet-gateway-T53、intranet-gateway-T54 单测通过；`packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts` 全部通过；消费 S55 实现的 `SandboxProvider#activeBackend()` 与 `SandboxBackendName`，`IntranetReport` 与诊断页“沙箱”卡片展示对应后端，导出报告不含用户令牌、内置 key 和网关地址。

## S70 `dsh-llm-intranet-sync` 消费系统策略 `lockedGatewayBase` 与 `allowedModelIds`（第二批）

- 状态：没开始
- 类型：入口
- 依赖：S17、S37、S41
- 预计会改的文件：
  - `packages/llm/dsh-llm-intranet-sync/src/index.ts`
  - `packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`
  - `packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
- 需求：R85
- 用例：intranet-gateway-T56、intranet-gateway-T57、intranet-gateway-T58、intranet-gateway-T59
- 方案：intranet-gateway-D6
- 做完的标准：intranet-gateway-T56、intranet-gateway-T57、intranet-gateway-T58、intranet-gateway-T59 单测通过；可选注入 `ctx.get('systemPolicy')` 时，`lockedGatewayBase` 覆盖网关基址，`allowedModelIds` 过滤发现结果与离线缓存列表（交集为空返回 `[]` 且不报错），对策略外模型发起 `prepareCall`/`stream` 立即抛 `LlmError(..., 'MODEL_NOT_FOUND')` 且不发网络请求。
