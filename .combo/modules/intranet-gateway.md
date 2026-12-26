# 内网网关接入（intranet-gateway）

<!-- combo:card
{
  "module": "intranet-gateway",
  "checked_commit": ":/sync application updates and offline plugin sources",
  "checked_at": "2026-11-19",
  "paths": [
    "packages/llm/dsh-llm-intranet-sync",
    "packages/client/ui-settings-intranet",
    "packages/web/web-fetch-http",
    "apps/cli/config/examples/intranet",
    "snapshots/session/intranet-web-fetch"
  ]
}
-->

给内网部署用：客户端从内网 OpenAI 兼容网关同步模型并发起推理，管理员可导出脱敏的连接诊断，智能体可抓取经批准的内网站点。

## 做什么

`dsh-llm-intranet-sync` 在插件激活时请求网关 `/v1/models` 一次，把结果注册为一条推理路由；失败时用兜底模型名（`packages/llm/dsh-llm-intranet-sync/src/index.ts:49-87`）。`ui-settings-intranet` 提供 Host 端诊断服务和设置页，报告只含结构化结论，不含地址、密钥和模型名（`packages/client/ui-settings-intranet/src/index.ts:57-116`）。`web-fetch-intranet` 是 `web_fetch` 的一个 provider，只访问管理员批准的 origin（`packages/web/web-fetch-http/src/intranet-provider.ts:1,24`）。

## 入口

### Cordis 插件 dsh-llm-intranet-sync

- 种类：Cordis 插件（`inject = ['llm']`）
- 代码：`packages/llm/dsh-llm-intranet-sync/src/index.ts`（`apply`，`:49`；`inject` 在 `:106`）
- 做什么：读取 `Config`（`src/config.ts:33-44`：必填 `baseUrl`、`apiKey`；`fallbackModels` 默认 `['deepseek-r1','deepseek-v3']`；`providerId` 默认 `intranet-gateway`；`displayName`、`discoveryTimeoutMs`（3000）、`models`、`defaultContextWindow`（131072）、`defaultMaxTokens`（16384）、`headers`），探测模型后调用 `ctx.llm.registerAdapter([config.providerId], adapter)`（`:87`）注册推理路由

### 模型发现 registerModelDiscovery

- 种类：LLM 服务扩展点
- 代码：`packages/llm/dsh-llm-intranet-sync/src/index.ts:88-100`；探测函数 `probeIntranetModels`（`src/discovery.ts:16`）
- 做什么：以 Loader entry id（默认 `dsh-llm-intranet-sync`）为命名空间响应显式发现请求；只列模型、不改路由；api、provider 或 baseURL 不符时抛 `INVALID_DISCOVERY`；探测错误码有 `INTRANET_DISCOVERY_TIMEOUT`、`INTRANET_DISCOVERY_EMPTY`、`ABORTED`

### Remote 服务 intranetDiagnostics.report

- 种类：Typert Remote（Host 服务）
- 代码：`packages/client/ui-settings-intranet/src/index.ts`（`IntranetDiagnostics#report`，`:80`）；报告类型 `src/types.ts:4-25`
- 做什么：按 `discoveryNamespace`、`providerId` 配置（`:59-62`）生成 `IntranetReport`（`version: 1`），`probe` 为真时才探测网关

### 设置页 settings.section「intranet」

- 种类：Client UI 插槽
- 代码：`packages/client/ui-settings-intranet/src/client/index.ts:31-33`；组件 `src/client/IntranetSection.tsx`
- 做什么：点击后收集诊断，预览并导出 `intranet-diagnostics.json`

### Cordis 插件 web-fetch-intranet

- 种类：Cordis 插件（`inject = ['web','credentials']`），包导出 `./intranet`
- 代码：`packages/web/web-fetch-http/src/intranet.ts`（`apply`，`:38`）；provider `src/intranet-provider.ts`（`id='intranet'`，`:25`）
- 做什么：读取 `origins`（`{origin, apiKeyEnv}[]`，默认空）、`maxResponseBytes`、`maxBodyChars`、`timeoutMs`（`:21-26`），调用 `ctx.web.registerFetchProvider`（`:44`）

## 代码位置

### packages/llm/dsh-llm-intranet-sync

- `src/config.ts`：配置 schema 与网关地址规范化（`gatewayBase`）
- `src/discovery.ts`：单次 `/v1/models` 探测与错误码
- `src/index.ts`：发现结果与 `models` 覆盖合并成模型 profile、注册路由与发现
- `tests/`：模拟网关与插件、Loader 组合测试
- `locale/`：插件元数据多语言

### packages/client/ui-settings-intranet

- `src/index.ts`、`src/types.ts`：Host 端诊断服务与报告类型
- `src/client/`：设置页 React 组件、样式、locales
- `tests/`：`*.host.spec.ts` 测 Host 端，`*.client.spec.ts(x)` 测 Client 端

### packages/web/web-fetch-http（内网部分）

- `src/intranet.ts`：插件入口与配置
- `src/intranet-provider.ts`：approved origin 校验、凭据解析、错误映射
- `src/network.ts`：固定 DNS 解析结果的 undici 传输
- 同包其余文件是公网 fetch，不属于本模块

### 示例与文档

- `apps/cli/config/examples/intranet/`：内网组合 overlay 示例，随 CLI 发布
- `docs/intranet-use.md`：内网部署说明（代理、CA、`NODE_EXTRA_CA_CERTS`）
- `snapshots/session/intranet-web-fetch/`：模型同步与内网抓取的录制会话

## 术语

### gateway base

`gatewayBase()` 规范化后、以 `/v1` 结尾的网关基址（`packages/llm/dsh-llm-intranet-sync/src/config.ts:51-59`）。配置字段 `baseUrl` 可写网关根或 `/v1` 地址。别叫它：笼统的 "base URL"（会和配置字段混淆）

### provider id

推理路由 id，默认 `intranet-gateway`（`config.ts:37`）。别叫它：发现命名空间（Loader entry id，默认 `dsh-llm-intranet-sync`），也别和 web fetch provider 的 `intranet` 混用

### fallback models

发现失败时保留的模型名，只是目录元数据，显示名带 `(离线兜底)`（`src/index.ts:72`）。别叫它：本地模型、离线模型

### 发现（discovery）与注册（registration）

发现只列出网关上的模型，不改变路由（`src/discovery.ts:1`）；注册指 `registerAdapter` 建立推理路由。诊断页的探测属于发现。别叫它：把诊断探测叫"刷新模型"

### approved origin

只含 scheme、host、port 的精确 origin（`packages/web/web-fetch-http/src/intranet-provider.ts:13-17`）。别叫它：白名单 URL、前缀、域名通配

### apiKeyEnv

内网抓取配置里的凭据引用名，每次请求都通过 `ctx.credentials` 重新解析（`intranet-provider.ts:16`）。别叫它：环境变量值、API key 本身

## 决定

### 2026-11-19 模型发现只在激活时执行一次

插件激活时探测一次并注册路由，不轮询；目录变化要 reload 插件或重启 Host（`packages/llm/dsh-llm-intranet-sync/README.md:104`，`src/index.ts:71`）。好处是推理路由稳定、实现简单，代价是网关增删模型后客户端跟不上。状态：有效

### 2026-11-19 发现失败分两类处理

`INVALID_CONFIG`、`INVALID_CREDENTIAL` 让激活失败；其他 `LlmError` 改用 `fallbackModels` 继续注册（`src/index.ts:70-72`）。网关暂时不可达时客户端仍能启动，但列出的模型可能并不存在。状态：有效

### 2026-11-19 apiKey 是激活时校验的静态值

`assertUsableApiKey` 在激活时校验一次，`resolveApiKey` 始终返回这个值（`src/index.ts:52,86`）；显式发现请求可换 key，不能换地址（`:95-98`）。改成按用户令牌需要改这里。状态：有效

### 2026-11-19 诊断报告只给结论，不给原始信息

只报告代理和 CA 是否配置、按结构化错误码分类、不传地址和模型名，Client 不能提交 URL 或凭据（`packages/client/ui-settings-intranet/src/index.ts`）。报告可以直接交给运维，但排障细节要去 Host 日志看。状态：有效

### 2026-11-19 内网抓取只访问 approved origin，固定 DNS，不跟随重定向

`origins` 为空时 provider 不可用；`maxRedirects: 0`；解析结果固定，允许私网和回环，拒绝链路本地和组播；不走代理（`packages/web/web-fetch-http/src/intranet-provider.ts:42,120-123`，`src/network.ts:42`）。防止通过重定向或 DNS 重绑定访问未批准地址。状态：有效

### 2026-11-19 同步插件随包分发但默认不挂载

desktop（`apps/desktop/package.json:58`）与 web-app bundle（`packages/bundle/web-app/package.json:193`）依赖 `dsh-llm-intranet-sync`，但 `packages/bundle/web-app/cordis.patch.yml` 没有挂载它，需部署方写 patch 提供 `baseUrl`、`apiKey`（README `:28`）；诊断页 `ui-settings-intranet` 默认挂载（`cordis.patch.yml:311-312`）。状态：有效

## 现有测试

### intranet-sync.spec.ts

- 位置：`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`
- 覆盖：工具调用流式往返、能力覆盖、图片附件、HTTP 失败用兜底、卸载取消发现、空目录与非法配置、超时与取消
- 怎么跑：`pnpm exec vitest run packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`

### loader-composition.spec.ts

- 位置：`packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts`
- 覆盖：Loader 组合下 success、empty、unavailable、no-llm 四种情况
- 怎么跑：`pnpm exec vitest run packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts`

### diagnostics.host.spec.ts

- 位置：`packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts`
- 覆盖：不探测时不泄露环境变量值、只探测配置的命名空间且只报数量、卸载取消
- 怎么跑：`pnpm exec vitest run packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts`

### components.client.spec.tsx 与 apply.client.spec.ts

- 位置：`packages/client/ui-settings-intranet/tests/components.client.spec.tsx`、`packages/client/ui-settings-intranet/tests/apply.client.spec.ts`
- 覆盖：点击后才收集、预览与导出、卸载取消、重试时隐藏原始错误；在 Web 插件组合中注册、reload、unload
- 怎么跑：`pnpm exec vitest run packages/client/ui-settings-intranet/tests`

### intranet.spec.ts（内网抓取）

- 位置：`packages/web/web-fetch-http/tests/intranet.spec.ts`
- 覆盖：读取私网站点、拒绝未批准 origin、非法配置、每次请求解析凭据、拒绝重定向、DNS 固定、凭据失败不进诊断、大小与超时限制、dispose、Cordis 注册
- 怎么跑：`pnpm exec vitest run packages/web/web-fetch-http/tests/intranet.spec.ts`

### intranet-web-fetch 录制会话

- 位置：`snapshots/session/intranet-web-fetch/`
- 覆盖：同时组合模型同步与内网抓取，断言未批准 origin 被拒
- 怎么跑：`pnpm run test:snapshot -t intranet-web-fetch`

## 改动记录

| 日期 | 改了什么 | 原因 |
|---|---|---|
| 2026-11-19 | 建立卡片 | 企业内网定制版一期需求开始前梳理模块 |
