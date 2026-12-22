---
description: "通过已认证的 Remote 提供企业账号操作与实时状态快照。"
kind: "package-reference"
---

# @deepseek-ai/dsh-api-account-controller

[English](README.md) | 中文

## 概述

控制器通过已认证的 `account` Remote 命名空间向 Web 和 Desktop 客户端提供企业身份服务。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)

<a id="use-this-package"></a>
## 使用此包

调用 `startSignIn({ username, password })` 登录企业账号。如果返回状态要求改密，调用 `changePassword({ oldPassword, newPassword })`。用 `cancelSignIn(attemptId)` 取消指定尝试。快照允许重试时，可调用 `retryStartupRefresh()` 续期。

`listNotifications(signal?)` 为已登录账号拉取已发布的客户端通知，未登录时返回空列表。`getState()` 返回当前账号状态。订阅 `watch(signal)` 可获取首个可用快照和后续变更。`getProfile()` 读取缓存的公开资料，完整登录前返回 `null`。账号快照包含公开资料和尝试信息。

弹出退出确认前，调用 `hasRunningAccountTasks()` 检查运行中的任务。`signOut()` 交由身份服务删除本机凭据，并发起后台吊销。

<a id="understand-the-implementation"></a>
## 理解实现

Web 组合为控制器挂载 `enterpriseIdentity` 和 `agents`。`watchExpiry(signal)` 向活跃订阅者送达实时过期通知。Remote 客户端也会收到转发的 `enterprise-identity/session-expired` 和 `enterprise-identity/signed-out` 事件。

<a id="further-exploration"></a>
## 深入探索

身份归属与存储详见[凭据子系统](../../../docs/subsystems/credentials.zh.md)。

<a id="model-experience"></a>
## 模型体验

无，因为账号凭据仅用于身份验证。

#### KV Cache effect

模型请求前缀保持原样。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **账号资料取自最近一次已确定的登录或续期** —— 账号状态反映最近一次成功登录或续期，不包含仍在进行中的尝试。

<a id="dev-note"></a>
### 开发备注

身份服务管理凭据状态和并发尝试顺序。控制器通过 Remote 暴露服务的公开结果。
