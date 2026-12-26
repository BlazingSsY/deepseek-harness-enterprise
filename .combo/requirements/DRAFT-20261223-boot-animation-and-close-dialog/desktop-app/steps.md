# 实施步骤 —— desktop-app（DRAFT-20261223 全6端启动动画、关窗弹窗、界面风格重塑与去品牌统一改造）

## S2 全 6 端关窗选择弹窗统一修复与双端主帧限定无特权缩放桥

- 状态：没开始
- 类型：入口
- 依赖：无
- 预计会改的文件：
  - `apps/desktop/src/main.ts`
  - `apps/desktop/src/preload-app.ts`
  - `apps/desktop/tests/main-startup.spec.ts`
  - `apps/desktop/tests/preload-zoom.client.spec.ts`
  - `apps/desktop-win7/src/close-choice.js`
  - `apps/desktop-win7/src/main.js`
  - `apps/desktop-win7/src/preload.js`
  - `apps/desktop-win7/tests/close-choice.test.js`
  - `apps/desktop-win7/tests/preload-zoom.test.js`
  - `apps/desktop-win7/tests/window-lifecycle.test.js`
- 需求：R5、R6、R7、R8、R12
- 用例：desktop-app-T1、desktop-app-T2、desktop-app-T3、desktop-app-T4、desktop-app-T5、desktop-app-T6、desktop-app-T7、desktop-app-T8、desktop-app-T9、desktop-app-T10、desktop-app-T11、desktop-app-T13
- 方案：desktop-app-D1、desktop-app-D2、desktop-app-D3
- 子步骤：
  1. 派发 `bot:combo编码执行` 在 `apps/desktop/src/main.ts` 导入并实例化 `DesktopLinuxCloseChoice`（仅 `process.platform === 'linux'`），完整接线 `window.on('close')` 放行/防叠弹/`mayAct()` 守卫，仅在不可逆退出点（`finishQuit()` 与 `before-quit` 的 `shellInstallerOwnsQuit` 分支）释放并置已释放直通不吞事件（折入 F8），接入 `linuxCloseFailed` 错误提示，并在 `apps/desktop/tests/main-startup.spec.ts` 补齐 Linux 关窗全分支回归单测（含触发 `powerMonitor` `shutdown` 事件实测 `sessionEnding` 直通，折入 F8）；由 desktop-app-T1、desktop-app-T2、desktop-app-T3、desktop-app-T4、desktop-app-T5 证明
  2. 在 `apps/desktop-win7` 新建纯 CommonJS `src/close-choice.js`（Node 16 / Electron 22 兼容、0 CRLF；`disposed`/`isWindowDestroyed()` 在 `preventDefault()` 前直接放行），在 `src/main.js` 按每窗口生命周期创建独立控制器实例并接线 `close`、`session-end`、`createTray()` 异常降级与 `closed`/`before-quit` 释放，更新 `tests/window-lifecycle.test.js`（含将 `src/close-choice.js`、`src/preload.js` 与新单测纳入 0-CR 清单）并新建 `tests/close-choice.test.js` 覆盖全部分支（含主窗销毁后重建正常弹框）；由 desktop-app-T6、desktop-app-T7、desktop-app-T8、desktop-app-T9、desktop-app-T10 证明
  3. 在 `apps/desktop/src/preload-app.ts`（限定 `SCHEME://app && process.isMainFrame`）与 `apps/desktop-win7/src/preload.js`（仅限定 `process.isMainFrame && http(s): && pathname.startsWith('/app')`，绝不暴露给 `file:` 登录页或子 iframe）暴露无特权纯渲染缩放桥 `dshDesktopZoom`（`setZoomFactor` 夹逼 `0.8..1.5`），并补齐独立边界单测 `apps/desktop/tests/preload-zoom.client.spec.ts` 与 `apps/desktop-win7/tests/preload-zoom.test.js`；由 desktop-app-T11、desktop-app-T13 证明
- 做完的标准：`apps/desktop/tests/linux-close-choice.spec.ts`、`main-startup.spec.ts`、`preload-zoom.client.spec.ts` 与 `apps/desktop-win7/tests/{close-choice,preload-zoom,window-lifecycle}.test.js` 全部通过，`tsc -p tsconfig.host.json`、`lint` 与 0 CRLF 全绿

## S9 自动化品牌洁净终态补全、全仓工程/i18n/CSS/覆盖率/声明门禁与独立双审查闭环

- 状态：没开始
- 类型：入口
- 依赖：S1、S2、S3、S4、S5、S6、S7、S8
- 预计会改的文件：
  - `scripts/client-brand-hygiene.client.spec.ts`
- 需求：R9、R15
- 用例：client-ui-T17、desktop-app-T11、desktop-app-T12、desktop-app-T13、desktop-app-T14、desktop-app-T15
- 方案：desktop-app-D3
- 子步骤：
  1. 派发 `bot:combo编码执行` 将 S5–S8 新增的 3 个设置分区组件、8 语种字典、悬停策略及离线预览页纳入 `scripts/client-brand-hygiene.client.spec.ts` 终态全扫断言；由 client-ui-T17、desktop-app-T13 证明
  2. 派发 `bot:combo构建测试` 在 `D:\Git Project\deepseek-harness-enterprise-ux` 依次执行 `corepack pnpm run build`、`corepack pnpm run doc-sync`（含 `verify-translation-pairing` 与 `verify-config-catalog`）、`tsc -b tsconfig.client.json`、`tsc -p tsconfig.host.json`、`corepack pnpm run verify-no-unknown-casts`、`corepack pnpm run lint`、`corepack pnpm run check:node-compat`、`corepack pnpm run check:i18n`、`verify-package-dependencies`、`verify-third-party-notices`、0 CRLF 校验、全部受改动非豁免 100% 逐文件覆盖率清单核验、全量相关 Vitest（含 `ui-theme/tests/` 全部样式门禁与品牌洁净门禁）及 `apps/desktop-win7` `node --test`；由 desktop-app-T11、desktop-app-T12、desktop-app-T13、desktop-app-T14、desktop-app-T15 证明
- 做完的标准：上述全部构建、工程/i18n/CSS/依赖/第三方声明/100% 覆盖率/品牌洁净门禁与受影响自动化测试 100% 通过（若需求方放行 Win7 Electron 22 补装则含 T12 3 例全过），随后并发进入 `bot:combo规范安全审查` 与 `bot:combo需求评审` 独立双盲审
