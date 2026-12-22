---
description: "为 Web 和 Desktop 工作区提供企业登录、首次改密、资料和退出登录。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-account

[English](README.md) | 中文

## 概述

Web 和 Desktop 共用工作区登录界面和设置中的账号页。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用此包

使用企业用户名和密码登录。若账号要求首次改密，填写当前密码、新密码及其确认值后继续。启动续期遇到认证服务不可达时，可以重试已保留的会话，也可以重新登录。

账号页显示用户名、账户名、公司和部门。位于 `shell.trailing` 座位的通知铃铛会在登录后拉取已发布更新，每三分钟轮询一次，打开面板时刷新超过十秒的列表，按账号在本地存储中保存已读标记，并以纯文本渲染通知正文。读取资料失败时可在当前页面重试。点击退出登录会打开确认框，并提示正在运行的任务是否会被中止。

<a id="desktop-onboarding"></a>
### Desktop 登录

Desktop 和 Web 工作区共用登录与改密界面。Host 确认登录后，工作区恢复交互。

<a id="understand-the-implementation"></a>
## 理解实现

账号插件在工作区挡板和设置插槽间共享同一份 `account/watch` 快照。挡板复用工作区模态容器，在等待首帧或需要认证时阻止工作区交互。连接重建期间保留最近确认的快照。

账号页仅在登录后出现。退出或会话过期时关闭已打开的设置面板。账号插件合并并发的资料读取，账号变更后丢弃晚到的资料。

<a id="further-exploration"></a>
## 深入探索

Remote 契约详见[账号控制器](../../api/account-controller/README.zh.md)。身份与存储详见[凭据子系统](../../../docs/subsystems/credentials.zh.md)。

<a id="model-experience"></a>
## 模型体验

无，因为账号凭据仅用于身份验证。

#### KV Cache effect

模型请求前缀保持原样。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **工作区挡板等待首个账号快照** —— Host 送达或失败首帧 `account/watch` 快照前，工作区无法交互。
- **重连时显示最近接受的快照** —— 界面保留最近接受的账号状态，自身不主动探测认证服务。

<a id="dev-note"></a>
### 开发备注

账号插件与工作区挡板和设置页共享同一份 `account/watch` 快照；Remote 契约由[账号控制器](../../api/account-controller/README.zh.md)持有。
