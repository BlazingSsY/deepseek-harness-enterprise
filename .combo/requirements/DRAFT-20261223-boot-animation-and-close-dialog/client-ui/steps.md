# 实施步骤 —— client-ui（DRAFT-20261223 全6端启动动画、关窗弹窗、界面风格重塑与去品牌统一改造）

## S1 前端启动加载页：机载蓝 `#0081cc` 纯 SVG 主题动画重设计、6 处耦合测试同步与离线预览页（Claude Code）

- 状态：没开始
- 类型：入口
- 依赖：无
- 预计会改的文件：
  - `packages/client/web/src/boot-page.ts`
  - `packages/client/web/src/boot-page.module.css`
  - `packages/client/web/tests/boot-page.client.spec.ts`
  - `packages/client/web/tests/boot.client.spec.ts`
  - `packages/client/ui-renderer/tests/ui-renderer.client.spec.tsx`
  - `apps/web/tests/preview-boot.e2e.ts`
  - `apps/web/tests/settings-chrome.e2e.ts`
  - `apps/web/tests/smoke-real.e2e.ts`
- 需求：R1、R2、R3、R4
- 用例：client-ui-T1、client-ui-T2、client-ui-T3、client-ui-T4、client-ui-T5
- 方案：client-ui-D1
- 子步骤：
  1. 派发 Claude Code Worker（`claude-opus-5-6[1m]`，`--effort high`，纯英文 brief）重构 `packages/client/web/src/boot-page.ts` 与 `boot-page.module.css`：采用统一机载蓝 `#0081cc`（浅底 `#f9fbfd` / 深底 `#13171e`）、纯内联 `<svg>` 机载徽标与圆形双环/航迹脉冲动效（CSS 中不使用 `border-radius: 50%/100%/>=99px`、不使用 `corner-shape`、不使用中性 `--dsw-alias-border-*` 宽边框，以同时满足 0 `corner-shape` 与 `corner-shape-styles`/`elevation-styles` 门禁）、主标题 `机载Harness办公助手`、中文加载文案 `正在加载智能工作台组件…` 与失败态 `工作台组件加载异常`，严格保真 `data-dsh-boot`、`data-dsh-boot-spinner`、`--dsh-boot-arc`、`.boot > .card > .hint`、`.boot` 背景色契约与 `prefers-reduced-motion`；由 client-ui-T1、client-ui-T2、client-ui-T3、client-ui-T4 证明
  2. 同步更新全仓 6 处耦合旧英文启动文案的单测与 E2E，并生成单文件离线预览页 `.agent-local/boot-animation-preview.html`（不入 git）；由 client-ui-T1、client-ui-T3、client-ui-T5 证明
- 做完的标准：`boot-page.client.spec.ts`、`boot.client.spec.ts`、`ui-renderer.client.spec.tsx`、`corner-shape-styles.client.spec.ts`、`elevation-styles.client.spec.ts`、`preload-window-controls.client.spec.ts` 全绿，离线预览页零外链且未入 git，变更文件 0 CRLF

## S3 单一真源主题与基础设置底座、机载蓝 `#0081cc` Token 升级与原生离屏高度缓存钩子

- 状态：没开始
- 类型：公共
- 依赖：S1、S2
- 预计会改的文件：
  - `packages/client/ui-theme/src/ui-preferences.ts`
  - `packages/client/ui-theme/src/theme-settings.ts`
  - `packages/client/ui-theme/src/index.ts`
  - `packages/client/ui-theme/src/boot-theme.ts`
  - `packages/client/ui-theme/src/client/index.ts`
  - `packages/client/ui-theme/src/styles/design-platform.css`
  - `packages/client/ui-layout/src/client/theme-presenter.ts`
  - `packages/client/chromium108-css.ts`
  - `packages/client/ui-attachment/src/FileCard.module.css`
  - `packages/client/ui-attachment/src/client/ComposerAttachments.module.css`
  - `packages/client/ui-chat/src/client/chat/useRenderAcceleration.ts`
  - `packages/client/ui-chat/src/client/chat/ChatView.tsx`
  - `packages/client/ui-chat/src/client/chat/ChatView.module.css`
  - `docs/config-catalog.md`
  - `docs/config-catalog.zh.md`
  - `docs/config-catalog.i18n.yaml`
  - `packages/client/ui-theme/tests/config.host.spec.ts`
  - `packages/client/ui-theme/tests/ui-preferences.client.spec.ts`
  - `packages/client/ui-theme/tests/boot-theme.client.spec.ts`
  - `packages/client/ui-theme/tests/theme.client.spec.ts`
  - `packages/client/ui-theme/tests/apply.client.spec.ts`
  - `packages/client/ui-layout/tests/theme-presenter.client.spec.ts`
  - `packages/client/ui-chat/tests/render-engine.client.spec.tsx`
  - `apps/web/tests/settings-chrome.e2e.ts`
- 需求：R10、R11、R12
- 用例：client-ui-T6、client-ui-T7、client-ui-T8、client-ui-T9、client-ui-T10、client-ui-T15
- 方案：client-ui-D2
- 子步骤：
  1. 派发 `bot:combo编码执行` 在 `packages/client/ui-theme` 建立纯数据/校验模块 `ui-preferences.ts`（0 硬编码产品文案，5+1 去品牌化确定性色卡、WCAG 对比度计算与安全夹逼），以静态可遍历 `z.object(...)` + 逐字段非空 JSDoc 扩展 `theme-settings.ts` 与 `src/index.ts` `Config`，扩展 `boot-theme.ts` 注入持久化色卡底色，并在既有 `ThemeRuntime` 单写队列中承载偏好读写与 `active.tokens` 合成（保持 0 DOM 操作）；同步更新 `docs/config-catalog.md`、`docs/config-catalog.zh.md`、`docs/config-catalog.i18n.yaml`（执行 `verify-config-catalog` + `verify-translation-pairing`）与 `config.host.spec.ts`；由 client-ui-T6、client-ui-T8、client-ui-T15 证明
  2. 在 `packages/client/ui-layout/src/client/theme-presenter.ts` 统一收口全部 DOM 投影（`body.style` 写入色卡 token/不透明度/字号/缩放变量、语义 `data-dsh-*` 属性含 `data-dsh-hover-popover="off|account|all"`、`window.dshDesktopZoom` 联动、`<meta name="theme-color">` 更新、先冻结再写入并双 `rAF` 清理的 `[data-dsh-theme-freeze]` 过渡冻结），补齐满足 100% 覆盖率的 `theme-presenter.client.spec.ts`；由 client-ui-T6、client-ui-T7、client-ui-T9 证明
  3. 更新 `design-platform.css`（保持 `--dsw-static-neutral-bluish-*`、`--dsw-alias-illustration-*` 与 `--dsw-menu-surface-fill` 硬断言不变；严守 `scrollbar-styles` 深色阶梯契约使深色 `bg-base` `#13171e`/`bg-layer-1` `#1c212b` 区别于 `bg-layer-2`/`bg-layer-3` 且 `specific-input-major`/`specific-tip` 对齐 `bg-layer-2`/`bg-layer-3`；替换 `design-platform.css:202` 硬编码 `rgb(65, 118, 230)` 与 `--dsw-static-deepseek-450/500` 为机载蓝 `#0081cc` 色阶；将涉及强调色/文本渐变的 `color-mix()` 替换为浅深色各自确定性 Hex/`rgba()`），同步更新 `chromium108-css.ts:44-46,65-66,72` 全部 5 处旧蓝条目及 `ui-attachment` 两处 `#4d6bfe` fallback，并同步 `boot-theme.client.spec.ts`、`settings-chrome.e2e.ts`；由 client-ui-T6、client-ui-T7 证明
  4. 在 `packages/client/ui-chat/src/client/chat/useRenderAcceleration.ts` 实现原生离屏 `content-visibility: auto` + 共享 `ResizeObserver` `contain-intrinsic-size` 高度缓存（仅 `rAF` 合并高度变量写入，严禁读写 `scrollTop` 或干预 `ScrollFollow`），并补齐 `render-engine.client.spec.tsx`；由 client-ui-T10 证明
- 做完的标准：`packages/client/ui-theme/tests/` 全量样式与单元门禁（含 `ui-theme/src/**` 与 `ui-layout/src/client/theme-presenter.ts` 100% 覆盖率）、`render-engine.client.spec.tsx`、`verify-config-catalog` 与 `verify-translation-pairing` 全绿，无新增插件包，0 CRLF

## S4 全量清除第三方品牌、吉祥物、GitHub 痕迹与分层自动化品牌洁净门禁

- 状态：没开始
- 类型：入口
- 依赖：S3
- 预计会改的文件：
  - `packages/client/ui-chat/src/client/assets/running-whale@2x.png`
  - `packages/client/ui-chat/src/client/chat/RunningWhaleTail.tsx`
  - `packages/client/ui-chat/src/client/chat/RunningStatus.tsx`
  - `packages/client/ui-chat/src/client/chat/ChatView.module.css`
  - `packages/client/ui-chat/src/client/chat/TurnTriggerNodeView.tsx`
  - `packages/client/ui-chat/src/client/chat/turn-trigger.ts`
  - `packages/client/ui-chat/src/client/locale.ts`
  - `packages/client/ui-chat/README.md`
  - `packages/client/ui-chat/README.zh.md`
  - `packages/client/ui-chat/README.i18n.yaml`
  - `packages/client/ui-primitives/src/FishLogo.tsx`
  - `packages/client/ui-primitives/src/BrandWordmark.tsx`
  - `packages/client/ui-primitives/src/SiteGlyph.tsx`
  - `packages/client/ui-primitives/src/code-file-icon-artwork.manifest.json`
  - `packages/client/ui-primitives/package.json`
  - `packages/client/ui-primitives/README.md`
  - `packages/client/ui-primitives/README.zh.md`
  - `packages/client/ui-primitives/README.i18n.yaml`
  - `THIRD_PARTY_NOTICES.md`
  - `packages/client/ui-plugin-manager/src/client/PluginManagerPage.tsx`
  - `packages/client/ui-plugin-manager/src/client/manager-store.ts`
  - `packages/client/ui-plugin-manager/src/client/locales.ts`
  - `packages/client/ui-plugin-manager/README.md`
  - `packages/client/ui-plugin-manager/README.zh.md`
  - `packages/client/ui-plugin-manager/README.i18n.yaml`
  - `packages/client/ui-open-in-app/src/client/applications.ts`
  - `packages/client/ui-open-in-app/src/client/locales.ts`
  - `packages/client/ui-model-selection/src/client/locales.ts`
  - `packages/client/ui-settings-account/src/client/locales.ts`
  - `packages/client/ui-settings-models/src/client/locales.ts`
  - `packages/client/ui-settings-web-search/src/client/locales.ts`
  - `packages/client/ui-settings-session-log/src/client/locales.ts`
  - `packages/client/ui-brand-official/locale/zh.json`
  - `packages/client/ui-brand-official/locale/en.json`
  - `packages/client/ui-brand-official/locale/ja.json`
  - `packages/client/ui-brand-official/locale/es.json`
  - `packages/client/ui-brand-official/locale/fr.json`
  - `packages/client/ui-brand-official/locale/de.json`
  - `packages/client/ui-brand-official/locale/ru.json`
  - `packages/client/ui-brand-official/locale/pt.json`
  - `packages/client/ui-settings-session-log/locale/zh.json`
  - `packages/client/ui-settings-session-log/locale/en.json`
  - `packages/client/ui-settings-session-log/locale/ja.json`
  - `packages/client/ui-settings-session-log/locale/es.json`
  - `packages/client/ui-settings-session-log/locale/fr.json`
  - `packages/client/ui-settings-session-log/locale/de.json`
  - `packages/client/ui-settings-session-log/locale/ru.json`
  - `packages/client/ui-settings-session-log/locale/pt.json`
  - `packages/client/ui-settings-web-search/locale/zh.json`
  - `packages/client/ui-settings-web-search/locale/en.json`
  - `packages/client/ui-settings-web-search/locale/ja.json`
  - `packages/client/ui-settings-web-search/locale/es.json`
  - `packages/client/ui-settings-web-search/locale/fr.json`
  - `packages/client/ui-settings-web-search/locale/de.json`
  - `packages/client/ui-settings-web-search/locale/ru.json`
  - `packages/client/ui-settings-web-search/locale/pt.json`
  - `apps/desktop/renderer/assets/welcome-brand.svg`
  - `apps/desktop/src/locale.ts`
  - `apps/desktop/installer/locales/zh_CN.json`
  - `apps/desktop/installer/locales/en_US.json`
  - `apps/desktop/installer/locales/ja_JP.json`
  - `apps/desktop/installer/locales/es_ES.json`
  - `apps/desktop/installer/locales/fr_FR.json`
  - `apps/desktop/installer/locales/de_DE.json`
  - `apps/desktop/installer/locales/ru_RU.json`
  - `apps/desktop/installer/locales/pt_BR.json`
  - `apps/web/index.html`
  - `apps/web/tests/expected/settings-chrome/dialog.expected.md`
  - `apps/web/tests/expected/settings-chrome/dialog-en.expected.md`
  - `packages/client/ui-chat/tests/running-whale-tail.client.spec.tsx`
  - `packages/client/ui-chat/tests/running-status.client.spec.tsx`
  - `packages/client/ui-chat/tests/turn-trigger.client.spec.tsx`
  - `packages/client/ui-primitives/tests/icons.client.spec.tsx`
  - `packages/client/ui-primitives/tests/link-icon.client.spec.tsx`
  - `packages/client/ui-plugin-manager/tests/components.client.spec.tsx`
  - `packages/client/ui-plugin-manager/tests/manager-store.client.spec.ts`
  - `packages/client/ui-model-selection/tests/browser-plugin.client.spec.tsx`
  - `packages/client/ui-open-in-app/tests/open-in-app.client.spec.ts`
  - `packages/client/ui-settings-account/tests/expected/account-en.txt`
  - `packages/client/ui-settings-account/tests/expected/account-zh.txt`
  - `packages/client/ui-settings-account/tests/expected/bonus-en.txt`
  - `packages/client/ui-settings-account/tests/expected/bonus-zh.txt`
  - `packages/client/ui-settings-account/tests/expected/login-en.txt`
  - `packages/client/ui-settings-account/tests/expected/login-zh.txt`
  - `packages/client/ui-settings-session-log/tests/expected/upload-row.zh.txt`
  - `packages/client/ui-settings-web-search/tests/card.client.spec.tsx`
  - `packages/client/ui-settings-models/tests/components.client.spec.tsx`
  - `packages/client/ui-settings-models/tests/provider-form.client.spec.tsx`
  - `packages/client/ui-settings-models/tests/store.client.spec.ts`
  - `apps/desktop/tests/expected/welcome/zh-CN-api-key.expected.txt`
  - `apps/desktop/tests/expected/welcome/en-api-key.expected.txt`
  - `apps/web/tests/reasoning-preview.e2e.ts`
  - `scripts/client-brand-hygiene.client.spec.ts`
- 需求：R15
- 用例：client-ui-T16、client-ui-T17、client-ui-T18、client-ui-T19、client-ui-T20
- 方案：client-ui-D3
- 子步骤：
  1. 派发 `bot:combo编码执行` 删除 `running-whale@2x.png`，将 `RunningWhaleTail` 替换为 `#0081cc` 科技几何加载图标，替换 `FishLogo`/`BrandWordmark`、改造 `SiteGlyph` 统一返回 `undefined` 并从 `ui-primitives/package.json` 与 `THIRD_PARTY_NOTICES.md` 清除 `simple-icons`，清理 `code-file-icon-artwork.manifest.json` 与 `welcome-brand.svg`，同步 `ui-chat`/`ui-primitives`/`ui-plugin-manager` 的中英 README 与 `README.i18n.yaml`（执行 `verify-translation-pairing` 与 `verify-third-party-notices`）；由 client-ui-T16、client-ui-T19、client-ui-T20 证明
  2. 完成 `ui-plugin-manager`（含 `manager-store.ts`）、`ui-open-in-app`、`ui-chat`、`ui-model-selection`、`ui-settings-account`、`ui-settings-models`（含 8 语种 `Anthropic` 中性化）、`ui-settings-web-search`（含 `anthropic` 示例 URL 中性化）、`ui-settings-session-log/src/client/locales.ts`（及 `tests/expected/upload-row.zh.txt`）、各 8 语种 `locale/*.json`、`apps/desktop/src/locale.ts`、`apps/desktop/installer/locales/*.json`、`apps/web/index.html`、`apps/web/tests/expected/settings-chrome/dialog{,-en}.expected.md` 及全部受影响 golden/单测同步；由 client-ui-T16、client-ui-T18 证明
  3. 提前落盘 4 层跨包自动化品牌洁净门禁 `scripts/client-brand-hygiene.client.spec.ts` 并验证 0 违规通过，供后续 S5–S8 每步防回归；由 client-ui-T17 证明
- 做完的标准：全部受影响包单测（含受改动非豁免文件 100% 覆盖率）、`locale-dictionary-parity.spec.ts`、`verify-package-dependencies`、`verify-third-party-notices`、`verify-translation-pairing` 与 `scripts/client-brand-hygiene.client.spec.ts` 100% 通过

## S5 6 大基础设置原生 UI 分区实现（`ui-theme` 3 个内置设置分区 + 导航图标 + 8 语种 + `slot-catalog` 同步，Claude Code）

- 状态：没开始
- 类型：入口
- 依赖：S4
- 预计会改的文件：
  - `packages/client/ui-theme/src/client/index.ts`
  - `packages/client/ui-theme/src/client/locales.ts`
  - `packages/client/ui-theme/src/client/AppearanceSettingsSection.tsx`
  - `packages/client/ui-theme/src/client/WorkspaceLayoutSettingsSection.tsx`
  - `packages/client/ui-theme/src/client/MotionRenderSettingsSection.tsx`
  - `packages/client/ui-theme/src/client/SettingsSections.module.css`
  - `packages/client/ui-theme/locale/zh.json`
  - `packages/client/ui-theme/locale/en.json`
  - `packages/client/ui-theme/locale/ja.json`
  - `packages/client/ui-theme/locale/es.json`
  - `packages/client/ui-theme/locale/fr.json`
  - `packages/client/ui-theme/locale/de.json`
  - `packages/client/ui-theme/locale/ru.json`
  - `packages/client/ui-theme/locale/pt.json`
  - `packages/extensions/cordis-client-runner/src/client/slot-catalog.ts`
  - `apps/web/tests/expected/settings-chrome/dialog.expected.md`
  - `apps/web/tests/expected/settings-chrome/dialog-en.expected.md`
  - `packages/client/ui-theme/tests/settings-sections.client.spec.tsx`
  - `packages/client/ui-theme/tests/apply.client.spec.ts`
  - `apps/web/tests/settings-chrome.e2e.ts`
- 需求：R10、R11、R12、R13、R14
- 用例：client-ui-T11、client-ui-T13、client-ui-T15
- 方案：client-ui-D4
- 子步骤：
  1. 派发 Claude Code Worker（`claude-opus-5-6[1m]`，`--effort high`，纯英文 brief）在 `packages/client/ui-theme/src/client/` 实现并注册 3 个原生内置设置分区（「外观与色调」`order:1`、「主窗口与侧栏」`order:2`、「动效与渲染」`order:3`）及同 `id` 的 3 个 `settings.section.icon` 线性 SVG 图标（折入 R2-F6），完整承载模块 A–F 控件、5+1 色卡预览、自定义 4 色 WCAG 对比度提示、全局动效设「减弱」自动收敛与提示、一键恢复默认，严守 8 语种 0 硬编码 i18n、`packages/client/ui-theme/tests/` 全部样式门禁（含 elevated surface 滚动条成对重绑 `--dsh-scrollbar-thumb*`）、0 GitHub 图标与 0 第三方品牌/吉祥物/Anthropic 字体；由 client-ui-T11、client-ui-T13、client-ui-T15 证明
  2. 同步刷新 `packages/extensions/cordis-client-runner/src/client/slot-catalog.ts`、`apply.client.spec.ts`、`settings-chrome.e2e.ts` 与 `apps/web/tests/expected/settings-chrome/dialog{,-en}.expected.md`，并补齐满足 100% 逐文件覆盖率的 `settings-sections.client.spec.tsx`；由 client-ui-T11、client-ui-T13 证明
- 做完的标准：`packages/client/ui-theme/tests/` 全量单测（含 `ui-theme/src/**` 100% 覆盖率与全部样式门禁）、`check:i18n`、`verify-client-catalog` 与 `scripts/client-brand-hygiene.client.spec.ts` 全绿

## S6 侧栏与框架视觉精修及模块 B/E 交互落地（`ui-layout`/`ui-sidebar`/`ui-sidebar-right`/`ui-workspace`，Claude Code）

- 状态：没开始
- 类型：入口
- 依赖：S5
- 预计会改的文件：
  - `packages/client/ui-layout/src/client/AppFrame.tsx`
  - `packages/client/ui-layout/src/client/AppFrame.module.css`
  - `packages/client/ui-sidebar/package.json`
  - `packages/client/ui-sidebar/src/client/index.ts`
  - `packages/client/ui-sidebar/src/client/SidebarRoot.tsx`
  - `packages/client/ui-sidebar/src/client/SidebarRoot.module.css`
  - `packages/client/ui-sidebar/src/client/locales.ts`
  - `packages/client/ui-sidebar-right/package.json`
  - `packages/client/ui-sidebar-right/src/client/index.ts`
  - `packages/client/ui-sidebar-right/src/client/shell/RightbarRoot.tsx`
  - `packages/client/ui-sidebar-right/src/client/stores.ts`
  - `packages/client/ui-workspace/package.json`
  - `packages/client/ui-workspace/src/client/index.ts`
  - `packages/client/ui-workspace/src/client/rows/Rows.tsx`
  - `packages/client/ui-workspace/src/client/rows/Rows.module.css`
  - `packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx`
  - `packages/client/ui-workspace/src/client/locales.ts`
  - `packages/client/ui-sidebar/tests/__snapshots__/sidebar-snapshot.client.spec.tsx.snap`
  - `packages/client/ui-sidebar/tests/sidebar-brand-guard.client.spec.tsx`
  - `packages/client/ui-sidebar/tests/sidebar-preferences.client.spec.tsx`
- 需求：R10、R12、R13、R14
- 用例：client-ui-T11、client-ui-T12、client-ui-T14
- 方案：client-ui-D4
- 子步骤：
  1. 派发 Claude Code Worker（`claude-opus-5-6[1m]`，`--effort high`，纯英文 brief）补齐 `ui-sidebar`/`ui-sidebar-right`/`ui-workspace` 的 `package.json`（`dsh.client.inject` + `devDependencies` 增补 `@deepseek-ai/dsh-client-ui-theme`）与顶层 `src/client/index.ts` 装配透传，接入 `AppFrame` Web 缩放拖拽协调与顶栏一体色带、侧栏宽松/紧凑密度、窄轨悬停展开浮层、快速搜索（标题栏图标/独立搜索行）、工作区分组视图、右侧面板显隐开关及 `rows` 进行中会话 3 种 `#0081cc` 动效与左右位置；严守 `SidebarRoot.tsx:300-337` 左上角品牌、`app-region-styles` 高度锁、8 语种 0 硬编码 i18n 与 `ui-theme/tests/` 全部样式门禁；由 client-ui-T11、client-ui-T12、client-ui-T14 证明
  2. 同步更新 `sidebar-snapshot` 并补齐 `sidebar-brand-guard.client.spec.tsx`、`sidebar-preferences.client.spec.tsx`（满足 `AppFrame.tsx`、`SidebarRoot.tsx`、`RightbarRoot.tsx`、`stores.ts`、`Rows.tsx`、`locales.ts` 100% 逐文件覆盖率）；由 client-ui-T11、client-ui-T12、client-ui-T14 证明
- 做完的标准：上述 4 包全量单测与受改动非豁免文件 100% 覆盖率、`verify-package-dependencies`、`verify-client-domain-graph`、`ui-theme/tests/` 全部样式门禁、`check:i18n` 与 `scripts/client-brand-hygiene.client.spec.ts` 全绿

## S7 主窗口首页与顶栏输入区交互落地（`ui-conversation`，Claude Code）

- 状态：没开始
- 类型：入口
- 依赖：S6
- 预计会改的文件：
  - `packages/client/ui-conversation/package.json`
  - `packages/client/ui-conversation/src/client/apply.ts`
  - `packages/client/ui-conversation/src/client/skeleton/EmptyHero.tsx`
  - `packages/client/ui-conversation/src/client/skeleton/HeroShell.module.css`
  - `packages/client/ui-conversation/src/client/skeleton/ConversationHeader.tsx`
  - `packages/client/ui-conversation/src/client/skeleton/InputBar.tsx`
  - `packages/client/ui-conversation/src/client/skeleton/InputBar.module.css`
  - `packages/client/ui-conversation/src/client/skeleton/ContextMeter.tsx`
  - `packages/client/ui-conversation/src/client/locales.ts`
  - `packages/client/ui-conversation/tests/main-window-preferences.client.spec.tsx`
- 需求：R10、R13
- 用例：client-ui-T11、client-ui-T12
- 方案：client-ui-D4
- 子步骤：
  1. 派发 Claude Code Worker（`claude-opus-5-6[1m]`，`--effort high`，纯英文 brief）补齐 `ui-conversation/package.json`（`dsh.client.inject` + `devDependencies` 增补 `@deepseek-ai/dsh-client-ui-theme`）与顶层 `src/client/apply.ts` 装配透传，在 `skeleton/{EmptyHero,HeroShell.module.css,ConversationHeader,InputBar,InputBar.module.css,ContextMeter}` 落地首页经典居中/工作台视图（按活跃/当前工作区/全部筛选）与轻量背景动效、顶栏对话/轨迹标签靠右与指针移出隐藏次要工具栏（维持 `.header min-height: 76px`）、输入框底部 3 档间距、上下文占用圆环/饼图/关闭；同步 8 语种 `locales.ts` 并补齐覆盖 `skeleton/*.tsx` 100% 逐文件覆盖率的 `main-window-preferences.client.spec.tsx`；由 client-ui-T11、client-ui-T12 证明
- 做完的标准：`ui-conversation` 全量单测与 `skeleton/*.tsx` 100% 覆盖率、`verify-package-dependencies`、`verify-client-domain-graph`、`ui-theme/tests/` 全部样式门禁、`check:i18n` 与 `scripts/client-brand-hygiene.client.spec.ts` 全绿

## S8 对话流、动效微交互、零 Cordis 悬停弹层策略与离线视觉预览页（Claude Code）

- 状态：没开始
- 类型：入口
- 依赖：S7
- 预计会改的文件：
  - `packages/client/ui-chat/package.json`
  - `packages/client/ui-chat/src/client/apply.ts`
  - `packages/client/ui-chat/src/client/chat/ChatView.tsx`
  - `packages/client/ui-chat/src/client/chat/ChatView.module.css`
  - `packages/client/ui-chat/src/client/chat/use-scroll-follow.ts`
  - `packages/client/ui-chat/src/client/chat/ReasoningRow.tsx`
  - `packages/client/ui-chat/src/client/chat/TurnNavigator.tsx`
  - `packages/client/ui-chat/src/client/chat/StatsPills.tsx`
  - `packages/client/ui-chat/src/client/chat/MessageItem.tsx`
  - `packages/client/ui-chat/src/client/chat/RunningStatus.tsx`
  - `packages/client/ui-chat/src/client/locale.ts`
  - `packages/client/ui-primitives/src/HoverCard.tsx`
  - `packages/client/ui-primitives/tests/hover-card.client.spec.tsx`
  - `packages/client/ui-settings-account/src/client/AccountMenu.tsx`
  - `packages/client/ui-settings-account/src/client/locales.ts`
  - `packages/client/ui-settings-account/tests/account-menu.client.spec.tsx`
  - `packages/client/ui-chat/tests/chat-motion-preferences.client.spec.tsx`
- 需求：R10、R13、R14
- 用例：client-ui-T12
- 方案：client-ui-D4
- 子步骤：
  1. 派发 Claude Code Worker（`claude-opus-5-6[1m]`，`--effort high`，纯英文 brief）补齐 `ui-chat/package.json`（`dsh.client.inject` + `devDependencies`）与 `src/client/apply.ts` 装配透传，接入思考过程 3 模式与过程行 2 布局、回合导航 4 位置、实时统计栏开关与位置、统一收口至 `use-scroll-follow.ts`（`ScrollFollow`）的平滑滚动跟随开关、等待响应 3 动画、流式新文字淡入、发送气泡入场与输入框平滑打字光标滑动（全部受全局动效「减弱」自动收敛）；由 client-ui-T12 证明
  2. 在零 Cordis 原子包 `packages/client/ui-primitives/src/HoverCard.tsx` 实现 `hoverScope?: 'account' | 'general'` 读取 `document.documentElement.dataset.dshHoverPopover`（`off`/`account`/`all`），并在 `packages/client/ui-settings-account/src/client/AccountMenu.tsx` 接入轻量账号快捷 `<HoverCard hoverScope="account" ...>`，同步 8 语种字典并补齐满足 100% 覆盖率的 `hover-card.client.spec.tsx`、`account-menu.client.spec.tsx`、`chat-motion-preferences.client.spec.tsx`，同时生成单文件离线视觉预览页 `.agent-local/ui-overhaul-preview.html`（不入 git）；由 client-ui-T12 证明
- 做完的标准：`ui-chat`、`ui-primitives`、`ui-settings-account` 全量单测（含受改动非豁免文件 100% 覆盖率）、`verify-package-dependencies`、`verify-client-domain-graph`、`ui-theme/tests/` 全部样式门禁、`check:i18n` 与 `scripts/client-brand-hygiene.client.spec.ts` 全绿，离线预览页可双击打开验收
