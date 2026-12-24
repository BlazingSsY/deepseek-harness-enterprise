---
description: "维护私人仓库中麒麟桌面发行版时使用的版本和产物管理规则。"
---

# 麒麟发行版管理

[English](kylin-releases.md) | 中文

## 摘要

维护者使用本参考文档，将每个私人麒麟发行版与源码修订及四个已验证的桌面包关联：AMD64 和 ARM64 的 DEB 包与 AppImage 便携包。应用版本、发行修订号与插件版本分别管理。

独立桌面客户端的无互联网部署参见[内网配置与验收指南](intranet-use.zh.md)。

## 目录

- [版本与标签](#versions-and-tags)
- [源码与产物](#source-and-assets)
- [发布验证](#release-verification)
- [自动化](#automation)

<a id="versions-and-tags"></a>

## 版本与标签

`main` 用于开发。每次发布使用格式为 `v<applicationVersion>-kylin.<revision>` 的附注 Git 标签，并将 GitHub Release 关联到该标签。alpha 和候选发布（rc）应用版本均保持预发布性质。已发布标签不可变；修正使用新修订号，不移动标签或替换其产物。

桌面发行记录按应用版本归档。每份记录关联带标签的源码、二进制文件的实际构建修订和四个安装包的 SHA-256。参见 [0.2.1-rc.5 发行记录](../releases/kylin/dsh0.2.1-rc.5/v0.2.1-rc.5-kylin.1.json)和[企业版基线 0.2.2-rc.1 发行记录](../releases/kylin/dsh0.2.2-rc.1/v0.2.2-rc.1-kylin.1.json)。

同一应用版本再次发布时递增发行修订号，应用版本变化时从 `1` 重新开始。Git 标签本身不会让 DEB 包成为较新版本：需要通过包管理器升级时，必须提高包版本并重新构建。插件独立维护自身包版本，在 npm 包元数据中声明兼容性。准备与安装方式参见[本地插件包](offline-plugins.zh.md)。

为两种桌面架构打包时，将 `DSH_KYLIN_REVISION` 设为相同的正整数。例如应用版本 `0.2.1-rc.5` 配合修订号 `1`，在全部四个桌面文件名中标注 `0.2.1-rc.5-kylin.1`，并赋予 DEB 包版本 `0.2.1~rc.5-kylin.1`；插件兼容性仍使用应用版本 `0.2.1-rc.5`。客户端在打包后的 manifest（元数据清单）中记录 `dshKylinRevision` 和 `dshKylinVersion`。未设置该变量或将其设为空字符串 `""` 时，四个桌面产物均使用固定 `-kylin` 后缀（例如 `0.1.2-kylin`），且构建元数据中的 `distributionRevision` 为 `null`（打包清单省略数字修订号字段）；拒绝纯空白、带前后空白、零、负数、小数、带前导零及超出安全整数范围的值。采用固定 `-kylin` 后缀时，常规迭代直接递增应用版本号即可；若确需在同一应用版本下发布热修重打包，必须显式设置正整数 `DSH_KYLIN_REVISION`（例如 `1`），以便 `apt`/`dpkg` 与企业自动更新区分同版本包。

升级前备份应用数据，并核对每个已安装插件声明的应用版本要求。符合插件兼容基线的插件在升级应用版本后直接可用、无需额外操作；仅当用户曾对不兼容插件手动启用绑定精确宿主版本的强制豁免时，升级到新应用版本后须在插件页重新确认一次豁免。

<a id="source-and-assets"></a>

## 源码与产物

Git 保存源码、锁文件、构建脚本、必要的构建资源、许可证和小型发行记录。Release Assets 只包含四个桌面包：两个 DEB 包和两个 `.AppImage.tar.gz` 便携包。这些发行版不构建或上传 Web 离线包，也不上传新的插件归档。校验和、产物记录及脱敏验证记录保留在本地或源码仓库，不作为辅助附件上传。个人 profile、API Key、依赖缓存、测试主目录和带身份凭据的原始日志不纳入仓库。DEB 的 `Maintainer` 字段由麒麟发行配置提供。

每个应用发行版覆盖 AMD64 和 ARM64 的 DEB 包与 AppImage 便携包。保留的每份发行记录列明产物文件名、字节数与 SHA-256。这些上传规则不控制 GitHub 自动生成的源码归档链接。Web 应用代码及桌面使用的前端继续沿用现有构建与验证路径。

对于已提供公开 npm 包的第三方插件，在应用 Release 正文链接原作者的包及经过验证的精确版本。本发行版维护的扩展随桌面应用内置交付。此发布流程不需要自建注册表或重新发布第三方包；继承的发布工作流保持禁用。推荐安装前核对包是否可用及其兼容性。所需模型资源应附上使用它们的插件配置说明；应用不会应用 ZIP 资源绑定。

Release 正文包含版本与安装说明、验证限制和插件兼容表。逐个插件区分自身版本、包元数据声明的应用要求，以及实际测试的应用版本和目标。说明所需模型服务或随包资源，不推断未经测试版本的兼容性。

<a id="release-verification"></a>

## 发布验证

便携包内是一个文件夹，包含 AppImage、`JZ Harness.desktop` 启动器、DeepSeek 图标和使用说明。用户将其解压到固定的、可写且允许执行的位置，双击启动器即可运行。启动器启动同一文件夹内的 AppImage，为当前用户安装图标，并在 FUSE 2 不可用时改用解压运行模式。文件夹内的文件必须保持在一起。

AppImage 用户将可执行文件放到固定位置后，可选择 **应用 → 创建应用菜单快捷方式**。这一显式操作会为当前用户注册独立入口和可读取的图标，不替换安装版 DEB 的入口。移动文件后，从新位置运行并再次创建快捷方式。任务栏若固定了旧入口，请改为固定新的应用菜单入口。注册会报告文件冲突和读写失败，不下载内容，也不改变应用数据。

构建前固定源码修订、依赖锁文件、构建环境和目标架构。Bullseye 构建器使用 primary-runtime 锁文件中对应架构的校验和安装官方 Node 24.21.0 二进制，原生编译仍使用 glibc 2.31。[麒麟客户端打包器](../apps/desktop/scripts/package-kylin.ts)生成 DEB 与 AppImage 文件，CI 助手脚本再将每个 AppImage 封装为便携包。单独分发的 npm 包遵循[本地插件包准备指南](offline-plugins.zh.md)。

每次构建 Linux 安装包时，通过私有文件 `apps/desktop/enterprise.local.json` 或环境变量 `DSH_ENTERPRISE_AUTH_BASE`、`DSH_ENTERPRISE_GATEWAY_BASE`、`DSH_ENTERPRISE_CLIENT_KEY` 提供企业客户端配置。每个非空白变量覆盖本地的对应字段。本地文件的 `schema` 为 `1`，HTTPS 地址不得带用户信息、查询参数或片段。可选模型能力清单优先读取 `DSH_ENTERPRISE_MODELS_JSON`，其次读取 `DSH_ENTERPRISE_MODELS_FILE` 指定的文件，最后读取本地 `models` 数组。打包器为 DEB 和 AppImage 写入并校验 `resources/runtime/enterprise/enterprise.json`，使用 `--skip-prepare` 复用运行时时也会重新注入。请将本地输入保存在版本控制之外。

对四个桌面包验证启动与官方本地包安装，再验证插件运行以及重启后的配置保留。任何宣称支持断网使用的包都应在无网络时测试，包括依赖解析和获准执行的安装脚本。检查两种架构的归档权限和原生库兼容性。明确记录环境，以及未经测试的物理硬件、浏览器、沙盒或 AppImage 启动行为；在本地或源码仓库保存脱敏验证记录。

先准备草稿 Release，在正文写入发布与兼容说明，附上四个已测试的桌面包，并按保留的校验和核验上传字节后再发布。产品修正生成新发行版与新校验和。本参考文档定义发布流程，不提供自动发布命令。

发布和源码推送成功后，先将发行文件、校验和及验证记录保留在一次性容器之外，再移除本项目已完成的构建或测试容器及过时的 Docker 镜像。按准确的容器和镜像标识选择清理对象，保留无关资源及活动任务仍需的镜像，不执行全局 prune。清理不删除历史发行产物或记录。

<a id="automation"></a>

## 自动化

此私人仓库仅为专用麒麟打包流程启用 GitHub Actions。继承的工作流包含上游 CI、外部 API 测试、npm/PyPI 发布、Cloudflare 预览和 Pages 部署；本发行版未配置其凭据与 runner 设置。继续逐一禁用所有继承工作流。产品通过此仓库的私人 GitHub Releases 发布，不将应用包发布到公共包注册表。

手动触发的 [Package Kylin AppImage 工作流](../.github/workflows/kylin-package.yml)接收完整的已推送 commit SHA 和可选的正整数发行修订号。留空时使用固定 `-kylin` 后缀；指定正整数修订号时，触发前选择尚未使用的修订号。目标源码必须包含此工作流及其助手脚本。独立的原生 x64 和 ARM64 runner 使用固定的 Bullseye 构建环境、冻结依赖、官方产物构建、定向测试、打包运行时冒烟检查及后续类型检查；x64 还执行 `doc-sync`。随后每个 runner 将最终 AppImage 封装为便携 `.AppImage.tar.gz` 文件夹压缩包，要求压缩包条目、权限和其中的 AppImage 字节与固定布局一致，并用 `--appimage-offset` 启动一次解压后的启动器；该 AppImage 运行时选项在构建环境缺少 FUSE 时触发的解压运行之前即返回。每个成功构建的架构将 AppImage、DEB、便携压缩包、源码提交、锁文件摘要、字节数与 SHA-256 作为 Actions artifact 保留 1 天。此工作流不创建标签或 Release，不上传 Release Assets，也不发布包。

保留产物前，每个 Ubuntu runner 解包最终 AppImage，并针对随包的 Electron、Host、前端和 pnpm 执行[本地插件浏览器场景](../apps/web/tests/README.zh.md)。Chromium 在 Bullseye 构建容器外的 Ubuntu 上运行。场景检查本地诊断、官方添加插件表单、本地目录安装、插件渲染和重启后的配置保留。它验证自包含 fixture（测试前置数据）不请求 npm 注册表；这不能证明任意第三方包都可断网安装。场景失败时停止上传产物；成功时重新核对应用校验和，再向构建记录添加 GUI 验证证据。

每个 Ubuntu runner 在 Xvfb 下启动最终 AppImage 的原生 Electron 外壳，并启用 Linux 兼容模式。[原生桌面冒烟检查](../apps/desktop/scripts/smoke-kylin-native.mjs)等待会话区域和新建会话控件就绪，再验证窗口缩放时的渲染、软件合成、X11 选择，以及正常关闭应用后的 Desktop Host 退出。加载页或失败页不能满足工作区就绪条件。随后安装同架构的 DEB，核对安装文件校验和，并用已安装的 Host、前端重复插件安装与重启场景，再运行相同的原生工作区和退出检查。两种包均通过后才保留候选产物；检查单独保留脱敏结果，任何失败都会阻止发布。

冒烟检查请求启用 Chromium 沙盒，确保自动化不追加关闭参数。它核对包内 `AppRun` 与锁定的生成器一致，比较用户命名空间探测与实际观察到的 `--no-sandbox` 行为，并要求渲染器保留沙盒设置。这验证的是[继承的启动器策略](../apps/desktop/README.zh.md#linux-compatibility)及其条件回退，不代表操作系统沙盒已通过验证。启动器内容不符合预期，或 `--no-sandbox` 的实际结果与探测不一致时，检查失败。

仓库管理员负责启用 Actions 和配置 action 允许列表；拥有 Actions 写权限的维护者可以启用并触发此工作流。工作流 token 保持 `contents: read`，仅允许它引用的 GitHub actions，不向构建任务提供发布凭据。触发前确认所有继承工作流均已逐一禁用。启用此手动工作流不需要修改或启用它们的触发器。

构建、浏览器场景与原生桌面冒烟检查是否成功以其 Actions 运行结果为准。这些检查使用 Ubuntu runner 和 AppImage 解包模式，不验证麒麟或海思物理硬件、FUSE 启动，也不独立验证隔离网络后的运行。将发布包上传至草稿 Release 前，完成上述发布验证；校验与验证记录不加入 Release Assets。

## 开发备注

无。
