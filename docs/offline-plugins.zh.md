---
description: "为官方插件安装器准备本地 npm 包，并迁移旧离线 ZIP 归档。"
---

# 本地插件包

[English](offline-plugins.md) | 中文

## 概述

插件页通过官方安装器接受 npm 包名、GitHub 仓库、本地目录以及 `.tgz` 等 npm tarball。本地包与其他安装来源采用相同的依赖和脚本处理方式。提供本地路径本身不能保证断网安装。

## 目录

- [准备本地包](#prepare-a-local-package)
- [安装与验证](#install-and-verify)
- [旧 ZIP 归档](#earlier-zip-archives)

<a id="prepare-a-local-package"></a>

## 准备本地包

获取插件发布的 npm tarball 或准备好的本地包目录。插件 Bundle 在 `package.json` 中声明 `dsh.bundle.patch`，并包含该补丁及其引用的运行文件。仍需编译、下载依赖或执行安装脚本的源码目录不是自包含的离线包。传输前遵循发布者的构建说明，并保留许可证。

对于隔离部署，按目标操作系统和架构准备运行时依赖及所需模型。宿主提供的 peer 依赖与随包依赖分别处理。在匹配机器上断开网络，使用目标应用版本测试同一包；npm tarball 仍可能需要下载或构建。[插件管理器](../packages/boot/plugin-manager/README.zh.md#use-this-package)负责定义依赖、脚本授权和版本检查行为。

<a id="install-and-verify"></a>

## 安装与验证

1. 将目录或 `.tgz` 复制到运行 Host 的机器。对于远程 Web 应用，这台机器是服务器，不是显示浏览器页面的电脑。
2. 打开**插件 → 添加插件**，填写包的本地绝对路径。同一输入框也接受可访问来源的 npm 包 spec 或 GitHub 仓库。安装前检查包信息与信任提示。
3. 检查安装结果并启用 Bundle。安装器要求依赖脚本时，先检查列出的包再授权。依赖下载失败不能证明本地归档已经包含所有所需内容。
4. 测试插件功能，并在应用要求时重启。重启后检查配置和资源。部署负责人应对每种支持目标执行此验收；仅保存 tarball 不能证明运行时兼容。

[插件页参考](../packages/client/ui-plugin-manager/README.zh.md#use-this-package)说明安装进度、取消、错误和更新行为。保留原始包及恢复所需的资源。

<a id="earlier-zip-archives"></a>

## 旧 ZIP 归档

自定义 `dsh-offline-plugin` ZIP 上传及资源绑定 API 已不再提供。旧格式保存在[已发布的麒麟 rc.2 标签](https://github.com/BlazingSsY/deepseek-harness-kylin/blob/v0.2.1-rc.2-kylin.2/docs/offline-plugins.md)中。这是历史文档，不是当前安装方式。

此前安装的插件保留 profile 依赖和配置。保留 `.plugin-manager/offline/` 及现有资源目录：包路径与配置可能仍引用它们。按照[迁移指南](https://github.com/BlazingSsY/deepseek-harness-kylin/blob/v0.2.2-rc.1-kylin.1/docs/upgrade-guide/v0.2.1-rc.2/offline-plugin-replacement/guide.md)移除已停用的安装器配置。
