# DeepSeek Harness 麒麟（Kylin）企业内网定制版 —— 产品改造需求文档（PRD）

| 项目 | 内容 |
| --- | --- |
| 文档版本 | v0.2.2（基于现有代码重新评估；已并入 2026-11-16 两轮业务方答复） |
| 编写日期 | 2026-11-16 |
| 代码仓库 | `deepseek-harness-kylin/`（私有 fork，`main` 分支） |
| 当前基线 | 应用版本 `0.2.2-rc.1`，最新发行 `v0.2.2-rc.1-kylin.1`（`releases/kylin/dsh0.2.2-rc.1/v0.2.2-rc.1-kylin.1.json`）；`0.2.2-rc.2` 已合并至分支 `origin/kylin/022-rc2-20261112`，**尚未进入 `main`** |
| 最新提交 | `main` 分支提交 `chore(kylin): sync application updates and offline plugin sources`（2026-11-16） |
| 上游许可证 | MIT（须保留 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`） |
| 目标平台 | 银河麒麟桌面 V10（`/etc/os-release` 中 `ID=kylin`），amd64 / arm64 |
| 交付形态 | AppImage + DEB（各两种架构，共 4 个包）；离线 Web 包（`scripts/resources/offline-web/`）为辅助形态 |
| 上一版本 | v0.1 草案已备份为 `docs/kylin/dsh0.2.2-rc.1/PRD-dsh-kylin-enterprise.v0.1.md` |
| 状态 | 待评审；两轮答复已并入，第 9 章“仍待确认”部分需业务方答复 |

---

## 0. 本次修订说明（v0.1 → v0.2）

v0.1 依据上游源码编写，**前提是“从零开始改造”**。核查当前仓库后确认：fork 已累计 49 个麒麟定制提交（2026-10-17 至 2026-11-16），相对上游 `0.2.2-rc.1` 改动 447 个文件（约 +44,000 / −1,000 行），已发布 9 个麒麟版本（`v0.2.1-alpha.2-kylin.1` … `v0.2.2-rc.1-kylin.1`）。因此 v0.2 做以下调整：

1. **纠正基线**：v0.1 写的 `0.2.2-rc.3` 有误，`main` 实际为 `0.2.2-rc.1`。
2. **纠正交付形态**：v0.1 仅要求 AppImage，现状已同时交付 AppImage 与 DEB，本版保留两者。
3. **区分已完成与待完成**：每条需求标注状态——✅ 已实现、🟡 部分实现、❌ 未实现、➖ 取消/改方案。
4. **调整技术路线**：现有代码采用“每人独立客户端 + 配置覆盖（overlay）”模式，而非 v0.1 设想的“统一登录 + 集中策略下发”。本版据此重新评估统一认证、策略锁定、审计等需求的改造方式与优先级。
5. **补录已实现但 v0.1 未列出的功能**：提示词增强、离线语音输入、内网诊断、连接诊断脚本、Linux 兼容模式等。

6. **v0.2.1 并入业务方答复（2026-11-16）**：① 需要统一身份认证，协议建议见 §5.2；② 模型网关使用客户端内置 API key，并由客户端自动发现可用模型，用户无需手动配置（§5.5）；③ 客户端安装在每位内网用户自己的电脑上，可自由创建用户命名空间（§6.1）。
7. **v0.2.2 并入第二轮答复（2026-11-16）**：① 不采用网页 / 浏览器登录，改为客户端内登录界面，并在内网服务器部署用户管理系统（§5.2，取代 v0.2.1 的 OIDC 建议）；② 网关地址与内置 key 内嵌在客户端中，用户登录后开箱即用，自行选择模型；网关校验用户令牌；服务端模型 key 由管理员在服务器上更换，客户端无感（§5.3、§5.5）；③ 沙箱已在代码中实现，只需完成打包（§6.1）；④ 允许智能体执行 Shell 命令和修改本地文件；⑤ 用户在自己的电脑上没有 sudo / root 权限。

---

## 1. 背景与目标

### 1.1 背景
DeepSeek Harness（`dsh`）是基于 Cordis“一切皆插件”架构的智能体框架，提供 CLI、Web UI 与 Electron 桌面端。上游只发布 macOS / Windows 桌面包，并默认依赖 DeepSeek 官方账号、官方 API、遥测、自动更新和公网插件源。本项目在私有 fork 中完成麒麟适配与内网化，目前已能在无互联网的麒麟终端上运行，并连接内网模型网关。

### 1.2 目标（修订）
1. **平台适配**（已基本完成）：在麒麟 V10 上稳定运行 AppImage / DEB。
2. **内网可用**（已基本完成）：断网环境下连接内网模型、知识库与本地插件。
3. **功能精简**（部分完成）：从产品形态上移除官方账号、官方模型、遥测、公网搜索与公网插件源，不再仅靠配置关闭。
4. **集中管控**（未开始）：由管理员下发、用户无法绕过的策略与凭据分发。
5. **合规与审计**（未开始）：操作审计、品牌合规与安全审计。
6. **增强功能**：按第 7 章优先级分期交付。

### 1.3 非目标
- 不改造上游核心 agent / session 协议。
- 本期不做 Windows / macOS 版本。
- 不开发模型推理服务与知识库服务本身（建库、向量化、检索由服务端负责）。注意：内网用户管理 / 鉴权服务**属于**本项目范围（§5.2）。

---

## 2. 现有代码现状（核查结论）

### 2.1 fork 已完成的改造

| 领域 | 现状 | 关键代码 / 文档 |
| --- | --- | --- |
| Linux 打包 | AppImage + DEB，amd64 / arm64；`asar: false`、`publish: null`；独立发行修订号 `DSH_KYLIN_REVISION`，DEB 版本形如 `0.2.1~rc.3-kylin.1` | `apps/desktop/linux-electron-builder.config.mjs`、`apps/desktop/src/linux-distribution.ts`、`docs/kylin-releases.md` |
| 构建流水线 | 手动触发的 GitHub Actions；固定 Debian Bullseye 构建容器（照顾 glibc 兼容性）；原生 x64 / ARM64 runner；Ubuntu + Xvfb 冒烟测试（浏览器插件场景 + 原生 Electron 工作区就绪 + DEB 安装复测） | `.github/workflows/kylin-package.yml`、`apps/desktop/scripts/Dockerfile.kylin`、`apps/desktop/scripts/smoke-kylin-native.mjs` |
| 麒麟兼容模式 | `DSH_LINUX_COMPATIBILITY=auto\|off\|on`；在麒麟 V10 上自动关闭 GPU、强制使用 X11、`GDK_GL=disable`；`XDG_RUNTIME_DIR` 不可写时使用 GSettings `memory` 后端；在 shell 入口处选择图形参数 | `apps/desktop/src/linux-compatibility.ts`、`apps/desktop/scripts/linux-launcher.sh`、`apps/desktop/README.md#linux-compatibility` |
| 便携存储 | 兼容模式下若主目录或缓存不可写，就在 AppImage 旁使用 `.deeps…` 目录 | `apps/desktop/src/linux-portable-storage.ts` |
| 桌面行为 | Linux 关闭窗口时询问“最小化 / 退出”；配置标准图标、`.desktop` 入口与 `StartupWMClass`；卸载时清理语音模型 | `linux-close-choice.ts`、`linux-package-icons.mjs`、`linux-voice-cleanup.py` |
| 内网模型 | 新插件 `dsh-llm-intranet-sync`：从 OpenAI 兼容网关的 `/v1/models` 发现模型，失败时使用 `fallbackModels`，经 pi-ai 适配器支持工具调用与图片 | `packages/llm/dsh-llm-intranet-sync/` |
| 内网诊断 | “设置 → 内网诊断”页面：读取本机信息、主动探测模型、导出脱敏 JSON | `packages/client/ui-settings-intranet/` |
| 连接诊断 | 离线采集脚本（Python 3.6+，无第三方依赖，不发起网络请求） | `apps/desktop/scripts/diagnose-kylin-connection.py` |
| 连接稳定性 | 网关心跳延迟回复时不再重连；离线时本地 Host 仍可访问 | `packages/api/gateway/src/stream-server.ts`、`packages/client/connection/` |
| 知识库接入 | 两种覆盖配置：HTTP 白名单抓取（`web-fetch-intranet`）与只读 MCP | `apps/cli/config/examples/intranet/knowledge-*.overlay.yml` |
| 关闭公网能力 | 客户端覆盖配置：关闭公共搜索、`web-search-deepseek`、`web-deepseek-api`、插件源探测、产品统计与会话遥测 | `apps/cli/config/examples/intranet/client.overlay.yml` |
| 离线插件 | 官方安装对话框支持本地目录与 npm tarball | `docs/offline-plugins.md` |
| 自动更新 | Linux 包未生成 `app-update.yml`（`publish: null`），更新器 `enabled()` 始终为假，实际处于停用状态 | `apps/desktop/src/update-coordinator.ts:55` |
| 账号入口 | 侧边栏账号菜单改为“设置”齿轮按钮，移除了意见反馈（飞书问卷）入口 | `packages/client/ui-settings-account/` |
| 新增功能 | 提示词增强（可选 bundle）；离线语音输入（sherpa-onnx linux-x64）；Chromium 102 兼容的离线 Web 包（支持 `lan` 模式） | `packages/experimental/client-ui-prompt-enhance/`、`scripts/resources/kylin-sherpa/`、`scripts/resources/offline-web/` |
| 发行管理 | 不可变的附注标签 `v<应用版本>-kylin.<修订号>`，产物记录保存在 `releases/kylin/dsh<应用版本>/*.json` | `docs/kylin-releases.md` |

### 2.2 仍存在的差距（核查确认）

| 问题 | 现状证据 | 影响 |
| --- | --- | --- |
| 官方账号与官方模型插件仍在默认组合中 | `packages/bundle/base/cordis.patch.yml` 仍包含 `deepseek-account`（:120）、`llm-deepseek`（:531）、`llm-deepseek-account`（:534）、`llm-deepseek-api-key`、`deepseek-llm-api-extensions`（:37）、`web-search-deepseek`、`web-deepseek-api`、`session-log-deepseek` | 依赖用户手动应用 overlay 才能关闭；默认安装仍会显示官方登录与模型 |
| 遥测与统计默认开启 | `session-telemetry-otel`（base :218）、`product-analytics`（web-app :49）、`host-product-telemetry-otel` | 必须靠 overlay 关闭，存在漏配风险 |
| 账号设置仍保留官方登录流程 | `ui-settings-account` 只调整了侧边栏入口；`account-controller`（web-app :143）仍在 | 用户可能看到 DeepSeek 登录或充值入口 |
| 品牌仍为 DeepSeek | 产品名 `DeepSeek Harness`、协议 `dsh://`、`StartupWMClass: deepseek-harness-appimage`、`client-ui-brand-official`；README 载明图标为 DeepSeek 鲸鱼 | 商标与合规风险 |
| 模型凭据明文保存在配置中 | `dsh-llm-intranet-sync` 的 `apiKey` 写在 `cordis.patch.yml` 中（或通过 `!!js` 读取环境变量）；每台终端单独配置 | 凭据分发、轮换与泄露风险；无法按人追溯 |
| 无统一身份认证 | `docs/intranet-use.md` 明确写明“不添加应用升级器或共享用户账号系统” | 无法实现按人鉴权、配额与审计 |
| 无不可绕过的策略 | 所有限制都是用户可编辑的 overlay；`permission-presets` 中用户可选择 `sandbox: danger-full-access` | 管控只能靠自觉 |
| 网络出口无统一白名单 | 只有 `web-fetch-intranet` 自身有 origin 白名单；模型、MCP 和插件依赖解析各自配置；本地安装插件时仍可能访问注册表 | 无法保证“数据不出内网” |
| 进程沙箱实际效果未验证 | `sandbox-local` 在 Linux 上依次尝试 `bwrap` → Landlock，均不可用时报 `SANDBOX_UNAVAILABLE`（已 fail-closed）；但未随包附带 `bwrap`，麒麟 V10 内核（4.19/5.4）不支持 Landlock（需 ≥5.13）；Chromium 侧 desktop 入口带 `--no-sandbox` | 在麒麟上，Shell / 文件工具很可能直接不可用；或者用户改用 full-access，变为无隔离运行 |
| 验证未覆盖真机 | CI 只在 Ubuntu runner 上以解包模式（不经 FUSE）测试，文档明确“不验证麒麟或海思物理硬件、FUSE 启动，也不独立验证隔离网络后的运行” | 需要人工补充真机验收 |
| 审计日志 | 只有会话日志与 OTel 遥测（已关闭），没有面向合规的审计 | 不满足审计要求 |
| 升级通道 | 自动更新已停用，也无替代方案 | 只能手动分发新包 |
| rc.2 未合入主线 | `0.2.2-rc.2` 合并只存在于分支 `kylin/022-rc2-20261112` | 主线落后，需完成验证后合入 |

---

## 3. 需求总览与状态

| 编号 | 需求 | 状态 | 优先级 | 改造方式摘要 |
| --- | --- | --- | --- | --- |
| PLT-01 | 麒麟 AppImage / DEB 打包（amd64 / arm64） | ✅ | — | 维护现有流水线 |
| PLT-02 | 麒麟图形 / 存储兼容 | ✅ | — | 维护 |
| PLT-03 | 麒麟真机验收（含 FUSE、KYSEC、断网） | ❌ | P0 | 建立真机验收清单，见 §4.3 |
| PLT-04 | LoongArch64 支持 | ❌ | P2 | 待确认需求；备选方案为离线 Web 包 + 系统浏览器 |
| PLT-05 | 上游同步（rc.2 合入 `main`） | 🟡 | P0 | 见 §4.4 |
| AUTH-01 | 移除 DeepSeek 官方登录 | 🟡 | P0 | 从默认组合中移除插件，而非仅隐藏入口，见 §5.1 |
| AUTH-02 | 客户端内登录（不走浏览器） | ❌ | P0 | 新插件 `dsh-identity-enterprise` + 客户端登录界面，见 §5.2 |
| AUTH-04 | 内网用户管理系统（服务端） | ❌ | P0 | 账号、分组、模型权限、令牌签发与管理后台，见 §5.2 |
| AUTH-03 | 内嵌网关地址与内置 key | ❌ | P0 | 构建时写入安装包，用户界面不出现地址与 key，见 §5.3 |
| MDL-01 | 内网模型网关接入与模型发现 | ✅ | — | 已有 `dsh-llm-intranet-sync` |
| MDL-04 | 登录后自动发现模型，用户自选 | 🟡 | P0 | 默认启用 `dsh-llm-intranet-sync`，改为按用户令牌发现并补充刷新钩子，见 §5.5 |
| MDL-02 | 移除官方默认模型与公网搜索 | 🟡 | P0 | 在产品组合层面移除，见 §5.1 |
| MDL-03 | 多网关 / Anthropic 兼容协议 | ❌ | P2 | 视需求扩展 `dsh-llm-intranet-sync` |
| SEC-01 | 进程沙箱在麒麟上可用 | 🟡 | P0 | 沙箱逻辑已实现，只缺打包：随包带出 `bwrap` 并让程序能找到它，见 §6.1 |
| SEC-02 | 不可绕过的管理员策略 | ❌ | P0 | 系统级只读策略层，见 §6.2 |
| SEC-03 | 网络出口白名单 | 🟡 | P1 | 统一出口白名单，见 §6.3 |
| SEC-04 | 遥测 / 统计 / 反馈默认移除 | 🟡 | P0 | 在产品组合层面移除，见 §5.1 |
| SEC-05 | 审计日志 | ❌ | P1 | 见 §6.4 |
| SEC-06 | CA 证书 / 代理 | ✅ | — | 已支持 `NODE_EXTRA_CA_CERTS`、`NO_PROXY` |
| SEC-07 | 独立安全审计 | ❌ | P1 | 上线前安排 |
| BRD-01 | 去除 DeepSeek 品牌 | ❌ | P1 | 见 §5.4 |
| PLG-01 | 离线插件安装 | ✅ | — | 维护 |
| PLG-02 | 内网插件仓库 / 白名单 | ❌ | P1 | 见 §7 NEW-04 |
| OPS-01 | 内网诊断 | ✅ | — | 维护 |
| OPS-02 | 内网更新通道 | ❌ | P1 | 见 §7 NEW-06 |
| OPS-03 | 集中部署配置 | ❌ | P0 | 见 §5.3 / §6.2 |
| DOC-01 | 中文运维文档 | 🟡 | P1 | 已有 `docs/intranet-use.zh.md` 等，缺管理员手册与故障排查手册 |

---

## 4. 平台与交付

### 4.1 打包（✅ 维护）
- 保留 AppImage 与 DEB 两种形态：DEB 适合统一软件分发与升级，AppImage 适合免安装场景。v0.1 的“仅 AppImage”要求取消。
- 版本规则沿用 `docs/kylin-releases.md`：`v<应用版本>-kylin.<修订号>`。
- 离线 Web 包（`scripts/resources/offline-web/`）目前不作为 Release 产物发布，是否正式交付见第 9 章问题 6。

### 4.2 构建流水线（✅ 维护）
- 继续使用 Bullseye 容器构建，以保证 glibc 下限。
- 新增要求：流水线增加“产物公网地址扫描”，确认默认配置不含 `deepseek.com`、`api.deepseek.com`、npm 注册表等公网地址（v0.1 M1 的要求，尚未实现）。

### 4.3 真机验收（❌ P0）
CI 无法覆盖以下场景，需要建立人工验收清单，并在每个发行版的 `releases/kylin/dsh<应用版本>/*.json` 中登记结果：
1. 麒麟 V10 真机（飞腾 / 鲲鹏 / 海光 / 兆芯，具体清单见第 9 章问题 4）上通过 FUSE 启动 AppImage，以及安装、升级、卸载 DEB。
2. KYSEC 执行控制开启时能否启动。
3. 断开外网（仅保留内网）后的全流程：启动、模型对话、工具调用、知识库检索、本地插件安装。
4. 沙箱自检结果（见 §6.1）。

### 4.4 上游同步（🟡 P0）
- 完成 `kylin/022-rc2-20261112` 的验证后合入 `main`，发布 `v0.2.2-rc.2-kylin.1`。
- 规则：定制改动优先放在独立插件包或 overlay 中，尽量少改上游文件，降低合并成本。目前对上游文件的侵入集中在 `ui-settings-account`、`llm-pi-ai`、`app-boot/profile-context.ts`、`official-bundles`、`api/gateway`，合并时需重点关注。

---

## 5. 精简、认证与品牌

### 5.1 从产品组合中移除官方功能（🟡 → P0）
**现状**：移除依赖用户手动合并 `client.overlay.yml`，基础组合中仍包含官方插件。

**改造方式**：新增麒麟专用组合（建议命名 `@deepseek-ai/dsh-kylin-profile` 或在桌面 profile 模板中内置），由安装包直接带出，用户无需手动合并：

| 移除 / 禁用 | 所在组合 |
| --- | --- |
| `deepseek-account`、`llm-deepseek-account`、`llm-deepseek-api-key`、`llm-deepseek`、`deepseek-llm-api-extensions`、`account-controller` | base / web-app |
| `web-search-deepseek`、`web-deepseek-api`（`tool-web.search: false`） | base |
| `session-telemetry-otel`、`host-product-telemetry-otel`、`product-analytics`、`message-feedback` 上报 | base / web-app |
| `ui-plugin-manager.registryProbeEnabled: false`；默认关闭 `personalized-recommendations` | web-app / 可选 bundle |

验收：在全新用户目录首次启动后，界面中不出现 DeepSeek 登录、充值、余额或官方模型；抓包确认不访问任何公网地址。

### 5.2 客户端内登录与内网用户管理系统（❌ → P0）
**已确认**：不采用网页 / 浏览器登录；在客户端内做登录界面，并在内网服务器部署用户管理系统。v0.2.1 的 OIDC 浏览器流程建议作废。

**主流智能体客户端的做法（参照）**：Claude Code、Codex CLI、Cursor 等客户端的共同模式是——用户登录一次 → 本机只保存令牌 → 模型列表和推理请求都带着用户令牌发给厂商后端 → 真正的模型供应商 key 始终留在服务端，客户端从不持有。它们的“登录”这一步大多通过浏览器完成；本项目沿用同一模式，只把登录这一步换成客户端内的表单。

**整体流程**：
1. 首次启动显示登录界面（账号 + 密码），未登录不能进入工作区。
2. 客户端向内网认证服务提交账号密码，换回访问令牌（短期）与刷新令牌（长期）。
3. 客户端带用户令牌请求网关 `GET /v1/models`，得到该用户有权使用的模型，用户在模型选择器中自选（§5.5）。
4. 之后每次打开客户端自动用刷新令牌续期，不再要求登录；账号被停用或令牌被吊销时退回登录界面。

**客户端与服务端的接口约定**（服务端选型不同时，客户端逻辑不变）：

| 接口 | 作用 |
| --- | --- |
| `POST <authBase>/login` | 账号 + 密码 → 访问令牌、刷新令牌、用户信息（姓名 / 工号 / 分组） |
| `POST <authBase>/refresh` | 刷新令牌 → 新的访问令牌（刷新令牌同时轮换） |
| `POST <authBase>/logout` | 吊销当前设备的刷新令牌 |
| `GET <gatewayBase>/v1/models` | 带 `Authorization: Bearer <访问令牌>`，返回该用户可用的模型 |
| 推理请求 | 同样带用户令牌，由网关校验（已确认需要校验用户令牌） |

- 传输必须走 HTTPS（内网 CA，已支持 `NODE_EXTRA_CA_CERTS`），因为客户端会直接提交密码。
- 密码不落盘；本机只保存刷新令牌，写入 `dsh-credentials-local`（文件权限 `0600`）。
- 服务端需支持：首次登录改密、连续失败锁定、管理员停用账号后令牌立即失效。

**服务端（内网用户管理系统）选型建议**：

| 方案 | 结论 | 说明 |
| --- | --- | --- |
| A. 采用自带用户管理的开源模型网关（如 LiteLLM Proxy、One API / New API 一类） | **推荐优先评估** | 这类网关自带账号 / 分组、按人令牌、按分组的模型权限、额度与用量记录、管理后台，并由网关保管上游模型 key；开发量最小，只需补一个符合上表的登录接口或适配层。需先做许可证与安全评估 |
| B. 自研轻量用户管理服务 + 现有网关前置鉴权 | 备选 | 现有网关不便替换时采用：自研账号表、登录接口、管理后台与令牌签发（JWT），在现有网关前加一层校验令牌的反向代理 |
| C. Keycloak 等通用身份系统 | 不建议 | 其强项是浏览器单点登录，本项目已确认不用；运维成本高 |

**客户端改造**：
- 新增 Host 插件 `dsh-identity-enterprise`：登录、续期、退出、令牌存取，对外提供“当前用户 / 当前令牌”服务与登录状态变化事件。
- 登录界面：改造 `packages/client/ui-settings-account/` 中现有的首次启动引导（`DesktopOnboarding*`），替换为账号密码表单；“设置 → 账号”显示姓名 / 工号与“退出登录”，去掉充值与余额。
- 不复用上游的 `DeepSeekAccount` 抽象服务（`packages/credentials/deepseek-account/src/index.ts`）：它包含余额、赠金、Platform 会话等官方平台专属接口；`account-controller` 与官方账号插件按 §5.1 移除。

说明：按此方案，这是“统一账号登录”，而不是严格意义上的单点登录（用户在客户端单独输入一次密码）。如果以后其他内网系统也要共用这套账号，方案 A / B 的账号库可以作为它们的用户源。

### 5.3 内嵌网关地址与内置 key（❌ → P0）
**已确认**：用户不需要手动填写网关地址和 key，二者内嵌在客户端中；登录后开箱即用。

- **内嵌方式**：构建时写入麒麟专用组合（§5.1），随安装包带出；用户界面不显示、不要求填写，`cordis.patch.yml` 中不再出现 `baseUrl` / `apiKey`。真实地址与 key 通过构建流水线的变量注入，不提交到代码仓库。
- **为什么不用 `/etc` 下的部署文件作为主要方式**（v0.2.1 的建议 A）：用户没有 root 权限，AppImage 也不经过安装步骤，无法保证该文件存在。`/etc/dsh-kylin/deploy.yml` 仅保留为可选的管理员覆盖项（DEB 场景下更换网关地址时不必重新打包）。
- **内嵌内容**：认证服务地址（`authBase`）、网关地址（`gatewayBase`）、内置 key、内网 CA、可选的模型能力清单与默认模型。
- **两把 key 的分工**（对应“内置 key 不轮换，由管理员在服务器上更换 key”）：

| | 内置 key（客户端） | 上游模型 key（服务端） |
| --- | --- | --- |
| 存放位置 | 内嵌在安装包中，所有终端相同 | 只保存在网关 / 服务器上 |
| 是否轮换 | 不轮换 | 管理员在服务器上手动更换 |
| 作用 | 标识“这是本企业的客户端”，随请求发送 | 网关用它调用真正的模型服务 |
| 泄露后果 | 低：单独使用无效，还必须有合法用户令牌 | 高：因此不下发到任何终端 |

- **客户端如何在服务端换 key 后继续可用**：客户端从不持有上游模型 key，网关收到请求后自行替换成当前有效的上游 key，所以管理员换 key 对客户端完全无感，不需要软链接或下发新配置。模型列表的同步靠 §5.5 的发现钩子完成。
- **风险提示**：安装包为解包形态（`asar: false`），内置 key 任何本机用户都能读到，不能当作保密手段；真正的访问控制是用户令牌。网关必须同时校验两者，且不接受只带内置 key 的请求。

### 5.4 品牌替换（❌ → P1）
- 替换产品名、图标、欢迎页、`StartupWMClass`、`.desktop` 名称、`dsh://` 协议名，以及 `client-ui-brand-official` 中的标识。
- 包名 `@deepseek-ai/*` 涉及大量内部引用，**本期不改**，只改用户可见层。
- 在“关于”页面保留上游版权与 MIT 许可声明。
- 待确认：新产品名称与图标资源（第 9 章问题 10）。

### 5.5 登录后自动发现模型，用户自选（🟡 → P0）
**需求**：用户登录后打开客户端即可看到自己可用的模型并自行选择，不做任何手动配置；服务端增减模型或更换 key 后，客户端自动跟上。

**实现方式：发现钩子**。客户端在以下时机带用户令牌请求网关 `GET /v1/models`，把返回结果注册为可选模型：登录成功、每次启动、网络恢复、定时（默认 30 分钟，可配置）、用户在模型选择器中点“刷新”，以及推理请求返回“模型不存在 / 未授权”时。

**现状**：`dsh-llm-intranet-sync` 已具备核心能力——插件激活时请求 `/v1/models` 并注册模型，失败时使用 `fallbackModels`。需要的改造：

| 差距 | 现状证据 | 改造 |
| --- | --- | --- |
| 插件默认未启用 | 插件 README：“Kylin includes the package without enabling an example gateway”；`baseUrl` / `apiKey` 为必填，需用户手写补丁 | 麒麟专用组合默认启用，地址与内置 key 取自内嵌配置（§5.3） |
| 凭据是固定字符串 | `src/index.ts` 中 `resolveApiKey: () => Promise.resolve(apiKey)`，激活时读取一次 | 改为每次请求向 `dsh-identity-enterprise` 取当前用户令牌；内置 key 通过 `headers` 附带；未登录时不注册模型 |
| 只在激活时发现一次 | README：“Reload the plugin to adopt a refreshed catalog” | 按上述时机重新发现并更新已注册的模型，无需重启（适配器的 `profiles` 已是函数形式，可动态返回最新列表） |
| 切换用户 | — | 登录状态变化时清空并重新发现；退出登录时撤销模型路由 |
| 兜底模型名写死 | `fallbackModels` 默认 `['deepseek-r1', 'deepseek-v3']`（`src/config.ts`） | 改为缓存“该用户上一次成功发现的列表”；从未成功过时提示“无法连接模型服务”并引导到内网诊断页 |
| 默认模型 | — | 首次登录自动选中默认模型（内嵌配置的 `defaultModel`，否则列表第一项）；记住用户上次的选择；所选模型下线时自动回退并提示 |
| 模型能力信息 | 网关 `/v1/models` 通常只返回名称；上下文长度默认按 `131072` / `16384` 处理，名称含 `r1` / `reasoner` 的按推理模型处理 | 建议网关在 `/v1/models` 中返回上下文长度、是否支持图片与推理；否则用内嵌配置的 `models` 覆盖 |
| 手动配置入口 | “添加模型 / 填写 API key”等设置入口仍可见 | 麒麟专用组合中移除或设为只读 |

验收：
1. 全新安装 → 登录 → 不做任何配置即可在模型选择器中看到本人可用的模型并完成一次对话。
2. 管理员在服务器上更换上游模型 key：客户端不重启、不重新登录，对话不受影响。
3. 管理员新增 / 下线模型或调整某用户的模型权限：一个刷新周期内（或手动刷新后）列表同步更新。
4. 管理员停用账号：下一次请求失败并退回登录界面。

---

## 6. 安全与管控

### 6.1 进程沙箱：已实现，补齐打包（🟡 → P0）
**已确认**：沙箱方案已在代码中实现，只需打包；终端可自由创建用户命名空间；允许智能体执行 Shell 命令和修改本地文件。

**现状（核查）**：
- 沙箱逻辑完整：`packages/sandbox/sandbox-local/src/index.ts:161` 的 Linux 链路为 `['bwrap', 'landlock']`，先做功能探测再选用，全部不可用时报 `SANDBOX_UNAVAILABLE`（fail-closed）。
- **缺口在打包**：代码直接按名字调用 `bwrap`（`src/index.ts:70`、`:349`），依赖系统 `PATH`；安装包内没有 `bwrap` 二进制，DEB 依赖只追加了 `python3`（`apps/desktop/linux-electron-builder.config.mjs:49`），启动脚本 `apps/desktop/scripts/linux-launcher.sh` 也不设置 `PATH`。
- 麒麟 V10 内核（4.19 / 5.4）不支持 Landlock（需 ≥ 5.13），所以第二级兜底在目标机上基本用不上，`bwrap` 是唯一可用的一级。
- 用户没有 sudo，无法自行安装 `bubblewrap`，因此不能靠 DEB 依赖或文档提示解决，必须随包带出。

**打包工作**：
1. 在 Bullseye 构建容器中为 amd64 / arm64 各准备一份 `bwrap`（优先静态链接，避免依赖目标机的 `libcap` 等库），放入 `runtime/bin/`；`extraResources` 已整体复制 `runtime` 目录，无需改打包规则。
2. 让程序能找到它：在 `linux-launcher.sh` 与 AppImage 的 `AppRun` 中把包内 `runtime/bin` 加到 `PATH` 最前面。这样不需要改沙箱源码，也保留了现有的功能探测。（不建议用 `runnerCommand` 配置项指定路径：它会跳过内置探测并直接认定为完整隔离。）
3. `bwrap` 保持普通权限（`0755`，不设 setuid）：目标机可创建用户命名空间，不需要特权。
4. 冒烟测试增加一项：在打包产物内执行沙箱探测，并验证工作区外写入被拒绝；DEB 与 AppImage 各测一次。
5. `THIRD_PARTY_NOTICES.md` 增加 bubblewrap（LGPL-2.0+，以独立可执行文件形式分发）。
6. 真机验收（§4.3）：在麒麟 V10 上确认探测通过；重点确认 AppImage 经 FUSE 挂载运行时 `bwrap` 同样可用。

**配套设置**：
- 默认权限预设为 `workspace-write`（可执行 Shell、只能写工作区与 `/tmp`）+ 逐次询问，与“允许执行 Shell 和修改本地文件”的要求一致。
- 麒麟专用组合中移除 `danger-full-access` 预设（`packages/bundle/base/cordis.patch.yml:274`），并忽略环境变量 `DSH_PERMISSION_MODE` 对它的选择（同文件 `:246`）。
- “设置 → 内网诊断”增加“沙箱”一项，显示当前使用的隔离方式（P1）。

**需要知道的限制**：现有 `bwrap` 参数只限制文件写入（`--ro-bind / /` + 工作区可写），没有隔离网络（未使用 `--unshare-net`）。沙箱内的命令仍可访问内网，网络管控见 §6.3。

### 6.2 不可绕过的管理员策略（❌ → P0）
**改造方式**：在 `app-boot` 的补丁加载链中增加“系统策略层”：
- 来源：默认策略随安装包内嵌（与 §5.3 的内嵌配置同一机制）；管理员可用 root 拥有的只读文件（例如 `/etc/dsh-kylin/policy.yml`）覆盖。
- 优先级：高于 profile、home 和命令行 overlay，用户补丁无法覆盖被锁定的字段。
- 首批锁定项：
  - 允许的权限预设（例如禁止 `danger-full-access`）与默认审批策略；
  - 启用 / 禁用的插件（锁定 §5.1 的移除清单）；
  - 模型网关地址与可用模型；
  - 是否允许安装本地插件；
  - 网络出口白名单（§6.3）。
- 界面上被锁定的设置项显示为只读，并标注“由管理员配置”。
- **强制力（已确认用户无 sudo / root）**：DEB 安装在 root 拥有的目录中，用户改不了程序文件和 `/etc` 下的策略，本地策略有效。AppImage 是用户自己持有的文件，可以被解包修改，本地策略对它只能算“默认值”。因此凡是必须强制的规则（谁能用哪些模型、限流、审计），都要在服务端由用户令牌校验来保证；若要求本地策略也不可绕过，应只分发 DEB（见第 9 章问题 8）。

### 6.3 网络出口白名单（🟡 → P1）
- 现状：只有 `web-fetch-intranet` 有 origin 白名单。
- 改造：在 Host 层统一校验出站请求（模型、MCP、web-fetch、插件安装），白名单来自 §6.2 策略；不在白名单内的请求直接拒绝并记录。
- 插件安装：禁止依赖解析访问公网注册表（配置 pnpm 离线模式或内网镜像）。

### 6.4 审计日志（❌ → P1）
- 记录对象：登录 / 身份、模型调用（模型、token 数，不含正文，可配置）、Shell 命令、文件写入、审批决定、插件安装与卸载、策略变更。
- 形态：本地 JSONL 追加写入，定期或实时上报到内网审计系统（目标系统见第 9 章问题 7）。
- 实现：新插件订阅现有的会话、工具与审批事件，不修改核心协议。

### 6.5 数据与日志脱敏（✅ 维护）
现有诊断报告与连接采集脚本已做脱敏处理。新增功能必须遵循同一原则：不输出服务地址、凭据、证书路径或主机名。

---

## 7. 新增功能

| 编号 | 功能 | 状态 | 优先级 | 说明 |
| --- | --- | --- | --- | --- |
| NEW-01 | 内网模型网关接入 | ✅ | — | `dsh-llm-intranet-sync`；后续可扩展多网关与 Anthropic 协议（MDL-03） |
| NEW-02 | 知识库检索 | 🟡 | P1 | 已支持 HTTP / MCP 覆盖配置；待做：随包附带并预配置，由策略下发地址，支持需认证的 MCP |
| NEW-03 | 提示词增强 | ✅ | — | 可选 bundle `dsh-experimental-prompt-enhance-bundle`；评估是否默认开启 |
| NEW-04 | 内网插件仓库 / 白名单 | ❌ | P1 | 插件管理器只连接内网 registry；由策略限制可安装的插件清单 |
| NEW-05 | 用量配额与计量展示 | ❌ | P2 | 依赖 AUTH-02 与网关支持 |
| NEW-06 | 内网更新通道 | ❌ | P1 | 当前 Linux 更新器处于停用状态。方案 A：DEB 通过内网 apt 源升级（推荐，最简单）；方案 B：AppImage 检查内网版本服务器并提示下载（可选 zsync） |
| NEW-07 | 离线语音输入 | 🟡 | P2 | 已有 sherpa-onnx linux-x64；需补充 arm64 并完成真机验证 |
| NEW-08 | 离线 Web 版 | 🟡 | P2 | 已有 Chromium 102 兼容层与 `start-dsh.sh lan`；是否正式交付待确认（局域网模式需加认证） |
| NEW-09 | 界面水印 | ❌ | P2 | 依赖 AUTH-02 获取姓名 / 工号 |
| NEW-10 | 国产办公格式（WPS / OFD） | ❌ | P2 | 待确认需求 |

---

## 8. 非功能需求

| 类别 | 要求 |
| --- | --- |
| 兼容性 | 麒麟 V10 amd64 / arm64 真机通过 §4.3 验收；glibc 下限以 Bullseye 为准 |
| 性能 | 冷启动 ≤ 10 秒（国产 CPU 中端机型，兼容模式下软件渲染）；空闲内存 ≤ 800 MB（需实测确认） |
| 可靠性 | 网关或知识库不可用时给出中文提示，不崩溃；连接中断后可自动恢复（已修复心跳误重连） |
| 可维护性 | 定制改动集中在独立插件与 overlay；每次合并上游版本后回归 §4.3 |
| 合规 | 保留许可证声明；新增依赖（如 `bwrap`）需做许可证审查（`bwrap` 为 LGPL-2.0+，以独立二进制形式分发） |
| 文档 | 已有：`docs/intranet-use.zh.md`、`docs/offline-plugins.zh.md`、`docs/kylin-releases.zh.md`；待补：管理员策略配置手册、故障排查手册 |

---

## 9. 待确认问题

**已答复**
- 问题 1 / 1a：需要统一登录；不走网页登录，在客户端内做登录界面，并在内网服务器部署用户管理系统（§5.2）。
- 问题 2 / 2a / 2b：网关地址与内置 key 内嵌在客户端；网关需要校验用户令牌；内置 key 不轮换，上游 key 由管理员在服务器上更换（§5.3、§5.5）。
- 问题 6 / 6a：可自由创建用户命名空间；允许智能体执行 Shell 命令和修改本地文件（§6.1）。
- 问题 12：用户在自己的电脑上没有 sudo / root 权限（§6.2）。

**仍待确认**
1. 【新增，影响 §5.2 选型】现有的内网模型网关是什么软件（vLLM / Ollama / 自研 / 其他）？是否可以替换，或在它前面加一层带用户管理的网关？
2. 【新增】账号从哪里来：管理员在后台逐个创建，还是从人事系统 / AD 批量导入？是否允许用户自助注册？
3. 【新增，请确认 §5.3 的理解】内置 key 只作为“客户端标识”，真正调用模型的 key 只放在服务器上、不进入客户端——是否符合你的意图？
4. 目标机型与 CPU 清单（飞腾、鲲鹏、海光、兆芯、龙芯）及麒麟具体版本（V10 SP1 / 2303 / V11）？
5. 终端是否开启 KYSEC 执行控制？能否申请麒麟软件签名或统一白名单？
6. 交付形态：只交付桌面端，还是同时正式交付离线 Web 版或 CLI？
7. 审计日志上报到哪个系统？留存期多久？是否记录对话正文？
8. 软件分发渠道：用户没有 root，DEB 需要管理员或软件中心代为安装，AppImage 可由用户自行运行。两种都分发，还是只分发其中一种？是否有内网 apt 源（决定 NEW-06 的方案）？
9. 是否有等保、涉密或数据分级要求（是否需要国密算法）？
10. 品牌替换后的产品名称与图标由谁提供？
11. 第 7 章 P1 / P2 功能的实际取舍。

---

## 10. 实施计划（建议）

周数为粗略预估，未经实测；服务端工作量取决于第 9 章问题 1 的选型。

| 阶段 | 内容 | 预估 | 依赖 |
| --- | --- | --- | --- |
| M0 主线与验收 | rc.2 合入 `main`；建立真机验收清单（PLT-03）；产物公网地址扫描 | 1 周 | 问题 4、5 |
| M1 精简与沙箱打包 | 麒麟专用组合内置移除清单（§5.1）；随包带出 `bwrap` 并补冒烟测试（§6.1）；移除 `danger-full-access` | 1–2 周 | — |
| M2 服务端 | 用户管理系统选型与部署（§5.2）；网关校验用户令牌 + 内置 key；`/v1/models` 按用户返回 | 2–4 周 | 问题 1、2、3 |
| M3 客户端登录与模型发现 | `dsh-identity-enterprise` 与登录界面（§5.2）；内嵌地址与内置 key（§5.3）；按用户令牌发现模型及刷新钩子（§5.5） | 2–3 周 | M2 的接口约定（可先用模拟服务并行开发） |
| M4 管控与审计 | 策略层（§6.2）；审计日志（§6.4）；网络白名单（§6.3） | 2–3 周 | 问题 7 |
| M5 品牌与分发 | 品牌替换（§5.4）；内网更新通道（NEW-06）；内网插件仓库（NEW-04） | 1–2 周 | 问题 8、10 |
| M6 安全审计与发布 | 独立安全审计、多机型回归、管理员手册 | 2 周 | — |

---

## 11. 风险

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| 上游处于开发者预览，频繁出现破坏性变更 | 合并成本高（已有 `ui-settings-account` 等侵入性改动） | 改动插件化；每次合并后做 §4.3 回归 |
| 麒麟上沙箱不可用 | 工具不可用，或用户改用无隔离模式 | 随包带出 `bwrap`（§6.1），移除 full-access 预设，真机验证 |
| 沙箱不隔离网络 | 沙箱内命令可访问内网任意地址 | §6.3 网络出口管控；评估是否需要 `--unshare-net` |
| CI 只覆盖 Ubuntu 解包模式 | 真机问题（FUSE、KYSEC、国产 GPU）漏检 | 真机验收清单作为发布门禁 |
| Chromium 侧以 `--no-sandbox` 启动 | 渲染进程被攻破时缺少隔离 | 评估在可开启用户命名空间的终端上去掉该参数 |
| 内置 key 可被本机用户读取，且不轮换 | 被拿去在客户端之外调用网关 | 网关必须同时校验用户令牌，不接受只带内置 key 的请求（§5.3） |
| 客户端内直接提交账号密码 | 密码在传输或日志中泄露 | 强制 HTTPS（内网 CA）；密码不落盘、不写日志；失败锁定（§5.2） |
| 自建 / 引入用户管理系统 | 新增一个需要运维和加固的服务端组件 | 优先评估成熟开源网关；纳入上线前安全审计 |
| AppImage 可被用户解包修改 | 本地策略被绕过 | 强制规则放在服务端；需要本地强制时只分发 DEB（§6.2） |
| 依赖解析访问公网注册表 | 断网安装失败或数据外泄 | 离线模式或内网镜像（§6.3） |
| 商标 | 法律风险 | §5.4 |
| 上游自身未经安全审计（`SAFETY.md`） | 存在未知漏洞 | 上线前安排独立审计 |

---

## 附录 A：v0.1 需求处置对照

| v0.1 内容 | v0.2 处置 |
| --- | --- |
| 基线 `0.2.2-rc.3` | 纠正为 `0.2.2-rc.1`（`main`），rc.2 在分支上 |
| 仅交付 AppImage | 改为 AppImage + DEB（已实现） |
| 新增 `linux-x64` / `linux-arm64` 打包目标 | 已实现，转为维护 |
| 内网模型网关插件 `llm-enterprise` | 已由 `dsh-llm-intranet-sync` 实现，不再另建 |
| 删除官方登录 / 模型 / 遥测 | 部分实现（靠 overlay），改为在产品组合中内置（§5.1） |
| 自动更新删除 | 已实际停用；新增内网更新通道需求（NEW-06） |
| 插件市场删除 | 已关闭插件源探测，支持离线安装；新增内网仓库需求（NEW-04） |
| 内网统一认证 | 保留并升为 P0；改为客户端内登录 + 内网用户管理系统（§5.2），网关校验用户令牌 |
| 策略下发、审计、沙箱 fail-closed | 沙箱本身已 fail-closed；新增“随包附带 `bwrap`”与“系统策略层”的具体方案 |
| 候选新功能清单 | 补录已实现的提示词增强、语音输入、离线 Web、诊断功能 |
