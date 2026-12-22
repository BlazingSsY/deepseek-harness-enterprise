---
description: "为 Host 提供企业认证，为 Client 提供账号视图和生命周期事件。"
kind: "package-reference"
---

# @deepseek-ai/dsh-identity-enterprise

[English](README.md) | 中文

## 概述

此 Cordis 插件提供 `ctx.enterpriseIdentity`，支持企业登录与首次登录改密。插件向 Client 提供不含凭据的账号视图和生命周期事件。

## 目录

- [使用此包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用此包

在提供 `credentials` 和 `enterpriseConfig` 的 Host 中挂载默认导出。插件只向配置的 HTTPS 认证地址发送请求，并拒绝重定向。首次登录改密使用仅保存在内存中的受限令牌。登录成功后，插件通过本机凭据提供方将刷新凭据写入 `$DSH_HOME/.credentials.yaml`，在 POSIX 上以 `0600` 权限保存。密码仅用于当次请求，访问令牌仅保存在内存中。登录时若证书链或主机名校验失败，客户端会报告 `tls-cert-error`，本次登录不会写入凭据。

Host 启动时检查已保存的凭据，并在后台发起续期。网络或 TLS 故障时保留凭据，调用方可以用 `retryStartupRefresh()` 重试。认证服务拒绝刷新凭据时，插件删除该凭据，用户需要重新登录。

访问令牌的剩余有效期不超过 60 秒时，并发的 Host 请求共享一次续期。插件先保存轮换后的刷新令牌和最新资料，再返回新的访问令牌。旧会话的晚到结果会被丢弃。

网关拒绝当前访问令牌时，Host 对 401 尝试续期一次，确认账号停用时直接退出。会话失效时先删除本机凭据，再发出退出通知和会话过期通知。若能取得退出前的用户名，退出通知会携带该用户名。

调用 `signOut()` 后，Host 先删除本机凭据，再通知 Client 并取消运行中的轮次。Host 在后台向服务端提交已删除的刷新令牌以完成吊销。传输失败和 HTTP 5xx 响应会触发重试，间隔从一秒逐步增加到最多一分钟。

`listNotifications(signal?)` 携带 `X-DSH-Client-Key` 与当前访问令牌，从 `{authBase}/notifications` 拉取已发布的客户端通知。收到 401 拒绝时刷新一次并重试；账号停用时直接退出并返回空列表。未登录时同样返回空列表，格式错误的 JSON 会在结果送往客户端之前被拒绝。

从 `@deepseek-ai/dsh-identity-enterprise/types` 导入账号视图和事件声明。从 `@deepseek-ai/dsh-identity-enterprise/provider-id` 导入 `ENTERPRISE_LLM_PROVIDER_ID`，获得可供 Client 使用的统一提供方 ID。

[凭据参考](../../../docs/subsystems/credentials.zh.md#enterprise-identity)介绍转发的通知与 Host 服务。

<a id="model-experience"></a>
## 模型体验

无，因为账号视图和生命周期通知均不进入模型请求或 Session 日志。

#### KV Cache 影响

此包不会改变模型请求前缀。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

<a id="known-limitations-and-deferred-work"></a>

- **待吊销令牌仅存在于当前进程** —— Host 仅在当前生命周期内将其保存在内存中；尚未吊销的令牌由服务端按配置的有效期处理。

<a id="dev-note"></a>
### 开发备注

转发的通知与 Host 服务契约由[凭据子系统](../../../docs/subsystems/credentials.zh.md#enterprise-identity)持有。
