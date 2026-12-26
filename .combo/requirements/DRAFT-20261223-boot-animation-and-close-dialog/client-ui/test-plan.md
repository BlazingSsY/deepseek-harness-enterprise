# 测试计划 —— client-ui（DRAFT-20261223 全6端启动动画、关窗弹窗、界面风格重塑与去品牌统一改造）

编号只往后加，不重排、不回收。不要的用例，把标题里的编号划掉，下面写原因。

## 不变约束

1. R1：启动加载页零框架独立运行、零外部网络/字体请求，主色统一为机载蓝 `#0081cc`，彻底移除 `HARNESS`、`Loading plugins…`、`Failed to load plugins`。
2. R3：启动加载页必须保留容器直接子元素 `data-dsh-boot=""`、进度元素 `data-dsh-boot-spinner=""`、`--dsh-boot-arc` 进度契约与 `.boot > .card > .hint` DOM 层级；使用纯内联 `<svg>` 绘制圆形/双环进度动效从而在 `boot-page.module.css` 中 0 处 `corner-shape` 且同时通过 `corner-shape-styles` 与 `elevation-styles` 门禁。
3. R5：银河麒麟 4 端仅在 `process.platform === 'linux'` 启用关窗选择弹窗，`quitting || shellInstallerOwnsQuit || sessionEnding` 直通放行，`quitConfirmation.isPending` 或 `updateDialog.isOpen` 时不叠弹。
4. R7：Windows 7 双端在 `isQuitting`、`session-end` 或 `updaterManager` 已启动安装器（`installerLaunched`）时直接放行；选择最小化到托盘保持会话 Cookie 与本地反向 WebSocket 隧道不断连；选择退出复用 3 秒有界登出与 Cookie 清理；每窗口独立控制器实例且已销毁放行；严守 Node 16 / Electron 22 语法与 0 CRLF。
5. R10：默认主按钮与主强调色全面统一为机载官方 Logo 蓝 `#0081cc`（浅色 Hover `#006fb3`/Active `#005d99`/前景 `#ffffff`，深色填充 `#0081cc`/Hover `#1a94db`/前景 `#ffffff`/文本高亮 `#38a3e8`），全量新增/修改 CSS 必须提供确定性 Hex/`rgb()`/`rgba()` 兼容 Chromium 108 与 Chrome 92，通过 `packages/client/ui-theme/tests/` 全部样式门禁单测（含深色阶梯与 elevated surface 滚动条重绑），且 100% 保持左上角 `SidebarRoot.tsx` & `ui-brand-official/Brand.tsx`“机载Harness办公助手”原样不动。
6. R11：6 大基础设置通过扩展既有 `ui-theme` `ThemeRuntime`（单一配置真源）与 `ui-layout` `ThemePresenter`（单一 `body.style` DOM 投影所有者）挂载到左下角「设置」弹窗并经 Host `configForms` 跨重启持久化，绝对不出现在插件列表/清单新增项中；全部产品文案走 8 语种字典（0 硬编码）；严禁复制 `dsh-claude-style` 受限源码、Anthropic 字体或吉祥物素材。
7. R15：客户端用户可见 UI 字典、设置面板、主题色卡、占位符与图标实现 0 处 `Claude`/`Anthropic`/`DeepSeek`/`Sodium`/`GitHub` 品牌文案或图标，0 处 `#d97757`/`#c46343`/`#4d6bfe`/`rgb(65, 118, 230)`/`rgb(86, 134, 254)`，清除鲸鱼尾巴与外部商业 Logo。
8. R9：严禁触碰 `D:\Git Project\Deepseek Harness Kylin*` 原主目录与桌面 `C:\Users\SunYU\Desktop\Application\`，暂不推送远端、暂不打安装包。

## 范围

覆盖 `client-ui` 四个核心入口：（1）无框架启动加载页 `BootPage`（统一机载蓝 `#0081cc` 纯 SVG 动效）及水合/E2E 同步；（2）统一主题 Token、`#0081cc` 机载蓝、`ThemeRuntime` 单一配置真源 + `ThemePresenter` 单一 DOM 投影与原生渲染加速底座；（3）内置 3 个设置分区 UI 与主窗口/侧栏/对话动效交互（含左上角品牌保护）；（4）全仓去第三方品牌/吉祥物/GitHub 清理与分层自动化洁净门禁。

## 入口：BootPage 机载蓝启动加载页、水合交接与离线预览

重设计无框架启动页为 `#0081cc` 机载蓝纯内联 SVG 品牌中文动画，保真 DOM/水合/E2E 与全仓 CSS 门禁契约并产出离线预览页。代码：`packages/client/web/src/boot-page.ts:18-103`、`boot-page.module.css:1-103`。

### client-ui-T1 正常：初始挂载展示机载蓝 `#0081cc` 品牌中文动画与内联 SVG 标志

- 类型：正常
- 需求：R1、R3
- 优先级：P0
- 怎么验：单测（`packages/client/web/tests/boot-page.client.spec.ts`）
- 给定一个空 DOM 容器 `container`
- 当执行 `new BootPage(container)` 且尚未收到插件状态时
- 那么 `container.firstElementChild` 带 `data-dsh-boot=""`，内部渲染纯内联 `<svg>` 机载标志与双环进度图形（零外链/字体）、标题 `机载Harness办公助手` 与 `正在加载智能工作台组件…`，不含 `HARNESS`/`Loading plugins…`/`Failed to load plugins`，且 `.hint` 满足 `parentElement.parentElement === [data-dsh-boot]`

### client-ui-T2 边界：插件激活进度 0→100% 推进、零插件边界与深浅色/减动效/CSS 门禁兼容

- 类型：边界
- 需求：R2、R3
- 优先级：P0
- 怎么验：单测（`packages/client/web/tests/boot-page.client.spec.ts`、`packages/client/ui-theme/tests/corner-shape-styles.client.spec.ts`、`packages/client/ui-theme/tests/elevation-styles.client.spec.ts`）
- 给定已挂载 `BootPage` 并调用 `setTotal(0)` 与 `setTotal(2)`
- 当依次激活插件 `a`、`b` 并运行全仓样式门禁时
- 那么 `[data-dsh-boot-spinner]` 的 `--dsh-boot-arc` 依次为 `72deg`、`180deg`、`288deg` 且元素实例复用；`boot-page.module.css` 0 处 `corner-shape` 且不使用全圆 `border-radius` 或中性宽边框，含独立深色回退（深色底 `#13171e`、主色 `#0081cc`）与 `@media (prefers-reduced-motion: reduce)` 降级，`corner-shape-styles` 与 `elevation-styles` 全绿

### client-ui-T3 出错：插件失败或 `fail()` 展示中文错误标题并保留诊断明细

- 类型：出错
- 需求：R1、R3
- 优先级：P0
- 怎么验：单测（`packages/client/web/tests/boot-page.client.spec.ts`、`packages/client/web/tests/boot.client.spec.ts`）
- 给定已挂载 `BootPage` 或 `AppWebEntry`
- 当任一插件进入 `failed` 或调用 `fail(report)` 时
- 那么保留品牌标题与标志、移除加载进度与提示、渲染失败标题 `工作台组件加载异常` 及全部失败插件 ID 与诊断正文；外部 carrier 接管时不切入失败报告

### client-ui-T4 重复请求：同一插件重复 `active` 或失败后再 `active` 不破坏进度与失败态

- 类型：重复请求
- 需求：R2、R3
- 优先级：P1
- 怎么验：单测（`packages/client/web/tests/boot-page.client.spec.ts`）
- 给定 `total=2` 且已对 `a` 上报 `active`
- 当重复调用 `setState('a', 'active')` 或在 `fail()` 后再次调用 `setState('a', 'active')` 时
- 那么 `--dsh-boot-arc` 保持 `180deg` 不溢出，且失败态不被回退覆盖为加载态

### client-ui-T5 并发：主线程连续同步状态交错与水合零变异及离线预览验收

- 类型：并发
- 需求：R2、R3、R4
- 优先级：P1
- 怎么验：单测（`packages/client/ui-renderer/tests/ui-renderer.client.spec.tsx`）
- 不跑：浏览器 DOM 运行在单线程事件循环中无跨线程并发写入；水合期零 `MutationRecord` 断言由 `ui-renderer.client.spec.tsx` 实测，离线预览页 `.agent-local/boot-animation-preview.html` 零外链且不被 git 追踪由静态核查与测试环境验证
- 给定新版启动页 HTML 快照与 3 处同步更新后的 E2E（`preview-boot`/`settings-chrome`/`smoke-real`）
- 当 `mountApp` 水合启动页时
- 那么零 `MutationRecord` 错误且平滑切换至应用根组件

## 入口：机载蓝 `#0081cc` 主题 Token、单一真源底座（`ThemeRuntime` + `ThemePresenter`）与原生渲染加速

扩展 `ui-theme` Host `Config`/schema/`ThemeRuntime`/`boot-theme.ts` 与 `ui-layout` `ThemePresenter`（独占 `body.style` DOM 投影与双 `rAF` 过渡冻结），升级默认机载蓝视觉 Token 与 5+1 色卡，并在 `ui-chat` 落地离屏高度缓存加速钩子。代码：`packages/client/ui-theme/src/*`、`packages/client/ui-layout/src/client/theme-presenter.ts`、`packages/client/chromium108-css.ts`、`packages/client/ui-chat/src/client/chat/useRenderAcceleration.ts`。

### client-ui-T6 正常：单一真源 `ThemeRuntime` + `ThemePresenter` 写入 `body.style`、首屏注入非默认色卡且 0 新增插件项

- 类型：正常
- 需求：R10、R11
- 优先级：P0
- 怎么验：单测（`packages/client/ui-theme/tests/config.host.spec.ts`、`theme.client.spec.ts`、`boot-theme.client.spec.ts`、`ui-preferences.client.spec.ts`、`packages/client/ui-layout/tests/theme-presenter.client.spec.ts`）
- 给定初始化 `ui-theme` Host `Config`、`ThemeRuntime` 与 `ThemePresenter`
- 当分别加载默认机载蓝 `#0081cc`、切换 5 套预设（机载蓝/羊皮纸/森林/暮色/蔷薇）、写入自定义 4 项色值、调整背景不透明度（20%–100%）并点击恢复默认时
- 那么 `ThemeRuntime` 绝不直接触碰 DOM、将色卡变量折叠进 `ThemeSnapshot.active.tokens`；`ThemePresenter` 独占写入 `body.style`（不被 `body` 规则遮蔽）并同步 `<meta name="theme-color">`；`boot-theme.ts` 首屏注入对应色卡底色消除 FOUC；全部色值为确定性 Hex/`rgb()`/`rgba()`；0 新增插件包与列表项

### client-ui-T7 边界：缩放 80%–150%、界面字号 85%–130% 夹逼、自定义色低对比度提示与 `ui-theme/tests/` 全部样式门禁全绿

- 类型：边界
- 需求：R10、R11、R12
- 优先级：P0
- 怎么验：单测（`packages/client/ui-theme/tests/ui-preferences.client.spec.ts`、`packages/client/ui-layout/tests/theme-presenter.client.spec.ts` 及 `packages/client/ui-theme/tests/` 全部样式门禁单测）
- 给定越界输入（缩放 `50`/`200`、字号 `60`/`180`、不透明度 `5`/`120`、非法色值、低对比度配色组合）以及有/无 `window.dshDesktopZoom` 两种环境
- 当校验并经 `ThemePresenter` 投影到 DOM 时
- 那么越界值被安全夹逼或回退默认，低对比度组合产出可读性提示；桌面端调用 `dshDesktopZoom.setZoomFactor(0.8..1.5)`，Web 端写入根缩放变量且不偏移侧栏拖拽与浮层定位；`packages/client/ui-theme/tests/` 全部样式门禁（含 `scrollbar-styles` 深色阶梯分离与 elevated surface 滚动条成对重绑）与 `chromium108-css` 测试全部通过

### client-ui-T8 出错：Host 配置含损坏/未知偏好字段或旧版第三方主题名时安全降级回默认机载蓝不白屏

- 类型：出错
- 需求：R11、R12
- 优先级：P0
- 怎么验：单测（`packages/client/ui-theme/tests/apply.client.spec.ts`、`packages/client/ui-theme/tests/ui-preferences.client.spec.ts`）
- 给定 Host 返回的 `ui-theme` 配置含未知配色方案名（如 `'claude'`/`'deepseek'`）、非法 hex 串或类型错误
- 当 `ThemeRuntime` 启动并 `adopt()` 时
- 那么安全降级为默认机载蓝 `#0081cc` 与默认偏好并打印结构化告警日志，不抛未捕获异常、不产生 CSS 注入

### client-ui-T9 重复请求：连续快速切换明暗/色调时 `ThemePresenter` 过渡冻结双 `rAF` 句柄去重合并，恢复默认幂等

- 类型：重复请求
- 需求：R11、R12
- 优先级：P1
- 怎么验：单测（`packages/client/ui-layout/tests/theme-presenter.client.spec.ts`、`packages/client/ui-theme/tests/ui-preferences.client.spec.ts`）
- 给定「高性能渲染引擎」默认开启
- 当 100ms 内连续 5 次切换明暗模式或色调（或中途 `dispose()`）并多次触发「恢复默认」时
- 那么过渡冻结在写入 `body.style` 之前生效、旧 `rAF` 句柄被取消且最后一次切换完成后精确清除 `[data-dsh-theme-freeze]`（绝不残留永久禁动效），恢复默认幂等且单写队列无回声脏写

### client-ui-T10 并发：流式输出高频更新下的离屏 `content-visibility: auto`、`ResizeObserver` 高度缓存与 `rAF` 写入合并

- 类型：并发
- 需求：R12
- 优先级：P0
- 怎么验：单测（`packages/client/ui-chat/tests/render-engine.client.spec.tsx`）
- 给定长对话消息列表启用原生「高性能渲染引擎」（名称不含 `Sodium`/`钠`）
- 当单帧内连续发生多次消息高度变化与流式 chunk 更新时
- 那么离屏消息应用 `content-visibility: auto` 并经共享 `ResizeObserver` 缓存 `--dsh-item-intrinsic-height`（`contain-intrinsic-size`）防回滚跳位，同帧高度 CSS 变量写入被 `requestAnimationFrame` 合并且绝不侵入 `ScrollFollow` 滚动状态机，关闭或卸载后清理全部 observer 与 `rAF` 句柄

## 入口：6 大基础设置原生 UI 分区、主窗口/侧栏/动效交互与左上角品牌保护

在左下角「设置」弹窗新增 3 个内置原生分区（「外观与色调」「主窗口与侧栏」「动效与渲染」），并在 `ui-layout`/`ui-sidebar`/`ui-sidebar-right`/`ui-workspace`/`ui-conversation`/`ui-chat`/`ui-settings-account` 完整接入模块 D/E/F 交互（全部 8 语种零硬编码、严守 8 套 CSS 门禁与左上角品牌不变）。代码：`packages/client/ui-theme/src/client/*`、`ui-layout`、`ui-sidebar`、`ui-sidebar-right`、`ui-workspace`、`ui-conversation`、`ui-chat`、`ui-settings-account`。

### client-ui-T11 正常：设置弹窗 3 个内置分区完整呈现 6 大板块、8 语种零硬编码、实时预览与恢复默认，左上角品牌原样不动

- 类型：正常
- 需求：R10、R11、R12、R13、R14
- 优先级：P0
- 怎么验：单测（`packages/client/ui-theme/tests/settings-sections.client.spec.tsx`、`packages/client/ui-sidebar/tests/sidebar-brand-guard.client.spec.tsx`、`scripts/locale-dictionary-parity.spec.ts`）
- 给定渲染设置弹窗与侧栏根组件 `SidebarRoot`
- 当遍历内置设置分区（「外观与色调」「主窗口与侧栏」「动效与渲染」）并操作模块 A–F 控件，且检查 `SidebarRoot` 左上角 DOM 时
- 那么全部 6 大板块控件可交互、8 语种字典齐备、无硬编码产品文案、无 GitHub 图标、无第三方品牌/吉祥物文案、即时同步至 `ThemeRuntime` 且恢复默认生效；`SidebarRoot.tsx:300-337` 左上角 24px 方形机载图标 + 居中“机载Harness办公助手”DOM 与关键样式类 100% 保持原样

### client-ui-T12 边界：全局动效设“减弱”自动停用装饰微动效、侧栏窄轨悬停展开、快速搜索、右侧面板、零 Cordis 悬停弹层策略与主窗口/对话微动效全分支

- 类型：边界
- 需求：R13、R14
- 优先级：P0
- 怎么验：单测（`packages/client/ui-theme/tests/settings-sections.client.spec.tsx`、`packages/client/ui-sidebar/tests/sidebar-preferences.client.spec.tsx`、`packages/client/ui-conversation/tests/main-window-preferences.client.spec.tsx`、`packages/client/ui-chat/tests/chat-motion-preferences.client.spec.tsx`、`packages/client/ui-primitives/tests/hover-card.client.spec.tsx`、`packages/client/ui-settings-account/tests/account-menu.client.spec.tsx`）
- 给定分别配置：（a）全局动效=`reduced`；（b）侧栏折叠窄轨 + 悬停展开、宽松/紧凑密度、快速搜索（图标/独立行）、工作区分组与 `ui-sidebar-right` 右侧面板开关；（c）首页工作台视图筛选（活跃/当前工作区/全部）与背景动效、顶栏标签靠右/移出隐藏次要工具栏/一体色带、`skeleton/InputBar` 底距、思考过程 3 模式与过程行 2 布局、回合导航 4 位置、`skeleton/ContextMeter` 圆环/饼图/关、实时统计栏；（d）`ui-workspace/rows` 进行中会话 3 动效与左右位置、根属性 `data-dsh-hover-popover="off|account|all"` 驱动零 Cordis `ui-primitives/HoverCard`（含 `AccountMenu` `hoverScope="account"` 快捷卡）、`ScrollFollow` 平滑跟随与对话微交互
- 当对应偏好切换并触发交互时
- 那么 `reduced` 自动收敛所有装饰性微动效并在设置页给出友好提示；窄轨左缘/按钮悬停可临时浮出侧栏且移出收起；`HoverCard` 在 `off`/`account`/`all` 下严格按作用域控制悬停自动展开且不引入 Cordis 依赖；所有主窗口/侧栏/对话动效偏好准确生效且不破坏 `ScrollFollow` 读者打断检测与 `app-region-styles` 顶栏几何

### client-ui-T13 出错：设置面板表单写入被 Host 拒绝时回滚界面并显示本地化错误提示

- 类型：出错
- 需求：R11、R13、R14
- 优先级：P1
- 怎么验：单测（`packages/client/ui-theme/tests/settings-sections.client.spec.tsx`）
- 给定 `configForms.get('ui-theme').mutate` 返回失败
- 当用户在内置设置分区修改某项设置时
- 那么状态与 `ThemePresenter` DOM 变量回滚至最新已提交快照，不陷入假生效或卡死

### client-ui-T14 重复请求：快速连续切换首页视图/侧栏悬停移入移出/快速搜索输入不产生闪烁或泄漏

- 类型：重复请求
- 需求：R13、R14
- 优先级：P1
- 怎么验：单测（`packages/client/ui-sidebar/tests/sidebar-preferences.client.spec.tsx`）
- 给定窄轨侧栏启用悬停展开且设置快速搜索
- 当短时间内反复进出悬停热区并连续切换搜索样式时
- 那么展开/收起定时器正确清理，最终状态与最后一次事件一致，无孤儿浮层

### client-ui-T15 并发：多窗口/外部配置更新事件（`settings/document-updated`）与本地设置修改经单写队列同步收敛

- 类型：并发
- 需求：R11、R13、R14
- 优先级：P1
- 怎么验：单测（`packages/client/ui-theme/tests/ui-preferences.client.spec.ts`）
- 给定本地已打开设置面板，同时 Host 推送外部 `settings/document-updated` 事件更新 `ui-theme` 偏好
- 当配置镜像刷新时
- 那么 `ThemeRuntime` 与 `ThemePresenter` 同步收敛到最新 Host 修订版本，不出现多头状态分裂

## 入口：全量清除第三方品牌、吉祥物、GitHub 痕迹与分层自动化品牌洁净门禁

清除全部指定及扫描出的用户可见第三方品牌/鲸鱼/GitHub 图标、未用 `simple-icons` 依赖与 8 语种文案及关联 golden，并落地分层跨包自动化洁净门禁。代码：`ui-chat`、`ui-primitives`、`ui-plugin-manager`、`ui-open-in-app`、`ui-model-selection`、`ui-settings-account`、`ui-settings-models`、`ui-settings-web-search`、`ui-settings-session-log`、`ui-brand-official`、`apps/desktop/renderer/assets/welcome-brand.svg`、`apps/desktop/src/locale.ts`、`apps/desktop/installer/locales/*.json`、`apps/web/index.html`、`scripts/client-brand-hygiene.client.spec.ts`。

### client-ui-T16 正常：鲸鱼尾巴替换为 `#0081cc` 科技几何加载图标，外部品牌/GitHub 图标、依赖/第三方声明与 8 语种文案及 golden 全部中性化

- 类型：正常
- 需求：R15
- 优先级：P0
- 怎么验：单测（`packages/client/ui-chat/tests/running-whale-tail.client.spec.tsx`、`running-status.client.spec.tsx`、`turn-trigger.client.spec.tsx`、`packages/client/ui-primitives/tests/icons.client.spec.tsx`、`link-icon.client.spec.tsx`、`packages/client/ui-plugin-manager/tests/components.client.spec.tsx`、`manager-store.client.spec.ts`、`packages/client/ui-model-selection/tests/browser-plugin.client.spec.tsx`、`packages/client/ui-open-in-app/tests/open-in-app.client.spec.ts`、`packages/client/ui-settings-account/tests/`、`ui-settings-models/tests/`、`ui-settings-web-search/tests/card.client.spec.tsx`、`ui-settings-session-log/tests/upload.client.spec.tsx`）
- 给定完成全部目标包的图形、依赖、`THIRD_PARTY_NOTICES.md`、`code-file-icon-artwork.manifest.json`、8 语种字典（含 `ui-settings-session-log/src/client/locales.ts` 与 `ui-settings-web-search/src/client/locales.ts` `anthropic` URL 中性化）、README 配对与 golden（含 `upload-row.zh.txt`、`settings-chrome/dialog{,-en}.expected.md`）清理
- 当运行上述全部受影响包单测时
- 那么 `running-whale@2x.png` 已删除且运行等待态展示 `#0081cc` 科技几何加载图标，8 语种 `deepDiving` 无鲸鱼隐喻；`SiteGlyph` 统一返回 `undefined` 且 `ui-primitives/package.json` 与 `THIRD_PARTY_NOTICES.md` 不再保留 `simple-icons`；`FishLogo`/`BrandWordmark` 替换为中性机载几何路径；全部字典与 golden 通过且零外部品牌文案

### client-ui-T17 边界：分层跨包自动化品牌洁净门禁实现 0 处违规且保留精确白名单内的内部兼容标识

- 类型：边界
- 需求：R15、R10
- 优先级：P0
- 怎么验：单测（`scripts/client-brand-hygiene.client.spec.ts`）
- 给定全仓用户可见字典（全部 8 语种 `locales.ts`/`locale.ts`/`locale/*.json`/`installer/locales/*.json`）、`apps/web/index.html`、`packages/client/*/src`、`apps/desktop/renderer` 与左上角品牌保护锚点
- 当运行 4 层自动化品牌洁净门禁扫描时
- 那么层 1（用户可见字典与 HTML 字符串字面量）0 处 `Claude`/`Anthropic`/`DeepSeek`/`Sodium`/`GitHub`；层 2（样式与资产）0 处 `#d97757`/`#c46343`/`#4d6bfe`/`rgb(65, 118, 230)`/`rgb(86, 134, 254)`、0 处 `simple-icons` 导入、0 处鲸鱼 APNG/SVG；层 3 明确白名单放行 `@deepseek-ai/*` import、`--dsw-static-deepseek-*` 内部变量名、`'anthropic-messages'` 协议 ID 与历史 webhook/脱敏兼容分支；层 4 验证默认主色精确 `#0081cc` 且 `SidebarRoot.tsx` & `ui-brand-official/Brand.tsx` 左上角品牌边界完好

### client-ui-T18 出错：Host 返回旧版 `github` 外部打开应用 ID 或 `provider: 'github'` webhook 时前端安全降级

- 类型：出错
- 需求：R15
- 优先级：P1
- 怎么验：单测（`packages/client/ui-open-in-app/tests/open-in-app.client.spec.ts`、`packages/client/ui-chat/tests/turn-trigger.client.spec.tsx`）
- 给定 Host 列表返回含 `github` 应用项，或历史消息包含 `webhook` `provider: 'github'`
- 当客户端渲染时
- 那么 `ui-open-in-app` 自动静默过滤 `github` 不报错；`TurnTriggerNodeView` 以通用分支图标渲染“收到代码仓库事件 / Repository event received”不暴露 GitHub 品牌

### client-ui-T19 重复请求：重复触发代码仓库安装失败与多域名链接渲染均稳定输出中性图标与提示

- 类型：重复请求
- 需求：R15
- 优先级：P2
- 怎么验：单测（`packages/client/ui-primitives/tests/link-icon.client.spec.tsx`、`packages/client/ui-plugin-manager/tests/components.client.spec.tsx`）
- 给定连续渲染多个不同第三方域名链接及多次触发代码仓库安装超时/失败
- 当渲染 `LinkIcon` 与插件安装报错态时
- 那么始终稳定渲染通用中性链接图标与中性“代码仓库”提示，无外部品牌图标渗漏

### client-ui-T20 并发：Playwright 真实浏览器视觉回归验收（含多套界面色调、设置弹窗与鲸鱼替换 E2E）

- 类型：并发
- 需求：R10、R15
- 优先级：P2
- 怎么验：测试环境（Playwright `apps/web/tests/settings-chrome.e2e.ts`、`preview-boot.e2e.ts`、`reasoning-preview.e2e.ts`、`smoke-real.e2e.ts`）
- 不跑：隔离工作区本次验证不依赖外部真实 LLM 凭证拉起完整 `smoke-real.e2e.ts`；上述 4 处 E2E 源码断言（含 `settings-chrome.e2e.ts` `DIALOG_EXPECTED`）均随改动同步更新，通过 `tsc`、`oxlint`、全套 Vitest 单测及离线 HTML 静态预览验收
- 给定更新后的 4 处 E2E 脚本
- 当在完整 E2E 环境执行时
- 那么深色 boot 背景匹配 `rgb(19, 23, 30)`（`#13171e`），运行等待态不再校验旧鲸鱼 APNG 资产 URL

## 受影响的老代码

| 代码 | 为什么受影响 | 覆盖它的现有测试 |
|---|---|---|
| `packages/client/web/src/boot.ts:40,83,90-92,102,114` | 实例化并驱动 `BootPage` | `packages/client/web/tests/boot.client.spec.ts` |
| `packages/client/ui-renderer/src/client/index.ts:60-83` | `mountApp` 通过 `:scope > [data-dsh-boot]` 接管水合 | `packages/client/ui-renderer/tests/ui-renderer.client.spec.tsx` |
| `apps/desktop/src/preload-window-controls.ts:12,128-141` | 依据 `[data-dsh-boot]` 控制 Linux 无边框启动期拖拽区 | `apps/desktop/tests/preload-window-controls.client.spec.ts` |
| `packages/client/ui-layout/src/client/theme-presenter.ts:1-110` | 独占 `body.style` 与 `<meta name="theme-color">` 投影，承接 6 大偏好投影与过渡冻结 | `packages/client/ui-layout/tests/theme-presenter.client.spec.ts` |
| `packages/client/ui-theme/tests/config.host.spec.ts:30-33` | 精确断言 `ui-theme` `Config` 默认字段集合 | `packages/client/ui-theme/tests/config.host.spec.ts` |
| `packages/client/ui-theme/tests/*-styles.client.spec.ts` & `illustration-colors.client.spec.ts` & `menu-surfaces.client.spec.ts` | 8 套全仓 CSS 规范门禁 | `packages/client/ui-theme/tests/` 全套单测 |
| `packages/client/ui-sidebar/src/client/SidebarRoot.tsx:300-337` | 左上角“机载Harness办公助手”品牌保护边界与 `sidebar-snapshot` | `packages/client/ui-sidebar/tests/` + 新增品牌保护单测 |
| `packages/client/ui-chat/src/client/chat/use-scroll-follow.ts:21-182` | 唯一滚动跟随状态机所有者，承接平滑滚动开关 | `packages/client/ui-chat/tests/` |
| `packages/client/ui-primitives/src/LinkIcon.tsx:8,91` | 消费 `siteGlyph` 渲染链接图标 | `packages/client/ui-primitives/tests/link-icon.client.spec.tsx` |
| `packages/client/ui-settings-account/tests/expected/*.txt` & `apps/desktop/tests/expected/welcome/*.expected.txt` | Golden 快照含旧 DeepSeek 文案 | `packages/client/ui-settings-account/tests/`、`apps/desktop/tests/` |
