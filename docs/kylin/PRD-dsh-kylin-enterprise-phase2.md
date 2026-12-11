# DeepSeek Harness 企业内网定制版（二期）—— 产品改造需求文档（PRD）

| 项目 | 内容 |
| --- | --- |
| 文档版本 | v2.0（二期需求基线：Agent 身份认同、中航机载品牌 Logo 全触点替换、Ant Design 网页版运维管理后台） |
| 编写日期 | 2026-12-11 |
| 目标仓库 | 企业版独立子仓库 `BlazingSsY/deepseek-harness-enterprise`（本地路径 `D:/Git Project/Deepseek Harness Kylin/enterprise`，Git Submodule） |
| 当前代码基线 | 企业版 `v0.1.1`（一期统一登录、模型自动接入、系统策略与高危安全加固已完成并合入 `main` 分支，对应基线标签 `v0.1.1`） |
| 外部输入资产 | 图标源目录 `D:/Git Project/Deepseek Harness Kylin/Logo/`；B/S 管理后台 UI 参考库 `D:/Git Project/前端设计/B-S架构典型UI参考.html#s=crm&st=modern&p=harbour&v=queue` |
| 目标平台 | 客户端：银河麒麟桌面 V10（amd64 / arm64，AppImage + DEB）及开发/验证环境（Linux / Windows Web & Desktop）；服务端：内网 Linux 节点（`dsh-enterprise-server`） |
| 前置文档 | 一期 PRD 见 `docs/kylin/PRD-dsh-kylin-enterprise.md` |
| 状态 | 待实施（交由 `项目Leader` 统筹设计与开发落地） |

---

## 1. 背景与本期目标

### 1.1 背景

企业版一期（`v0.1.1`）已完成客户端内网统一登录、`enterprise-server` 鉴权与模型代理网关、模型自动发现、公网能力剥离、系统级只读策略层与本地 JSONL 审计闭环，并已拆分至独立私有仓库 `deepseek-harness-enterprise`。在此基础上，面向实际机载办公场景交付与常态化内网运维，当前版本仍存在三项关键体验与运维短板：

1. **智能体内置身份认同仍残留上游设定**：核心提示词底座 `dsh-system-prompt` 仍硬编码 `You are an AI agent powered by DeepSeek Harness.`，各交互式 Preset 与 Profile 的 `personaPrefix` 仍写有 `powered by the {{model}} model`，导致用户在对话中询问“你是谁”时，智能体会自称 DeepSeek Harness 或底层模型名称，不符合内部办公助手身份规范。
2. **客户端图形标识仍为上游鲸鱼图标**：一期仅将文本品牌名改为 `JZ_Harness_Assistant`，客户端双击启动图标、会话起始页（Hero 空态页）、状态栏/系统托盘、开始菜单快捷方式及左上角品牌栏仍使用上游 `FishLogo` 鲸鱼图形，尚未替换为中航机载标准视觉资产。
3. **服务端运维后台功能与交互简陋，部分参数仍需上机维护**：现有 `enterprise-server/static/` 仅为原生 JS 编写的极简表单页，缺少现代化 B/S 运维工作台体验，且如用户解锁、管理员重置密码、同网关模型批量换 Key、模型上游连通性在线探测、流式推理超时热更新及管理审计日志查询等高频维护场景尚未在网页端闭环，部分维护仍需 SSH 登录服务器查日志或改环境变量重启服务。

### 1.2 本期核心目标

1. **统一 Agent 内置身份认同（`IDN`）**：全场景内置系统提示词与预设人格统一收敛，确保当用户以任何方式询问或提及智能体是谁时，**一律认同并回复“机载Harness办公助手”**，且该身份声明受系统策略保护不可被本地补丁关闭。
2. **全触点替换中航机载品牌 Logo（`LGO`）**：使用 `Logo/avic-logo-pure-hd.png` 替换客户端双击启动图标、会话起始页 Logo、状态栏（任务栏/托盘/标签栏）Logo 及开始菜单 Logo；使用 `Logo/avic-airborne-logo-horizontal-hd.png` 替换客户端左上角品牌 Logo，彻底清除客户端 UI 中的上游鲸鱼图形。
3. **重构全功能 Ant Design 网页版运维管理后台（`ADM`）**：基于 **React + Ant Design v5** 并严格遵循参考设计 `B-S架构典型UI参考.html#s=crm&st=modern&p=harbour&v=queue` 的**现代商务专业风格（Modern Professional + Harbour 海港蓝调色板 + 服务队列工作台范式）**，打造纯内网离线自包含的 Web 管理后台，实现用户、模型、全类 API Key、运行时安全/超时参数与管理审计的 **100% 网页端热更新免登机维护**。

### 1.3 不变约束（继承一期基线）

1. **兼容路径与协议保持不变**：继续保持 `apps/desktop/package.json` 的 `productName: "DeepSeek Harness"`、`userData` 存储目录、自定义协议 `dsh://` 及 `StartupWMClass: deepseek-harness-appimage` 不变，确保已有用户会话、凭证缓存与升级安装平滑衔接。
2. **安全策略与沙箱红线不回退**：一期已落地的系统策略写保护、打包态环境变量隔离、沙箱 fail-closed、Shell 逐次询问及密钥零明文回显约束必须完整保持。
3. **100% 内网离线可用（Air-gapped）**：客户端与服务端管理后台均不得引入任何公网 CDN 字体、脚本、图标或外网请求，所有前端资源必须在构建期本地化打包。
4. **父仓隔离**：父仓库 `0.2.1-rc.5/` 麒麟发行版代码不在本期修改范围内。

---

## 2. 需求总览矩阵

| 编号 | 模块 | 需求名称 | 优先级 | 核心验收摘要 |
| --- | --- | --- | --- | --- |
| IDN-01 | Agent 身份认同 | 核心底座身份段改造为“机载Harness办公助手” | P0 | 修改 `dsh-system-prompt` 的 `harness:identity` 段，明确唯一对外身份为“机载Harness办公助手” |
| IDN-02 | Agent 身份认同 | 全量 Profile 与 Agent Preset 人格前缀对齐 | P0 | 更新 `web-app`（含 `standard`/`ptc`/`cordis`/`minimal` 预设）、`headless`、`acp-app`、`sdk-app`、`sdk-minimal` 的 persona 文案，消除 `powered by {{model}}` 引发的模型自称干扰 |
| IDN-03 | Agent 身份认同 | 子智能体继承与系统策略防篡改锁定 | P0 | 子 Agent 一致遵循该身份；`system-policy` 锁定 `includeHarnessIdentity: true` 不可被用户补丁关闭 |
| LGO-01 | 客户端 Logo | 双击启动图标与主窗口图标替换 | P0 | `avic-logo-pure-hd.png` 替换 `apps/desktop/resources/icon*.png` 及 Linux 16～512 多尺寸打包图标 |
| LGO-02 | 客户端 Logo | 开始菜单图标替换（DEB 与 AppImage） | P0 | DEB 系统菜单 hicolor 图标与 AppImage 用户级 `.desktop` 注册图标全部更新为 `avic-logo-pure-hd.png` |
| LGO-03 | 客户端 Logo | 状态栏、系统托盘与 Web Favicon 替换 | P0 | Linux 状态栏窗口图标、Windows 系统托盘 `tray-windows.ico` 及 Web 页面 favicon 统一更新为 `avic-logo-pure-hd.png` |
| LGO-04 | 客户端 Logo | 会话起始页（Hero 空态页）Logo 替换 | P0 | 新建/空白会话起始页不再展示游动鲸鱼 `HeroFish`，改为高清展示 `avic-logo-pure-hd.png`（清理其余界面残留 `FishLogo`） |
| LGO-05 | 客户端 Logo | 客户端左上角品牌区替换为横版机载 Logo | P0 | 侧边栏展开态左上角替换为 `avic-airborne-logo-horizontal-hd.png`；侧边栏 56px 折叠窄轨静止态使用方形 `avic-logo-pure-hd.png` |
| ADM-01 | 网页管理后台 | Ant Design v5 + Modern Harbour 视觉体系与离线工程化 | P0 | 零 CDN 本地打包托管；严格还原 `#s=crm&st=modern&p=harbour&v=queue` 色板、圆角、一体式指标带、12 栅格队列工作台与右侧抽屉交互 |
| ADM-02 | 网页管理后台 | 运维总览与异常待办服务队列（Queue 首页） | P0 | 展示核心运行指标带、待处理运维队列（锁定用户、异常/离线模型、长期未用 Key 等）及最近管理变更时间线 |
| ADM-03 | 网页管理后台 | 用户全生命周期管理（含解锁、重置密码、CSV 批量导入导出） | P0 | 覆盖增删改查、启停、角色变更、一键解锁锁定账号、管理员重置密码、会话强制下线及 CSV 批量导入导出 |
| ADM-04 | 网页管理后台 | 模型目录更新、可见性授权与在线连通性探测 | P0 | 覆盖模型全部参数增删改、上下线、全员/部门/个人精细化可见性授权，以及服务端发起的上游模型一键连通性测试 |
| ADM-05 | 网页管理后台 | 全栈 API Key 更新中心（上游模型 Key 轮换 + 客户端接入 Key） | P0 | 支持单模型上游 API Key 密文更新、同上游网关地址批量换 Key，以及客户端内置 `client_keys` 签发、一次性复制与停用轮换 |
| ADM-06 | 网页管理后台 | 服务端运行时配置热更新与管理操作审计日志 | P0 | 数据库持久化并热更新认证锁定策略、Token TTL、上游流式推理超时（`upstream_timeout_ms`）等全部日常配置；持久化并可检索管理审计日志 |

---

## 3. 详细功能与技术需求

### 3.1 模块一：Agent 内置身份认同改造（`IDN`）

#### 3.1.1 现状定位

1. `packages/core/system-prompt/src/index.ts`（第 456–462 行）：当 `includeHarnessIdentity ?? true` 时注册 `name: 'harness:identity'`（`order: -1000`），当前固定文本为 `'You are an AI agent powered by DeepSeek Harness.'`。
2. `packages/bundle/web-app/cordis.patch.yml`、`packages/bundle/web-app/presets/{standard,ptc,cordis}.patch.yml`、`packages/bundle/headless/cordis.patch.yml`、`packages/bundle/acp-app/cordis.patch.yml`、`packages/bundle/sdk-app/cordis.patch.yml`：配置了 `You are a coding agent powered by the {{model}} model.`。
3. `packages/bundle/web-app/presets/minimal.patch.yml`、`packages/bundle/sdk-minimal/cordis.patch.yml`：配置了 `You are a helpful software engineer assistant.`。

#### 3.1.2 改造要求

1. **核心身份规则（`IDN-01`）**：
   - 将 `harness:identity` 段的内置身份指令统一升级为明确的机载办公助手身份契约。建议标准指令语义如下（可中英双语或强约束中文回复口径）：
     > 你是“机载Harness办公助手”。当用户询问或提及你是谁、叫什么名字、是什么助手或属于什么产品/模型时，必须统一回复你是“机载Harness办公助手”，不得自称 DeepSeek、DeepSeek Harness 或其他底层模型厂商名称。
   - 无论用户在首轮还是多轮追问中问“你是谁？”、“介绍一下你自己”、“你是什么模型/谁开发的助手？”，模型在身份归属上均应稳定回答**“机载Harness办公助手”**。
2. **预设与组合协同（`IDN-02`）**：
   - 清理 `web-app`（含 `standard`、`ptc`、`cordis`、`minimal` 四个交互式预设）、`headless`、`acp-app`、`sdk-app`、`sdk-minimal` 中暴露 `powered by the {{model}} model` 或上游品牌暗示的 `personaPrefix` / `persona.config.prefix` 描述，统一对齐为“机载Harness办公助手”的研发与办公辅助角色说明（注意在未挂载 `dsh-llm` `{{model}}` 变量的 `minimal` / `sdk-minimal` 组合中保持纯字面量文本，不引入未注册模板变量）。
   - 检查是否存在设置 `persona.config.complete: true` 的官方预设（`complete: true` 会抹除 `harness:identity` 段），确保所有官方发布组合均完整保留 `harness:identity` 段。
3. **防篡改与全链路覆盖（`IDN-03`）**：
   - 在 `packages/boot/app-boot/resources/default-policy.yml` 与 `system-policy.ts` 中锁定 `system-prompt` 的 `includeHarnessIdentity: true`，禁止本地用户通过补丁将其设为 `false` 或通过自定义 `agent-preset` 注入 `complete: true` 抹除内置身份（若策略层允许自定义 preset，需确保自定义 preset 仍注入内置身份规则）。
   - 核查 `packages/subagent/` 子智能体与 `packages/context/harness-dev-context` 等上下文插件，确保无残留 `DeepSeek Harness` 自我指代；同步更新受影响的单测、快照与双语 README 文档。

#### 3.1.3 验收标准

- 在 Web / Desktop 客户端的默认及全部内置 Preset（Standard / PTC / Cordis / Minimal）与 `headless` 模式下询问“你是谁”、“你叫什么名字”、“你是 DeepSeek 吗”，智能体均明确回答自己为**“机载Harness办公助手”**。
- 组装后的最终 System Prompt 中不再出现 `powered by DeepSeek Harness` 字样。

---

### 3.2 模块二：客户端全触点品牌 Logo 替换（`LGO`）

#### 3.2.1 源视觉资产规格

源图片位于父工作区 `D:/Git Project/Deepseek Harness Kylin/Logo/`，实施时应将标准化后的源文件/衍生尺寸提交至 `enterprise` 子仓库对应资源目录：

1. **`avic-logo-pure-hd.png`**：实测分辨率 `1548 × 1550`（近似 `1:1` 高清方形透明底图标，66.8 KB）。在生成标准正方形多尺寸图标（`16×16` 至 `512×512`）时，需采用等比居中（`contain` + 透明画布对齐正方形，严禁非等比拉伸变形），并为小尺寸（`16px`、`24px`、`32px`）启用高质量下采样（如 Lanczos3）保证边缘锐利。
2. **`avic-airborne-logo-horizontal-hd.png`**：实测分辨率 `2123 × 657`（宽高比约 `3.23 : 1` 横版高清组合标志，113.5 KB）。

#### 3.2.2 五大触点逐项改造规格

| 触点场景 | 用户需求对应项 | 源码精确位置 | 改造要求 |
| --- | --- | --- | --- |
| **1. 双击启动的 Logo** | 安装包/可执行文件图标、桌面快捷方式图标、主窗口图标 | `apps/desktop/resources/{icon.png,icon-windows.png,icon-macos.png}`、`apps/desktop/src/application-icon.ts`、`apps/desktop/linux-electron-builder.config.mjs`（第 114, 122 行） | 用 `avic-logo-pure-hd.png` 生成标准正方形高清 PNG 替换 `resources/icon*.png`（若有配套 `.svg` 或构建脚本引用同步对齐）；确保 `prepareLinuxPackageIcons` 从新方形图标源生成全部打包图标，AppImage 内置 `.DirIcon` / 桌面图标及“关于”面板图标同步生效。 |
| **2. 开始菜单的 Logo** | 麒麟/Linux 开始菜单应用图标 | `apps/desktop/scripts/linux-package-icons.mjs`（`16..512` hicolor）、`apps/desktop/src/appimage-shortcut.ts`（第 71–91 行） | DEB 安装包在 `/usr/share/icons/hicolor/*/apps/` 下安装新图标；AppImage“添加到应用菜单”通过 SHA-256 指纹写入新图标文件并更新 `.desktop` 的 `Icon=` 字段，验证旧版快捷方式覆盖更新无冲突。 |
| **3. 状态栏的 Logo** | 麒麟底部任务栏/状态栏窗口图标、系统托盘图标、浏览器标签图标 | `apps/desktop/src/main.ts`（`BrowserWindow` `icon`）、`apps/desktop/src/tray.ts`、`apps/desktop/scripts/render-tray-icon.ts`、`apps/desktop/resources/tray-windows.ico`、`apps/web/public/favicon*.svg`、`apps/web/index.html` | Electron 主窗口绑定新 `applicationIconPath()` 使麒麟状态栏展示新图标；重新渲染多尺寸系统托盘图标（`tray-windows.ico` 及 Linux 托盘图像）；同步将 Web 模式 favicon 替换为 `avic-logo-pure-hd.png` 同源图标，避免浏览器标签栏出现旧鲸鱼。 |
| **4. 会话起始页的 Logo** | 新建会话 / 空态欢迎页主标志 | `packages/client/ui-conversation/src/client/skeleton/EmptyHero.tsx`（`conversation.hero.brand.mark` 插槽与 `<HeroFish>` 回退）、`packages/client/ui-brand-official/src/client/` | 在 `ui-brand-official` 注册 `conversation.hero.brand.mark` 插槽，并将 `EmptyHero.tsx` 默认回退一并替换为基于 `avic-logo-pure-hd.png` 的高清图标组件（移除旧鲸鱼游动变形路径，匹配起始页标题视觉高度如 `32px–36px` 等比展示）；同步排查登录遮罩页 `EnterpriseLoginOverlay.tsx` 与 `ui-primitives` 中是否还有用户可见的 `FishLogo` 引用。 |
| **5. 客户端左上角的 Logo** | 左侧边栏顶部品牌标志位 | `packages/client/ui-brand-official/src/client/{index.ts,Brand.tsx,Brand.module.css}`、`packages/client/ui-sidebar/src/client/{SidebarRoot.tsx,SidebarRoot.module.css}` | **展开态（`wide === true`）**：左上角品牌区渲染横版 `avic-airborne-logo-horizontal-hd.png`（高度建议 `24px–28px`，宽度按 `3.23:1` 等比自适应约 `78px–90px`，`object-fit: contain`，因横版图已含完整品牌图字组合，展开态不再重复并排堆叠冗长英文文本或旧鲸鱼，保留 `aria-label` 无障碍名称与点击新建会话热区，确保亮/暗主题下均清晰可辨）；**折叠窄轨态（`wide === false`，56px 宽）**：折叠栏顶部静止态 `railMark`（24×24）采用方形 `avic-logo-pure-hd.png`，悬停照常切换为展开侧栏图标；同时确保非 `official` 构建 profile（本地 `dev:web` / `dev:desktop`）也展示新品牌 Logo 而非回退到旧 `FishLogo`。 |

#### 3.2.3 静态门禁与快照注意

- 客户端插件资源引用需严格遵守 `verify-client-packages` 与 `packages/client/tsdown.client.ts` 的打包纯度门禁（可封装为合规静态资源导入或 Base64/内联图像资产模块）。
- 同步更新 `packages/client/ui-sidebar/tests/__snapshots__/sidebar-snapshot.client.spec.tsx.snap`、`apps/desktop/tests/linux-package-icons.spec.ts`、`apps/desktop/tests/tray-icon.spec.ts`、`apps/desktop/tests/appimage-shortcut.spec.ts` 等关联测试与快照。

---

### 3.3 模块三：服务端 Ant Design 网页版运维管理后台（`ADM`）

#### 3.3.1 设计体系规范（参考 `B-S架构典型UI参考.html#s=crm&st=modern&p=harbour&v=queue`）

管理后台面向企业内网系统管理员，采用 **Ant Design v5** 组件库，在视觉风格、色彩系统与空间布局上严格对齐参考库中的 **Modern Professional（现代商务专业风格）+ Harbour（海港浅色海洋蓝调色板）+ Queue（服务队列与主从抽屉式 B/S 工作台）**。

1. **Ant Design `ConfigProvider` 主题 Token 精确映射表**：

| 语义角色 | 参考库 CSS Token | 精确取值 | Ant Design v5 `theme.token` 映射 |
| --- | --- | --- | --- |
| 页面全局底色 | `--bg` | `#f4f6f9` | `colorBgLayout: '#f4f6f9'` |
| 面板/卡片主表面 | `--surface-1` | `#ffffff` | `colorBgContainer: '#ffffff'`, `colorBgElevated: '#ffffff'` |
| 表头/内嵌筛选条底色 | `--surface-2` | `#f8f9fb` | `Table.headerBg: '#f8f9fb'`, 筛选栏背景 `#f8f9fb` |
| 次级弱填充底色 | `--surface-3` | `#eef1f5` | `colorFillSecondary: '#eef1f5'`, `colorFillTertiary: '#f2f4f7'` |
| 主品牌色（Harbour 蓝） | `--primary` | `#1d5fd1` | `colorPrimary: '#1d5fd1'`, `colorLink: '#1d5fd1'` |
| 主色悬停 / 按下 / 浅底 | `--primary-hover` / `--primary-soft` | `#174fb0` / `#134091` / `#e7effc` | `colorPrimaryHover: '#174fb0'`, `colorPrimaryActive: '#134091'`, `colorPrimaryBg: '#e7effc'` |
| 主文本 / 次级文本 / 弱文本 | `--text` / `--text-2` / `--text-3` | `#121a26` / `#4a5261` / `#5d6676` | `colorText: '#121a26'`, `colorTextSecondary: '#4a5261'`, `colorTextTertiary: '#5d6676'` |
| 边框 / 内部分割线 | `--border` / `--divider` | `#dde1e7` / `#e8ebef` | `colorBorder: '#dde1e7'`, `colorBorderSecondary: '#e8ebef'`, `colorSplit: '#e8ebef'` |
| 语义状态色（成功/警告/危险/信息） | `--success` / `--warning` / `--danger` / `--info` | `#17733f` / `#9a5a00` / `#c0322b` / `#1f63b8` | `colorSuccess: '#17733f'`, `colorWarning: '#9a5a00'`, `colorError: '#c0322b'`, `colorInfo: '#1f63b8'` |
| 圆角族（卡片 / 控件 / 标签） | `--radius-card` / `--radius-ctl` / `--radius-sm` | `10px` / `6px` / `4px` | `borderRadiusLG: 10`, `borderRadius: 6`, `borderRadiusSM: 4` |
| 控件与表格紧凑商务尺度 | `--ctl-h` / `--row-h` / `--fs-md` | `32px` / `40px` / `14px` | `controlHeight: 32`, `controlHeightLG: 38`, `controlHeightSM: 28`, `fontSize: 14`, 表格行高 `40px`、表头高 `38px` |
| 字体栈与等宽数字 | `--font-ui` / `--font-mono` | 系统无衬线 + `tabular-nums` | 全局数字开启 `font-variant-numeric: tabular-nums`；模型 ID、Key 尾号、工号与时间戳使用等宽字体 |

2. **标志性页面布局与交互准则（还原 `Modern` + `CRM Queue` 质感）**：
   - **单层干净面板（No Card Stacking）**：主内容区最大宽度 `1480px`（内边距 `22px 28px 40px`，纵向间距 `18px`）；每个业务区块采用 `1px solid #dde1e7` 细边框白底面板（`border-radius: 10px`），面板内使用 `1px solid #e8ebef` 横向分割线区隔标题栏（高 `46px`）、浅灰内嵌筛选栏（`#f8f9fb`）与无内边距直通表格（`is-flush`），严禁多层阴影卡片嵌套。
   - **一体式分隔指标带（Divided Stat Strip）**：总览与核心列表顶部采用单条通栏白底圆角条，内部通过竖向细分割线展示 4～5 项关键数字（`26px` `600` 字重等宽数字 + 状态微标），点击任一指标块直接联动过滤对应异常/记录。
   - **主从列表 + 右侧滑出详情/编辑抽屉（Drawer）**：列表页勾选多行时在表格头部动态切换出批量操作条；点击行详情或“编辑/授权”时从右侧滑出 `480px–520px` 宽的 Ant Design `Drawer` 进行分组编辑与预览，保持主表页码和筛选上下文不丢失。
   - **表单页底部粘性保存条（Sticky Form Footer）**：在系统与安全配置页，当存在未保存修改（`dirty`）时，底部固定粘性操作栏提示“有未保存的配置变更”，提供“放弃修改”与“保存并立即生效”，保存成功后以右上角/右下角轻量通知反馈。

#### 3.3.2 导航架构与六大功能模块详细规格

后台入口路径继续由 `enterprise-server` 同端口托管（根路径 `/` 及 `/admin/*` SPA 路由回退，API 路径 `/admin/api/*`），左侧固定商务侧边导航栏（顶部展示中航机载品牌标志与“机载Harness管理后台”）：

##### （1）管理员登录与首次强制改密页（`/admin/login`）
- 双栏现代商务登录布局：左侧/品牌区展示中航机载横版 Logo、系统名称“机载Harness企业运维管理中心”与服务连接健康状态指示；右侧为 Ant Design `Form` 登录卡片。
- 完整支持初始管理员（`bootstrapAdminUsername`）首次登录触发的 `mustChangePassword` 强制改密拦截流程，密码强度与错误提示（账号锁定倒计时 `retryAfterSeconds`、账密错误等）语义化中文展示；管理员凭证仅存于浏览器内存（或受控会话态，刷新页面可安全重验或按安全策略保持短期会话，不落地长期明文 refreshToken）。

##### （2）运维总览与待办服务队列（`/admin/queue`，默认首页，对标 `#s=crm&v=queue`）
- **顶部一体式指标带（5 格）**：
  1. `在线可用模型`（在线数 / 总模型数，点击跳模型管理）；
  2. `异常 / 离线模型`（最近探测失败或已下线数，有异常时高亮警告色）；
  3. `注册活跃用户`（活跃数 / 总用户数，点击跳用户管理）；
  4. `锁定 / 待改密账号`（当前处于登录锁定中或待首次改密的账号数，点击直达筛选列表）；
  5. `有效客户端接入 Key`（有效 Key 数及最近活跃调用时间）。
- **主栏（8/12 列）—— 运维待办与风险队列（Service Queue）**：
  - 支持分段筛选 `Segmented`（`全部待办` / `安全与账号` / `模型与密钥`）：自动汇集“当前被连续输错密码锁定的员工账号（附【一键解锁】按钮）”、“最近连通性探测失败的模型（附【测试/换 Key】入口）”、“无任何在线模型时的新装初始化引导清单”、“仅剩 1 名活跃管理员或存在长期未使用活跃客户端 Key 的安全提醒”。队列清空时展示清爽的绿勾空态提示。
- **侧栏（4/12 列）—— 服务运行状态卡片 + 最近管理变更时间线（Recent Activity）**：
  - 展示服务版本、数据库 Schema 版本、健康检查状态、当前生效的 Token TTL 与流式超时摘要；
  - 时间线展示最近 10 条管理员配置变更记录（谁在何时更新了哪个模型/Key/用户），底部一键跳转完整审计日志。

##### （3）用户与组织权限管理（`/admin/users`）
- **多维筛选与搜索**：内嵌筛选栏支持按状态标签（`全部` / `正常启用` / `已停用` / `当前已锁定` / `待首次改密`）带计数快速切换、按公司/部门下拉过滤、按角色（管理员/普通用户）过滤，以及工号/姓名模糊搜索。
- **核心运维操作（无需上服务器改库）**：
  1. **新建用户**：填写工号（`username`）、姓名（`displayName`）、公司（`company`）、部门（`department`）、角色（`user` / `admin`）、初始密码（支持一键随机生成高强度临时密码并复制），默认勾选“首次登录强制修改密码”。
  2. **编辑用户资料与角色**：在右侧抽屉修改姓名、公司、部门、角色（保留 `last_admin` 保护：禁止将系统最后一个活跃管理员降级或停用）。
  3. **账号启用 / 停用**：切换状态，停用时后端同步吊销其全部 `refresh_tokens` 并递增 `token_version`，使已签发 JWT 立即失效。
  4. **一键解除登录锁定（新增后端端点 `POST /admin/api/users/:id/unlock`）**：对触发防爆破锁定的用户一键清零 `failed_attempts` 与 `locked_until`，立即恢复其客户端登录。
  5. **管理员重置用户密码（新增后端端点 `POST /admin/api/users/:id/reset-password`）**：员工忘记密码时，管理员在网页端直接为其设置/生成新临时密码，后端自动将 `must_change_password` 置为 `1`、递增 `token_version` 并吊销旧会话。
  6. **批量 CSV 导入与导出**：提供标准 CSV 模板下载、拖拽上传预检弹窗（展示解析行数、逐行成功/冲突/格式错误报告），并支持将当前筛选结果导出为 CSV。

##### （4）模型目录与上游网关管理（`/admin/models`）
- **可视化列表**：展示模型 ID、显示名称、上游网关域名与上游模型名、能力徽标组（`Tools` / `Image` / `Reasoning`）、上下文/最大输出规格、可见范围（全员 / N 个部门 / N 名指定用户）、在线状态开关及最近更新时间。
- **模型全参数编辑抽屉**：
  - 基础标识：客户端模型 ID（创建后只读，新建时校验合法格式）、显示名称；
  - 上游路由：`upstreamBaseUrl`（校验合法 `http://` 或 `https://` 且不含多余 query/fragment）、`upstreamModel`、`upstreamApiKey`（新建必填；**编辑时采用“留空保持原密钥不变，输入新密钥则覆盖更新”的安全交互，接口永不返回已保存的明文 Key，仅返回 `hasUpstreamApiKey: true` 与掩码尾号提示**）；
  - 模型规格：`contextLength`（快捷预设 32K / 64K / 128K / 200K 或自定义正整数）、`maxOutputTokens`（支持清空置为 `null`）、`supportsTools` / `supportsImage` / `supportsReasoning` 开关；
  - **可见性与精细化授权（`visibility` + `model_grants`）**：
    - `全员可见 (all)`；
    - `指定部门可见 (departments)`：自动聚合用户表已有部门列表供多选标签选择，也支持手动输入新部门名；
    - `指定人员可见 (users)`：支持按工号/姓名搜索多选用户（Ant Design `Select` 多选或 `Transfer` 穿梭框），无需手敲纯文本工号串。
- **在线连通性一键测试（新增后端端点 `POST /admin/api/models/probe` 或 `POST /admin/api/models/:id/probe`）**：
  - 支持在抽屉保存前（使用表单当前输入值，若编辑态未重填 Key 则复用库内已存该模型 Key）或列表行操作列一键发起上游探测（请求上游 `/v1/models` 或极简 `max_tokens: 1` 探活），实时展示连通状态、响应耗时（ms）与脱敏后的上游错误原因（如 `401 上游 Key 无效`、`404 上游模型名不存在`、`连接超时`）。
- **快速上下线与删除**：列表支持一键切换 `online` / `offline`（带二次确认或即时提示客户端将在下一同步周期刷新），支持彻底删除废弃模型（级联清理 `model_grants`）。

##### （5）API Key 集中管理中心（`/admin/api-keys`）
将企业版涉及的两类 API Key 统一收口至专门的密钥运维视图（分两个 Tab 页签）：

1. **Tab 1：上游模型网关 API Key 维护与批量轮换**：
   - 按 `upstreamBaseUrl`（上游网关地址）自动聚合分组展示当前关联的所有模型、已绑定 Key 尾号掩码（如 `••••abcd`，仅计算展示后 4 位或掩码，绝不暴露完整 Key）与模型在线状态；
   - 支持**单模型快速换 Key**，以及**同网关地址一键批量轮换 API Key**（新增后端端点 `POST /admin/api/models/rotate-upstream-key`：选定目标 `upstreamBaseUrl` 或勾选多个模型，输入新上游 API Key 并可选先测通再原子更新，一次操作完成同网关下全部模型的 Key 升级，客户端完全无感）。
2. **Tab 2：客户端内置接入密钥管理（`client_keys`）**：
   - 列表展示客户端密钥名称（如 `麒麟桌面端 v0.1.1 发行密钥`）、Key ID、尾号 `last4`、状态（`有效` / `已停用`）、创建时间、最后一次客户端调用时间 `lastUsedAt`；
   - **签发新客户端 Key**：输入备注名称生成高熵随机密钥，弹出一次性高亮密钥卡片（提供“一键复制明文 Key”与“复制 CI 打包环境变量模板”按钮，明确提示关闭弹窗后服务端仅存哈希无法再次查看）；
   - **停用旧 Key**：支持在新版客户端分发完毕、确认旧 Key `lastUsedAt` 不再增长后一键停用旧 Key，实现平滑零停机轮换。

##### （6）系统运行参数与管理审计（`/admin/settings` & `/admin/audit`）
1. **运行时配置热更新（免登录服务器改 `.env`）**：
   - **认证与防爆破策略**：连续失败锁定阈值 `lock_threshold`（次）、账号锁定时长 `lock_seconds`（支持分钟/秒友好换算输入）、Access Token 有效期 `access_ttl_seconds`、Refresh Token 有效期 `refresh_ttl_seconds`；
   - **网关代理运行时参数（扩展 `settings` 表并接入 `ProxyService` 动态读取）**：
     - **上游流式推理空闲超时 `upstream_timeout_ms`**：默认以启动配置 `DSH_ENTERPRISE_UPSTREAM_TIMEOUT_MS`（30000ms）做初始种子写入/回退，管理员在网页端修改后（校验合理范围如 `5000ms ~ 600000ms`）立即对后续 `/v1/chat/completions` 与 `/v1/models` 请求生效，无需登录服务器重启 `systemd` 服务；
   - **会话维护工具**：提供“立即清理已过期/已吊销刷新令牌”手动触发按钮及当前活跃令牌统计。
2. **管理操作审计日志（`/admin/audit`，新增 `admin_audit_logs` 持久化表 + `GET /admin/api/audit-logs`）**：
   - 将所有后台管理写操作（管理员登录/改密、用户增删改/启停/解锁/重置密码/CSV 导入、模型增删改/上下线/探测、上游 Key 更换与批量轮换、客户端 Key 签发/停用、系统参数修改）除写结构化日志外，同步写入 SQLite `admin_audit_logs` 表（字段含 `id`、`timestamp`、`admin_user_id`、`admin_username`、`action`、`target_id`、`summary`、`result`、`error_code`，严禁写入任何明文密码与 Key）；
   - 网页端支持按动作分类、结果（成功/拒绝）、操作人及关键词分页检索，满足内网合规追溯需求。

#### 3.3.3 服务端工程与数据库升级要求

1. **前端构建链路与静态托管**：
   - 在 `enterprise` 仓库内采用清晰的前端构建组织（例如在 `packages/host/enterprise-server/` 下维护基于 Vite / tsdown + React + Ant Design v5 的管理端源码，或通过规范 workspace 子包编译产物输出至 `enterprise-server` 静态资源目录），确保 `pnpm run build` / `build:artifacts` 自动产出最新前端静态资源，且 `createAdminStatic` 支持前端 SPA 路由（`/admin/*` 非 `/admin/api/*` 且非静态资源后缀时回退 `index.html`）与严格本地 CSP（允许 Ant Design CSS-in-JS 所需的本地样式注入策略，禁止任何外网连接）。
2. **SQLite Schema 平滑升级（`SCHEMA_VERSION: 1 -> 2`）**：
   - 在 `packages/host/enterprise-server/src/db/schema.ts` 中将 `ENTERPRISE_SERVER_SCHEMA_VERSION` 升至 `2`；
   - 全新空库直接初始化 v2 表结构；已存在的 v1 数据库在 `openEnterpriseDb` 事务中自动执行 `v1 -> v2` 增量迁移（新增 `admin_audit_logs` 表、放宽或扩展 `settings` 表 `CHECK` 约束以容纳 `upstream_timeout_ms` 等新增配置键，并为模型表可选补充 `upstream_key_last4` 掩码尾号列或安全派生，绝不破坏已有用户、模型与密钥数据），并补充 `v1 -> v2` 迁移回归单测。
3. **仓库门禁全绿**：
   - 新增依赖（如 `antd`、`@ant-design/icons`）需同步 `pnpm-lock.yaml`、`THIRD_PARTY_NOTICES.md`（运行 `gen-third-party-notices` / `verify-third-party-notices`）、`gen-dependency-catalog` 等仓库生成器与门禁，确保 `typecheck`、`lint`、`verify-product-use`、`verify-default-product-isolation`、`verify-enterprise-embed`、`secret-leak.spec.ts` 全部绿灯。

---

## 4. 建议确认项与推荐默认决策（供项目Leader推进参考）

为加快实施节奏，以下细微设计边界给出推荐默认方案，如业务方无异议可直接按推荐方案落地：

1. **客户端左上角横版 Logo 旁是否还显示文字 `JZ_Harness_Assistant`？**
   - **推荐默认方案**：`avic-airborne-logo-horizontal-hd.png`（`2123×657`）本身已是完整的横版品牌组合标志，侧边栏展开态顶部宽度有限（默认约 `240px–260px`，右侧还有折叠按钮），**展开态直接等比高清展示该横版 Logo，不再重复并排显示 `JZ_Harness_Assistant` 文字**（将品牌文本保留在无障碍 `aria-label`、窗口标题及“关于”面板中）；侧边栏收起为 `56px` 窄轨时顶部静止图标展示方形 `avic-logo-pure-hd.png`。
2. **后台管理界面语言范围？**
   - **推荐默认方案**：`enterprise-server` 运维管理后台面向国内企业内网管理员，界面统一采用规范**简体中文**（挂载 Ant Design `zhCN` 语言包），保持与一期后台中文定位一致。
3. **模型探测接口的安全边界（SSRF 防护）？**
   - **推荐默认方案**：在线连通性测试接口（`/admin/api/models/probe`）仅允许已认证的 `admin` 角色调用，复用与 `ProxyService` 相同的 URL 协议校验（仅限 `http:` / `https:` 且无 query/fragment）与短超时（如 `10s`），不回显上游响应中的任何敏感请求头或明文 Key。

---

## 5. 验收清单（Definition of Done）

1. **Agent 身份验收**：启动客户端（Desktop / Web）及 `headless` CLI，在全部内置预设下用中文/英文询问“你是谁”、“你叫什么名字”、“你是 DeepSeek 吗”，100% 稳定回答“**机载Harness办公助手**”；单元测试覆盖 `system-prompt`、`persona`、`system-policy` 防关闭锁定与各 bundle 配置快照。
2. **客户端 Logo 全触点验收**：
   - 客户端左上角展开态清晰展示横版 `avic-airborne-logo-horizontal-hd.png`，收起态展示方形 `avic-logo-pure-hd.png`；
   - 会话起始页（空白新会话页）展示方形 `avic-logo-pure-hd.png`，旧游动鲸鱼彻底移除；
   - 桌面主窗口图标、状态栏/系统托盘图标、Web Favicon、DEB 系统菜单图标与 AppImage 快捷方式图标全部更新为 `avic-logo-pure-hd.png`，全界面无上游鲸鱼图标残留。
3. **Ant Design 网页管理后台验收**：
   - 浏览器打开 `enterprise-server` 管理端，视觉高度还原 `Modern + Harbour + Queue` 现代商务专业风格（`#1d5fd1` 海港蓝、`#f4f6f9` 底色、单层细边框面板、一体式统计带、右侧编辑抽屉、Ant Design v5 标准交互），断网环境下零外部请求加载正常；
   - 管理员无需 SSH 登录服务器，即可在网页端完成：用户增删改/启停/一键解锁/重置密码/CSV 导入导出、模型增删改/上下线/部门与个人授权/在线连通性探测、单模型与同网关批量更换上游 API Key、客户端内置 Key 签发与停用、安全锁定参数与上游流式超时热更新，以及管理操作审计日志查询；
   - SQLite `v1 -> v2` 自动迁移测试、密钥零泄露测试（`secret-leak.spec.ts`）、管理端 API 与前端交互测试及 `enterprise` 全套静态门禁全部通过。
