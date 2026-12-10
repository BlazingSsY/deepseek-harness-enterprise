---
kind: upgrade-guide
description: "企业版 Web 和桌面端现在需要有效的内嵌客户端配置才能启动。"
---

# 企业客户端启动配置

[English](guide.md) | 中文

## 变更

此前，企业版 Web 和桌面端可以在缺少内嵌客户端配置时加载工作区。现在它们会在插件启动前校验配置。配置缺失或无效时，`dsh web` 返回 HTTP 503，提示用户联系管理员。桌面 Host 将配置文件路径和错误码报告给桌面应用。

包含 `baseUrl`、`apiKey`、`fallbackModels` 或 `models` 的 `dsh-llm-intranet-sync` 补丁会校验失败。插件读取企业配置和身份服务，默认提供方 id 为 `intranet`。

## 迁移

1. 提供安装目录中的 `resources/runtime/enterprise/enterprise.json`。从源码启动时，使用 `apps/desktop/enterprise.local.json`，或将 `DSH_DESKTOP_ENTERPRISE_CONFIG` 指向私有配置文件。JSON 文件的 `schema` 为 `1`，`authBase` 和 `gatewayBase` 为 HTTPS 地址，`clientKey` 为非空字符串。可选的 `models` 数组用于声明模型能力。删除已有的 `defaultModel` 字段。构建 Linux 安装包时，每次打包都必须提供配置，复用已制备运行时时也要提供。见 [Linux 打包输入](../../../kylin-releases.zh.md)。
2. 如需在安装后更换地址，在 `/etc/dsh-kylin/deploy.yml` 中设置 `authBase` 或 `gatewayBase`。密钥仍保存在内嵌文件中。HTTPS 地址中不得包含用户信息、查询参数或片段。
3. 从 `cordis.patch.yml`、用户主目录补丁或覆盖补丁中的 `dsh-llm-intranet-sync` 配置项移除这四个字段。将模型能力元数据移到 `enterprise.json`，并将显式引用旧默认提供方 `intranet-gateway` 的位置改为 `intranet`。
4. 重新启动桌面端或 `dsh web` 并打开工作区。如启动时报告 `missing` 或 `invalid`，修正报告中指出的文件，然后重新启动。
