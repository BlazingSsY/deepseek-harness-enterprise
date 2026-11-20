# DeepSeek Harness 麒麟（Kylin）企业内网定制版 —— 产品改造需求文档（PRD）

| 项目 | 内容 |
| --- | --- |
| 文档版本 | v0.1（草案） |
| 编写日期 | 2026-11-16 |
| 上游仓库 | `https://github.com/deepseek-ai/deepseek-harness`（基线版本 `0.2.2-rc.3`） |
| 上游许可证 | MIT（允许修改、再分发、闭源内部使用，须保留版权与许可声明） |
| 目标平台 | 银河麒麟桌面操作系统（Kylin Desktop V10 SP1 及以上），x86_64 / aarch64（LoongArch64 待评估） |
| 交付形态 | 免安装 AppImage 单文件 |
| 状态 | 待评审，第 10 章“待确认问题”需业务方答复 |

---

## 1. 背景与目标

### 1.1 背景
DeepSeek Harness（`dsh`）是 DeepSeek 开源的智能体框架（agent harness），基于 Cordis“一切皆插件”架构，提供 CLI、Web UI 与 Electron 桌面端。上游目前只提供 macOS / Windows 桌面安装包，默认绑定 DeepSeek 官方账号登录、官方模型 API、遥测与自动更新，不满足公司内网、信创（国产化）环境的使用要求。

### 1.2 目标
1. **平台适配**：在麒麟桌面系统上以免安装 AppImage 形式运行。
2. **内网登录**：替换官方登录，接入公司内网统一身份认证。
3. **安全隔离**：不依赖公网；进程、文件、网络受控；数据不出内网。
4. **策略隔离**：由管理员集中下发、用户不可绕过的策略（模型、插件、工具、沙箱、审批）。
5. **功能精简**：删除官方登录、官方默认模型、遥测、自动更新、插件市场等不适用功能。
6. **新增功能**：见第 7 章，按优先级分期交付。

### 1.3 非目标
- 不改造上游核心 agent/session 协议，不承诺与上游会话格式双向兼容。
- 本期不做 Windows / macOS 版本。
- 不对模型推理服务本身做开发（假设内网已有或另行建设模型网关）。

---

## 2. 上游代码现状调研（关键发现）

| 领域 | 上游现状 | 与本需求的关系 |
| --- | --- | --- |
| 技术栈 | Node.js ≥ 24.9、pnpm 11、TypeScript monorepo；桌面端为 Electron 44 + electron-builder 26（`apps/desktop`） | electron-builder 原生支持 `AppImage` 目标 |
| 桌面打包 | `apps/desktop/scripts/electron-builder-config.mjs` 与 `package-target.ts` 只实现 `mac-arm64/mac-x64/win-x64` | 需新增 `linux-x64`、`linux-arm64` 目标与 AppImage 配置 |
| 原生模块 | `native/system/packages` 已有 `linux-x64`、`linux-arm64` 预编译包 | 有基础，需在麒麟上验证 glibc 兼容性 |
| 沙箱 | `packages/sandbox/sandbox-local`：Linux 依次尝试 `bwrap`（bubblewrap）→ Landlock | **风险**：麒麟 V10 内核多为 4.19/5.4，Landlock 需 ≥5.13；`bwrap` 可能未预装或非特权用户命名空间被禁用 → 沙箱可能失效，必须自带 `bwrap` 并做启动自检 |
| 官方登录 | `packages/credentials/deepseek-account`（系统浏览器 OAuth 登录 DeepSeek Platform）、`packages/llm/llm-deepseek-account`、`llm-deepseek-api-key` | 删除，替换为内网认证插件 |
| 桌面内部鉴权 | `packages/host/authentication-desktop`（主进程与 Host 之间的内存凭据）、`authentication-token` | **保留**，这是本地进程间鉴权，不是用户登录 |
| 默认模型 | `packages/llm/llm-deepseek/src/config.ts:116` 硬编码 `PUBLIC_BASE_URL = 'https://api.deepseek.com/anthropic'`；`llm-pi-ai/src/provider-data.generated.ts` 内置大量公网厂商 | 改为内网网关、锁定 baseURL，移除公网厂商清单 |
| 联网能力 | `packages/web/web-search-deepseek`、`web-deepseek-api` 调用官方搜索 | 删除或替换为内网搜索 |
| 遥测/反馈 | `packages/host/product-telemetry-otel`、`packages/client/product-analytics`、`ui-message-feedback`、`identity/anonymous-user-id` | 删除或改为上报内网审计服务 |
| 自动更新 | `electron-updater` + `apps/desktop-publisher`（上传至腾讯云 COS） | 删除；AppImage 采用内网分发更新 |
| 插件体系 | `packages/util/official-bundles`（Profile 模板与 bundle 列表）、插件市场 `apps/plugin-market-generator`、`client/ui-plugin-manager`、`mcp` | 用 bundle 组合实现“功能精简”与“策略锁定” |
| 实验功能 | `packages/experimental/deepseek-chat-import` 等 | 默认全部不打包 |
| 品牌 | `BRAND_GUIDELINES.md`、`@deepseek-ai/dsh-brand`、`productName: 'DeepSeek Harness'` | 需替换为公司品牌，避免商标问题 |

> 说明：以上基于 2026-11-16 浅克隆（`--depth 1`）的代码阅读，项目仍处于开发者预览阶段，上游声明“未来将出现破坏兼容性的变更”，改造须锁定基线版本。

---

## 3. 总体方案

```
┌──────────────── AppImage（单文件，免安装）────────────────┐
│ Electron 主进程 ── 内网登录插件(新) ── 策略加载器(新)       │
│      │                                │                    │
│  Host(dsh runtime, Cordis 插件)  ←── 只读企业策略文件/下发   │
│   ├─ llm-enterprise(新：内网模型网关, baseURL 锁定)         │
│   ├─ sandbox-local(+内置 bwrap，启动自检)                   │
│   ├─ audit-log(新：本地 + 内网审计上报)                     │
│   └─ 精简后的 bundle 组合（删除官方账号/遥测/更新/市场）     │
└───────────────────────────────────────────────────────────┘
          │ HTTPS(企业 CA)            │ HTTPS
   内网 IdP(LDAP/AD/OIDC/CAS)    内网模型网关(OpenAI/Anthropic 兼容)
```

改造原则：
1. **优先以插件/bundle 方式增删功能**，尽量少改上游核心包，降低后续合并上游的成本。
2. 维护独立 fork，使用 `patches/` 或独立分支管理改动，记录每个改动与上游的差异。
3. 所有“删除”须在构建期移除（不打包），而不仅是 UI 隐藏。

---

## 4. 需求一：麒麟系统 AppImage 打包

### 4.1 功能需求
| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| PKG-01 | 新增 `linux-x64`、`linux-arm64` 打包目标，产物为 `*.AppImage` 单文件 | P0 |
| PKG-02 | 内置 Node/Electron 运行时与全部依赖，目标机无需安装 Node、pnpm 或联网 | P0 |
| PKG-03 | 用户数据目录可配置，默认 `~/.config/<产品名>`；支持便携模式（AppImage 同级 `<name>.home` 目录） | P1 |
| PKG-04 | 提供 `.desktop` 集成脚本（可选），在麒麟开始菜单显示图标与中文名称 | P1 |
| PKG-05 | 系统无 FUSE 时可通过 `--appimage-extract-and-run` 运行，并在文档中说明 | P0 |
| PKG-06 | 内置 `bwrap` 静态二进制，用于 Linux 沙箱 | P0 |
| PKG-07 | 中文界面默认、适配麒麟 UKUI 字体与缩放（HiDPI） | P1 |
| PKG-08 | LoongArch64 版本可行性评估（需龙芯版 Electron，如 Loongnix 社区构建） | P2 |

### 4.2 兼容性要求
- 构建机 glibc 版本不得高于目标麒麟版本（建议在麒麟 V10 SP1 或同 glibc 的容器中构建）。
- 验证 Electron 44 在麒麟 V10 上的依赖：glibc、`libnss3`、`libgbm`、`libasound2`、`libfuse2`。
- 需通过麒麟安全中心（KYSEC）可执行文件管控：申请麒麟软件签名，或提供管理员白名单配置说明。
- 需验证国产 CPU：飞腾/鲲鹏（aarch64）、海光/兆芯（x86_64）。

### 4.3 改动点
- `apps/desktop/scripts/electron-builder-config.mjs`：增加 `linux` 配置块（`target: AppImage`、`category`、`icon`、`executableName`）。
- `apps/desktop/scripts/package-target.ts`：增加 Linux 目标。
- 去除 macOS 公证、Windows 签名、上传 COS 相关步骤在 Linux 流水线中的依赖。

---

## 5. 需求二：内网登录系统

### 5.1 功能需求
| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| AUTH-01 | 删除 DeepSeek 官方账号登录（`deepseek-account`、`llm-deepseek-account`）及其 UI 入口 | P0 |
| AUTH-02 | 新增内网认证插件 `credentials/enterprise-account`，支持协议（以第 10 章确认结果为准）：OIDC / OAuth2、CAS、LDAP/AD 账号密码 | P0 |
| AUTH-03 | 启动即强制登录，未登录不可使用任何智能体功能 | P0 |
| AUTH-04 | 令牌安全存储：使用系统密钥环（如可用）或加密本地存储，禁止明文落盘 | P0 |
| AUTH-05 | 访问令牌自动刷新；过期/吊销后会话立即失效并回到登录页 | P0 |
| AUTH-06 | 登录凭据透传至内网模型网关（`Authorization` 头），实现按人鉴权与计量 | P0 |
| AUTH-07 | 支持企业自签 CA 证书（内置或读取系统证书库） | P0 |
| AUTH-08 | 用户信息展示（姓名、工号、部门）、主动退出登录 | P1 |
| AUTH-09 | 可选：离线宽限期（内网短暂不可用时 N 小时内可用） | P2 |
| AUTH-10 | 可选：双因素认证 / 国密（SM2/SM3/SM4）支持 | P2 |

### 5.2 约束
- 保留 `host/authentication-desktop`（Electron 主进程与本地 Host 的私有凭据），不得删除，否则本地 Host 将失去保护。
- Web UI 若保留（`dsh web`），必须同样接入内网登录，且默认只监听 `127.0.0.1`。

---

## 6. 需求三：安全隔离与策略隔离

### 6.1 安全隔离
| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| SEC-01 | 网络出口白名单：仅允许访问配置的内网域名/网段（IdP、模型网关、审计服务）；默认拒绝公网 | P0 |
| SEC-02 | 智能体执行命令必须运行在沙箱内；沙箱不可用时**拒绝执行**（fail-closed），而非静默降级 | P0 |
| SEC-03 | 文件访问范围限定在用户选定的工作区；禁止访问 `~/.ssh`、密钥环、浏览器配置等敏感路径 | P0 |
| SEC-04 | 本地 Web/Host 服务只绑定回环地址，端口随机，需鉴权 | P0 |
| SEC-05 | 会话数据、附件本地加密存储；退出登录可选清除 | P1 |
| SEC-06 | 审计日志：记录登录、模型调用、命令执行、文件写入、审批决策，本地留存并上报内网审计服务 | P0 |
| SEC-07 | 敏感信息检测：发送给模型前对密码、密钥、身份证号等做检测/脱敏（可配置） | P1 |
| SEC-08 | 关闭 `computer-use`、`browser-use` 等高风险能力，或须管理员显式开启 | P0 |

### 6.2 策略隔离（管理员策略 > 用户设置）
| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| POL-01 | 企业策略文件（如 `/etc/<产品名>/policy.json`，root 所有、只读），应用启动时加载并校验签名 | P0 |
| POL-02 | 策略内容：允许的模型列表、模型网关地址、可用工具、可用插件/MCP 白名单、沙箱级别、命令审批模式、网络白名单、数据保留期 | P0 |
| POL-03 | 用户设置不得覆盖策略项；被锁定项在 UI 中置灰并提示“由管理员管理” | P0 |
| POL-04 | 支持按部门/角色下发不同策略（登录后从内网拉取，本地文件为兜底） | P1 |
| POL-05 | 禁止用户安装外部插件、修改 Profile bundle 组合、运行时自修改（`packages/extensions`） | P0 |
| POL-06 | 环境变量（如 `llm-deepseek` 读取的 `BASE_URL` 环境变量）不得绕过策略 | P0 |

---

## 7. 需求四：功能精简

| 编号 | 删除/禁用项 | 相关模块 | 优先级 |
| --- | --- | --- | --- |
| CUT-01 | 官方账号登录与余额查询 | `credentials/deepseek-account`、`llm/llm-deepseek-account` | P0 |
| CUT-02 | 官方 API Key 登录与默认官方模型地址 | `llm/llm-deepseek-api-key`、`llm-deepseek` 中的 `PUBLIC_BASE_URL` | P0 |
| CUT-03 | 内置公网模型厂商列表 | `llm/llm-pi-ai`（`provider-data.generated.ts`） | P0 |
| CUT-04 | 遥测、产品分析、匿名 ID、消息反馈上报 | `host/product-telemetry-otel`、`client/product-analytics`、`identity/anonymous-user-id`、`client/ui-message-feedback` | P0 |
| CUT-05 | 自动更新与发布上传 | `electron-updater`、`apps/desktop-publisher` | P0 |
| CUT-06 | 插件市场与在线插件安装 | `apps/plugin-market-generator`、`client/ui-plugin-manager` | P0 |
| CUT-07 | 官方联网搜索 | `web/web-search-deepseek`、`web/web-deepseek-api` | P0 |
| CUT-08 | 实验功能（如官方聊天记录导入） | `packages/experimental/*` | P0 |
| CUT-09 | 外链：Discord、GitHub Discussions、官方文档、官网 | 客户端 UI 与菜单 | P1 |
| CUT-10 | 不需要的 Profile（`acp`、`sdk`、`sdk-minimal` 等，视需求保留） | `util/official-bundles/src/bundles.ts` | P1 |
| CUT-11 | 品牌替换：产品名、图标、关于页（保留 MIT 版权声明与第三方声明） | `@deepseek-ai/dsh-brand`、`productName` | P0 |

验收要求：构建产物中不含上述包的代码；对产物执行字符串扫描，不得出现 `api.deepseek.com`、`platform.deepseek.com`、遥测上报域名等公网地址。

---

## 8. 需求五：新增功能（候选，按需勾选）

| 编号 | 功能 | 说明 | 建议优先级 |
| --- | --- | --- | --- |
| NEW-01 | 内网模型网关接入 `llm-enterprise` | 支持 OpenAI / Anthropic 兼容协议，多模型由策略下发 | P0 |
| NEW-02 | 审计与合规中心 | 见 SEC-06，提供管理员查询端（可另立项） | P0 |
| NEW-03 | 企业知识库 / RAG 检索 | 接入内网文档库、代码库作为工具 | P1 |
| NEW-04 | 内网插件/技能仓库 | 管理员审核后发布，客户端只能从内网仓库安装 | P1 |
| NEW-05 | 用量配额与计量展示 | 按人/部门 token 配额，与网关联动 | P1 |
| NEW-06 | 内网更新通道 | 检查内网版本服务器，提示下载新 AppImage（可结合 AppImageUpdate + zsync） | P1 |
| NEW-07 | 水印 | 界面显示用户姓名/工号水印，防截屏外泄 | P2 |
| NEW-08 | 国产办公格式支持 | WPS / OFD 文档读取 | P2 |

> 请业务方补充实际需要的新功能，本章为候选清单。

---

## 9. 非功能需求

| 类别 | 要求 |
| --- | --- |
| 性能 | 冷启动 ≤ 10 秒（国产 CPU 中端机型）；内存占用空闲 ≤ 800 MB |
| 可靠性 | 内网 IdP / 网关不可用时给出明确中文提示，不崩溃 |
| 可维护性 | 改动集中于独立插件包；每季度评估一次合并上游版本 |
| 合规 | 保留 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`；新增依赖需做许可证审查；满足等保 2.0 相关要求（如适用） |
| 文档 | 安装运行手册、管理员策略配置手册、故障排查手册（中文） |

---

## 10. 待确认问题

1. 公司内网认证协议是哪种？（OIDC / OAuth2、CAS、LDAP/AD、自研 SSO？是否有测试环境与接入文档）
2. 内网模型网关的协议与地址？使用哪些模型（自部署 DeepSeek 或其他）？是否已有按人鉴权？
3. 目标麒麟版本与 CPU 架构的具体清单？（V10 SP1 / 2303 / V11；飞腾、鲲鹏、海光、兆芯、龙芯）
4. 终端是否开启麒麟安全中心（KYSEC）的执行控制？能否申请麒麟软件签名或统一白名单？
5. 需要保留哪些形态：仅桌面端，还是同时保留 CLI / Web UI？
6. 是否允许智能体执行 Shell 命令和修改文件？审批策略由谁决定？
7. 审计日志上报到哪个系统？留存期多久？
8. 第 8 章新增功能的实际清单与优先级。
9. 是否有等保、涉密或数据分级要求（影响加密算法是否需国密）？

---

## 11. 实施计划（建议）

| 阶段 | 内容 | 预估 |
| --- | --- | --- |
| M0 技术验证 | fork 并锁定基线；在麒麟 V10 上跑通 `pnpm build` 与 Linux 未签名打包；验证 Electron、原生模块、`bwrap` 沙箱 | 1–2 周 |
| M1 精简与品牌 | 完成第 7 章删除项与品牌替换；产物公网地址扫描通过 | 1–2 周 |
| M2 登录与模型 | 内网认证插件、内网模型网关插件、证书适配 | 2–3 周 |
| M3 安全与策略 | 策略加载器、网络白名单、沙箱 fail-closed、审计日志 | 2–3 周 |
| M4 新增功能 | 按第 8 章确认结果 | 视范围 |
| M5 测试与发布 | 多机型兼容性测试、安全测试（渗透/代码审计）、文档、内网发布 | 2 周 |

---

## 12. 风险

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| 上游处于开发者预览，频繁破坏性变更 | 合并上游成本高 | 锁定基线；改动插件化；按季度评估升级 |
| 麒麟内核不支持 Landlock、`bwrap` 不可用 | 沙箱失效，命令可直接操作主机 | 内置 `bwrap`，启动自检，失败即禁用执行（fail-closed） |
| glibc / 依赖库不兼容 | AppImage 无法启动 | 在目标系统同版本环境构建；多机型测试 |
| LoongArch64 缺少官方 Electron | 龙芯机器无法使用 | 单独评估社区构建或改用 Web UI + 浏览器方案 |
| KYSEC 拦截未签名程序 | 用户无法运行 | 申请麒麟签名或管理员白名单 |
| 上游自身未经安全审计（见 `SAFETY.md`） | 存在未知漏洞 | 上线前安排独立安全审计 |
| 商标与品牌 | 法律风险 | 去除 DeepSeek 名称与标识，仅在声明中保留版权信息 |
