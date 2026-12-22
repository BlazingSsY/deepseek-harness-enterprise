---
description: "dsh Web 客户端的「内置插件」设置字典；不再注册已隐藏的设置导航项和标签栏。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-plugins

[English](README.md) | 中文

## 概述

本包保留已隐藏的**内置插件**设置分区所用的浏览器字典；它不再注册设置导航项，也不再声明标签栏。插件配置与管理位于侧栏的插件页，每个官方插件的伴生包把页面注册到那里。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

设置外壳不再渲染**内置插件**分区。请使用侧栏的插件页查看、启用、配置和安装插件。本包保留其 `inject` 约定（仅 `locale`），并在挂载期间注册 `settings.plugins` 字典，使依赖文案在没有任何分区入口渲染时仍可使用。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

浏览器 `apply` 通过归属当前 fiber 的 effect 注册 `settings.plugins` 字典，不再声明 `settings.section` 注册或 `settings.plugins.tab`。分区组件及其样式仍保留在包内并有测试覆盖，但发布插件不会挂载它们。宿主半侧是一个空的 `apply`，只为让本包占一条 Loader 行，客户端模块系统据此送出浏览器半侧。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [ui-settings-plugin-inventory](../ui-settings-plugin-inventory/README.zh.md)——只读插件清单包，同样已从设置导航中隐藏。
- [ui-settings](../ui-settings/README.zh.md)——声明 `settings.section` 的领域基座。
- [ui-plugin-manager](../ui-plugin-manager/README.zh.md)——配置官方插件的插件页。
- [ui-settings-shell](../ui-settings-shell/README.zh.md)、[ui-settings-agent-loop](../ui-settings-agent-loop/README.zh.md)、[ui-settings-subagent](../ui-settings-subagent/README.zh.md)、[ui-settings-web-search](../ui-settings-web-search/README.zh.md)——官方配置页，每个一个伴生包。

-----

<a id="model-experience"></a>
## 模型体验

无，本包是浏览器侧的设置字典界面，不注册任何模型面。

#### KV 缓存影响

无；本包既不组装也不发送提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **已从设置导航隐藏**——插件清单页面仍保留其 Remote 契约，但设置中不再有渲染该标签栏的入口。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
