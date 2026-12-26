# 需求清单 —— DRAFT-20261223 全6端启动动画、关窗弹窗、界面风格重塑与去品牌统一改造

- 来源：用户委派说明 1（`msg_f744ef8c6e88`，2026-12-23）与追加任务书（`msg_66223bc07ff1`，2026-12-23），覆盖银河麒麟 x86/arm64 DEB + AppImage 共 4 包及 Windows 7 安装版 `.exe` + 便携版 `.zip` 共 2 包与 Web 工作台
- 确认：待需求方在独立设计评审收敛后的合并门禁（`first` + `second`）一并书面确认

## 复述

- 要做成什么：在同一隔离工作区无冲突融合交付四项客户端体验与品牌升级：（1）由 Claude 设计并实现机载蓝 `#0081cc` 主题的“机载Harness办公助手”启动加载动画及离线预览页；（2）统一修复银河麒麟 4 端与 Windows 7 双端点击关闭按钮弹出“最小化/退出应用”选择弹窗；（3）升级客户端整体默认界面风格并将界面色调、缩放与字号、高性能渲染引擎、主窗口、侧栏、动效 6 大板块原生内化为「用户设置」基础能力（绝不出现在插件列表），按钮与强调色全面统一为机载官方 Logo 蓝 `#0081cc`，同时 100% 保持左上角“机载Harness办公助手”原样不动；（4）100% 清除客户端中全部第三方品牌、吉祥物（含鲸鱼尾巴/FishLogo/BrandWordmark）与 GitHub 图标/文案痕迹，并新增自动化品牌洁净门禁。
- 给谁用：中航机载企业版全 6 端桌面客户端（银河麒麟 x86/arm64 安装版与便携版、Windows 7 安装版与便携版）及企业内网浏览器用户（含奇安信可信浏览器 / Chrome 92+）。
- 为什么现在做：全 6 端首屏与界面仍存在旧英文/第三方品牌、鲸鱼吉祥物、GitHub 图标及关窗直接退出回归，需在合入主仓与统一出包前一次性彻底升级为企业端庄现代、纯自主品牌、全 6 端一致的桌面体验。
- 怎样算成功：启动页展示纯内联机载蓝 `#0081cc` 中文动画且水合/无边框/样式门禁零回归；6 端关窗选择弹窗全分支通过；6 大基础设置原生进入「设置」弹窗且跨重启持久化、即时生效、不出现在插件管理列表/清单中；左上角品牌原样不动；自动化品牌洁净门禁实现 0 处 `Claude`/`Anthropic`/`DeepSeek`/`Sodium`/`GitHub` 用户可见残留与 0 处 `#d97757`/`#4d6bfe`；全仓构建、静态/i18n/CSS/覆盖率门禁、单测与独立双审查全部通过。
- 硬约束：仅在隔离工作区 `D:\Git Project\deepseek-harness-enterprise-ux`（分支 `feat/boot-animation-and-close-dialog`）作业，严禁读写原主仓 `D:\Git Project\Deepseek Harness Kylin*` 与桌面 `C:\Users\SunYU\Desktop\Application\`；启动动画与 6 大设置 UI / 整体视觉精修必须由 Claude Code (`claude-opus-5-6[1m]`) 高审美完成；严禁复制粘贴 `dsh-claude-style` 受 `PolyForm Shield License 1.0.0` 约束的源码、Anthropic 字体或吉祥物素材；全量 CSS 提供确定性 Hex/`rgb()`/`rgba()` 兼容 Win7 Chromium 108 与 Chrome 92；遵守 8 语种零硬编码 i18n、`packages/client/ui-theme/tests/` 全部样式门禁与 0 CRLF。
- 这次不做：暂不推送 `origin/main`、暂不打客户端安装包、暂不触碰桌面交付目录；不改 `@deepseek-ai/*` 内部 npm 包作用域与底层内部协议 ID；不改已确认无英文残留的 Win7 登录页与麒麟 `policy-login-loading.html`；不引入任何侧栏品牌替换、上传标志、外部厂商图标或像素吉祥物。

## 不变约束

1. R1：启动加载页零框架独立运行、零外部网络/字体请求，主色统一为机载蓝 `#0081cc`，彻底移除 `HARNESS`、`Loading plugins…`、`Failed to load plugins`。
2. R3：启动加载页必须保留容器直接子元素 `data-dsh-boot=""`、进度元素 `data-dsh-boot-spinner=""`、`--dsh-boot-arc` 进度契约与 `.boot > .card > .hint` DOM 层级；使用纯内联 `<svg>` 绘制圆形/双环进度动效从而在 `boot-page.module.css` 中 0 处 `corner-shape` 且同时通过 `corner-shape-styles` 与 `elevation-styles` 门禁。
3. R5：银河麒麟 4 端仅在 `process.platform === 'linux'` 启用关窗选择弹窗，`quitting || shellInstallerOwnsQuit || sessionEnding` 直通放行，`quitConfirmation.isPending` 或 `updateDialog.isOpen` 时不叠弹。
4. R7：Windows 7 双端在 `isQuitting`、`session-end` 或 `updaterManager` 已启动安装器（`installerLaunched`）时直接放行；选择最小化到托盘保持会话 Cookie 与本地反向 WebSocket 隧道不断连；选择退出复用 3 秒有界登出与 Cookie 清理；每窗口独立控制器实例且已销毁放行；严守 Node 16 / Electron 22 语法与 0 CRLF。
5. R10：默认主按钮与主强调色全面统一为机载官方 Logo 蓝 `#0081cc`（浅色 Hover `#006fb3`/Active `#005d99`/前景 `#ffffff`，深色填充 `#0081cc`/Hover `#1a94db`/前景 `#ffffff`/文本高亮 `#38a3e8`），全量新增/修改 CSS 必须提供确定性 Hex/`rgb()`/`rgba()` 兼容 Chromium 108 与 Chrome 92，通过 `packages/client/ui-theme/tests/` 全部样式门禁单测（含深色阶梯与 elevated surface 滚动条重绑），且 100% 保持左上角 `SidebarRoot.tsx` & `ui-brand-official/Brand.tsx`“机载Harness办公助手”原样不动。
6. R11：6 大基础设置通过扩展既有 `ui-theme` `ThemeRuntime`（单一配置真源）与 `ui-layout` `ThemePresenter`（单一 `body.style` DOM 投影所有者）挂载到左下角「设置」弹窗并经 Host `configForms` 跨重启持久化，绝对不出现在插件列表/清单新增项中；全部产品文案走 8 语种字典（0 硬编码）；严禁复制 `dsh-claude-style` 受限源码、Anthropic 字体或吉祥物素材。
7. R15：客户端用户可见 UI 字典、设置面板、主题色卡、占位符与图标实现 0 处 `Claude`/`Anthropic`/`DeepSeek`/`Sodium`/`GitHub` 品牌文案或图标，0 处 `#d97757`/`#c46343`/`#4d6bfe`/`rgb(65, 118, 230)`/`rgb(86, 134, 254)`，清除鲸鱼尾巴与外部商业 Logo。
8. R9：严禁触碰 `D:\Git Project\Deepseek Harness Kylin*` 原主目录与桌面 `C:\Users\SunYU\Desktop\Application\`，暂不推送远端、暂不打安装包。

## 需求

| ID | 需求（一句话） | 来源 | 验收标准 | 优先级 | 功能模块 |
|---|---|---|---|---|---|
| R1 | 启动加载页替换为机载蓝 `#0081cc` 主题的“机载Harness办公助手”中文品牌动画与失败态中文提示 | 委派1 §一.1、委派2 §1.3 | 给定空容器构造 `BootPage`，当插件未激活时，那么渲染纯内联 SVG 机载标志（主色 `#0081cc`、零外链/字体）、标题“机载Harness办公助手”与“正在加载智能工作台组件…”，不含 `HARNESS` 与 `Loading plugins…`；进入失败态时标题显示“工作台组件加载异常”并保留失败插件 ID 与诊断正文 | 必须 | `client-ui` |
| R2 | 启动加载动画随插件激活比例平滑推进并适配浅深色默认机载蓝画布与减少动效偏好 | 委派1 §一.1、委派2 §1.3 | 给定 `total=2`，当依次激活 2 个插件时，`[data-dsh-boot-spinner]` 的 `--dsh-boot-arc` 依次为 `72deg`/`180deg`/`288deg` 且 SVG 双环/航迹动效联动推进；当 `body[data-ds-dark-theme]` 存在时无 `ui-theme` bundle 仍采用独立深色色板（深色底 `#13171e`）并维持 `.boot` 背景色变量契约；开启 `prefers-reduced-motion: reduce` 时持续旋转/脉冲降级停止 | 必须 | `client-ui` |
| R3 | 启动加载页严格保持水合、Linux 无边框拖拽、E2E 层级、全仓 CSS 门禁与 Win7 Chromium 108 兼容，同步更新全部 6 处耦合测试 | 委派1 §一.1 | 给定 `ui-renderer` 水合与 `preload-window-controls` 监听，当启动页挂载时，那么根节点为容器直接子元素带 `data-dsh-boot=""`、水合零 `MutationRecord` 错误且拖拽条正常显示；`.hint` 维持 `.boot > .card > .hint` 层级；`boot-page.module.css` 不使用 `corner-shape` 且不使用全圆 `border-radius` 或中性宽边框，同时通过 `corner-shape-styles` 与 `elevation-styles` 门禁；全部 6 处耦合单测与 E2E 同步更新 | 必须 | `client-ui` |
| R4 | 提供单文件离线动画预览页（不入 git）供用户直观验收深浅色与进度效果 | 委派1 §一.1 | 给定本地浏览器直接打开 `.agent-local/boot-animation-preview.html`，当切换浅/深色、拖动/自动播放进度与切换失败态时，那么零外链请求即可完整演示，且 `git status` 不追踪该文件 | 必须 | `client-ui` |
| R5 | 银河麒麟 4 端恢复主窗口关闭时的“最小化 / 退出应用”选择弹窗接线 | 委派1 §一.2.1 | 给定 `process.platform === 'linux'` 且主窗正常运行时触发 `window.on('close')`，那么拦截并弹出本地化“关闭 机载Harness办公助手？”选择框；选 0 最小化不退出，选 1 调 `app.quit()` 走退出流，取消/Esc 保持窗口；`quitting`/`shellInstallerOwnsQuit`/`sessionEnding` 直通放行；`quitConfirmation.isPending` 忽略、`updateDialog.isOpen` 聚焦更新弹窗 | 必须 | `desktop-app` |
| R6 | 银河麒麟主进程在不可逆退出/安装接管时释放关闭选择控制器并补齐错误提示与回归单测 | 委派1 §一.2.1 | 给定选择框未决期间触发 `finishQuit()` 或 `before-quit`（`shellInstallerOwnsQuit`），那么调用 `linuxCloseChoice.dispose()` 忽略迟到回调且不在已释放态吞掉后续关闭事件；弹窗抛错时记录日志并弹出 `linuxCloseFailed` 错误提示；新增主进程关窗接线回归单测全分支通过（含 `powerMonitor` `shutdown` 实测） | 必须 | `desktop-app` |
| R7 | Windows 7 双端新增每窗口独立的关窗选择控制器并在退出/关机/更新安装/已销毁态直通放行 | 委派1 §一.2.2 | 给定 Win7 主窗正常关闭触发 `close`，那么拦截并防重入弹出中文选择框（标题 `机载Harness办公助手`、主提示 `关闭 机载Harness办公助手？`、按钮 `[tray ? '最小化到托盘' : '最小化', '退出应用', '取消']`、`defaultId: 0`、`cancelId: 2`、`noLink: true`）；弹窗未决时重复关窗仅聚焦不叠弹；`isQuitting`/`session-end`/`installerLaunched` 或控制器已 `disposed` 时直接放行；窗口销毁后重建仍正常弹出 | 必须 | `desktop-app` |
| R8 | Windows 7 双端关窗弹窗正确执行托盘隐藏/任务栏降级最小化、退出登出与取消分支并符合 Node 16 / 0 CRLF 约束 | 委派1 §一.2.2 | 给定 Win7 选择框返回 0 且 `tray` 可用时调用 `mainWindow.hide()` 保持托管 Cookie 与反向 WebSocket 隧道不断连；`createTray()` 异常降级 `tray=null` 时调用 `mainWindow.minimize()`；返回 1 时置 `isQuitting=true` 并调 `app.quit()` 复用 3 秒有界 `sessionManager.logout()` 与 `dsh_hosted_session` 清理；返回 2 保持主窗；托盘“退出程序”直通退出；代码符合 Node 16 语法与 0 CR 字节 | 必须 | `desktop-app` |
| R9 | 隔离工作区内通过全量构建、工程/i18n/CSS/覆盖率/依赖/第三方声明门禁、品牌洁净门禁、双端单测与独立审查且不触碰原主仓 | 委派1 §零/§二、委派2 §0/§4 | 给定全部代码完成于 `D:\Git Project\deepseek-harness-enterprise-ux`，当执行 `build`、`doc-sync`（含 `verify-translation-pairing` 与 `verify-config-catalog`）、`tsc -b`（client/host）、`verify-no-unknown-casts`、`lint`、`check:node-compat`、`check:i18n`、`verify-package-dependencies`、`verify-third-party-notices`、0 CRLF、品牌洁净门禁、全部受改动非豁免包的逐文件 100% 覆盖率校验、相关 Vitest 与 `apps/desktop-win7` `node --test` 及独立双审查时，那么全部通过且原主仓与桌面目录零触碰 | 必须 | `desktop-app` |
| R10 | 全面升级客户端默认视觉风格并将主按钮与强调色统一为机载官方 Logo 蓝 `#0081cc`，通过 `packages/client/ui-theme/tests/` 全部样式门禁且保持左上角品牌原样不动 | 委派2 §1 | 给定默认机载蓝配置加载客户端，那么浅色画布 `#f9fbfd`/卡片 `#ffffff`/侧栏 `#f3f7fb`、深色画布 `#13171e`/卡片 `#1c212b`/侧栏 `#11151c`（深色 `bg-base`/`bg-layer-1` 与 `bg-layer-2`/`bg-layer-3` 阶梯分离），全部主按钮/开关激活/选中态统一 `#0081cc`（深色前景白字、深底高亮 `#38a3e8`），全部新增/修改 CSS 含确定性 Hex/`rgb()`/`rgba()` 兼容 Chromium 108 与 Chrome 92 且通过 `packages/client/ui-theme/tests/` 全部样式门禁；`SidebarRoot.tsx` 与 `ui-brand-official/Brand.tsx` 左上角 24px 图标与“机载Harness办公助手”居中标题及间距 100% 保持原样 | 必须 | `client-ui` |
| R11 | 原生内化模块 A（界面色调与背景不透明度）到「用户设置」且单一真源持久化、绝对不出现在插件列表 | 委派2 §1.2、§2.A | 给定打开左下角「设置」弹窗进入内置外观分区，当切换明暗模式、5 套去品牌化预设色卡（机载蓝默认/羊皮纸/森林/暮色/蔷薇）、自定义浅/深色 4 项色值（带对比度可读性提示与一键恢复默认）及背景不透明度（20%–100%）时，那么全部经既有 `ThemeRuntime` + `ThemePresenter` 单一链路即时生效、首屏无闪烁注入并跨重启持久化；全部文案 8 语种齐备；侧栏插件页与插件清单无新增条目 | 必须 | `client-ui` |
| R12 | 原生内化模块 B（页面缩放 80%–150% 与界面字号 85%–130%）及模块 C（原生高性能渲染引擎） | 委派2 §2.B、§2.C | 给定调节页面缩放（80%–150% 步进 5%）与界面字号（85%–130%），那么桌面 6 端经严格主帧+同源限定的无特权 `dshDesktopZoom` 联动 `webFrame.setZoomFactor`，Web 端联动根布局缩放且侧栏拖拽与浮层定位准确不偏移；字体栈无 `Anthropic`/`Claude`/`DeepSeek`；给定默认开启的「高性能渲染引擎」（不含 `Sodium`/`钠`），那么长对话应用 `content-visibility: auto` + 共享 `ResizeObserver` 缓存 `contain-intrinsic-size`（高度写入 `rAF` 合并）、切换主题/色调瞬间在 `ThemePresenter` 内双 `rAF` 冻结 CSS `transition` 消除闪烁 | 必须 | `client-ui` |
| R13 | 原生内化模块 D（主窗口首页/顶栏/对话与输入区细节）与模块 E（侧栏密度/悬停展开/快速搜索/工作区分组/右侧面板） | 委派2 §2.D、§2.E | 给定在设置中切换主窗口各项（首页经典居中/工作台视图含活跃/工作区/全部筛选与背景动效、对话/轨迹标签靠右、次要工具栏移出隐藏、顶栏一体色带、输入底距、思考过程连续/分步/折叠与过程行平铺/单列、回合导航位置、上下文圆环/饼图/关、实时统计栏）及侧栏各项（宽松/紧凑密度、窄轨悬停展开、快速搜索图标/独立行样式、工作区分组视图、右侧面板开关），那么全部跨重启持久化并即时准确生效，8 语种零硬编码，所有示例卡片均用中性文案 | 必须 | `client-ui` |
| R14 | 原生内化模块 F（全局动效与对话微交互动效）并确保“减弱”模式自动收敛装饰动画 | 委派2 §2.F | 给定在设置中切换全局动效（随系统/减弱/完整开启）、进行中会话侧栏动效（微光扫光/呼吸圆点/旋转圆环，机载蓝 `#0081cc`，左/右位置）、悬停自动展开弹层（关闭/仅账号区/全部）及对话区微交互（统一归口既有 `ScrollFollow` 的平滑滚动跟随、等待响应扫光/渐变流动/静态、流式新文字淡入、发送气泡原地生长/上浮/关闭、平滑打字光标），那么即时生效且“减弱”模式自动停用装饰微动效并显示提示，所有预览示例为中性办公短句 | 必须 | `client-ui` |
| R15 | 100% 清除客户端用户可见第三方品牌、吉祥物与 GitHub 痕迹并落地分层自动化洁净门禁 | 委派2 §3、§4.1 | 给定完成全仓清理（删除 `running-whale@2x.png`、替换 `RunningWhaleTail` 为 `#0081cc` 科技几何加载图标及 8 语种 `deepDiving` 去鲸鱼化；替换 `FishLogo`/`BrandWordmark`、`SiteGlyph` 停止渲染外部商业 `simple-icons` Logo 并同步清理 `ui-primitives/package.json` 与 `THIRD_PARTY_NOTICES.md`；`ui-plugin-manager`/`ui-open-in-app`/`ui-chat` 去 GitHub 化；全量清理 `ui-chat`/`ui-model-selection`/`ui-settings-account`/`ui-settings-models`（含 8 语种 `Anthropic` 中性化）/`ui-settings-web-search`（含 `anthropic`/DeepSeek URL 中性化）/`ui-settings-session-log/src/client/locales.ts`、`locale/*.json`、`code-file-icon-artwork.manifest.json`、`design-platform.css:202` 与 `chromium108-css.ts` 5 处旧蓝、`welcome-brand.svg`/`apps/desktop` 漏网 `DeepSeek`/`#4d6bfe` 及全部关联 golden/单测/README配对），当运行 `scripts/client-brand-hygiene.client.spec.ts` 时，那么用户可见字典/资产/禁用色 0 违规、默认主色精确 `#0081cc`、左上角品牌保护契约完好 | 必须 | `client-ui` |

## 这次不做

| 事项 | 来源 | 不做的原因 |
|---|---|---|
| 推送 `origin/main` 或合并至原主仓 `main` | 委派1 §零.3、委派2 §0.2 | 等待 `项目Leader` 原主仓出包终验完成后由用户确认统一合入 |
| 打包 6 端客户端安装包或修改 `C:\Users\SunYU\Desktop\Application\` | 委派1 §零.3、委派2 §0.2 | 委派明确要求暂不打包覆盖桌面安装包 |
| 重命名 `@deepseek-ai/*` 内部 npm 包名、底层协议标识或 `--dsw-static-deepseek-*` 内部 CSS token 名 | 委派2 §3 注 | 属于编译期内部标识符，不在 UI 露出；内部色阶值同步替换为机载蓝 `#0081cc` |
| 改造 `apps/desktop-win7/src/renderer/login.*` 或 `apps/desktop/renderer/policy-login-loading.html` | 委派1 §一.1 | 已实证核查两处无用户可见英文 `HARNESS`/`DSH`/`Loading` 残留 |
| 引入侧栏品牌替换、自定义上传标志、外部厂商图标或像素吉祥物 | 委派2 §1.4、§3.1 | 委派明令禁止，左上角“机载Harness办公助手”必须 100% 保持原样 |

## 动到的功能模块

| 功能模块 | 服务或子模块 | 相关需求 | 现在的代码 |
|---|---|---|---|
| `client-ui` | `packages/client/web`、`ui-theme`、`ui-primitives`、`ui-layout`、`ui-sidebar`、`ui-sidebar-right`、`ui-conversation`、`ui-chat`、`ui-workspace`、`ui-settings-general`、`ui-settings-account`、`ui-settings-models`、`ui-settings-web-search`、`ui-settings-session-log`、`ui-brand-official`、`ui-model-selection`、`ui-plugin-manager`、`ui-open-in-app`、`ui-attachment`、`chromium108-css.ts`、`packages/extensions/cordis-client-runner`、`apps/web`、`scripts`、`docs` | R1–R4、R9–R15 | `BootPage`（`packages/client/web/src/boot-page.ts:18-103`）、`ui-theme`（`src/index.ts:1-65`、`theme-settings.ts:1-178`、`design-platform.css:1-440`、`boot-theme.ts:1-64`、`src/client/index.ts:1-646`）、`ThemePresenter`（`ui-layout/src/client/theme-presenter.ts:1-110`）、`SidebarRoot.tsx:300-337`（保护边界）、`ui-sidebar-right/src/client/shell/RightbarRoot.tsx`、`ui-workspace/src/client/rows/{Rows,WorkspaceBrowser}.tsx`、`ui-conversation/src/client/skeleton/{InputBar,ContextMeter,EmptyHero,ConversationHeader}.tsx`、`RunningWhaleTail.tsx:1-19`、`SiteGlyph.tsx:1-150` 等 |
| `desktop-app` | `apps/desktop`、`apps/desktop-win7` | R5–R9、R12、R15 | `apps/desktop/src/main.ts:1290-1386,1464-1503`、`preload-app.ts:75-125`、`renderer/assets/welcome-brand.svg`、`src/locale.ts:115,317`、`apps/desktop/installer/locales/*.json`、`apps/desktop-win7/src/main.js:199-203,412-420,531-599,864-913`、`preload.js:1-36`、`tests/window-lifecycle.test.js:1-153` |

## 留给澄清的疑点

无。全部源码契约、全仓门禁红线、挂载点与合规边界均已核查清楚，环境侧确认项已记入 `questions.md`。
