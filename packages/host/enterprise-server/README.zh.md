---
description: "企业后台的 SQLite 启动、认证和凭据管理。"
kind: "package-reference"
---

# @deepseek-ai/dsh-enterprise-server

[English](README.md) | 中文

## 概述

运行企业 HTTP 服务：SQLite 启动、健康检查、登录、令牌续期与轮换、改密、模型目录和中文管理页面共用同一监听端口。可挂在 [profile 组合包](../../bundle/enterprise-server/README.zh.md)之后，也可挂入自建 Host 组合。只有在初始化全新数据库时才需要引导管理员凭据。

## 目录

- [使用此包](#use-this-package)
- [HTTP 接口](#http-interface)
- [数据库启动与 schema](#database-startup-and-schema)
- [管理页面](#administration-page)
- [令牌清理](#token-cleanup)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

本服务在提供 `webServer` 和 `timer` 的 Host 中激活。[profile 组合包](../../bundle/enterprise-server/README.zh.md)持有监听与部署配置；本包持有数据库和 HTTP 行为。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `dbPath` | 必填 | SQLite 数据库文件；POSIX 启动强制目录模式 `0700`、文件模式 `0600` |
| `bootstrapAdminUsername` | `admin` | 全新数据库的初始管理员用户名，兼作初始显示名称 |
| `bootstrapAdminPassword` | 初始化期间必填 | 初始管理员凭据；已初始化的数据库保留现有哈希 |
| `upstreamTimeoutMs` | `30000` | 上游请求截止时间（毫秒） |
| `maxJsonBodyBytes` | `2097152` | JSON 请求最大字节数 |
| `maxCsvBodyBytes` | `10485760` | CSV 上传最大字节数 |
| `cleanupIntervalMs` | `3600000` | 刷新令牌清理间隔 |
| `adminStaticDir` | 随包的 `static/` | 管理页面静态资源目录 |

每个接受字段的完整来源见生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-enterprise-server)。

-----

<a id="http-interface"></a>
## HTTP 接口

健康检查在服务的数据库连接上执行 `SELECT 1`，成功时返回 `200 {"ok":true}`。

向 `POST /auth/login` 发送 JSON 请求，其中 `username` 和密码均为非空字符串。登录成功后，响应包含 `userId`、用户资料和 HS256 访问令牌。`mustChangePassword` 为 `true` 时，访问令牌的权限范围为改密专用；该字段为 `false` 时，权限范围为 `full`，响应还包含刷新令牌。SQLite 存储加盐的 scrypt 密码哈希和刷新令牌的 SHA-256 摘要。

用户名不存在或密码错误时返回 `401 invalid_credentials`。默认情况下，已启用账号连续失败五次后锁定 15 分钟。锁定期间，登录返回 `423 account_locked` 及剩余秒数。已启用账号在锁定到期后用正确密码登录会清除失败计数和过期锁定。已停用账号在锁定期外通过密码校验时，登录返回 `403 account_disabled`。

向 `POST /auth/refresh` 发送包含字符串 `refreshToken` 的 JSON 对象。成功响应包含新的访问令牌和刷新令牌、以 Unix 毫秒表示的到期时间，以及当前用户资料，其中包括 `userId` 和 `mustChangePassword: false`。同一个 SQLite 事务吊销提交的令牌并存储新令牌的摘要。使用同一令牌并发刷新时，最多一次请求能完成轮换。

刷新令牌空闲时间达到 `settings.refresh_ttl_seconds` 设定的期限（默认 30 天）时过期。令牌为空或无法匹配时返回 `401 refresh_token_invalid`，已启用账号的令牌过期或已吊销时也返回该错误码。令牌匹配到停用账号时返回 `403 account_disabled`。缺少 `refreshToken` 或字段值为非字符串时返回 `400 invalid_request`。

`POST /auth/logout` 接收包含非空字符串 `refreshToken` 的 JSON 对象。服务在同一个 SQLite 事务中吊销提交的令牌及该设备仍保留的后继令牌，包括并发刷新生成的后继。退出返回空响应体的 `204`，重复请求、令牌不存在或令牌已过期时也一样。其他设备仍可刷新。`refreshToken` 缺失、为空字符串或为非字符串时返回 `400 invalid_request`。

`POST /auth/change-password` 接受 `Authorization: Bearer <accessToken>` 请求头中的 `full` 或改密专用令牌，以及 JSON 请求体中的非空字符串 `oldPassword` 和 `newPassword`。改密成功时，在同一个 SQLite 事务中存储使用新盐的密码哈希、清除锁定和失败计数、提升账号令牌版本，并吊销该账号原有的刷新令牌。响应返回一套新的完整令牌，`mustChangePassword` 为 `false`。

旧密码校验失败计入与登录共用的锁定计数。锁定期间返回 `423 account_locked` 及剩余秒数。新旧密码相同返回 `400 password_unchanged`。如果验证期间另一次改密已提升令牌版本，当前事务返回 `409 conflict`。

`GET /v1/models` 要求有效的 `X-DSH-Client-Key` 和已启用账号当前有效的 `full` Bearer 令牌。目录返回全员可见、对账号所在部门可见或对该账号单独可见的在线模型。模型按 ID 排序，附带能力和适用的限额。账号没有可见模型时返回空列表。上游路由和凭据只保留在服务端。

-----

<a id="database-startup-and-schema"></a>
## 数据库启动与 schema

本包负责企业后台的 SQLite 数据表和共用 JSON 错误格式。`openEnterpriseDb` 接收数据库路径和初始管理员用户名。数据库版本为零时，需要提供引导凭据。首次事务创建 v1 数据表，写入默认设置，并创建一个已启用且必须修改初始凭据的管理员。配置的用户名同时用作初始显示名称。调用方负责关闭返回的数据库。

磁盘数据库使用 WAL 并启用外键约束。在 POSIX 上，新建数据目录和数据库文件时分别使用 `0700` 和 `0600` 模式。在创建数据库或打开现有数据库之前，启动流程要求直接父目录和现有数据库文件由服务的有效用户 ID 所有，且不向组或其他用户授予权限。同时，启动流程会拒绝这两处的符号链接。

如果路径检查返回 `unsafe-database-permissions`，请将 `dbPath` 指向服务账户拥有的 `0700` 专用目录内的数据库文件，并确保已有数据库是服务账户拥有的普通文件，模式为 `0600`。如果当前目录是共享目录，请将数据库迁移到专用位置。启动流程会保留现有的所有权和权限。

启动流程以只读方式检查已存在文件的 schema 版本，再以可写方式打开。版本不兼容时，会报告磁盘上的版本和程序支持的版本，数据库内容保持原样。

`serializeEnterpriseError` 根据公开错误码选择 HTTP 状态和中文消息。请求无效时可提供服务端定义的字段名，账号锁定时可提供剩余锁定时间的整数秒数。响应仅包含该错误码适用的元数据。

-----

<a id="administration-page"></a>
## 管理页面

打开 `/` 可进入中文管理后台。`POST /admin/api/login` 接受管理员凭据并签发短期访问令牌。首次登录需要通过 `POST /admin/api/change-password` 修改引导密码，该路由也接受完整管理员令牌用于主动改密。管理端认证只签发访问令牌，受保护的管理接口要求账号已启用、具有管理员角色，并持有当前有效的完整令牌。

管理界面是位于 `admin-ui/` 的 React 与 Ant Design 应用。`pnpm run build:enterprise-admin` 对其进行类型检查，并将离线产物写入随仓库跟踪和发布的 `static/`；`pnpm run build` 和 `build:artifacts` 会执行同一步骤。服务端将 `static/` 同时映射到 `/` 和 `/admin/`，其他 `/admin/*` 路径返回应用页面。可用 `adminStaticDir` 指定其他构建产物。监听器在启动时载入文件清单，API 请求独立于页面回退，并用弱 ETag 进行缓存重新验证。

-----

<a id="token-cleanup"></a>
## 令牌清理

服务在启动时及每隔 `cleanupIntervalMs`（默认一小时）执行清理。已吊销的令牌自吊销时起保留七天，已过期的令牌自 `settings.refresh_ttl_seconds` 规定的空闲有效期结束后保留七天。清理失败时写入服务日志。卸载服务会取消定时器、注销路由、等待已开始的凭据校验结束并关闭 SQLite。

-----

<a id="model-experience"></a>
## 模型体验

无，因为该服务在模型请求之外处理 SQLite 启动、HTTP 健康检查和令牌保留。

#### KV Cache effect

这些操作消耗的模型 token 数为零，已缓存的请求前缀保持不变。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 管理员会话没有刷新令牌，访问令牌过期后界面会返回登录页。

<a id="dev-note"></a>
### 开发备注

HTTP 路由处理器位于 `src/http/`，各领域服务位于 `src/services/`，schema 引导位于 `src/db/schema.ts`；`openEnterpriseDb` 与 `EnterpriseDbError` 供 profile 组合包复用导出。
