---
description: "从指定内网网关发现模型名称，并在无法发现模型时保留兜底名称。"
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-intranet-sync

[English](README.md) | 中文

## 概述

在麒麟应用中使用内网网关的模型列表，无需访问公共模型目录。模型发现使用你配置的网关地址和密钥。网关不可达或未返回模型时，配置的兜底名称仍可选择；实际推理仍然需要网关。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

在提供 `llm` 服务的 Cordis 组合中启用此可选插件。麒麟版包含此包，但不启用示例网关；此包是插件，不是可安装的配置组合包。

### 最小配置

在配置目录的 `cordis.patch.yml` 中添加以下列表补丁，并将示例地址和密钥替换为实际部署值。它会将此插件插入已有组合。

```yaml
- insert:
    - id: dsh-llm-intranet-sync
      name: '@deepseek-ai/dsh-llm-intranet-sync'
      config:
        baseUrl: 'http://192.168.1.100:8000/v1'
        apiKey: 'example-key'
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `baseUrl` | 必填 | 网关基础地址；模型发现使用其 `/v1` 路径下的 `/models`。 |
| `apiKey` | 必填 | 模型发现与推理使用的 Bearer 凭据；可用 `!!js` 表达式读取部署方环境变量。 |
| `fallbackModels` | `['deepseek-r1', 'deepseek-v3']` | 模型发现失败或返回空列表时使用的模型名称。 |
| `discoveryTimeoutMs` | `3000` | 完整模型列表请求的截止时间。 |
| `providerId` / `displayName` | `intranet-gateway` / `企业内网大模型服务` | 唯一路由 id 与选择器标签。 |
| `models` | `[]` | 显式模型能力，覆盖发现结果并添加未列出的模型；使用 pi-ai 模型字段。 |
| `defaultContextWindow` / `defaultMaxTokens` | `131072` / `16384` | 仅在模型发现与显式模型字段均未提供时使用的容量。 |
| `headers` | `{}` | 模型发现与推理使用的部署请求头。 |

对于已有的配置项，使用按 id 定位的列表补丁，并提供完整的替换 `config`；[配置补丁规则](../../boot/app-boot/README.zh.md#use-this-package)说明替换和插入方式。顶层 `plugins:` 对象不是配置补丁列表。

共享的 [pi-ai 适配器](../llm-pi-ai/README.zh.md)保留工具定义、流式工具调用、工具结果历史与用量；当 `models[].input` 包含 `image` 且 Host 提供附件服务时，支持图片输入。网关披露的容量会保留，显式 `models` 字段优先。id 包含 `r1` 或 `reasoner` 的模型默认使用 DeepSeek 推理兼容设置，显式配置可覆盖。对于 `/models` 仅返回名称的网关，请按实际部署配置容量与能力。

模型发现失败会记录带错误码的警告，并保留配置的兜底名称；无效端点或凭据配置会拒绝启用。现有 `llm.discoverModels` 操作返回网关元数据，不修改配置或当前路由，命名空间为 Loader 配置项 id，直接挂载时为 `dsh-llm-intranet-sync`；它不能把已配置凭据发送到其他端点。超时使用 `INTRANET_DISCOVERY_TIMEOUT`，空目录使用 `INTRANET_DISCOVERY_EMPTY`，调用方取消使用 `ABORTED`，其他列表失败使用 `DISCOVERY_FAILED`；HTTP 失败保留 `failure.status`。重新加载插件即可采用刷新后的目录。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>模型发现与提供方注册</summary>

Cordis 在此插件及 `llm` 就绪后启动模型发现。插件校验 pi-ai profile，并通过 [LLM（大语言模型）服务](../llm/README.zh.md)注册适配器；每个准备好的请求捕获适配器元数据与传输。卸载会取消并等待待处理的模型发现，并撤销路由与发现操作。端点规范化及能力合并见[实现代码](src/index.ts)。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Cordis 配置](../../../docs/cordis-primer.zh.md)解释插件组合。
- [配置启动](../../boot/app-boot/README.zh.md)负责加载用户补丁。
- [LLM 服务](../llm/README.zh.md)负责模型路由和请求。

-----

<a id="model-experience"></a>
## 模型体验

### 内网模型发现

#### 模型看到的内容

模型发现响应改变 `intranet-gateway` 下可选择的模型 id；此插件不添加提示词、工具或会话消息。

#### Token 影响

模型发现和兜底名称不增加输入 token；实际用量由所选模型的请求决定。

#### KV Cache 影响

模型发现不修改已有请求前缀。选择其他模型或端点可能影响缓存可用性，具体由网关决定。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- 模型发现在插件激活时执行，不轮询后续目录变化；修改网关配置后应重新加载插件或重启 Host。
- 每个活跃插件都需要唯一的 `providerId` 和 Loader 配置项 id；其他注册会失败，不会替换已有提供方。
- 兜底名称是目录元数据，不是已下载的模型权重。即使列表中显示模型名称，不可达的网关也无法执行推理。

<a id="dev-note"></a>
### 开发备注

Loader 组合检查使用 mock 网关响应；具体部署的认证和推理需要针对该网关验证。
