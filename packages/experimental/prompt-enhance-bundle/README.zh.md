---
description: "在插件页启用一键提示词增强的输入框控件。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-prompt-enhance-bundle

[English](README.md) | 中文

## 概述

添加一个输入框按钮，通过一次辅助模型调用把当前草稿改写成更清晰的提示词。在 Web 或桌面插件页启用「提示词增强」；出厂 profile 默认关闭。该控件跟随默认模型路由，只编辑草稿，绝不执行其中的任务。草稿未变时整体替换为一次撤销步骤；调用期间被编辑的草稿绝不会被静默覆盖。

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

打开插件页并启用「提示词增强」。打开会话后，提交按钮前会出现一个工具条按钮。点击它把去除首尾空白的草稿发送给模型，并用改写后的提示词替换草稿。调用期间草稿发生变化时，控件保留用户文本并提供「仍然替换」或「放弃」。禁用该 bundle 会移除控件并取消任何进行中的请求。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者细节 — 点击展开</summary>

bundle patch 以默认的 `maxInputChars`、`maxOutputTokens` 和 `timeoutMs` 插入 `client-ui-prompt-enhance` 插件。[GUI 消费者](../client-ui-prompt-enhance/README.zh.md)负责 Slot 注册、草稿修订号守卫和辅助模型请求；生成的 Remote 贡献仅在 bundle 启用时挂载。bundle 自身不添加任何面向模型的贡献。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

[提示词增强消费者](../client-ui-prompt-enhance/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

间接影响来自 [GUI 消费者](../client-ui-prompt-enhance/README.zh.md#model-experience)负责的一次辅助请求；bundle 只组合可开关的插件，自身不添加任何模型上下文。

#### KV Cache 效果

bundle 不贡献任何模型可见内容；辅助调用的缓存行为由 [GUI 消费者](../client-ui-prompt-enhance/README.zh.md#model-experience)描述。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 增强需要一个活跃会话来记录模型可见的调用；没有会话时控件报告「会话不可用」失败。
- 改写可能改变草稿的结构或措辞。单次点击把整个草稿作为一个撤销步骤替换；调用期间被编辑的草稿绝不会被静默覆盖。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>供维护者参考的工作上下文 — 点击展开</summary>

无。

</details>
