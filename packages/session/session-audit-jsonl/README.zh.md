---
description: "本地 JSONL 安全审计日志插件，记录身份认证、模型调用、命令执行、文件写入、审批、插件变更与策略变更事件。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-audit-jsonl

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-session-audit-jsonl` 监听运行时的身份认证、模型调用、Shell 工具、文件写入、审批、插件操作与策略更新事件，并将每条事件作为一行 JSONL 记录写入 `~/.dsh/audit/audit.jsonl`。

写入按文件路径严格串行排队，在 POSIX 上收紧为仅所有者可访问权限，并在磁盘 I/O 出错时与对话执行隔离。Shell 命令会在落盘前脱敏凭据，`includeConversationBody` 默认保持为 `false`。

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

在需要本地安全审计日志的配置（`web-app`、`headless`）中挂载 `@deepseek-ai/dsh-session-audit-jsonl`。写入磁盘的每一行都是 UTF-8 JSON 对象，包含 `ts`（UTC ISO 8601）、`username`（已登录企业用户名或 `null`）、`kind` 以及白名单裁剪后的 `detail`。

### 配置项

```yaml
- id: session-audit-jsonl
  name: '@deepseek-ai/dsh-session-audit-jsonl'
  config:
    includeConversationBody: false
    filePath: ~/.dsh/audit/audit.jsonl
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `includeConversationBody` | `false` | 严格布尔开关；为 `true` 时在 `model_call` 记录中附带用户直接输入 `prompt`（`source.kind === 'user'`）与模型 `response`。修改该值会触发插件热重载 |
| `filePath` | `dshHomePath('audit', 'audit.jsonl')` | 目标 JSONL 文件路径；POSIX 上自动创建 `0700` 目录并将审计文件收紧为 `0600` |

### 审计事件分类

| `kind` | 事件来源 | 记录字段 |
|---|---|---|
| `auth` | `enterprise-identity/signed-in`、`enterprise-identity/signed-out`、`authorization/settled` | 登录/登出用户名与原因，或白名单 `{ action, provider, credentialRef, outcome }` |
| `model_call` | `session/event`（`request/header`、`user/message`、`assistant/message`、`turn/end`） | `sessionId`、`turn`、`step`、`provider`、`model`、`usage`、`interrupted`、失败回合错误码以及可选正文 |
| `shell_command` | `tools/result`（`bash`、`pwsh`） | `sessionId`、`callId`、`toolName`、经凭据脱敏的 `command`、`isError` |
| `file_write` | `tools/result`（`write`、`edit`、`apply_patch` 及写操作 `str_replace_editor`） | `sessionId`、`callId`、`operation`、`path`、`isError`（不含文件内容） |
| `approval` | `session/event`（`approval/asked`、`approval/decided`） | `sessionId`、`approvalId`、`toolName`、`callId`、`outcome` |
| `plugin_change` | `plugin-manager/operation`（`phase === 'settled'`） | `reason`、`target`、`enabled`、`version`、`changed`、`errorCode` |
| `policy_change` | `permission/preset`、`settings/document-updated`、`app-boot/config-reload` | `source`、`preset` 或 `ns`、`revision`、`sessionId` |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部结构 —— 点击展开</summary>

本节展示包内源码模块划分；可观察行为已在[使用本包](#use-this-package)完整说明。

### 源码分布

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | Schemastery `Config`、`SessionAuditJsonlService`、事件订阅、路由回填与卸载刷盘 |
| [`src/extractors.ts`](src/extractors.ts) | 工具结果、文件写操作、补丁路径与凭据引用的纯白名单提取器 |
| [`src/redact.ts`](src/redact.ts) | `redactCommandCredentials` 脱敏函数，掩码 Bearer、CLI 参数、环境变量、`user:pass@`、密钥与 JWT |
| [`src/writer.ts`](src/writer.ts) | 进程级按路径串行写入队列、POSIX `0700`/`0600` 权限收紧与 `audit.write.failed`/`recovered` 日志 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Session 子系统](../../../docs/subsystems/session.zh.md) — 核心 `Session` 日志事件与投影模型。

-----

<a id="model-experience"></a>
## 模型体验

### 审计事件订阅

#### 模型可见内容

无。本插件仅在旁路异步观测 `session/event`、`tools/result`、身份认证、插件管理与设置变更事件，不注册任何工具、系统提示词片段或消息。

#### Token 影响

零提示词或输出 token 消耗。开启 `includeConversationBody` 仅将 `user/message` 与 `assistant/message` 文本复制到本地 JSONL 文件，不修改模型载荷。

#### KV Cache 影响

零 KV cache 影响，因为请求头、工具声明与对话消息历史均未被修改。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **本地单文件追加写入不自动轮转** — 记录持续追加至配置的 `audit.jsonl` 路径；日志轮转、归档清理与外发 SIEM 推送不在本包范围内。
- **失败计数仅在进程生命周期内有效** — `droppedCount` 与恢复日志统计当前插件实例生命周期内的写入失败次数，不在重启后持久化累计。
- **Windows 权限依赖宿主 ACL** — `0700`/`0600` 权限收紧仅在 POSIX 文件系统生效，Windows 环境沿用宿主目录 ACL 默认继承策略。

<a id="dev-note"></a>
### 开发备注

抽取逻辑位于 `src/extractors.ts`，失败隔离写入器位于 `src/writer.ts`；热重载行为由 Loader 持有。
