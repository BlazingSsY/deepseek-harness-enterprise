---
description: "通过一次辅助模型调用把输入框草稿改写成更清晰的提示词，并防止静默覆盖。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-prompt-enhance

[English](README.md) | 中文

## 概述

输入框里的一个控件，通过默认路由上的一次辅助模型调用，把当前草稿改写成更清晰、结构更好的提示词。增强只编辑文本，绝不执行草稿里的任务。草稿未变时整体替换为一次撤销步骤；调用期间草稿被编辑时则保留用户文本并在应用前询问。草稿会发送给模型，请求与结果都记录到会话日志。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在插件页启用[提示词增强 bundle](../prompt-enhance-bundle/README.zh.md)；未启用前控件不出现。打开会话后，提交按钮前会出现一个工具条按钮。点击它捕获去除首尾空白的草稿，发送给模型，草稿未变时用改写后的提示词替换草稿。调用期间草稿发生变化时，控件保留用户文本并提供「仍然替换」或「放弃」。插件字段为 `maxInputChars`、`maxOutputTokens` 和 `timeoutMs`；生成的[配置目录](../../../docs/config-catalog.zh.md)拥有它们的完整 schema。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者细节 — 点击展开</summary>

浏览器在 `conversation.input.right` 列表 Slot 里注册一个占用者。组件通过标准的 `useInput` 选择器读取草稿及其修订号，并通过仅在 bundle 启用时挂载的生成 `/remote` 贡献调用 Host。增强会重写整个草稿，因此点击时捕获的修订号在返回时比对：草稿未变调用 `inputActions.setDraft`，草稿已变则进入显式冲突态而非覆盖用户编辑。

Host 侧 `promptEnhance` 控制器继承 `TypertRemoteService`。`enhance` 去除草稿首尾空白、强制 `maxInputChars`、解析活跃会话，并从 `ctx.agentDefaultModel.currentSelection()` 读取路由。它在派发前把确切的系统提示词、包裹后的草稿、路由和 token 上限记为 `plugin:client-ui-prompt-enhance/request` 记录，然后通过 `ctx.llm.prepareCall` 准备一次调用、在 `deadline` 下把流送入 `BlockAssembler`、只接受 `stop` 结束，并在返回前把去空白文本记为 `plugin:client-ui-prompt-enhance/result` 记录。该调用绝不激活或提交给 Agent。失败会省略草稿与提供方响应。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [提示词增强 bundle](../prompt-enhance-bundle/README.zh.md) —— 可开关的组合。
- [会话输入 Slot](../../../docs/subsystems/slots.zh.md) —— 输入框贡献的生命周期。

-----

<a id="model-experience"></a>
## 模型体验

### 辅助增强请求

#### 模型看到什么

模型收到一条固定的系统指令——改写提示词草稿而不执行它——外加一条把去空白草稿置于显式分隔符内的用户消息。控制器记录并派发这些确切值；草稿是要改进的文本，绝不是要运行的任务。路由跟随 `ctx.agentDefaultModel.currentSelection()`，因此与新会话首个请求相同的默认提供方和模型产出该增强。

#### Token 影响

每次点击一次额外模型请求，受 `maxOutputTokens` 和 `timeoutMs` 截止时间约束。它独立于主 Agent 请求，不向 Agent 历史添加任何增强文本或框架。主对话保持其配置的思考模式；模型花费的推理会减少可用于改写提示词的输出预算。

#### KV Cache 影响

不使主请求失效。固定系统指令可在多次调用间共享前缀；包裹后的草稿每次请求不同，因此辅助复用取决于提供方如何框定连续草稿。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 增强需要一个活跃会话来记录模型可见的调用；没有会话时控件报告「会话不可用」失败，而不是派发一条未记录的请求。
- 改写可能改变草稿的结构或措辞。单次点击把整个草稿作为一个撤销步骤替换；调用期间被编辑的草稿绝不会被静默覆盖。
- 不提供流式预览、按选区增强，或过往改写的历史记录。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者细节 — 点击展开</summary>

无。

</details>
