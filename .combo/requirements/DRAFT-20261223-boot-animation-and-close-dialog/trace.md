# 对照表 —— DRAFT-20261223 全6端启动动画、关窗弹窗、界面风格重塑与去品牌统一改造

<!-- 由 `combo trace build` 生成，别手改。需求、用例、方案或步骤改了以后，重新生成。 -->

| 需求 | 用例 | 方案 | 步骤 | 检查 |
|---|---|---|---|---|
| R1 | client-ui-T1、client-ui-T3 | client-ui-D1 | S1 | ok |
| R2 | client-ui-T2、client-ui-T4、client-ui-T5 | client-ui-D1 | S1 | ok |
| R3 | client-ui-T1、client-ui-T2、client-ui-T3、client-ui-T4、client-ui-T5 | client-ui-D1 | S1 | ok |
| R4 | client-ui-T5 | client-ui-D1 | S1 | ok |
| R5 | desktop-app-T1、desktop-app-T2、desktop-app-T4、desktop-app-T5 | desktop-app-D1 | S2 | ok |
| R6 | desktop-app-T3、desktop-app-T5 | desktop-app-D1 | S2 | ok |
| R7 | desktop-app-T6、desktop-app-T7、desktop-app-T8、desktop-app-T9、desktop-app-T10 | desktop-app-D2 | S2 | ok |
| R8 | desktop-app-T6、desktop-app-T7、desktop-app-T8、desktop-app-T10 | desktop-app-D2 | S2 | ok |
| R9 | desktop-app-T11、desktop-app-T12、desktop-app-T13、desktop-app-T14、desktop-app-T15 | desktop-app-D3 | S8 | ok |
| R10 | client-ui-T6、client-ui-T7、client-ui-T11、client-ui-T17、client-ui-T20 | client-ui-D2、client-ui-D4 | S3、S5、S6、S7 | ok |
| R11 | client-ui-T6、client-ui-T7、client-ui-T8、client-ui-T9、client-ui-T11、client-ui-T13、client-ui-T15 | client-ui-D2、client-ui-D4 | S3、S5 | ok |
| R12 | client-ui-T7、client-ui-T8、client-ui-T9、client-ui-T10、client-ui-T11、desktop-app-T11、desktop-app-T13 | client-ui-D2、client-ui-D4、desktop-app-D3 | S2、S3、S5、S6 | ok |
| R13 | client-ui-T11、client-ui-T12、client-ui-T13、client-ui-T14、client-ui-T15 | client-ui-D2、client-ui-D4 | S5、S6、S7 | ok |
| R14 | client-ui-T11、client-ui-T12、client-ui-T13、client-ui-T14、client-ui-T15 | client-ui-D2、client-ui-D4 | S5、S6、S7 | ok |
| R15 | client-ui-T16、client-ui-T17、client-ui-T18、client-ui-T19、client-ui-T20 | client-ui-D3、desktop-app-D3 | S4、S8 | ok |

## 问题

没有。

## 标成"不跑"的用例

| 用例 | 原因 |
|---|---|
| client-ui-T5 | 浏览器 DOM 运行在单线程事件循环中无跨线程并发写入；水合期零 `MutationRecord` 断言由 `ui-renderer.client.spec.tsx` 实测，离线预览页 `.agent-local/boot-animation-preview.html` 零外链且不被 git 追踪由静态核查与测试环境验证 |
| client-ui-T20 | 隔离工作区本次验证不依赖外部真实 LLM 凭证拉起完整 `smoke-real.e2e.ts`；上述 4 处 E2E 源码断言（含 `settings-chrome.e2e.ts` `DIALOG_EXPECTED`）均随改动同步更新，通过 `tsc`、`oxlint`、全套 Vitest 单测及离线 HTML 静态预览验收 |
| desktop-app-T12 | 隔离工作区 `apps/desktop-win7/node_modules/electron/dist/electron.exe` 尚未安装（待需求方在审批门禁决定是否放行联网执行 `npm install --no-package-lock`；若放行则在 S8 实跑满全量，若不放行则保持记为环境不跑） |
| desktop-app-T15 | 隔离工作区构建产物输出至共享 `lib/` 与 `dist/` 目录，按串行流程先完成 `build` 再运行类型/lint/单测门禁，不支持同目录并发覆盖写入 |
