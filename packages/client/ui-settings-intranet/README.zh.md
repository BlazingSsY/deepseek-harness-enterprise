---
description: "查看本机部署信息，并手动探测已配置的内网模型目录。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-intranet

[English](README.md) | 中文

## 概述

浏览器插件只注册 `settings.intranet` 字典，不再在设置中渲染**设置 → 内网诊断**入口。包内诊断组件和 `intranetDiagnostics.report` Host Remote 仍保留，供直接嵌入和定向使用；报告覆盖运行环境信息与手动模型目录检测，并可在本地预览、导出为 JSON。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

**读取本机信息**收集操作系统、架构、系统版本、Node.js 和可用的 glibc 版本；对 HTTP、HTTPS、通用代理、代理绕过列表及附加 CA，仅报告配置是否存在。**检测内网模型**还会调用已配置的模型发现操作，显示模型数量或分类修复建议。此操作不修改模型配置，也不刷新已启用的路由。

Host 默认使用 `discoveryNamespace: dsh-llm-intranet-sync` 和 `providerId: intranet-gateway`。如果[内网模型插件](../../llm/dsh-llm-intranet-sync/README.zh.md)使用其他 Loader 配置项 id 或路由 id，请覆盖这两个字段。Client 不能提交网关地址或凭据。LiveShare 查看者不能调用此操作；部署诊断仅限所有者使用。探测使用模型发现方的超时设置。

页面预览完整报告，并提供**导出 JSON**。报告不包含接口地址、密钥、代理值、CA 路径、主机名、模型名称或原始上游错误。报告保留在页面内存中，直到被替换或页面关闭；导出通过浏览器下载。取消或关闭页面会中止当前请求。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>Host 收集与 Client 渲染</summary>

Host 服务通过生成的 Remote 暴露 `intranetDiagnostics.report(probe, signal)`，由 `api-remotes` 挂载。`probe: false` 仅读取本机信息，`true` 还会调用已配置的 LLM 模型发现命名空间。结构化错误码转为固定诊断值，由 Client 提供翻译。服务释放会中止并等待待处理的模型发现操作。浏览器入口只注册 `settings.intranet` 字典，不再注册 `settings.section` 配置项；直接挂载组件时仅接收生成的报告操作。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [内网使用](../../../docs/intranet-use.zh.md)说明部署及目标机器检查。
- [内网模型插件](../../llm/dsh-llm-intranet-sync/README.zh.md)负责模型发现、凭据和路由注册。

-----

<a id="model-experience"></a>
## 模型体验

### 部署报告

#### 模型看到的内容

`intranetDiagnostics.report` 操作不提供模型提示或工具。其报告不会添加到对话。

#### Token 影响

收集及导出不消耗模型 token。

#### KV Cache 影响

报告不改变模型请求前缀。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 模型目录可访问不代表推理、工具调用或图像兼容性已得到验证。配置存在不代表代理生效或 CA 有效。FUSE、沙箱支持和打包客户端启动须在目标机器上检查。此页面不会探测这些能力，也不会安装更新。

<a id="dev-note"></a>
### 开发备注

Host 测试覆盖脱敏、显式探测、错误分类和释放；Client 测试覆盖显式操作、预览导出、取消、卸载及通用传输错误文案。

发布的 Client 入口包含打包后的 CSS Modules。包中还包含 `lib/types/` 下由编译器生成的 JavaScript 和类型声明；客户端加载打包后的 `/client` 导出。
