# 实施步骤 —— desktop-app（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S60 打包脚本校验并确定性注入 `enterprise.json`（第一批）

- 状态：做完
- 类型：入口
- 依赖：S16
- 预计会改的文件：
  - `apps/desktop/scripts/enterprise-embed.mjs`
  - `apps/desktop/scripts/package-kylin.ts`
  - `apps/desktop/scripts/smoke-runtime.ts`
  - `apps/desktop/linux-electron-builder.config.mjs`
  - `apps/desktop/tests/package-kylin.spec.ts`
  - `apps/desktop/tests/linux-electron-builder.spec.ts`
- 需求：R33、R106、R110
- 用例：desktop-app-T1、desktop-app-T2、desktop-app-T3、desktop-app-T4
- 方案：desktop-app-D1、shared-D4
- 做完的标准：desktop-app-T1、desktop-app-T2、desktop-app-T3、desktop-app-T4 对应的单测通过；`enterprise-embed.mjs` 合并本地文件与 CI 变量（支持 `DSH_ENTERPRISE_MODELS_JSON` 与 `DSH_ENTERPRISE_MODELS_FILE`，CI 优先）并按 `shared-D4` 校验、缺项或非法 URL 时不回显 `clientKey` 且以非零退出码阻断打包，确定性写入 `runtime/enterprise/enterprise.json`，`smoke-runtime.ts` 与 `beforePack`/`afterPack` 校验通过。

## S61 仓库防泄密门禁 `verify-enterprise-embed.ts`（第一批）

- 状态：做完
- 类型：入口
- 依赖：S60
- 预计会改的文件：
  - `.gitignore`
  - `package.json`
  - `scripts/verify-enterprise-embed.ts`
  - `scripts/run-gates.ts`
  - `scripts/verify-enterprise-embed.spec.ts`
  - `scripts/run-gates.spec.ts`
- 需求：R33
- 用例：desktop-app-T6、desktop-app-T7、desktop-app-T8
- 方案：desktop-app-D2
- 做完的标准：desktop-app-T6、desktop-app-T7、desktop-app-T8 对应的单测通过；`apps/desktop/enterprise.local.json` 已加入 `.gitignore`，`verify-enterprise-embed.ts` 仅扫描已跟踪文件、对违规文件报路径与行号且不回显 key 原文，已注册进 `scripts/run-gates.ts` 的 `ciSharedStaticGates()` 且 `scripts/run-gates.spec.ts` 通过。

## S62 CI 双工作流透传内嵌值、打包后冒烟适配与工作流回归检查（第一批）

- 状态：做完
- 类型：入口
- 依赖：S32、S43、S60
- 预计会改的文件：
  - `.github/workflows/kylin-package.yml`（同步维护仓库根 `.github/workflows/kylin-package.yml` 与 `enterprise/.github/workflows/kylin-package.yml`）
  - `scripts/kylin-ci.mjs`
  - `apps/desktop/scripts/smoke-kylin-native.mjs`
  - `apps/web/tests/local-plugin-install.e2e.ts`
  - `scripts/kylin-ci.spec.ts`
  - `scripts/kylin-package-workflow.spec.ts`
- 需求：R33、R106、R110
- 用例：desktop-app-T11、desktop-app-T12、desktop-app-T13、desktop-app-T31、desktop-app-T32
- 方案：desktop-app-D2
- 做完的标准：desktop-app-T11、desktop-app-T12、desktop-app-T13、desktop-app-T31、desktop-app-T32 对应的单测通过；仓库根与 `enterprise/` 两份 `kylin-package.yml` 均从 `secrets.*` 注入 `DSH_ENTERPRISE_AUTH_BASE`、`DSH_ENTERPRISE_GATEWAY_BASE`、`DSH_ENTERPRISE_CLIENT_KEY`（及可选 `DSH_ENTERPRISE_MODELS_JSON`）并经 `docker run --env` 透传；`kylin-ci.mjs build` 启动构建前预检非空并遮盖 key 日志；`smoke-kylin-native.mjs` 与 `local-plugin-install.e2e.ts` 适配企业内嵌配置与登录门禁；`scripts/kylin-package-workflow.spec.ts` 对漏传 `--env` 与明文值副本均准确报错。

## S63 桌面主进程内嵌配置预检、可重复重试错误页与路径透传（第一批）

- 状态：做完
- 类型：入口
- 依赖：S16、S60
- 预计会改的文件：
  - `apps/desktop/src/main.ts`
  - `apps/desktop/src/host-process.ts`
  - `apps/desktop/src/startup-error.ts`
  - `apps/desktop/src/locale.ts`
  - `apps/desktop/tests/host-process.spec.ts`
  - `apps/desktop/tests/main-startup.spec.ts`
  - `apps/desktop/tests/fatal-recovery.spec.ts`
- 需求：R110
- 用例：desktop-app-T16、desktop-app-T17、desktop-app-T18、desktop-app-T19
- 方案：desktop-app-D3
- 做完的标准：desktop-app-T16、desktop-app-T17、desktop-app-T18、desktop-app-T19 对应的单测通过；主进程在启动 `DesktopHostProcess` 前直接调用 `readEnterpriseConfig` 预检，配置缺失、0 字节或损坏时弹出进程内可重复重试的"请联系管理员"错误框（不含 `clientKey`，不调 `app.relaunch()`，未通过预检期间启动 0 个 Host 子进程，修复后重试仅启动 1 个 Host 子进程）；通过预检后经 `DSH_DESKTOP_ENTERPRISE_CONFIG` 传给 Host 且 `FatalEvent` 保留 `errorKind` 兜底字段。

## ~~S64~~ 用户可见品牌名改为 `JZ_Harness_Assistant` 与"关于"面板合规信息

不要的原因：属第二批交付（Q43），与原 `S65` 合并后移为 `S88`，保持第一批（`S1–S71`）独立闭环。

## ~~S65~~ `.desktop` 入口显示名改名与标识保持

不要的原因：属第二批交付（Q43），与原 `S64` 合并后移为 `S88`。

## ~~S69~~ 打包随附内嵌默认策略文件并透传给桌面 Host（第二批）

不要的原因：属第二批交付（Q43），为消除与原 `S17`/`S19` 的逆序依赖，与原 `S19` 合并后移为 `S78`。

## S78 打包随附内嵌默认策略文件并打通桌面主进程至桌面 Host 策略强制链路（第二批）

- 状态：做完
- 类型：入口
- 依赖：S60、S62、S63、S77
- 预计会改的文件：
  - `apps/desktop/scripts/enterprise-embed.mjs`
  - `apps/desktop/scripts/smoke-runtime.ts`
  - `apps/desktop/scripts/smoke-kylin-native.mjs`
  - `apps/desktop/linux-electron-builder.config.mjs`
  - `apps/desktop/src/main.ts`
  - `apps/desktop/src/host-process.ts`
  - `apps/desktop-host/src/index.ts`
  - `apps/desktop/tests/package-kylin.spec.ts`
  - `apps/desktop/tests/linux-electron-builder.spec.ts`
  - `apps/desktop/tests/host-process.spec.ts`
  - `apps/desktop-host/tests/startup.spec.ts`
  - `apps/cli/tests/desktop-host.e2e.ts`
- 需求：R80、R83、R101、R107
- 用例：app-boot-T11、app-boot-T21、app-boot-T22、app-boot-T24
- 方案：desktop-app-D1、desktop-app-D3、app-boot-D2、app-boot-D3
- 做完的标准：app-boot-T22 单测、app-boot-T21 与 app-boot-T24（`apps/cli/tests/desktop-host.e2e.ts`）以及 DEB/AppImage 打包冒烟 app-boot-T11 全部通过；`enterprise-embed.mjs` 将 `packages/boot/app-boot/resources/default-policy.yml` 复制到 `runtime/enterprise/policy.yml` 并经 `beforePack`/`afterPack` 强制校验；主进程与 `smoke-runtime.ts` 通过 `DSH_DESKTOP_SYSTEM_POLICY` 传给 `apps/desktop-host/src/index.ts`，桌面 Host 缺少策略路径时拒绝启动，策略锁定在桌面启动与重启路径均与 CLI 一致生效。

## S88 用户可见品牌名统一改为 `JZ_Harness_Assistant`、`.desktop` 入口更新与"关于"面板合规声明（第二批）

- 状态：做完
- 类型：入口
- 依赖：S33、S78
- 预计会改的文件：
  - `apps/desktop/src/locale.ts`
  - `apps/desktop/src/main.ts`
  - `apps/desktop/src/appimage-shortcut.ts`
  - `apps/desktop/electron-builder.yml`
  - `apps/desktop/linux-electron-builder.config.mjs`
  - `packages/client/ui-brand-official/src/client/Brand.tsx`
  - `packages/client/locale/src/locales/en.ts`（及全部 8 个语种字典文件）
  - `scripts/client-build-environment.ts`
  - `apps/web/vite.config.ts`
  - `apps/web/index.html`
  - `apps/desktop/tests/locale.spec.ts`
  - `apps/desktop/tests/tray.spec.ts`
  - `apps/desktop/tests/main-startup.spec.ts`
  - `apps/desktop/tests/appimage-shortcut.spec.ts`
  - `apps/desktop/tests/linux-electron-builder.spec.ts`
  - `apps/desktop/tests/pack-local-packages.spec.ts`
  - `apps/desktop/tests/fatal-recovery.spec.ts`
  - `packages/client/ui-brand-official/tests/browser-plugin.client.spec.tsx`
  - `scripts/client-build-environment.client.spec.ts`
  - `apps/web/tests/built-boot.expected.e2e.ts`
- 需求：R90、R93、R109
- 用例：desktop-app-T21、desktop-app-T22、desktop-app-T23、desktop-app-T24、desktop-app-T26、desktop-app-T27、desktop-app-T28、desktop-app-T29
- 方案：desktop-app-D4、desktop-app-D5
- 做完的标准：desktop-app-T21–T24、T26、T28、T29 单测（含相关快照更新）及 Kylin V10 升级环境下的 desktop-app-T27 通过；`apps/desktop/src/locale.ts` 全部 8 个语种、侧边栏左上角 `OfficialBrandName`（保留 `FishLogo`）、官方与本地构建 Web 标题、`.desktop` `Name` 与 `Comment` / `synopsis` 均改为 `JZ_Harness_Assistant`；`productName: DeepSeek Harness`、`StartupWMClass`、`dsh://` 与 `userData` 目录不变；安装包附带 `THIRD_PARTY_NOTICES.md`，`setAboutPanelOptions` 与 `showAbout()` 均展示上游版权、MIT 许可与许可文件路径。
