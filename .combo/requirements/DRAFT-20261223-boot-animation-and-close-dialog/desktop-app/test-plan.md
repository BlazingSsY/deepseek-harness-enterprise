# 测试计划 —— desktop-app（DRAFT-20261223 全6端启动动画、关窗弹窗、界面风格重塑与去品牌统一改造）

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

覆盖 3 个桌面与验收入口：（1）银河麒麟 4 端 `apps/desktop/src/main.ts` 恢复 `DesktopLinuxCloseChoice` 接线与回归单测；（2）Windows 7 双端 `apps/desktop-win7/src/close-choice.js` 抽离、`src/main.js` 每窗口独立控制器接线（含 `session-end` 与 `createTray()` 降级）及 `node --test` 单测；（3）双端严格主帧+同源限定的无特权 `dshDesktopZoom` 桥接与全仓工程/i18n/CSS/覆盖率/品牌洁净验收门禁。

## 入口：银河麒麟主进程 `window.on('close')`（`apps/desktop`）

恢复 Linux 平台主窗口关闭时的 `DesktopLinuxCloseChoice` 弹窗接线与不可逆退出点释放。代码：`apps/desktop/src/main.ts:1290-1386,1464-1503`、`apps/desktop/src/linux-close-choice.ts:20-54`。

### desktop-app-T1 正常：Linux 主窗口关闭弹出选择框，选“最小化”保留进程，选“退出应用”走退出流

- 类型：正常
- 需求：R5
- 优先级：P0
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`）
- 给定 `process.platform === 'linux'` 且主窗口正常运行，`quitting`/`shellInstallerOwnsQuit`/`sessionEnding`/`quitConfirmation.isPending`/`updateDialog.isOpen` 均为假
- 当主窗口触发 `close` 事件并由用户在选择框中分别选择 `0`（最小化）与 `1`（退出应用）时
- 那么 `event.preventDefault()` 被调用，`dialog.showMessageBox` 展示本地化标题、详情与 `['最小化', '退出应用']`；选 `0` 调用 `window.minimize()` 且不退出；选 `1` 调用 `app.quit()` 并进入既有 `before-quit` / `quitConfirmation` 退出流

### desktop-app-T2 边界：取消/Esc 保持主窗口不退出，且非 Linux 平台保持既有直接退出行为

- 类型：边界
- 需求：R5
- 优先级：P0
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`、`apps/desktop/tests/linux-close-choice.spec.ts`）
- 给定 Linux 下关闭选择框返回 `cancelId`（`-1`）或关闭；另给非 Linux 平台（`win32` / `darwin`）主窗口触发 `close`
- 当选择框取消返回或非 Linux 平台关窗时
- 那么 Linux 取消后既不最小化也不退出且再次点击关闭仍可重新弹出；非 Linux 平台不创建也不调用 `DesktopLinuxCloseChoice`，沿用既有 `app.quit()` 路径

### desktop-app-T3 出错：Linux 关闭选择框调用抛错时提示失败并恢复可重试状态

- 类型：出错
- 需求：R6
- 优先级：P1
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`、`apps/desktop/tests/linux-close-choice.spec.ts`）
- 给定 `process.platform === 'linux'` 且 `dialog.showMessageBox` 拒绝/抛错
- 当触发 `window.on('close')` 时
- 那么主窗口保持打开不崩溃，记录错误日志并调用 `dialog.showErrorBox(locale.messages.aboutProduct, locale.messages.linuxCloseFailed)`，且重置 `pending` 允许下次点击关闭重新弹窗

### desktop-app-T4 重复请求：Linux 选择框打开期间再次触发关闭仅聚焦主窗口不叠弹

- 类型：重复请求
- 需求：R5
- 优先级：P0
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`、`apps/desktop/tests/linux-close-choice.spec.ts`）
- 给定首次 `window.on('close')` 弹出的选择框尚未返回
- 当用户再次点击关闭触发第二次 `close` 事件时
- 那么 `dialog.showMessageBox` 仅被调用 1 次，仅触发 `focusPrimaryWindow()` 聚焦，待首次选择返回后按首次动作执行

### desktop-app-T5 并发：不可逆退出/安装接管/`powerMonitor` `shutdown` 放行，以及状态抢占与 `dispose()` 竞态保护

- 类型：并发
- 需求：R5、R6
- 优先级：P0
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`）
- 给定（a）`quitting`、`shellInstallerOwnsQuit` 或由 `powerMonitor` `shutdown` 事件触发的 `sessionEnding` 为真；（b）`quitConfirmation.isPending` 或 `updateDialog.isOpen` 为真；（c）选择框未决期间触发不可逆退出点 `finishQuit()` 或 `before-quit`（`shellInstallerOwnsQuit`）；（d）控制器已释放或窗口已销毁
- 当对应事件发生或迟到选择返回时
- 那么（a）直接放行不调用 `event.preventDefault()`；（b）拦截且不弹关闭选择框（更新弹窗打开时聚焦更新弹窗）；（c）`linuxCloseChoice.dispose()` 被调用且迟到返回值不执行 `minimize`/`quit`；（d）已释放态不吞掉后续关闭事件，`mayAct()` 拦截不向已销毁窗口调用 `minimize()`

## 入口：Windows 7 主进程窗口关闭选择控制器（`apps/desktop-win7`）

新增每窗口独立生命周期的纯 JS 关窗选择控制器 `apps/desktop-win7/src/close-choice.js` 并在 `apps/desktop-win7/src/main.js` 接线 `close`、`session-end` 与 `createTray()` 降级保护。代码：`apps/desktop-win7/src/close-choice.js`、`apps/desktop-win7/src/main.js:199-203,412-420,531-599,864-913`。

### desktop-app-T6 正常：Win7 托盘可用时关窗弹窗选“最小化到托盘”隐藏保活，选“退出应用”执行有界登出退出

- 类型：正常
- 需求：R7、R8
- 优先级：P0
- 怎么验：单测（`apps/desktop-win7/tests/close-choice.test.js`、`apps/desktop-win7/tests/window-lifecycle.test.js`）
- 给定 Win7 主窗口打开且 `tray` 可用，`isQuitting`、`isSessionEnding`、`installerLaunched` 均为假
- 当触发 `close` 事件并分别选择 `0`（最小化到托盘）与 `1`（退出应用）时
- 那么 `event.preventDefault()` 被调用，选择框精确满足标题 `机载Harness办公助手`、主提示 `关闭 机载Harness办公助手？`、按钮 `['最小化到托盘', '退出应用', '取消']`、`defaultId: 0`、`cancelId: 2`、`noLink: true`；选 `0` 调用 `mainWindow.hide()` 且不触发 `before-quit`（托管会话 Cookie 与本地反向 WebSocket 隧道保持）；选 `1` 置 `isQuitting = true` 并调用 `app.quit()` 走既有 3 秒有界登出与 `dsh_hosted_session` Cookie 清理

### desktop-app-T7 边界：托盘不可用时降级最小化到任务栏、取消/Esc 保持打开、托盘退出直通与主窗销毁后重建正常弹框

- 类型：边界
- 需求：R7、R8
- 优先级：P0
- 怎么验：单测（`apps/desktop-win7/tests/close-choice.test.js`、`apps/desktop-win7/tests/window-lifecycle.test.js`）
- 给定（a）`createTray()` 异常降级导致 `tray === null`；（b）弹窗选 `2`（取消 / Esc）；（c）托盘右键“退出程序”；（d）主窗口销毁（`closed` 释放旧控制器）后经 `showAndFocusMainWindow()` 重建新主窗口
- 当分别触发上述路径时
- 那么（a）按钮变为 `['最小化', '退出应用', '取消']`、说明改为任务栏提示，选 `0` 调用 `mainWindow.minimize()`；（b）窗口保持可见不退出；（c）托盘“退出程序”置 `isQuitting = true` 直通退出不弹关窗选择框；（d）新主窗口持有全新控制器实例，再次点击关闭仍正常弹出选择框无死锁

### desktop-app-T8 出错：Win7 选择框同步抛错或异步拒绝时安全兜底并允许重试

- 类型：出错
- 需求：R7、R8
- 优先级：P1
- 怎么验：单测（`apps/desktop-win7/tests/close-choice.test.js`）
- 给定 `dialog.showMessageBox` 同步抛错或返回 rejected Promise，或弹窗打开前 `mainWindow.isDestroyed()` 已为真
- 当触发 `handleClose(event)` 时
- 那么错误被捕获并通知 `reportError`（无 unhandledRejection），已销毁窗口不调 `dialog.showMessageBox` 并放行，未销毁窗口保持打开且重置 `pending` 允许下次重试

### desktop-app-T9 重复请求：Win7 弹窗未决期间重复点击关闭仅聚焦窗口不重入

- 类型：重复请求
- 需求：R7
- 优先级：P0
- 怎么验：单测（`apps/desktop-win7/tests/close-choice.test.js`）
- 给定首次 `handleClose(event)` 弹出的选择框尚未关闭
- 当再次触发 `handleClose(event2)` 时
- 那么 `event2.preventDefault()` 被调用、`dialog.showMessageBox` 仍仅被调用 1 次、调用 `focusWindow()`，首次响应完成后恢复可再次弹出

### desktop-app-T10 并发：系统关机/注销、更新安装退出、已 `disposed` 直接放行与 Node 16 / 0 CRLF 约束

- 类型：并发
- 需求：R7、R8
- 优先级：P0
- 怎么验：单测（`apps/desktop-win7/tests/close-choice.test.js`、`apps/desktop-win7/tests/window-lifecycle.test.js`）
- 给定（a）`isQuitting === true`、（b）`mainWindow` 收到 `session-end` 置 `isSessionEnding = true`、（c）`updaterManager.getSnapshot().installerLaunched === true`、（d）控制器已 `disposed`、（e）选择框未决期间触发 `before-quit` 调用 `dispose()` 或置 `isQuitting = true`
- 当发生关闭事件或迟到响应到达时
- 那么（a）（b）（c）（d）均直接放行**绝不调用 `event.preventDefault()`** 且不弹窗；（e）迟到响应被忽略；`src/close-choice.js`、`src/main.js`、`src/preload.js` 与全部测试文件经检验为 0 CR 字节并仅使用 Node 16 兼容语法

## 入口：桌面安全缩放桥、全仓工程/覆盖率门禁与品牌洁净终验

验证麒麟与 Win7 端严格限定主帧与来源的无特权 `dshDesktopZoom` 桥接，以及全仓构建、i18n/依赖/覆盖率/品牌洁净与静态门禁。代码：`apps/desktop/src/preload-app.ts`、`apps/desktop-win7/src/preload.js`、`scripts/client-brand-hygiene.client.spec.ts`、`package.json`。

### desktop-app-T11 正常：双端主帧限定无特权 `dshDesktopZoom` 夹逼 `0.8..1.5` 与全仓构建/门禁/单测全绿

- 类型：正常
- 需求：R9、R12
- 优先级：P0
- 怎么验：单测（`apps/desktop/tests/preload-zoom.client.spec.ts`、`apps/desktop-win7/tests/preload-zoom.test.js`、`scripts/client-brand-hygiene.client.spec.ts`、`apps/desktop-win7/tests/window-lifecycle.test.js` 及全量构建/门禁命令）
- 给定麒麟端 `location.protocol === 'dsh:' && location.hostname === 'app' && process.isMainFrame` 与 Win7 端 `process.isMainFrame && (http:|https:) && pathname.startsWith('/app')` 环境，以及 S1–S8 全部实施完成
- 当调用 `dshDesktopZoom.setZoomFactor` 并依次执行 `build`、`doc-sync`（含 `verify-translation-pairing` 与 `verify-config-catalog`）、`tsc -b`（client/host）、`verify-no-unknown-casts`、`lint`、`check:node-compat`、`check:i18n`、`verify-package-dependencies`、`verify-third-party-notices`、0 CRLF、品牌洁净门禁、全部受改动非豁免包的逐文件 100% 覆盖率校验、相关 Vitest 与 `apps/desktop-win7` `node --test` 时
- 那么主帧合法来源可正常调用夹逼 `[0.8, 1.5]` 的缩放桥，且全部构建与门禁退出码为 0

### desktop-app-T12 边界：Win7 实机 Electron 22 二进制相关 3 个既有打包/更新测试

- 类型：边界
- 需求：R9
- 优先级：P1
- 怎么验：单测（`apps/desktop-win7/tests/portable-apply.test.js:497,607` 及 PE 补丁用例）
- 不跑：隔离工作区 `apps/desktop-win7/node_modules/electron/dist/electron.exe` 尚未安装（待需求方在审批门禁决定是否放行联网执行 `npm install --no-package-lock`；若放行则在 S9 实跑满全量，若不放行则保持记为环境不跑）
- 给定 `apps/desktop-win7` 目录下运行 `node --test tests/*.test.js`
- 当具备或不具备本地 Electron 22 二进制时
- 那么其余全部 114 个既有测试及所有新增关窗选择与缩放桥测试 100% 通过

### desktop-app-T13 出错：子帧/非预期协议（含 Win7 `file:` 登录页）拒绝暴露 `dshDesktopZoom` 且非法缩放值安全夹逼

- 类型：出错
- 需求：R9、R12
- 优先级：P0
- 怎么验：单测（`apps/desktop/tests/preload-zoom.client.spec.ts`、`apps/desktop-win7/tests/preload-zoom.test.js`、`scripts/client-brand-hygiene.client.spec.ts`）
- 给定子 iframe（`process.isMainFrame === false`）、Win7 本地登录页（`file:`）、非 `/app` 远程路径，或向 `setZoomFactor` 传入 `NaN`/`Infinity`/`0.1`/`5.0`
- 当 preload 执行或调用缩放桥时
- 那么子帧与非预期路径均不暴露 `dshDesktopZoom`（`win7Client` 仍仅限 `file:`），非法数值安全夹逼至 `[0.8, 1.5]` 或回退 `1.0` 不抛异常；工作区若存在任一品牌/i18n/CSS/覆盖率/CRLF 违规时门禁以非 0 退出阻断

### desktop-app-T14 重复请求：连续重跑构建与门禁保持幂等且不污染原主仓

- 类型：重复请求
- 需求：R9
- 优先级：P1
- 怎么验：测试环境（重复执行 `corepack pnpm run build` 与 `git status --short`）
- 给定首轮构建与门禁通过
- 当重复执行构建、品牌洁净门禁与受影响单测并检查 `git status` 时
- 那么结果稳定一致，不产生意外脏文件，原主仓目录零触碰

### desktop-app-T15 并发：并发执行多个全量构建脚本

- 类型：并发
- 需求：R9
- 优先级：P2
- 怎么验：测试环境（不适用，串行构建与门禁流）
- 不跑：隔离工作区构建产物输出至共享 `lib/` 与 `dist/` 目录，按串行流程先完成 `build` 再运行类型/lint/单测门禁，不支持同目录并发覆盖写入
- 给定单一隔离工作区
- 当按串行步骤执行构建与门禁时
- 那么无产物竞争或写坏风险

## 受影响的老代码

| 代码 | 为什么受影响 | 覆盖它的现有测试 |
|---|---|---|
| `apps/desktop/src/linux-close-choice.ts:20-54` | 正式被 `apps/desktop/src/main.ts` 实例化与驱动 | `apps/desktop/tests/linux-close-choice.spec.ts` |
| `apps/desktop/src/quit-confirmation.ts:47` | 在 `window.on('close')` 中通过 `quitConfirmation.isPending` 防止叠弹 | `apps/desktop/tests/quit-confirmation.spec.ts`、`apps/desktop/tests/main-startup.spec.ts` |
| `apps/desktop/src/main.ts:1349`（`DESKTOP_IPC.windowClose`） | Linux 无边框关闭键触发 `window.close()`，现自动命中 `linuxCloseChoice` | `apps/desktop/tests/main-startup.spec.ts` |
| `apps/desktop/src/preload-app.ts:75-125` | 新增限定主帧与 `SCHEME://app` 的无特权 `dshDesktopZoom` | `apps/desktop/tests/preload-zoom.client.spec.ts` |
| `apps/desktop-win7/src/preload.js:1-36` | 新增限定主帧与 `http(s)://.../app*` 的无特权 `dshDesktopZoom`，保持 `win7Client` 仅限 `file:` | `apps/desktop-win7/tests/preload-zoom.test.js`、`window-lifecycle.test.js` |
| `apps/desktop-win7/src/main.js:199-203,400-406,864-913` | 重建主窗、托盘退出、`before-quit` 3 秒有界登出与每窗口独立关窗控制器协作 | `apps/desktop-win7/tests/window-lifecycle.test.js` |
| `apps/desktop-win7/src/update-manager.js:640,838-845` | 更新启动器 `installerLaunched: true` 依赖新关窗拦截器直通放行 | `apps/desktop-win7/tests/update-manager.test.js` |
