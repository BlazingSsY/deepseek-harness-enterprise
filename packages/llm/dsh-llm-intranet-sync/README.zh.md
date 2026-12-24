---
description: "从内嵌配置指定的企业网关发现并刷新模型。"
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-intranet-sync

[English](README.md) | 中文

## 概述

内网模型目录来自企业网关。Host 在启动时为已登录账号拉取模型，登录成功后也会拉取，随后默认每 3 分钟刷新目录。退出登录会立即清空目录并取消在途的模型发现请求。模型发现和推理均使用当前账号的访问令牌和内嵌的客户端接入 key。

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

在提供 `llm`、`enterpriseConfig` 和 `enterpriseIdentity` 的 Cordis 组合中启用此插件。企业版启动器通过 `enterpriseConfig` 提供网关地址和内嵌模型能力。

### 最小配置

在配置目录的 `cordis.patch.yml` 中添加以下列表补丁来挂载插件。

```yaml
- insert:
    - id: dsh-llm-intranet-sync
      name: '@deepseek-ai/dsh-llm-intranet-sync'
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `discoveryTimeoutMs` | `10000` | 完整模型列表请求的截止时间。 |
| `providerId` / `displayName` | `intranet` / `机载` | 唯一路由 id 与选择器标签。 |
| `refreshIntervalMs` | `180000` | 从刷新成功到下一次定时拉取的间隔，单位为毫秒。 |
| `probeInitialBackoffMs` / `probeMaxBackoffMs` | `5000` / `1800000` | 首次重试的等待时间和最大等待时间，单位为毫秒。每次连续失败后等待时间翻倍，同时受最大等待时间和正常刷新间隔限制。探测成功即更新目录并恢复正常调度。 |
| `defaultContextWindow` / `defaultMaxTokens` | `131072` / `16384` | 仅在模型发现与内嵌模型能力均未提供时使用的容量。 |
| `headers` | `{}` | 模型发现与推理使用的部署请求头。 |

要更新已有配置项，按 id 定位该项并提供完整的替换 `config`。从已有插件设置中删除 `baseUrl`、`apiKey`、`fallbackModels` 和 `models`。见[配置补丁规则](../../boot/app-boot/README.zh.md#use-this-package)。

共享的 [pi-ai 适配器](../llm-pi-ai/README.zh.md)保留工具定义、流式工具调用、工具结果历史和用量。发现时每个模型 id 只保留首条记录。每项能力优先使用网关返回的值，包括图片输入和推理能力显式返回的 `false`；网关未提供图片支持时模型按纯文本处理。缺失或非法的非模态字段先使用内嵌模型的值，再使用配置的默认值。网关提供的描述会去除首尾空白、限制长度，并与模态元数据一同缓存。图片输入需要 Host 提供附件服务。

网关成功返回空列表时清空目录。刷新失败时保留当前账号上一次成功获取的列表。`llm.discoverModels` 探测内嵌配置指定的网关，命名空间为 Loader 配置项 id，直接挂载时为 `dsh-llm-intranet-sync`。探测不会改动当前目录，并拒绝指定其他端点或提供 API key 的请求。超时返回 `INTRANET_DISCOVERY_TIMEOUT`，调用方取消返回 `ABORTED`。HTTP 错误保留状态码和已识别的服务端错误码。

网关拒绝用户令牌时，模型发现和推理可使用同一账号的新令牌重发一次。推理仅在尚未交付内容时重发。模型发现收到 HTTP 401 且错误码为 `client_key_invalid` 时，Host 将目录状态置为 `invalid-client-config`，停止本次登录期间的重试，并提示联系管理员。账号停用时通知身份服务。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>模型发现与提供方注册</summary>

三个服务就绪后，Cordis 激活插件。插件通过 [LLM 服务](../llm/README.zh.md)注册 pi-ai 适配器。并发的目录刷新共享一次拉取。首次成功时发布目录，此后仅在模型列表、名称、描述、上下文窗口、输出上限、输入模态或推理配置变化时发布更新。每个已准备的请求保留其模型配置。卸载会停止定时器，取消并等待待处理的发现请求，同时撤销路由和发现操作。见[实现代码](src/index.ts)。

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

模型发现响应改变 `intranet` 下可选择的模型 id；此插件不添加提示词、工具或会话消息。

#### Token 影响

模型发现不增加输入 token。实际用量来自向所选模型发出的请求。

#### KV Cache 影响

模型发现不修改已有请求前缀。选择其他模型或端点可能影响缓存可用性，具体由网关决定。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- 模型目录保存在内存中，生命周期与插件实例一致。
- 每个活跃插件都需要唯一的 `providerId` 和 Loader 配置项 id；其他注册会失败，不会替换已有提供方。

<a id="dev-note"></a>
### 开发备注

Loader 组合检查使用 mock 网关响应；具体部署的认证和推理需要针对该网关验证。
