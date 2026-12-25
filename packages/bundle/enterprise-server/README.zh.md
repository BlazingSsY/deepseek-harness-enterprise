---
description: "使用私有 SQLite 数据库、回环地址或原生 TLS 以及 systemd 运行企业后台 profile。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-enterprise-server-bundle

[English](README.md) | 中文

## 概述

`dsh --profile enterprise-server` 启动 Cordis 定时器、Host WebServer 和[企业数据库服务](../../host/enterprise-server/README.zh.md)。当配置端口上的 `GET /healthz` 返回 `200 {"ok":true}` 时，服务已就绪。

## 目录

- [配置](#configuration)
- [Linux 服务](#linux-service)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="configuration"></a>
## 配置

| 环境变量 | 默认值或含义 |
|---|---|
| `DSH_ENTERPRISE_DB_PATH` | 默认为 `$DSH_HOME/enterprise-server/enterprise.sqlite`。在 POSIX 上，服务账户拥有数据库目录（0700）和文件（0600）。 |
| `DSH_ENTERPRISE_BOOTSTRAP_ADMIN_USERNAME` | 新数据库默认为 `admin`。 |
| `DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD` | 首次启动时提供随机生成的凭据。已初始化的数据库保留现有密码哈希。 |
| `DSH_ENTERPRISE_HOST` | 默认为 `127.0.0.1`。本机 TLS 反向代理使用回环地址，原生 HTTPS 可绑定一个具体的本地网卡地址。 |
| `DSH_ENTERPRISE_PORT` | 两种模式均默认为 `8443`。 |
| `DSH_ENTERPRISE_TLS_CERT`、`DSH_ENTERPRISE_TLS_KEY` | 原生 HTTPS 需要同时配置两个可读的 PEM 文件。证书链以叶证书开头，私钥须与其匹配且未加密。回环 HTTP 省略这两个变量。 |

<a id="linux-service"></a>
## Linux 服务

将 `dsh` 安装在系统服务的命令搜索路径中，并创建 [systemd unit](../../../deploy/enterprise-server/dsh-enterprise-server.service) 指定的服务账户。将 unit 安装到 `/etc/systemd/system/`。把[环境文件示例](../../../deploy/enterprise-server/enterprise-server.env.example)复制到 `/etc/dsh-enterprise-server/env`，设为 root 所有、模式 `0600`，并在其中设置初始凭据。unit 在 `/var/lib/dsh-enterprise-server` 创建模式为 `0700` 的服务账户专用状态目录，并通过 `NODE_OPTIONS=--use-system-ca` 使用系统 CA 证书库。

执行 `systemctl daemon-reload` 和 `systemctl enable --now dsh-enterprise-server.service`。通过 `systemctl is-active dsh-enterprise-server.service` 检查服务，再通过配置的 HTTP 或 HTTPS 监听地址请求 `/healthz`。首次启动成功后，从环境文件移除初始密码并重启服务。通过 `journalctl -u dsh-enterprise-server.service` 查看启动诊断。

<a id="model-experience"></a>
## 模型体验

无。此独立 profile 只挂载定时器、HTTP 监听器和企业数据库服务。

#### KV Cache 影响

启动此 profile 时模型请求次数和模型 token 用量均为零。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **监听器在启动时读取证书和私钥** —— 替换任一文件后需要重启服务。

<a id="dev-note"></a>
### 开发备注

组合声明位于 [`cordis.patch.yml`](./cordis.patch.yml)；[enterprise-server 启动模块](../../bundle/enterprise-server/src/startup.ts)解析调用参数，使 `--help` 不会启动监听器。
