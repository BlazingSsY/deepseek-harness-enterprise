# 实施步骤 —— desktop-app（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S60 打包脚本校验并确定性注入 `enterprise.json`

- 状态：没开始
- 类型：入口
- 依赖：S16
- 预计会改的文件：
  - `apps/desktop/scripts/enterprise-embed.mjs`
  - `apps/desktop/scripts/package-kylin.ts`
  - `apps/desktop/linux-electron-builder.config.mjs`
  - `apps/desktop/tests/package-kylin.spec.ts`
  - `apps/desktop/tests/linux-electron-builder.spec.ts`
- 需求：R33、R106、R110
- 用例：desktop-app-T1、desktop-app-T2、desktop-app-T3、desktop-app-T4
- 方案：desktop-app-D1
- 做完的标准：desktop-app-T1、desktop-app-T2、desktop-app-T3、desktop-app-T4 对应的单测通过；`enterprise-embed.mjs` 合并本地文件与 CI 变量（CI 优先）并按 `shared-D4` 校验、缺项或非法 URL 时不回显 `clientKey` 且以非零退出码阻断打包，确定性写入 `runtime/enterprise/enterprise.json`，`beforePack`/`afterPack` 校验通过。

## S61 仓库防泄密门禁 `verify-enterprise-embed.ts`

- 状态：没开始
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

## S62 CI 工作流透传内嵌值与工作流回归检查

- 状态：没开始
- 类型：入口
- 依赖：S60
- 预计会改的文件：
  - `.github/workflows/kylin-package.yml`
  - `scripts/kylin-ci.mjs`
  - `scripts/kylin-ci.spec.ts`
  - `scripts/kylin-package-workflow.spec.ts`
- 需求：R33、R106、R110
- 用例：desktop-app-T11、desktop-app-T12、desktop-app-T13、desktop-app-T31、desktop-app-T32
- 方案：desktop-app-D2
- 做完的标准：desktop-app-T11、desktop-app-T12、desktop-app-T13、desktop-app-T31、desktop-app-T32 对应的单测通过；`.github/workflows/kylin-package.yml` 从 `secrets.*` 注入三项 `DSH_ENTERPRISE_*` 并经 `docker run --env` 透传，`kylin-ci.mjs build` 在启动构建前预检非空并遮盖 key 日志，`scripts/kylin-package-workflow.spec.ts` 对漏传 `--env` 与明文值副本均能准确报错。

## S63 桌面运行时读取内嵌配置与缺失/无效错误页

- 状态：没开始
- 类型：入口
- 依赖：S16、S60
- 预计会改的文件：
  - `apps/desktop/src/main.ts`
  - `apps/desktop/src/host-process.ts`
  - `apps/desktop/src/fatal-recovery.ts`
  - `apps/desktop/src/startup-error.ts`
  - `apps/desktop/src/locale.ts`
  - `apps/desktop/tests/host-process.spec.ts`
  - `apps/desktop/tests/main-startup.spec.ts`
  - `apps/desktop/tests/fatal-recovery.spec.ts`
- 需求：R110
- 用例：desktop-app-T16、desktop-app-T17、desktop-app-T18、desktop-app-T19
- 方案：desktop-app-D3
- 做完的标准：desktop-app-T16、desktop-app-T17、desktop-app-T18、desktop-app-T19 对应的单测通过；主进程通过 `DSH_DESKTOP_ENTERPRISE_CONFIG` 传递内嵌配置路径给 Host（策略路径 `DSH_DESKTOP_SYSTEM_POLICY` 留待第二批 `S69` 注入），配置缺失、0 字节或损坏时经 `DesktopFatalRecovery` 展示"请联系管理员"错误页且不含 `clientKey`，重试时重新读取且同时最多存活一个 Host 进程。

## S64 用户可见品牌名改为 `JZ_Harness_Assistant` 与"关于"面板合规信息

- 状态：没开始
- 类型：入口
- 依赖：S33
- 预计会改的文件：
  - `apps/desktop/src/locale.ts`
  - `apps/desktop/src/main.ts`
  - `apps/desktop/linux-electron-builder.config.mjs`
  - `scripts/client-build-environment.ts`
  - `apps/desktop/tests/locale.spec.ts`
  - `apps/desktop/tests/tray.spec.ts`
  - `apps/desktop/tests/main-startup.spec.ts`
  - `apps/desktop/tests/linux-electron-builder.spec.ts`
  - `scripts/client-build-environment.client.spec.ts`
- 需求：R90、R93、R109
- 用例：desktop-app-T21、desktop-app-T22、desktop-app-T23、desktop-app-T24
- 方案：desktop-app-D4、desktop-app-D5
- 做完的标准：desktop-app-T21、desktop-app-T22、desktop-app-T23、desktop-app-T24 对应的单测通过；窗口标题、托盘、菜单与对话框文案及 Web 标题均为 `JZ_Harness_Assistant` 且缺省语言回退英文不现旧品牌，`productName` 与 `userData` 目录不变，安装包附带 `THIRD_PARTY_NOTICES.md` 且原生"关于"面板展示上游版权、MIT 许可与许可文件路径。

## S65 `.desktop` 入口显示名改名与标识保持

- 状态：没开始
- 类型：入口
- 依赖：S64
- 预计会改的文件：
  - `apps/desktop/linux-electron-builder.config.mjs`
  - `apps/desktop/src/appimage-shortcut.ts`
  - `apps/desktop/tests/appimage-shortcut.spec.ts`
  - `apps/desktop/tests/linux-electron-builder.spec.ts`
- 需求：R109
- 用例：desktop-app-T26、desktop-app-T27、desktop-app-T28、desktop-app-T29
- 方案：desktop-app-D4
- 做完的标准：desktop-app-T26、desktop-app-T28、desktop-app-T29 单测及 Kylin V10 升级环境下的 desktop-app-T27 通过；AppImage 与 DEB 生成的 `.desktop` 均使用 `Name=JZ_Harness_Assistant`，保留 `StartupWMClass=deepseek-harness-appimage` 与 `MimeType=x-scheme-handler/dsh;`，旧版快捷方式被原地原子覆盖不产生重复图标，升级后原有会话与设置完整保留。

## S69 打包随附内嵌默认策略文件并透传给桌面 Host（第二批）

- 状态：没开始
- 类型：公共
- 依赖：S17、S19、S60、S63
- 预计会改的文件：
  - `apps/desktop/scripts/enterprise-embed.mjs`
  - `apps/desktop/linux-electron-builder.config.mjs`
  - `apps/desktop/src/main.ts`
  - `apps/desktop/src/host-process.ts`
  - `apps/desktop/tests/package-kylin.spec.ts`
  - `apps/desktop/tests/linux-electron-builder.spec.ts`
  - `apps/desktop/tests/host-process.spec.ts`
- 需求：R80、R107
- 用例：无
- 方案：desktop-app-D1、desktop-app-D3、app-boot-D2
- 做完的标准：`enterprise-embed.mjs` 将 `packages/boot/app-boot/resources/default-policy.yml` 复制到 `runtime/enterprise/policy.yml`，`beforePack`/`afterPack` 校验其存在，`main.ts` 的 `runtimeResources()` 解析 `systemPolicy` 路径并由 `host-process.ts` 启动桌面 Host 时注入 `DSH_DESKTOP_SYSTEM_POLICY`（与 `app-boot-D3` / `S19` 一致），`apps/desktop/tests/package-kylin.spec.ts`、`apps/desktop/tests/linux-electron-builder.spec.ts` 与 `apps/desktop/tests/host-process.spec.ts` 全部通过。
