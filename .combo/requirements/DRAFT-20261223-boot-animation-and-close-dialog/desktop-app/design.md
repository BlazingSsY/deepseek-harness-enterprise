# 技术方案 —— desktop-app（DRAFT-20261223 全6端启动动画、关窗弹窗、界面风格重塑与去品牌统一改造）

## 不变约束

1. R1：启动加载页零框架独立运行、零外部网络/字体请求，主色统一为机载蓝 `#0081cc`，彻底移除 `HARNESS`、`Loading plugins…`、`Failed to load plugins`。（由 `client-ui` 落实与验证）
2. R3：启动加载页必须保留容器直接子元素 `data-dsh-boot=""`、进度元素 `data-dsh-boot-spinner=""`、`--dsh-boot-arc` 进度契约与 `.boot > .card > .hint` DOM 层级；使用纯内联 `<svg>` 绘制圆形/双环进度动效从而在 `boot-page.module.css` 中 0 处 `corner-shape` 且同时通过 `corner-shape-styles` 与 `elevation-styles` 门禁。（由 `client-ui` 落实与验证）
3. R5：银河麒麟 4 端仅在 `process.platform === 'linux'` 启用关窗选择弹窗，`quitting || shellInstallerOwnsQuit || sessionEnding` 直通放行，`quitConfirmation.isPending` 或 `updateDialog.isOpen` 时不叠弹。（落实：`desktop-app-D1`；验证：`desktop-app-T1`、`desktop-app-T2`、`desktop-app-T4`、`desktop-app-T5`）
4. R7：Windows 7 双端在 `isQuitting`、`session-end` 或 `updaterManager` 已启动安装器（`installerLaunched`）时直接放行；选择最小化到托盘保持会话 Cookie 与本地反向 WebSocket 隧道不断连；选择退出复用 3 秒有界登出与 Cookie 清理；每窗口独立控制器实例且已销毁放行；严守 Node 16 / Electron 22 语法与 0 CRLF。（落实：`desktop-app-D2`；验证：`desktop-app-T6`、`desktop-app-T7`、`desktop-app-T8`、`desktop-app-T9`、`desktop-app-T10`）
5. R10：默认主按钮与主强调色全面统一为机载官方 Logo 蓝 `#0081cc`，全量新增/修改 CSS 必须提供确定性 Hex/`rgb()`/`rgba()` 兼容 Chromium 108 与 Chrome 92，通过 `packages/client/ui-theme/tests/` 全部样式门禁单测，且 100% 保持左上角“机载Harness办公助手”原样不动。（由 `client-ui` 落实，在 `desktop-app-D3` 门禁验证）
6. R11：6 大基础设置通过扩展既有 `ui-theme` `ThemeRuntime` 与 `ui-layout` `ThemePresenter` 挂载到左下角「设置」弹窗并跨重启持久化，绝对不出现在插件列表；8 语种零硬编码；严禁复制 `dsh-claude-style` 受限源码、Anthropic 字体或吉祥物素材。（由 `client-ui` 落实，在 `desktop-app-D3` 协同缩放桥与门禁验证）
7. R15：客户端用户可见 UI 实现 0 处 `Claude`/`Anthropic`/`DeepSeek`/`Sodium`/`GitHub` 残留与 0 处 `#d97757`/`#4d6bfe`。（由 `client-ui` 落实，在 `desktop-app-D3` 门禁终验）
8. R9：严禁触碰 `D:\Git Project\Deepseek Harness Kylin*` 原主目录与桌面 `C:\Users\SunYU\Desktop\Application\`，暂不推送远端、暂不打安装包。（落实：`desktop-app-D3`；验证：`desktop-app-T11`–`desktop-app-T15`）

## 边界

- 这个模块管：银河麒麟 `apps/desktop/src/main.ts` 恢复 `DesktopLinuxCloseChoice` 接线及主进程回归测试；Windows 7 `apps/desktop-win7/src/close-choice.js` 抽离、`src/main.js` 每窗口独立控制器接线（含 `session-end` 与 `createTray()` 异常降级）及 `node --test` 单测；双端严格主帧+同源限定的无特权 `dshDesktopZoom` 桥接与独立单测；全仓工程/i18n/CSS/覆盖率/依赖/品牌洁净门禁终验。
- 这个模块不管：`apps/desktop/src/linux-close-choice.ts` 与 `locale.ts` 既有 `linuxClose*` 实现与文案（直接复用）；`apps/desktop-win7/src/update-manager.js` 更新状态机；`apps/desktop` 安装包构建与 CI workflow。
- 允许依赖：`apps/desktop` 仅使用 Electron 主进程/preload 既有模块；`apps/desktop-win7` 仅使用 Electron 22 / Node 16 CommonJS 语法，零新增第三方依赖。
- 这些改动要触发下游复查：`apps/desktop/tests/main-startup.spec.ts` 中 Linux 平台关窗行为预期；`apps/desktop-win7/tests/window-lifecycle.test.js:14-16` 的源码断言与 0-CR 清单（纳入 `src/preload.js` 与 `src/close-choice.js`）。

## desktop-app-D1 `apps/desktop`：银河麒麟 4 端恢复 `DesktopLinuxCloseChoice` 主进程接线

- 需求：R5、R6

### 调用链

```
Linux 无边框关闭键 IPC (DESKTOP_IPC.windowClose)  apps/desktop/src/main.ts:1349
  -> BrowserWindow#close() -> window.on('close')  apps/desktop/src/main.ts:1369   <- 这里改
    -> DesktopLinuxCloseChoice#close  apps/desktop/src/linux-close-choice.ts:31 (复用)
      -> 选 0: mayAct() ? window.minimize() : noop
      -> 选 1: mayAct() ? app.quit() : noop
        -> app.on('before-quit')  apps/desktop/src/main.ts:1484   <- 不可逆退出点 dispose
          -> DesktopQuitConfirmation#confirm  apps/desktop/src/quit-confirmation.ts:53 (复用)
          -> finishQuit()  apps/desktop/src/main.ts:1464   <- 不可逆退出点 dispose
```

### 改什么

1. 在 `apps/desktop/src/main.ts` 导入 `DesktopLinuxCloseChoice`（`./linux-close-choice.ts`），在 `quitConfirmation` 之后仅 `process.platform === 'linux'` 时实例化 `linuxCloseChoice`（伴随布尔标记 `linuxCloseChoiceDisposed = false`）：
   - `locale: () => locale`；
   - `show: options => mainWindow !== undefined && !mainWindow.isDestroyed() ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options)`；
   - `focus: () => { focusPrimaryWindow() }`；
   - `reportError: (error) => { console.error('desktop linux close choice: failed', error); dialog.showErrorBox(locale.messages.aboutProduct, locale.messages.linuxCloseFailed) }`。
2. 在 `createMainWindow()` 的 `window.on('close', (event) => { ... })`（`apps/desktop/src/main.ts:1369-1374`）：
   - `quitting || shellInstallerOwnsQuit || sessionEnding || window.isDestroyed()` 直接 `return` 放行；
   - 若 `linuxCloseChoice !== undefined && linuxCloseChoiceDisposed` 则不吞掉关闭事件，直接放行；
   - `event.preventDefault()`；若 `quitConfirmation.isPending` 返回；若 `updateDialog.isOpen` 则 `updateDialog.focus(); return`；
   - 若 `linuxCloseChoice !== undefined`：`mayAct = () => !quitting && !shellInstallerOwnsQuit && !sessionEnding && !linuxCloseChoiceDisposed && !quitConfirmation.isPending && !updateDialog.isOpen && !window.isDestroyed()`，调用 `linuxCloseChoice.close({ minimize: () => { if (mayAct()) window.minimize() }, quit: () => { if (mayAct()) app.quit() } })` 后 `return`；
   - 非 Linux 平台保持既有 `app.quit()`。
3. **仅在不可逆退出点**（`finishQuit()` 与 `before-quit` 中 `shellInstallerOwnsQuit` 放行分支）调用 `disposeLinuxCloseChoice()`（设 `linuxCloseChoiceDisposed = true; linuxCloseChoice?.dispose()`），绝不在可恢复分支提前释放。
4. 在 `apps/desktop/tests/main-startup.spec.ts` 核对现有 Linux 用例并新增覆盖 `desktop-app-T1`–`T5` 的完整回归单测（含触发 `powerMonitor` `shutdown` 事件实测 `sessionEnding` 直通放行）。

### 契约

- 接口：不修改 `DesktopLinuxCloseChoice` 公共签名与 `locale.ts` 既有关窗文案键；非 Linux 平台行为零变更；企业与通用更新器退出路径直通放行。

### 数据与迁移

无。

## desktop-app-D2 `apps/desktop-win7`：Windows 7 双端每窗口独立关窗选择控制器、主进程接线与托盘降级

- 需求：R7、R8

### 调用链

```
用户点 × / Alt+F4 -> mainWindow.on('close')  apps/desktop-win7/src/main.js:594   <- 每窗口独立控制器
  -> WindowCloseController#handleClose  apps/desktop-win7/src/close-choice.js (新建)
    -> 放行判断: disposed || isQuitting() || isSessionEnding() || isInstallerQuitting() || isWindowDestroyed() -> return (不 preventDefault)
    -> 防重入判断: pending -> event.preventDefault(); focusWindow(); return
    -> dialog.showMessageBox(window, options)
      -> 选 0: hasTray() ? window.hide() : window.minimize() (会话与隧道保持)
      -> 选 1: isQuitting = true; app.quit() -> app.on('before-quit')  apps/desktop-win7/src/main.js:864 (复用 3s 有界 logout + Cookie flush)
      -> 选 2 (取消/Esc): noop
系统关机/注销 -> mainWindow.on('session-end')  apps/desktop-win7/src/main.js   <- 这里加
```

### 改什么

1. 新建纯 CommonJS 模块 `apps/desktop-win7/src/close-choice.js`（Node 16 / Electron 22 兼容语法，纯 LF），导出 `createWindowCloseController(deps)`：
   - **已释放/已销毁安全直通**：`handleClose(event)` 在检查 `event.preventDefault()` **之前**，先校验 `disposed || deps.isQuitting() || deps.isSessionEnding() || deps.isInstallerQuitting() || deps.isWindowDestroyed()`，任一为真则直接 `return` 放行，绝不制造关窗死锁；
   - 其余路径调用 `event.preventDefault()`；若已 `pending` 则调用 `deps.focusWindow()` 并返回；
   - 构造中文选择框：`type: 'question'`、`title: '机载Harness办公助手'`、`message: '关闭 机载Harness办公助手？'`、有/无托盘动态 `detail` 与 `buttons: [trayAvailable ? '最小化到托盘' : '最小化', '退出应用', '取消']`（`defaultId: 0, cancelId: 2, noLink: true`）；
   - 通过 `Promise.resolve().then(() => deps.showMessageBox(options))` 统一捕获同步抛错与异步拒绝，响应返回时二次校验 `!disposed && !deps.isQuitting() && !deps.isSessionEnding() && !deps.isInstallerQuitting() && !deps.isWindowDestroyed()` 再执行 `hideWindow`/`minimizeWindow`/`quitApp`，`finally` 重置 `pending = false`。
2. 更新 `apps/desktop-win7/src/main.js`：
   - `createTray()` 增加 `try/catch` 失败降级置 `tray = null` 并记录 `console.warn`；
   - 顶层增 `let isSessionEnding = false;` 与 `let activeCloseChoiceController = null;`；
   - **每窗口生命周期独立实例**：每次 `createMainWindow()` 构造局部 `const win = mainWindow` 与专属 `const controller = createWindowCloseController({ ..., isWindowDestroyed: () => !win || win.isDestroyed(), showMessageBox: (options) => dialog.showMessageBox(win, options), ... })`，置 `activeCloseChoiceController = controller`；绑定 `win.on('session-end', () => { isSessionEnding = true; })`、`win.on('close', (event) => { controller.handleClose(event); })` 与 `win.on('closed', () => { controller.dispose(); if (activeCloseChoiceController === controller) activeCloseChoiceController = null; if (mainWindow === win) mainWindow = null; })`；如此即使主窗销毁后由 `showAndFocusMainWindow()` 重建，新主窗仍持有全新控制器，绝不死锁；
   - 主窗停留在本地登录页或 `updaterWindow` 打开期间关闭主窗同样受此控制器保护（选择隐藏托盘保持应用常驻，选择退出触发正常退出清理）；`app.on('before-quit')` 进入清理前调用 `if (activeCloseChoiceController) activeCloseChoiceController.dispose();`，保持托盘右键“退出程序”与 3 秒有界登出/Cookie 清理原样不变。
3. 同步更新 `apps/desktop-win7/tests/window-lifecycle.test.js`（更新旧断言并将 `src/close-choice.js`、`src/preload.js`、`tests/close-choice.test.js`、`tests/preload-zoom.test.js` 纳入 0-CR 校验）并新建 `apps/desktop-win7/tests/close-choice.test.js` 覆盖 `desktop-app-T6`–`T10`（含销毁后重建主窗回归用例）。

### 契约

- 托盘“退出程序”、`before-quit` 3 秒有界登出与 `dsh_hosted_session` Cookie 清理、`installerLaunched` 直通放行、窗口重建无死锁、Node 16 语法与 0 CRLF 全部保真。

### 数据与迁移

无。

## desktop-app-D3 双端主帧限定无特权缩放桥与全仓工程/覆盖率/品牌洁净终验

- 需求：R9、R12、R15

### 调用链

```
apps/desktop/src/preload-app.ts:75-125   <- 仅 SCHEME://app && process.isMainFrame 暴露 dshDesktopZoom
apps/desktop-win7/src/preload.js:1-36    <- 仅 process.isMainFrame && http(s): && pathname.startsWith('/app') 暴露 dshDesktopZoom (win7Client 仍严格仅限 file:)
S2 独立 preload 边界单测 -> apps/desktop/tests/preload-zoom.client.spec.ts & apps/desktop-win7/tests/preload-zoom.test.js
S8 终验 -> scripts/client-brand-hygiene.client.spec.ts 终态全扫 + bot:combo构建测试 全量门禁 + 独立双审查
```

### 改什么

1. **严格收紧双端 `dshDesktopZoom` 暴露边界（归位 S2 实现并独立单测）**：
   - 麒麟端 `apps/desktop/src/preload-app.ts`：引入 `webFrame`，**仅在 `location.protocol === `${SCHEME}:` && location.hostname === 'app' && process.isMainFrame`** 时通过 `contextBridge.exposeInMainWorld('dshDesktopZoom', ...)` 暴露 `getZoomFactor()` 与 `setZoomFactor(factor)`（非有限数值回退 `1`，否则夹逼至 `[0.8, 1.5]`，零主进程 IPC）；
   - Win7 端 `apps/desktop-win7/src/preload.js`：引入 `webFrame`，保持 `win7Client` 特权登录/更新 IPC 严格仅限 `file:`，**仅在 `process.isMainFrame && (location.protocol === 'https:' || location.protocol === 'http:') && location.pathname.startsWith('/app')`** 时暴露同名无特权 `dshDesktopZoom`（绝不向 `file:` 本地登录页或任何子 iframe 暴露）；
   - 新增独立边界单测 `apps/desktop/tests/preload-zoom.client.spec.ts` 与 `apps/desktop-win7/tests/preload-zoom.test.js`，覆盖主帧/子帧/非法协议/`file:` 登录页与 `NaN`/`Infinity`/越界夹逼。
2. **S9 全仓构建、门禁、全量非豁免 100% 覆盖率与独立双审查终验**：
   - 扩展 `scripts/client-brand-hygiene.client.spec.ts` 补齐对 S5–S8 新增设置分区组件与离线预览页的终态全扫断言；
   - 派发 `bot:combo构建测试` 在 `D:\Git Project\deepseek-harness-enterprise-ux` 依次执行 `corepack pnpm run build`、`corepack pnpm run doc-sync`（含 `verify-translation-pairing` 与 `verify-config-catalog`）、`tsc -b tsconfig.client.json`、`tsc -p tsconfig.host.json`、`corepack pnpm run verify-no-unknown-casts`、`corepack pnpm run lint`、`corepack pnpm run check:node-compat`、`corepack pnpm run check:i18n`、`verify-package-dependencies`、`verify-third-party-notices`、0 CRLF 检查、全部受改动非豁免 100% 逐文件覆盖率清单（`ui-theme/src/**`、`ui-layout/src/client/{theme-presenter.ts,AppFrame.tsx}`、`ui-sidebar/src/client/SidebarRoot.tsx`、`ui-sidebar-right/src/client/{shell/RightbarRoot.tsx,stores.ts}`、`ui-workspace/src/client/{rows/Rows.tsx,locales.ts}`、`ui-conversation/src/client/skeleton/*.tsx`、`ui-primitives/src/*`、`ui-plugin-manager/src/client/*`、`ui-open-in-app/src/client/*`、`ui-settings-{account,models,web-search,session-log}/src/client/*`、`ui-chat/src/client/locale.ts`）、全量相关 Vitest 单测（含 `ui-theme/tests/` 全部样式门禁与品牌洁净门禁）及 `apps/desktop-win7` `node --test`；
   - 全部通过后并发派发 `bot:combo规范安全审查` 与 `bot:combo需求评审` 做独立双盲审。

### 契约

- `win7Client` 登录/更新特权 IPC 信任边界零扩大；子 iframe 与非预期协议 0 暴露；严格限定于隔离工作区，不推远端、不打安装包、不触碰原主仓与桌面目录。

### 数据与迁移

无。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 银河麒麟 `apps/desktop` 关窗弹窗方案 | A 复用既有 `DesktopLinuxCloseChoice` 与 8 语种文案并在 `main.ts` 恢复接线（仅不可逆退出点 `dispose()`）；B 重写新类 | A | 既有模块与 13 例单测已完备，零重复、接口最深，配合 `linuxCloseChoiceDisposed` 杜绝吞事件 | R5、R6 |
| Win7 关窗控制器生命周期归属 | A 每窗口生命周期创建独立 `closeChoiceController` 且已 `disposed` 直接放行；B 进程级单一控制器 | A | `showAndFocusMainWindow()` 支持销毁后重建主窗，每窗口独立实例与已释放直通彻底杜绝关窗死锁 | R7、R8 |
| 双端 `dshDesktopZoom` 暴露边界 | A 严格校验 `process.isMainFrame` + 精确应用路径（麒麟 `SCHEME://app`、Win7 `http(s)://.../app*`），仅暴露夹逼 `[0.8, 1.5]` 的纯渲染 `webFrame` 封装；B 不校验主帧或向 `file:` 暴露 | A | 彻底防止内嵌预览 iframe 越权缩放顶层窗口，同时守住 Win7 `preload.js` 零特权边界 | R12 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| Linux 关窗选择弹窗状态机与 8 语种文案 | `DesktopLinuxCloseChoice`（`apps/desktop/src/linux-close-choice.ts:20-54`）、`locale.ts:59-63,261-265` | 复用 | 直接复用 |
| 退出任务确认并发保护 | `DesktopQuitConfirmation#isPending`（`apps/desktop/src/quit-confirmation.ts:47`） | 复用 | 直接复用 |
| Win7 3 秒有界登出、Cookie 清理与更新安装标志 | `apps/desktop-win7/src/main.js:864-907` | 复用 | 直接复用 |
| Win7 每窗口独立关窗控制器与双端无特权缩放桥 | 无（搜 `close-choice`、`setZoomFactor` 无命中） | 新写 | 原仓未实现，采用最小注入式模块与主帧限定的极窄 preload 封装 |

## 可观测性

1. Linux 关窗弹窗异常或 Win7 托盘降级/弹窗异常时，能否从日志与界面快速定位？
2. 全仓品牌洁净或工程/i18n/CSS/覆盖率门禁出现回归时，能否第一时间定位到精确文件与行号？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `console.error('desktop linux close choice: failed', error)`（伴随 `dialog.showErrorBox(..., linuxCloseFailed)`） | 日志 | 问题 1 | `apps/desktop/src/main.ts` `linuxCloseChoice.reportError` | R6 |
| `console.warn('[win7-tray] Tray unavailable...')` 与 `console.error('[win7-close-choice] Dialog failed:', err)` | 日志 | 问题 1 | `apps/desktop-win7/src/main.js` | R7、R8 |
| `scripts/client-brand-hygiene.client.spec.ts` 失败输出精确违规 `path:line` | 日志 | 问题 2 | `scripts/client-brand-hygiene.client.spec.ts` | R9、R15 |

## 没定、但不改结构的点

- `apps/desktop/electron-builder.yml` / `electron-builder-config.mjs` 中的 `appId` 与 `productName`（涉及旧安装包覆盖升级与目录路径兼容）保持现状还是同步改名，在门禁审批中一并交由需求方确认。
