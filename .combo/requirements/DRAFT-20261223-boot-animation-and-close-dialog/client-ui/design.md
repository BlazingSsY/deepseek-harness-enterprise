# 技术方案 —— client-ui（DRAFT-20261223 全6端启动动画、关窗弹窗、界面风格重塑与去品牌统一改造）

## 不变约束

1. R1：启动加载页零框架独立运行、零外部网络/字体请求，主色统一为机载蓝 `#0081cc`，彻底移除 `HARNESS`、`Loading plugins…`、`Failed to load plugins`。（落实：`client-ui-D1`；验证：`client-ui-T1`、`client-ui-T3`）
2. R3：启动加载页必须保留容器直接子元素 `data-dsh-boot=""`、进度元素 `data-dsh-boot-spinner=""`、`--dsh-boot-arc` 进度契约与 `.boot > .card > .hint` DOM 层级；使用纯内联 `<svg>` 绘制圆形/双环进度动效从而在 `boot-page.module.css` 中 0 处 `corner-shape` 且同时通过 `corner-shape-styles` 与 `elevation-styles` 门禁。（落实：`client-ui-D1`；验证：`client-ui-T1`、`client-ui-T2`、`client-ui-T5`）
3. R5：银河麒麟 4 端仅在 `process.platform === 'linux'` 启用关窗选择弹窗，`quitting || shellInstallerOwnsQuit || sessionEnding` 直通放行，`quitConfirmation.isPending` 或 `updateDialog.isOpen` 时不叠弹。（由 `desktop-app` 落实与验证）
4. R7：Windows 7 双端在 `isQuitting`、`session-end` 或 `updaterManager` 已启动安装器（`installerLaunched`）时直接放行；选择最小化到托盘保持会话 Cookie 与本地反向 WebSocket 隧道不断连；选择退出复用 3 秒有界登出与 Cookie 清理；每窗口独立控制器实例且已销毁放行；严守 Node 16 / Electron 22 语法与 0 CRLF。（由 `desktop-app` 落实与验证）
5. R10：默认主按钮与主强调色全面统一为机载官方 Logo 蓝 `#0081cc`（浅色 Hover `#006fb3`/Active `#005d99`/前景 `#ffffff`，深色填充 `#0081cc`/Hover `#1a94db`/前景 `#ffffff`/文本高亮 `#38a3e8`），全量新增/修改 CSS 必须提供确定性 Hex/`rgb()`/`rgba()` 兼容 Chromium 108 与 Chrome 92，通过 `packages/client/ui-theme/tests/` 全部样式门禁单测（含深色阶梯与 elevated surface 滚动条重绑），且 100% 保持左上角 `SidebarRoot.tsx` & `ui-brand-official/Brand.tsx`“机载Harness办公助手”原样不动。（落实：`client-ui-D2`、`client-ui-D4`；验证：`client-ui-T6`、`client-ui-T7`、`client-ui-T11`、`client-ui-T17`）
6. R11：6 大基础设置通过扩展既有 `ui-theme` `ThemeRuntime`（单一配置真源）与 `ui-layout` `ThemePresenter`（单一 `body.style` DOM 投影所有者）挂载到左下角「设置」弹窗并经 Host `configForms` 跨重启持久化，绝对不出现在插件列表/清单新增项中；全部产品文案走 8 语种字典（0 硬编码）；严禁复制 `dsh-claude-style` 受限源码、Anthropic 字体或吉祥物素材。（落实：`client-ui-D2`、`client-ui-D4`；验证：`client-ui-T6`、`client-ui-T8`、`client-ui-T9`、`client-ui-T11`、`client-ui-T15`）
7. R15：客户端用户可见 UI 字典、设置面板、主题色卡、占位符与图标实现 0 处 `Claude`/`Anthropic`/`DeepSeek`/`Sodium`/`GitHub` 品牌文案或图标，0 处 `#d97757`/`#c46343`/`#4d6bfe`/`rgb(65, 118, 230)`/`rgb(86, 134, 254)`，清除鲸鱼尾巴与外部商业 Logo。（落实：`client-ui-D3`；验证：`client-ui-T16`、`client-ui-T17`、`client-ui-T18`、`client-ui-T19`）
8. R9：严禁触碰 `D:\Git Project\Deepseek Harness Kylin*` 原主目录与桌面 `C:\Users\SunYU\Desktop\Application\`，暂不推送远端、暂不打安装包。（全程约束）

## 边界

- 这个模块管：启动加载页 `BootPage` 重设计、全局视觉风格升级与机载蓝 `#0081cc` Token、`ThemeRuntime` 单一配置真源 + `ThemePresenter` 单一 DOM 投影、长对话离屏高度缓存加速钩子、内置 3 个原生设置分区 UI、主窗口/侧栏/对话动效交互落地、全仓用户可见品牌/吉祥物/GitHub 清理（含未用 `simple-icons` 依赖清理）与分层自动化洁净门禁。
- 这个模块不管：Electron 关窗弹窗与双端 preload 安全缩放桥 `dshDesktopZoom`（归 `desktop-app`）；`@deepseek-ai/*` 内部 npm 包名、底层协议标识及 `--dsw-static-deepseek-*` 内部 CSS 变量名；Win7 登录页 `login.*` 与 `policy-login-loading.html`；左上角 `SidebarRoot.tsx:300-337` / `ui-brand-official/Brand.tsx` 的既定品牌呈现（严格只读保护，禁止改动）。
- 允许依赖：严格遵守 `client bundle purity gate` 与 `verify-client-domain-graph`（跨客户端包仅 type-only import + 顶层装配入口 `src/client/index.ts`/`apply.ts` 注入 Cordis 服务并在对应 `package.json` 的 `devDependencies` 与 `dsh.client.inject` 显式声明 `@deepseek-ai/dsh-client-ui-theme`；零 Cordis 底层原子包 `ui-primitives` 仅通过 DOM `data-dsh-*` 属性消费偏好）；严格通过 `packages/client/ui-theme/tests/` 全部样式门禁单测与 8 语种零硬编码 i18n 门禁（`verify-client-ui-i18n`、`locale-dictionary-parity`、`verify-locale-metadata`）；零复制 `dsh-claude-style` 受限源码、Anthropic 字体或吉祥物。
- 这些改动要触发下游复查：`ui-theme` `Config` 扩展需同步 `docs/config-catalog.md`、`docs/config-catalog.zh.md` 与 `docs/config-catalog.i18n.yaml`（`verify-config-catalog` + `verify-translation-pairing`）与 `config.host.spec.ts`；新增 `settings.section` 与 `settings.section.icon` 需同步 `packages/extensions/cordis-client-runner/src/client/slot-catalog.ts`（`verify-client-catalog`）、`settings-chrome.e2e.ts` 及 `apps/web/tests/expected/settings-chrome/dialog{,-en}.expected.md`；移除 `simple-icons` 需同步 `packages/client/ui-primitives/package.json` 与 `THIRD_PARTY_NOTICES.md`（`verify-package-dependencies` + `verify-third-party-notices`）；修改任意包 `README*.md` 需同步中英双份与 `README.i18n.yaml`（`verify-translation-pairing`）。

## client-ui-D1 `packages/client/web`：机载蓝 `#0081cc` 纯 SVG 启动加载页重设计与离线预览

- 需求：R1、R2、R3、R4

### 调用链

```
AppWebEntry#constructor  packages/client/web/src/boot.ts:40
  -> new BootPage(container)  packages/client/web/src/boot-page.ts:33   <- 这里改
    -> boot-page.module.css  packages/client/web/src/boot-page.module.css:1-103   <- 这里改
  -> mountApp  packages/client/ui-renderer/src/client/index.ts:73 (只读消费 :scope > [data-dsh-boot])
  -> preload-window-controls  apps/desktop/src/preload-window-controls.ts:12 (只读消费 [data-dsh-boot])
```

### 改什么

1. 派发 **Claude Code Worker（`claude-opus-5-6[1m]`，`--effort high`，纯英文 brief）**重构 `packages/client/web/src/boot-page.ts` 与 `boot-page.module.css`：
   - **纯 SVG 动效以同时满足 0 `corner-shape` 与 `corner-shape-styles`/`elevation-styles` 双门禁**：所有圆形刻度轨、机载蓝 `#0081cc` 双环进度弧与航迹脉冲光点全部由 `document.createElementNS('http://www.w3.org/2000/svg', ...)` 生成的内联 `<svg>` 承载，在 `boot-page.module.css` 中**彻底不使用 `border-radius: 50%/100%/>=99px`、不使用 `corner-shape`、不使用中性 `--dsw-alias-border-*` 宽边框**；
   - **配色与文案**：浅色默认画布 `#f9fbfd` / 主蓝 `#0081cc` / 辅青 `#38a3e8`，深色独立回退画布 `#13171e` / 主蓝 `#0081cc` / 高亮 `#38a3e8`（全量确定性 Hex/`rgb()`/`rgba()`，零无回退 `color-mix()`）；内联 SVG 中航机载飞翼徽标、主标题 `机载Harness办公助手`、加载文案 `正在加载智能工作台组件…`、失败态标题 `工作台组件加载异常`（保留失败插件 ID 与诊断报告）；
   - **DOM 与进度契约严格保真**：`container > div[data-dsh-boot].boot > div.card > (emblem, wordmark, div[data-dsh-boot-spinner].spinner, div.hint)`，保证 `hint.parentElement?.parentElement === root`（兼容 `settings-chrome.e2e.ts:368`）；`.boot` 保持 `background: var(--dsw-alias-bg-base, var(--dsh-boot-bg, Canvas))`（航空氛围微光用 `.boot::before` 伪元素绘制）；保留 `--dsh-boot-arc`（`72deg`→`288deg`）更新（并同步驱动 SVG 进度弧 `stroke-dashoffset`）与 spinner 节点复用；支持 `@media (prefers-reduced-motion: reduce)`；
   - 同步更新 6 处耦合测试与 E2E（`boot-page.client.spec.ts`、`boot.client.spec.ts`、`ui-renderer.client.spec.tsx`、`preview-boot.e2e.ts`、`settings-chrome.e2e.ts`、`smoke-real.e2e.ts`），并产出单文件离线预览页 `.agent-local/boot-animation-preview.html`（不入 git）。

### 契约

- 接口：`BootPage` 构造器及 `setTotal`/`setState`/`fail`/`dispose` 公开签名 100% 向后兼容；`[data-dsh-boot]`、`[data-dsh-boot-spinner]`、`--dsh-boot-arc` 与 `.boot > .card > .hint` 契约不变；`boot-page.module.css` 0 处 `corner-shape` 且通过 `packages/client/ui-theme/tests/` 全部样式门禁单测。

### 数据与迁移

无。

## client-ui-D2 `packages/client/ui-theme`、`ui-layout` & `ui-chat`：单一真源偏好底座、机载蓝 `#0081cc` Token 与原生高度缓存引擎

- 需求：R10、R11、R12、R13、R14

### 调用链

```
Host ui-theme Config (静态 z.object + 每字段 JSDoc)  packages/client/ui-theme/src/index.ts:20-46   <- 这里改
  -> bootThemeInjections (注入持久化色卡底色/缩放/字体)  packages/client/ui-theme/src/boot-theme.ts:15-64   <- 这里改
  -> ThemeRuntime (单一配置真源，绝不触碰 DOM)  packages/client/ui-theme/src/client/index.ts   <- 这里改
    -> ThemeSnapshot { preference, fontSizes, fontFamilies, preferences, active: { colorScheme, tokens } }
  -> ThemePresenter (单一 DOM 投影所有者，独占 body.style + 双 rAF 过渡冻结 + dshDesktopZoom)  packages/client/ui-layout/src/client/theme-presenter.ts:1-110   <- 这里改
  -> design-platform.css & chromium108-css.ts  <- 机载蓝 #0081cc 与确定性色彩替换
  -> useRenderAcceleration.ts  packages/client/ui-chat/src/client/chat/useRenderAcceleration.ts   <- 新建（仅离屏高度缓存，不碰 ScrollFollow）
```

### 改什么

1. **单一配置真源（扩展 `ThemeRuntime`，零平行写通道、零新增插件包）**：
   - 新增 `packages/client/ui-theme/src/ui-preferences.ts`（**纯数据与校验逻辑，0 硬编码产品展示文案**，全部色卡名与选项标签统一由 8 语种 `locales.ts` 按键提供以通过 `verify-client-ui-i18n`）：
     - 定义 6 大模块全部偏好字段、默认值、范围校验/夹逼（`pageZoom: 80..150` 步进 5 默认 `100`、`interfaceFontScale: 85..130` 默认 `100`、`backgroundOpacity: 20..100` 默认 `100`、合法 Hex 色值与 WCAG 相对亮度对比度计算函数）；
     - 定义 5 套去品牌化预设色卡（ID：`avic-blue`[默认] / `parchment` / `forest` / `dusk` / `rose` + `custom`），每套提供浅/深色确定性 Hex/`rgb()`/`rgba()` 业务别名 Token 映射（`--dsw-alias-bg-base`、`--dsw-alias-bg-layer-1`、`--dsw-specific-sidebar-fill`、`--dsw-alias-brand-primary`、`--dsw-alias-button-primary-fill/hover`、`--dsw-alias-label-primary-foreground`、`--dsw-alias-link`、`--dsw-alias-state-business-primary`、`--dsw-alias-markdown-inline-code` 等），严禁任何 `#d97757`/`#4d6bfe`；
   - 将上述字段以**静态可遍历 `z.object(...)` 表达式 + 逐字段非空 JSDoc** 增量并入 `packages/client/ui-theme/src/theme-settings.ts` 与 `src/index.ts` `Config`（原有 7 字段 100% 保留），并同步更新 `docs/config-catalog.md`、`docs/config-catalog.zh.md`、`docs/config-catalog.i18n.yaml` 与 `packages/client/ui-theme/tests/config.host.spec.ts`；
   - 全部读写收口在既有 `ThemeRuntime` 唯一的 `ctx.configForms.get('ui-theme')` 与 `pendingWrites` 写队列中（暴露 `setPreferences(patch)`、`resetPreferences(section?)`），将选定预设色卡及自定义 4 色自动折叠进 `ThemeSnapshot.active.tokens`；**`ThemeRuntime` 保持 0 DOM 操作**（维持 `theme.client.spec.ts:137-138` 绿灯）；监听 `settings/document-updated` 同步收敛；未知/损坏旧值（如 `'claude'`/`'deepseek'`）安全回落 `avic-blue` 并打印 `console.warn`。
2. **单一 DOM 投影所有者（收口至 `packages/client/ui-layout/src/client/theme-presenter.ts`）**：
   - `ThemePresenter.apply(snapshot)` 独占管理全部 DOM 投影，彻底消除 `:root` 被 `body` 遮蔽与双写覆盖冲突：
     1. 若高性能渲染引擎开启且 `colorScheme` 或色卡 token 发生变化，**先**在 `document.documentElement` 设置 `[data-dsh-theme-freeze]` 禁用 CSS transition（取消未决旧 `rAF` 句柄）；
     2. 写入 `color-scheme`、`data-ds-dark-theme`、字体变量与 `snapshot.active.tokens` 到 **`body.style`**（纳入既有 `this.appliedTokens` 撤销集，天然覆盖 `design-platform.css` 的 `body` 声明）；
     3. 同步写入背景不透明度 `--dsh-bg-opacity`、界面字号倍率 `--dsh-ui-font-scale`、语义 `data-dsh-*` 属性（`data-dsh-motion`、`data-dsh-sidebar-density`、`data-dsh-render-engine`、`data-dsh-composer-spacing`、`data-dsh-hover-popover="off|account|all"` 等，供纯 CSS 与零 Cordis 底层原子包 `ui-primitives/HoverCard` 直接消费）；
     4. 页面缩放：检测存在 `window.dshDesktopZoom?.setZoomFactor` 时调用原生 `webFrame.setZoomFactor(pageZoom / 100)`；Web 端无桌面桥时设置根布局缩放变量 `--dsh-web-zoom` 供 `AppFrame` 拖拽宽度与浮层定位校正；
     5. 读取写入后的 `getComputedStyle(body).backgroundColor` 更新 `<meta name="theme-color">`；
     6. 下一帧双 `requestAnimationFrame` 后精确移除 `[data-dsh-theme-freeze]`（`dispose()` 中同步取消句柄并清理全部自写属性/变量）。
   - 同步扩展 `packages/client/ui-theme/src/boot-theme.ts` 接收当前色卡/自定义底色，首屏直接注入对应浅/深色画布底色消除非默认色卡刷新 FOUC。
3. **机载蓝 `#0081cc` 默认 Token 与 `ui-theme/tests/` 全部样式门禁合规**：
   - 更新 `packages/client/ui-theme/src/styles/design-platform.css`：
     - **严守不破坏既有门禁基线**：保留 `--dsw-static-neutral-bluish-*`、`--dsw-alias-illustration-*` 与 `--dsw-menu-surface-fill` / `--dsw-specific-menu` 既有精确值（`illustration-colors` 与 `elevation-styles` 零破坏）；**严格满足 `scrollbar-styles.client.spec.ts:154-179,482-519` 深色阶梯契约**：深色 `--dsw-alias-bg-base`（`#13171e`）与 `--dsw-alias-bg-layer-1`（`#1c212b`）严格不同于 `bg-layer-2`/`bg-layer-3`（保持二者为更高亮度深灰阶），且 `--dsw-specific-input-major` 与 `--dsw-specific-tip` 精确对齐 `bg-layer-2`/`bg-layer-3` 阶梯内；任何在 elevated surface 上滚动的样式表同文件成对重绑 `--dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2)` 与 `--dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2)`；
     - 业务别名层全面升级为机载蓝 `#0081cc` 与清爽柔和现代画布（浅色画布 `#f9fbfd` / 卡片 `#ffffff` / 侧栏 `#f3f7fb` / 主色 `#0081cc` / Hover `#006fb3` / Active `#005d99` / 前景 `#ffffff` / 选中浅底 `#e6f4fc` / 用户气泡 `#edf7fd`；深色画布 `#13171e` / 卡片 `#1c212b` / 侧栏 `#11151c` / 主填充 `#0081cc` / Hover `#1a94db` / 前景 `#ffffff` / 文本高亮 `#38a3e8` / 选中柔色 `rgba(0,129,204,0.22)`）；
     - 将 `--dsw-static-deepseek-450/500` 的数值及 `design-platform.css:202` 直接硬编码的 `--dsw-alias-brand-primary-new-colorprimary-new-color: rgb(65, 118, 230)` 统一替换为机载蓝色阶（保留内部变量名兼容全仓引用），并将 `design-platform.css` 中涉及强调色/文本渐变的 `color-mix()` 替换为浅/深色各自确定性 Hex/`rgba()`；同步更新 `packages/client/chromium108-css.ts:44-46,65-66,72` 全部 5 处旧蓝条目及基准背景色与 `packages/client/ui-attachment` 两处 `#4d6bfe` fallback；
     - 所有新增/修改 CSS 严格通过 `packages/client/ui-theme/tests/` 全部样式门禁单测。
4. **原生高性能渲染加速底座（严格分工，不冲突 `ScrollFollow`）**：
   - 在 `packages/client/ui-chat/src/client/chat/useRenderAcceleration.ts` 用标准 Web API 原生实现（名称不含 `Sodium`/`钠`、零外部代码复制）：仅负责开启时为离屏消息容器应用 `content-visibility: auto` + 共享单一 `ResizeObserver` 实测高度并通过 `requestAnimationFrame` 合并写入 `--dsh-item-intrinsic-height`（`contain-intrinsic-size`），卸载或关闭时立即清理；**绝不直接读写滚动条 `scrollTop`**，全部自动滚底与平滑跟随统一归口既有 `use-scroll-follow.ts`（`ScrollFollow`）。

### 契约

- 接口：`ThemeSettings` 原 7 字段向后兼容；`ThemeRuntime` 0 DOM 写入；`ThemePresenter` 独占 `body.style` 投影；`Config` 静态可遍历且全量 JSDoc；跨包协作仅 type-only import + Cordis 服务。

### 数据与迁移

Host 用户设置文档 `ui-theme` 命名空间向后兼容增量扩展，旧配置自动沿用默认值（`avic-blue`、100% 缩放、高性能渲染引擎开启、全局动效随系统），零破坏迁移。

## client-ui-D3 全仓第三方品牌、吉祥物、GitHub 痕迹彻底清除与分层自动化品牌洁净门禁

- 需求：R15

### 调用链

```
ui-chat: RunningWhaleTail.tsx / RunningStatus.tsx / ChatView.module.css / assets/running-whale@2x.png (删) / TurnTriggerNodeView.tsx / turn-trigger.ts / locale.ts / README{,.zh}.md & README.i18n.yaml   <- 这里改
ui-primitives: FishLogo.tsx / BrandWordmark.tsx / SiteGlyph.tsx / code-file-icon-artwork.manifest.json / package.json (删 simple-icons) / README{,.zh}.md & README.i18n.yaml + THIRD_PARTY_NOTICES.md   <- 这里改
ui-plugin-manager: PluginManagerPage.tsx / manager-store.ts / locales.ts / README{,.zh}.md & README.i18n.yaml   <- 这里改
ui-open-in-app / ui-model-selection / ui-settings-account / ui-settings-models / ui-settings-web-search / ui-settings-session-log (含 src/client/locales.ts + upload-row.zh.txt) / ui-brand-official   <- 8 语种字典 + golden 同步
apps/desktop/renderer/assets/welcome-brand.svg & apps/desktop/src/locale.ts & installer/locales/*.json & apps/desktop/tests/expected/welcome/*.expected.txt & apps/web/index.html & apps/web/tests/expected/settings-chrome/dialog{,-en}.expected.md   <- 这里改
scripts/client-brand-hygiene.client.spec.ts   <- S4 新建 4 层自动化门禁
```

### 改什么

1. **鲸鱼尾巴与等待状态替换**：删除 `packages/client/ui-chat/src/client/assets/running-whale@2x.png`，重构 `RunningWhaleTail.tsx` 与 `ChatView.module.css` 为机载蓝 `#0081cc` 科技几何双弧/脉冲内联 SVG + 标准 CSS 动画（通过 `ui-theme/tests/` 全部样式门禁、`prefers-reduced-motion` 与 Chromium 108 兼容）；更新 `ui-chat/src/client/locale.ts` 8 语种 `chat.deepDiving` / `chat.deepDivingFor` 为中性专业表述（“正在思考…” / “已思考 {duration}”等）；同步 `running-whale-tail.client.spec.tsx`、`running-status.client.spec.tsx`、`apps/web/tests/reasoning-preview.e2e.ts` 及 `ui-chat/README.md`、`README.zh.md`、`README.i18n.yaml`（执行 `verify-translation-pairing`）。
2. **基础组件库与第三方声明清理**：
   - `FishLogo.tsx` 与 `BrandWordmark.tsx`：移除鲸鱼与 DeepSeek 字标 SVG 路径，更新 `FISH_LOGO_PATH` 为中性机载几何徽标路径并替换 `BrandWordmark` 为中性产品标识（保留导出签名与 JSDoc，同步 `icons.client.spec.tsx` 与 `ui-primitives/README{,.zh}.md`、`README.i18n.yaml`）；清理 `code-file-icon-artwork.manifest.json:3` 的 DeepSeek 标注；
   - `SiteGlyph.tsx`：移除 `simple-icons` 34 个外部商业品牌图标导入，`siteGlyph()` 统一返回 `undefined` 使 `LinkIcon` 稳定渲染内置中性通用链接/地球图标；同步从 `packages/client/ui-primitives/package.json` 移除未用的 `simple-icons` 依赖、更新 `THIRD_PARTY_NOTICES.md`（执行 `gen-third-party-notices` / `verify-third-party-notices`）并同步 `link-icon.client.spec.tsx` 及 `verify-package-dependencies` 检查。
3. **去 GitHub 化**：
   - `ui-plugin-manager`：`INSTALL_GIT_EXAMPLE` 改为 `'https://git.internal/team/plugin.git'`，8 语种 6 个 GitHub 键改为中性代码仓库文案、占位 `dsh-plugin-whale-pet` 改为 `dsh-plugin-example`，调整 `PluginManagerPage.tsx` 与 `manager-store.ts`（保留 `github.com` 镜像恢复内部兼容逻辑于精确白名单或中性化提示），同步 `components.client.spec.tsx`、`manager-store.client.spec.ts` 与 `README{,.zh}.md`、`README.i18n.yaml`；
   - `ui-open-in-app`：`applications.ts` 与 `locales.ts` 移除 `github` 与 `app.github`（`GitHub Desktop`），并补测试验证 Host 返回 `github` 时静默过滤；
   - `ui-chat`：`locale.ts` 8 语种 `message.trigger.github` 改为“收到代码仓库事件 / Repository event received”等中性表述，保留 `turn-trigger.ts:49` 历史 `provider === 'github'` 兼容分支，同步 `turn-trigger.client.spec.tsx`。
4. **全仓用户可见 `DeepSeek`/`Anthropic` 漏网与全部 golden 同步**：
   - 清理 `ui-chat/src/client/locale.ts`（`message.failure.accountSignInRequired` 8 语种）、`ui-model-selection/src/client/locales.ts`（`provider.account` 8 语种及 `browser-plugin.client.spec.tsx`）、`ui-settings-account/src/client/locales.ts` 及 6 份 `tests/expected/{account,bonus,login}-{en,zh}.txt`、`ui-settings-models/src/client/locales.ts`（8 语种 `DeepSeek` 与 `Anthropic` / `Anthropic Messages` 用户可见提示统一中性化为“企业账号”/“兼容 Messages 协议”等，同步 `components`/`provider-form`/`store` 单测）、`ui-settings-web-search/src/client/locales.ts`（8 语种 `DeepSeek` 文案、示例域名 `api-docs.deepseek.com` 及 `https://api.deepseek.com/anthropic/v1` 中 `anthropic` URL 全部中性化为企业内网占位地址）及 `card.client.spec.tsx:143`、`ui-settings-session-log/src/client/locales.ts`（8 语种 `DeepSeek` 中性化为“企业模型与产品”）及 `tests/expected/upload-row.zh.txt`、`ui-brand-official`/`ui-settings-session-log`/`ui-settings-web-search` 各 8 份 `locale/*.json`；
   - 清理 `apps/desktop/renderer/assets/welcome-brand.svg`（鲸鱼 + `#4D6BFE` 替换为中航机载 `#0081cc` 几何徽标）、`apps/desktop/src/locale.ts` 8 语种 `welcomeKeyDescription` 及 `apps/desktop/tests/expected/welcome/{zh-CN,en}-api-key.expected.txt`、`apps/desktop/installer/locales/*.json`（“DeepSeek Harness”→“机载Harness办公助手”）、`apps/web/index.html`、`apps/web/tests/expected/settings-chrome/dialog{,-en}.expected.md`（同步清理其中 `ui-settings-session-log` 描述行的 DeepSeek 文案）。
5. **前移落地 4 层精确自动化品牌洁净门禁（`scripts/client-brand-hygiene.client.spec.ts`）**：
   - **层 1（用户可见字典与 HTML 字符串字面量）**：扫描全部 8 语种字典（`locales.ts`/`locale.ts`/`locale/*.json`/`apps/desktop/src/locale.ts`/`apps/desktop/installer/locales/*.json`）与 `apps/web/index.html` 字符串值，0 处 `Claude`/`Anthropic`/`DeepSeek`/`Sodium`/`GitHub`；
   - **层 2（样式与资产）**：扫描 `packages/client/*/src` 与 `apps/desktop/renderer`，0 处 `#d97757`/`#c46343`/`#4d6bfe`/`rgb(65, 118, 230)`/`rgb(86, 134, 254)`、0 处 `simple-icons` 导入、0 处鲸鱼 APNG/SVG；
   - **层 3（精确技术兼容白名单，代码注释说明）**：仅放行 `@deepseek-ai/*` import、`--dsw-static-deepseek-*` 内部 CSS 变量名、`'anthropic-messages'` 内部协议枚举及历史数据兼容判断（`turn-trigger.ts:49`、`sanitize-install-input.ts:10`、`manager-store.ts:313-318`）；
   - **层 4（正向保护断言）**：默认主色精确 `#0081cc`，`SidebarRoot.tsx:300-337` 与 `ui-brand-official/Brand.tsx` 左上角品牌保护边界完好。

### 契约

全部 8 语种 JSON 与 TS 字典保持键集合 100% 对齐以通过 `locale-dictionary-parity.spec.ts` 与 `verify-locale-metadata`；S4 落盘自动化门禁后，S5/S6/S7 每步均即时执行该门禁防回归。

### 数据与迁移

无。

## client-ui-D4 整体视觉精修与 6 大基础设置原生 UI 分区及全客户端交互落地（Claude Code，分 4 个单会话步）

- 需求：R10、R11、R12、R13、R14

### 调用链

```
步骤 S5 (ui-theme 设置 UI):
  左下角设置弹窗 -> settings.section + settings.section.icon (order 1/2/3 注册于 ui-theme) + 8 语种 locales.ts + slot-catalog.ts & dialog{,-en}.expected.md 同步
    -> 分区 1「外观与色调」: 模块 A + 模块 B
    -> 分区 2「主窗口与侧栏」: 模块 D + 模块 E
    -> 分区 3「动效与渲染」: 模块 C + 模块 F

步骤 S6 (侧栏与框架交互，4 包):
  ui-layout/AppFrame + ui-sidebar/{package.json,src/client/index.ts,SidebarRoot} (严守左上角:300-337不动)
  + ui-sidebar-right/{package.json,src/client/index.ts,shell/RightbarRoot,stores}
  + ui-workspace/{package.json,src/client/index.ts,rows/{Rows,WorkspaceBrowser}}

步骤 S7 (主窗口首页与顶栏输入区交互，1 包):
  ui-conversation/{package.json,src/client/apply.ts,skeleton/{EmptyHero,ConversationHeader,InputBar,ContextMeter}}

步骤 S8 (对话流、动效微交互、零 Cordis 悬停弹层策略 + 离线视觉预览):
  ui-chat/{package.json,src/client/apply.ts,chat/{ChatView,use-scroll-follow,ReasoningRow,TurnNavigator,StatsPills,MessageItem,RunningStatus}}
  + ui-primitives/src/HoverCard.tsx (读取 document.documentElement.dataset.dshHoverPopover + hoverScope)
  + ui-settings-account/src/client/AccountMenu.tsx (轻量账号快捷 HoverCard hoverScope="account")
  + .agent-local/ui-overhaul-preview.html
```

### 改什么

按包边界与单会话承载粒度分 4 次派发 **Claude Code Worker（`claude-opus-5-6[1m]`，`--effort high`，纯英文 brief）**，所有 UI 展示文案必须严格走 8 语种字典（0 硬编码，通过 `verify-client-ui-i18n` & `locale-dictionary-parity`），所有 CSS 严格通过 `packages/client/ui-theme/tests/` 全部样式门禁（含 `scrollbar-styles` elevated surface 成对重绑）与 Chromium 108 确定性色彩；凡需 JS 态读取 `ThemeSnapshot.preferences` 的消费包，必须在对应 `package.json`（`devDependencies` + `dsh.client.inject` 补充 `@deepseek-ai/dsh-client-ui-theme`，核验无循环依赖）与顶层装配入口（`src/client/index.ts` 或 `apply.ts`）注入 `ctx.theme` 并透传子域组件，纯样式/布尔开关优先直接消费 `ThemePresenter` 写入的 `data-dsh-*` 属性以降低跨包耦合：

1. **S5 — `ui-theme` 3 个原生内置设置分区 UI 与导航图标**：
   - 在 `packages/client/ui-theme/src/client/` 实现 `AppearanceSettingsSection.tsx`（`order: 1`）、`WorkspaceLayoutSettingsSection.tsx`（`order: 2`）、`MotionRenderSettingsSection.tsx`（`order: 3`）及 `SettingsSections.module.css`（若含 elevated surface 滚动容器则成对重绑 `--dsh-scrollbar-thumb*`），**并同步向 `settings.section.icon` 注册 3 个对应同 `id` 的线性 SVG 图标**（防止左侧导航退化为 4 个重复齿轮）；0 GitHub 图标、0 外部品牌/吉祥物/Anthropic 字体，完整覆盖模块 A–F 控件、5+1 预设色卡预览、自定义 4 色实时 WCAG 对比度提示、全局动效设「减弱」自动置灰停用下方装饰动效并展示友好提示、各分区与全局一键「恢复默认」；
   - 保留「通用」(`general`) 既有 `AppearanceRow` 并与新分区双向同步；同步 8 语种 `ui-theme/src/client/locales.ts`、`ui-theme/locale/*.json`、`packages/extensions/cordis-client-runner/src/client/slot-catalog.ts`、`apply.client.spec.ts`、`settings-chrome.e2e.ts` 与 `apps/web/tests/expected/settings-chrome/dialog{,-en}.expected.md`，并补齐 100% 覆盖率的 `settings-sections.client.spec.tsx`。
2. **S6 — 侧栏与框架视觉精修及模块 B/E 交互落地**：
   - 补齐 `ui-sidebar`、`ui-sidebar-right`、`ui-workspace` 的 `package.json`（`dsh.client.inject` + `devDependencies` 增补 `@deepseek-ai/dsh-client-ui-theme`）及顶层 `src/client/index.ts` 装配透传；
   - `ui-layout/AppFrame`：Web 端缩放 `--dsh-web-zoom` 与侧栏拖拽/浮层协调、顶栏一体色带；
   - `ui-sidebar/SidebarRoot`：宽松/紧凑两档密度、窄轨悬停展开浮层（含防抖清理）、快速搜索入口（标题栏图标/独立搜索行，支持快速过滤会话/工作区/跳转设置分区）；**100% 保持 `SidebarRoot.tsx:300-337` 左上角 24px 图标与“机载Harness办公助手”居中标题、`.topStrip 52px`、`.logoRow 60px` 原样不动**；
   - `ui-sidebar-right/RightbarRoot`：接入右侧会话面板显隐开关；
   - `ui-workspace/rows/{Rows,WorkspaceBrowser}`：接入工作区分组视图开关及进行中会话 3 种 `#0081cc` 动效（标题微光扫光/呼吸圆点/旋转圆环）与左/右位置；同步对应 8 语种字典、`sidebar-snapshot`、左上角品牌保护单测与全量非豁免文件 100% 覆盖率单测。
3. **S7 — 主窗口首页与顶栏输入区交互落地（`ui-conversation`）**：
   - 补齐 `ui-conversation/package.json`（`dsh.client.inject` + `devDependencies`）及 `src/client/apply.ts` 装配透传；
   - `ui-conversation/skeleton/{EmptyHero,HeroShell.module.css,ConversationHeader,InputBar,InputBar.module.css,ContextMeter}`：接入首页经典居中/工作台视图（按活跃/当前工作区/全部筛选）与轻量背景动效、顶栏对话/轨迹标签靠右与指针移出隐藏次要工具栏（维持 `.header min-height: 76px`）、输入框底部 3 档间距、上下文占用圆环/饼图/关闭；同步 8 语种 `ui-conversation/src/client/locales.ts` 并补齐 `skeleton/*.tsx` 100% 覆盖率单测 `main-window-preferences.client.spec.tsx`。
4. **S8 — 对话流、动效微交互、零 Cordis 悬停弹层策略与离线视觉预览页**：
   - 补齐 `ui-chat/package.json`（`dsh.client.inject` + `devDependencies`）及 `src/client/apply.ts` 装配透传；
   - `ui-chat`：`ReasoningRow`（思考过程连续/分步/折叠 + 过程行平铺/单列）、`TurnNavigator`（左上/左中/右中/关闭 4 位置）、`StatsPills`（实时统计栏开关与位置）、`use-scroll-follow.ts`（统一收口平滑滚动跟随开关，保持读者打断检测完好）、`RunningStatus`（等待响应扫光/渐变流动/静态）、流式新文字淡入、`MessageItem`（发送气泡原地生长/上浮/关闭）、输入框平滑打字光标滑动（全部在全局动效「减弱」下自动收敛）；
   - **零 Cordis 悬停弹层策略（R14）**：`packages/client/ui-primitives/src/HoverCard.tsx`（保持 0 Cordis 依赖）新增可选 `hoverScope?: 'account' | 'general'`（默认 `'general'`），触发悬停自动展开前读取 `document.documentElement.dataset.dshHoverPopover`（`'off'` 禁悬停自动展开；`'account'` 仅允许 `hoverScope === 'account'`；`'all'` 或未设置全部允许，向后兼容全部现有测试）；在 `packages/client/ui-settings-account/src/client/AccountMenu.tsx` 为左下角启动器接入轻量账号状态快捷 `<HoverCard hoverScope="account" ...>`（设置弹窗打开时自动禁用防遮挡）；同步 8 语种字典并补齐 `hover-card.client.spec.tsx`、`account-menu.client.spec.tsx`、`chat-motion-preferences.client.spec.tsx`（满足 100% 覆盖率）；
   - 生成单文件离线视觉预览页 `.agent-local/ui-overhaul-preview.html`（不入 git，含主界面与 3 个内置设置分区交互预览）。

### 契约

- 严格遵守 `client bundle purity gate`、`verify-client-domain-graph`、`verify-package-dependencies`、`packages/client/ui-theme/tests/` 全部样式门禁、8 语种零硬编码 i18n、左上角品牌原样不动与全部受改动非豁免文件 100% 逐文件覆盖率要求。

### 数据与迁移

无额外持久化表，全部复用 `client-ui-D2` 的 `ThemeRuntime` 单一真源。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 6 大基础设置如何存储与投影 DOM | A 复用既有 `ui-theme` `ThemeRuntime`（单一配置真源、0 DOM 操作）+ `ui-layout` `ThemePresenter`（独占 `body.style` 投影与过渡冻结）；B 新建平行 `ctx.uiPreferences` 写入 `:root` | A | `design-platform.css` 在 `body` 声明 `--dsw-*`，写 `:root` 会被遮蔽；单一所有者避免并发写回声与 `appliedTokens`/`theme-color` 竞态，且 0 新增插件包 | R11 |
| `BootPage` 如何同时满足 0 `corner-shape` 与全仓 `corner-shape-styles` 门禁 | A 纯内联 `<svg>` 绘制圆形双环进度，`boot-page.module.css` 不写全圆 `border-radius`；B 修改放宽 `corner-shape-styles.client.spec.ts` | A | 同时满足 Win7 Chromium 108 零实验 CSS 属性与不削弱全仓样式门禁，且 SVG 双环航迹视觉精细度更高 | R2、R3 |
| 客户端 UI 精修步骤粒度 | A 拆分为 S5（设置 3 分区 UI）→ S6（侧栏与框架 4 包）→ S7（主窗口 `ui-conversation`）→ S8（对话流、动效与零 Cordis `HoverCard`/`AccountMenu` + 预览页）；B 合并为巨型单步 | A | 按包边界与信息隐藏拆成 4 个单会话步，每步独立过单测/i18n/样式/100% 覆盖率/品牌洁净门禁，风险可控 | R10–R14 |
| 零 Cordis `HoverCard` 如何消费悬停弹层 3 档策略 | A 由 `ThemePresenter` 写入 `document.documentElement.dataset.dshHoverPopover`，`HoverCard` 零依赖读取并配合 `hoverScope?: 'account' \| 'general'`；B 让 `ui-primitives` 依赖 Cordis/`ui-theme` | A | 坚守 `ui-primitives` 零 Cordis 底层原子包红线，同时 100% 支持关闭/仅账号区/全部 3 档并向后兼容全部现有单测 | R14 |
| 长对话加速与平滑滚底如何分工 | A `useRenderAcceleration.ts` 仅负责离屏 `content-visibility: auto` 与 `ResizeObserver` 高度缓存 `rAF` 写入；滚动跟随全归既有 `ScrollFollow`；B 在加速钩子中另写 `scrollTop` 节流 | A | 避免两套滚动控制器破坏 `ScrollFollow` 的用户打断检测与动画状态机 | R12、R14 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| 启动页框架无关挂载与进度驱动 | `BootPage`（`packages/client/web/src/boot-page.ts:18-103`） | 复用 | 原类内就地演进保真契约 |
| 主题配置单一真源与 Host 持久化 | `ThemeRuntime` + `ctx.configForms.get('ui-theme')`（`packages/client/ui-theme/src/client/index.ts:194-397`） | 复用 | 单一真源，跨重启持久、首屏无闪烁 |
| 全局 DOM 主题投影与 `<meta name="theme-color">` | `ThemePresenter`（`packages/client/ui-layout/src/client/theme-presenter.ts:47-109`） | 复用 | 独占 `body.style`，新增色卡/缩放/过渡冻结收口于此 |
| 对话自动滚底与读者打断状态机 | `ScrollFollow`（`packages/client/ui-chat/src/client/chat/use-scroll-follow.ts:21-182`） | 复用 | 统一承接平滑滚动跟随开关 |
| Chromium 108 CSS 回退构建器 | `packages/client/chromium108-css.ts:1-577` | 复用 | 同步更新 `KNOWN_TOKEN_COLORS` 至 `#0081cc` |
| 长对话 `content-visibility` 高度缓存钩子 | 无（搜 `content-visibility` none found） | 新写 | 标准 Web API 原生实现，严禁复制 `dsh-claude-style` `sodium` 源码 |
| 侧栏运行中会话指示器与输入框平滑光标 | 无（搜 `StateDot` 于 `ui-workspace`、`caret` 于 `ui-chat` 均 none found） | 新写 | 在真所有者包 `ui-workspace` 与 `ui-conversation`/`ui-chat` 原生实现 |

## 可观测性

1. 启动失败或 Host 配置含损坏旧字段/写入失败时，能否在界面和控制台即时定位？
2. 品牌洁净回归（旧色值/外部品牌文案或图标渗入）能否在每步完成后被自动化门禁拦截？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `boot.ts` 既有 `console.error` + 无框架中文失败报告（`工作台组件加载异常`） | 日志 | 问题 1 | `packages/client/web/src/boot-page.ts` | R1、R3 |
| `ThemeRuntime` 偏好校验回退告警 `console.warn('ui-theme: invalid preference value ignored', ...)` | 日志 | 问题 1 | `packages/client/ui-theme/src/client/index.ts` | R11 |
| `scripts/client-brand-hygiene.client.spec.ts` 4 层静态扫描门禁（失败输出精确 `path:line`） | 日志 | 问题 2 | `scripts/client-brand-hygiene.client.spec.ts` | R15 |

## 没定、但不改结构的点

- 启动动画与新界面微动效的精细缓动曲线、光晕透明度、设置分区卡片排版间距，由 Claude Code Worker 在不突破本方案 `#0081cc` 主色、DOM 契约、Chromium 108 兼容、8 语种零硬编码与 `packages/client/ui-theme/tests/` 全部样式门禁的前提下做高水准审美精修，并通过离线预览页供 owner 直观检验。
