# 技术方案 —— desktop-app（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~desktop-app-D2~~ …`），下面写原因。

## 不变约束

遵守 [需求中的不变约束](../requirements.md#不变约束)。跨模块契约以 [共用方案](../shared/design.md) 为准；本模块只描述自身改动。

## 边界

- 这个模块管：
  - 第一批：Linux 打包注入内嵌配置 `enterprise.json`（本地未提交文件或 CI 变量，CI 优先，缺失/无效失败，确定性输出，R106、R110）；仓库不含真实值门禁与 `.gitignore` 规则（R33）；CI 打包流水线 `secrets.*` 透传与工作流回归检查（R33、R106、Q50）；桌面主进程定位内嵌配置/策略并传给 Host，以及配置缺失或损坏时的原生错误页（R110）。
  - 第二批：用户可见品牌名 `JZ_Harness_Assistant`（窗口标题、菜单与对话框文案、托盘、"关于"、DEB/AppImage `.desktop` 显示名、Web 标题，R90、R109）；保持 `productName`、`StartupWMClass`、`dsh://` 协议、数据目录和图标不变（Q24、Q30、Q39、Q42）；随包附带 `THIRD_PARTY_NOTICES.md` 并在原生"关于"面板显示上游版权、MIT 许可和文件位置（R93）。
- 这个模块不管：
  - `enterprise.json` 与 `/etc/dsh-kylin/deploy.yml` 的运行时解析与校验逻辑、系统策略语法与锁定执行（由 `app-boot` 负责）。
  - 登录 UI、模型选择器与设置页面内的"由管理员配置"样式（由 `account`、`model-access`、`client-ui` 负责）。
  - 不随包附带 `bwrap`（Q28）、不更换应用与托盘图标（Q24）、不改包名 `@deepseek-ai/*` 与安装路径 `/opt/DeepSeek Harness`（Q39）。
- 允许依赖：
  - 复用 `app-boot` 定义的 `enterprise.json` 校验规则（`shared-D4`）与默认策略文件 `packages/boot/app-boot/resources/default-policy.yml`。
  - 复用现有 `electron-builder`、Kylin Docker 构建脚本和原生 `DesktopFatalRecovery` 对话框机制。
- 这些改动要触发下游复查：
  - `resources/runtime/enterprise/enterprise.json`、`resources/runtime/enterprise/policy.yml`、`resources/THIRD_PARTY_NOTICES.md` 的资源相对路径变更（影响 `apps/desktop-host` 与 `app-boot`）。
  - `DSH_ENTERPRISE_*` CI 变量名或 `apps/desktop/enterprise.local.json` 路径变更（影响 CI 运维配置与 `verify-enterprise-embed` 门禁）。

## desktop-app-D1 desktop-app：Linux 打包注入内嵌配置与默认策略（第一批）

- 需求：R106、R110（并随包携带 R80/R107 默认策略）

### 调用链

```
打包入口：
apps/desktop/scripts/package-kylin.ts:90-136         main()
  -> resolveEnterpriseEmbedConfig(env, localPath)    apps/desktop/scripts/enterprise-embed.mjs          <- 新增
  -> writeEnterpriseEmbedResources(targetRuntimeDir) apps/desktop/scripts/enterprise-embed.mjs          <- 新增
  -> electron-builder --config linux-electron-builder.config.mjs                                        <- :126-129
    -> createLinuxElectronBuilderConfig(env)         apps/desktop/linux-electron-builder.config.mjs:23  <- 这里改
      -> beforePack() 校验 runtime/enterprise/enterprise.json（第二批 S78 追加 policy.yml）存在且合法 <- :102-109
      -> extraResources 拷贝 runtime/（含 enterprise/）进 resources/runtime/                             <- :97-100
      -> afterPack() 校验产物 resources/runtime/enterprise/enterprise.json 存在                          <- :110-131
```

### 改什么

- 新增 `apps/desktop/scripts/enterprise-embed.mjs`（参考 `apps/desktop/scripts/desktop-policy-environment.mjs:4-44` 的校验风格）：
  - **来源与优先级（R106）**：读取可选本地未提交文件 `apps/desktop/enterprise.local.json`（若存在）和环境变量 `DSH_ENTERPRISE_AUTH_BASE`、`DSH_ENTERPRISE_GATEWAY_BASE`、`DSH_ENTERPRISE_CLIENT_KEY`、可选 `DSH_ENTERPRISE_MODELS_JSON`（JSON 数组字符串，供 CI/Docker 容器无宿主机文件依赖直传）及可选 `DSH_ENTERPRISE_MODELS_FILE`（本地文件路径）。按字段合并：环境变量非空（`trim() !== ''`）时覆盖本地文件同名字段（其中 `DSH_ENTERPRISE_MODELS_JSON` 优先于 `DSH_ENTERPRISE_MODELS_FILE`，再优先于本地文件的 `models`）；空字符串按"未提供"处理（`desktop-app-T1`、`desktop-app-T2`、`desktop-app-T12`）。
  - **校验与 fail-loud（R110）**：与 `shared-D4` 保持完全一致的字段规则——`authBase` 与 `gatewayBase` 必须是 `https:` URL 且不含用户信息/查询/片段；`clientKey` 非空；`models`（若提供）逐项校验；拒绝 `defaultModel` 等未知字段。任一必填项缺失或非法即抛出包含缺失/错误字段名的错误，且错误消息（含 JSON 解析异常）严禁输出 `clientKey` 原文或片段，导致 `package-kylin.ts` 在调用 `electron-builder` 之前以非 0 退出、不产出安装包（`desktop-app-T3`）。
  - **确定性写出（`desktop-app-T4`、`desktop-app-T5`）**：写出到架构独立的制备目录 `join(paths.runtime, 'enterprise', 'enterprise.json')`（不修改工作区已跟踪文件，也不在源码树留下临时文件），键固定按 `schema`、`authBase`、`gatewayBase`、`clientKey`、`models`（仅当存在）顺序，2 空格缩进、末尾单个换行符，权限 `0o644`；第二批接入系统策略后（步骤 `S78`），再将 `packages/boot/app-boot/resources/default-policy.yml` 一并复制到 `join(paths.runtime, 'enterprise', 'policy.yml')`。
- 修改 `apps/desktop/scripts/package-kylin.ts:96-135` 与 `apps/desktop/scripts/smoke-runtime.ts:37-40`：
  - 在 `prepare:dsh` 之后、`smokePreparedRuntime` 与 `electron-builder` 之前调用 `writeEnterpriseEmbedResources(paths.runtime, environment, join(APP_ROOT, 'enterprise.local.json'))`。
  - 在 `smoke-runtime.ts` 启动 `DesktopHostProcess` 与打包态 `cli.js` 时，第一批传入 `join(resourcesRuntime, 'enterprise', 'enterprise.json')`（`DSH_DESKTOP_ENTERPRISE_CONFIG`），第二批（`S78`）同步传入 `join(resourcesRuntime, 'enterprise', 'policy.yml')`（`DSH_DESKTOP_SYSTEM_POLICY`），确保打包期 `smokePreparedRuntime` 冒烟自洽通过。
- 修改 `apps/desktop/linux-electron-builder.config.mjs:102-131`：
  - `extraResources`（`:97-100`）已包含 `{ from: runtime, to: 'runtime' }`，因此 `runtime/enterprise/enterprise.json`（以及第二批新增的 `runtime/enterprise/policy.yml`）自动同时进入 DEB 与 AppImage。
  - `beforePack`（`:102-109`）与 `afterPack`（`:110-131`）第一批校验 `enterprise.json` 已被正确写入且合法，第二批（`S78`）追加 `policy.yml` 存在性校验，防止绕过 `package-kylin.ts` 直接调用 `electron-builder` 产出缺少内嵌资源的安装包。
- 没动的相关模块和原因：不改动 macOS/Windows 的 `desktop-policy-environment.mjs` 与打包脚本（一期非目标）。

### 契约

- 接口：环境变量名固定为 `DSH_ENTERPRISE_AUTH_BASE`、`DSH_ENTERPRISE_GATEWAY_BASE`、`DSH_ENTERPRISE_CLIENT_KEY`、`DSH_ENTERPRISE_MODELS_JSON`（优先）、`DSH_ENTERPRISE_MODELS_FILE`；本地文件固定为 `apps/desktop/enterprise.local.json`；打包产物路径固定为 `resources/runtime/enterprise/enterprise.json` 和 `resources/runtime/enterprise/policy.yml`（引用 `shared-D4`）。

### 数据与迁移

无用户数据迁移；产物新增只读静态资源文件。

## desktop-app-D2 scripts / CI：仓库不含真实值门禁与 CI 透传检查（第一批）

- 需求：R33、R106、R110（Q50）

### 调用链

```
静态门禁（R33）：
scripts/run-gates.ts:384-401                 ciSharedStaticGates()                       <- 注册 verify-enterprise-embed
  -> scripts/verify-enterprise-embed.ts      verifyEnterpriseEmbed(root)                 <- 新增

CI 打包透传（R33、R106、R110）：
.github/workflows/kylin-package.yml:119-129  Test, package and verify native runtime     <- 仓库根目录工作流（enterprise/ 同步副本对应 :79-87），env 从 secrets.* 读取 + docker run --env 透传
  -> scripts/kylin-ci.mjs:118-171            build(inputs)                               <- 打包前预检三项环境变量非空，再执行 package:kylin:${arch}

工作流回归检查（Q50）：
scripts/kylin-package-workflow.spec.ts       解析 .github/workflows/kylin-package.yml    <- 新增（desktop-app-T31、T32）
```

### 改什么

- **`.gitignore`（`.gitignore:2-5`）**：紧随 `apps/desktop/.env.macos` 增加 `apps/desktop/enterprise.local.json`，确保本地打包配置永远不会被 `git status` 误提交（`desktop-app-T7`）。
- **R33 静态门禁 `scripts/verify-enterprise-embed.ts`**，注册到 `package.json` 脚本和 `scripts/run-gates.ts:384-401` 的 `ciSharedStaticGates()`：
  - 只扫描 `git ls-files` 返回的已跟踪文件（忽略 `.gitignore` 中的本地文件，`desktop-app-T7`）。
  - 拒绝任何已跟踪的 `enterprise.local.json` 或 `enterprise.json`（除允许的带 `.example` 后缀或明确夹具目录外）。
  - 扫描配置与 YAML/JSON/源码文件：凡出现 `authBase`/`gatewayBase`/`DSH_ENTERPRISE_*`/`clientKey` 赋值且值不属于允许占位（`*.intra.test`、`*.example.test`、`<REDACTED>`、`k-` 测试假 key），门禁失败并输出文件路径与行号；输出中对疑似 key 值做脱敏掩码，不回显原文（`desktop-app-T6`、`desktop-app-T8`）。
- **CI 双工作流同步透传与打包后冒烟适配**：
  - **同步更新双工作流**：
    1. 子树工作流 `enterprise/.github/workflows/kylin-package.yml:79-87`：在 `Test, package and verify native runtime` 步骤的 `env:` 中从 `secrets.*` 注入 `DSH_ENTERPRISE_AUTH_BASE`、`DSH_ENTERPRISE_GATEWAY_BASE`、`DSH_ENTERPRISE_CLIENT_KEY` 与可选 `DSH_ENTERPRISE_MODELS_JSON`，并在 `docker run` 命令中为这四项各加 `--env`（使用 `DSH_ENTERPRISE_MODELS_JSON` 避免容器内宿主机文件路径 `ENOENT`）。
    2. 仓库根工作流 `.github/workflows/kylin-package.yml:119-129`（支持 `inputs.edition` 选择 `enterprise` 或 `0.2.1-rc.5`）：同样从 `secrets.*` 映射上述四个环境变量并在 `docker run` 中透传（`kylin-ci.mjs` 仅在企业版分支做强预检，不影响 `0.2.1-rc.5` 构建）。
  - `scripts/kylin-ci.mjs:118-127`：在 `build(inputs)` 执行 `install` 与 `package:kylin:${arch}` 之前先调用 `resolveEnterpriseEmbedConfig(process.env, ...)` 做预检；缺失或空字符串立即报错点名字段并以非 0 退出，避免耗时的构建流程空转（`desktop-app-T11`、`desktop-app-T12`、`desktop-app-T13`）。日志中不打印 `DSH_ENTERPRISE_CLIENT_KEY`。
  - **打包产物 GUI 与原生冒烟适配**：
    - `apps/desktop/scripts/smoke-kylin-native.mjs:245-250`：企业版全新测试目录（未持刷新令牌）启动后渲染的是企业登录门禁界面（`[data-enterprise-signin-gate]`）而非直接暴露未登录工作区（`[data-conversation-content]`）；更新可见窗口就绪断言为等待 `[data-enterprise-signin-gate]`（或已注入测试会话时的工作区）可见并完成 3 次 X11 尺寸缩放截图校验，第二批（`S78`）同时断言解包/安装目录内 `resources/runtime/enterprise/policy.yml` 存在且生效（`app-boot-T11`）。
    - `apps/web/tests/local-plugin-install.e2e.ts:57-75`（被 `kylin-ci.mjs gui` 与 `deb-gui` 调用）：在测试临时目录 `this.world` 生成合法的测试夹具 `enterprise.json`（通过 `DSH_DESKTOP_ENTERPRISE_CONFIG` 传入，并在测试目录预置有效登录态夹具），确保插件安装 E2E 在企业登录门禁启用后仍端到端通过。
- **工作流回归单测 `scripts/kylin-package-workflow.spec.ts`（Q50）**：
  - 导出纯检查函数 `verifyKylinPackageWorkflow(yamlText)`：同时校验 `enterprise/.github/workflows/kylin-package.yml` 与（当外层单仓根 `.github/workflows/kylin-package.yml` 存在时）仓库根工作流，定位 `docker run` 打包步骤，断言三项必填 `DSH_ENTERPRISE_*`（及可选 `DSH_ENTERPRISE_MODELS_JSON`）均在 `env` 中引用 `secrets.*`、均在 `docker run` 中有对应 `--env`、工作流全文不含明文 URL 或 key（`desktop-app-T31`）；并用删掉 `--env` 和写成明文 URL 的两份修改副本断言检查均准确失败并点名原因（`desktop-app-T32`）。

### 契约

- 接口：门禁脚本 CLI 遵循 `scripts/verify-*.ts` 约定（退出码 0 通过，非 0 失败并打印违规列表）。

### 数据与迁移

无数据变更。

## desktop-app-D3 desktop-app：主进程内嵌配置预检、可重复重试错误页与路径传递（第一批 `S63`；第二批 `S78` 追加策略路径）

- 需求：R110（第一批 `S63`）；R80、R107（第二批 `S78` 追加 `DSH_DESKTOP_SYSTEM_POLICY`）

### 调用链

```
桌面启动：
apps/desktop/src/main.ts:254-271             runtimeResources()          <- 第一批 S63 增 enterpriseConfig；第二批 S78 增 systemPolicy
  -> apps/desktop/src/main.ts                主进程启动 Host 前直接调用 readEnterpriseConfig({ embeddedPath, deployPath }) 预检 <- 新增
    -> 预检失败：进程内循环展示原生错误框（退出 / 重试 / 获取诊断报告），0 个 Host 子进程启动，重试直接重读磁盘文件
    -> 预检通过：apps/desktop/src/host-process.ts:209-224  DesktopHostProcess.start() <- 传 DSH_DESKTOP_ENTERPRISE_CONFIG（第二批 S78 追加 DSH_DESKTOP_SYSTEM_POLICY）
      -> apps/desktop-host/src/index.ts:30-38  读取内嵌配置/策略（兜底：若启动间隙损坏发 IPC { type: 'fatal', errorKind: 'enterprise-config', ... }）
        -> apps/desktop/src/host-process.ts:16-21,64-85  FatalEvent 保留 errorKind/code/path/field
```

### 改什么

- **`runtimeResources()`**（`apps/desktop/src/main.ts:254-271`）：
  - 第一批（`S63`）：在 `RuntimeResources` 接口新增 `readonly enterpriseConfig: string`；打包态（`app.isPackaged === true`）解析为 `join(process.resourcesPath, 'runtime', 'enterprise', 'enterprise.json')`，开发态（`!app.isPackaged`）支持 `process.env.DSH_DESKTOP_ENTERPRISE_CONFIG` / `apps/desktop/enterprise.local.json`。
  - 第二批（`S78`）：追加 `readonly systemPolicy: string`；打包态解析为 `join(process.resourcesPath, 'runtime', 'enterprise', 'policy.yml')`，开发态支持 `process.env.DSH_DESKTOP_SYSTEM_POLICY` / `packages/boot/app-boot/resources/default-policy.yml`。
- **主进程前置预检与进程内可重复重试错误页**（`apps/desktop/src/main.ts`、`apps/desktop/src/startup-error.ts`、`apps/desktop/src/locale.ts:83-96`）：
  - 在 `main.ts` 创建并启动 `DesktopHostProcess` **之前**，由主进程直接调用 `@deepseek-ai/dsh-app-boot` 的 `readEnterpriseConfig({ embeddedPath: resources.enterpriseConfig, deployPath: process.env.DSH_ENTERPRISE_DEPLOY_PATH ?? '/etc/dsh-kylin/deploy.yml' })`。
  - 若抛出 `EnterpriseConfigError`（含文件 0 字节、缺失、JSON 语法损坏、非 `https:` URL 或 `deploy.yml` 越权字段），主进程不锁死 `DesktopFatalRecovery` 的单次 `this.reported` 标志，也不调用 `app.relaunch()`，而是进入专用的进程内循环对话框 `runEnterpriseConfigErrorLoop`：
    - 展示专属多语言文案："企业配置缺失或无效，请联系管理员重新获取安装包"（仅提供"退出"、"重试"、"获取诊断报告"按钮，不显示"禁用第三方插件"），且 `detail` 与诊断报告经 `readEnterpriseConfig` 固定脱敏消息和 `redact` 双重清洗，绝不含任何 `clientKey` 原文或片段，不打开空白工作区或空模型列表（`desktop-app-T17`、`desktop-app-T18`）。
    - 用户点击"重试"时，在当前主进程内直接重新读取磁盘上的 `enterprise.json` 与 `deploy.yml`：若依然损坏，**0 个 Host 子进程被启动**并继续停留在错误页；若管理员已修复 `/etc/dsh-kylin/deploy.yml`，重试立即通过并启动唯一的 `DesktopHostProcess`（`desktop-app-T19`）。单实例锁保持现有 `app.requestSingleInstanceLock()` 机制（`desktop-app-T20`）。
- **`DesktopHostProcess` 透传与 `FatalEvent` 兜底扩展**（`apps/desktop/src/host-process.ts:16-21,64-85,195-260`）：
  - 第一批（`S63`）：`DesktopHostProcess` 接收 `enterpriseConfig` 路径并写入子进程 `env.DSH_DESKTOP_ENTERPRISE_CONFIG`（`desktop-app-T16`）；同时在 `FatalEvent` 接口与 `isDesktopHostEvent` 校验中保留可选 `errorKind?: 'enterprise-config'`、`code?: string`、`path?: string`、`field?: string`，防止预检通过后极窄时间窗内文件变化时信息丢失。
  - 第二批（`S78`）：追加接收 `systemPolicy` 路径并向子进程 `env` 注入 `DSH_DESKTOP_SYSTEM_POLICY`（与 `app-boot-D3` 全链路统一环境变量名，不在第一批 `S63` 注入）。
- 没动的相关模块和原因：一般运行期致命崩溃仍走原有单次幂等的 `DesktopFatalRecovery.report()`（`apps/desktop/src/fatal-recovery.ts:70`），互不干扰。

### 契约

- 接口：主进程与 `desktop-host` 之间通过环境变量 `DSH_DESKTOP_ENTERPRISE_CONFIG`（第一批 `S63`）与 `DSH_DESKTOP_SYSTEM_POLICY`（第二批 `S78`）传递绝对路径；`FatalEvent` IPC 协议向后兼容扩展 `errorKind?: 'enterprise-config'`。

### 数据与迁移

无数据变更。

## desktop-app-D4 desktop-app / client-build：用户可见品牌改名与内部标识保留（第二批）

- 需求：R90、R109

### 调用链

```
桌面界面文案与托盘：
apps/desktop/src/locale.ts:53-102            全部 8 个内置语种字典中的品牌显示名   <- 改为 JZ_Harness_Assistant
apps/desktop/src/tray.ts:30-40               DesktopTray.relabel() 读 messages.aboutProduct  <- 自动生效
apps/desktop/src/main.ts:1131-1138           app.setAboutPanelOptions + win32 showAbout()    <- 改为 JZ_Harness_Assistant

Web 页面标题与侧边栏左上角品牌名：
scripts/client-build-environment.ts:20-23    OFFICIAL_CLIENT_BUILD_ENVIRONMENT.DSH_CLIENT_TITLE <- 改为 JZ_Harness_Assistant
apps/web/vite.config.ts:15,28 & index.html:12 DEFAULT_CLIENT_TITLE / <title>                <- 改为 JZ_Harness_Assistant
packages/client/locale/src/locales/*.ts      brand.localBuild                              <- 改为 JZ_Harness_Assistant
packages/client/ui-brand-official/src/client/Brand.tsx:17-19  OfficialBrandName 文字商标   <- 改为 JZ_Harness_Assistant（保留 FishLogo 鲸鱼图标）

Linux .desktop 快捷方式与包摘要：
apps/desktop/electron-builder.yml:14-15               linux.synopsis / description         <- 改为 JZ_Harness_Assistant
apps/desktop/linux-electron-builder.config.mjs:56-69  linux/appImage desktop.entry Name & Comment <- 改为 JZ_Harness_Assistant
apps/desktop/src/appimage-shortcut.ts:87-90           Name=JZ_Harness_Assistant            <- 这里改，StartupWMClass 与 MimeType 不变

保持不变的内部标识（R109、Q30、Q39、Q42）：
apps/desktop/electron-builder.yml:2-5                 appId / productName: DeepSeek Harness / executableName: deepseek-harness  <- 不改
apps/desktop/src/main.ts:1484                         app.setAsDefaultProtocolClient('dsh')  <- 不改
apps/desktop/src/linux-distribution.ts:39             StartupWMClass=deepseek-harness-appimage <- 不改
```

### 改什么

- **界面、侧边栏文字商标与全路径 Web 标题（R90）**：
  - `apps/desktop/src/locale.ts`（全部 8 个内置语种字典：`en-US`、`zh-CN`、`zh-TW`、`ja-JP`、`ko-KR`、`es-ES`、`fr-FR`、`de-DE`）：将所有用户可见的品牌名项（`aboutMenu`、`aboutProduct`、`hideApplication`、`quitApplication`、`openApplication`、`quitTitle`、`linuxCloseTitle`、`startupFailed`、`welcomeTitle`、`welcomeBrand`、`welcomeTaglineBrand` 等）统一替换为 `JZ_Harness_Assistant`；缺少特定语言时仍按既有机制回退到 `en-US`，确保不会出现空串或旧品牌名（`desktop-app-T21`、`desktop-app-T23`）。
  - `apps/desktop/src/tray.ts:34` 已读取 `messages.aboutProduct`、`messages.openApplication`、`messages.quitApplication`，随字典更新自动生效，图标路径 `options.iconPath` 不改（Q24）。
  - **侧边栏左上角品牌名**：`packages/client/ui-brand-official/src/client/Brand.tsx:9-19` 保持 `OfficialBrandMark`（`<FishLogo size={size} />` 鲸鱼图标，Q24）不变，将 `OfficialBrandName` 从硬编码绘制 `"deepseek HARNESS"` 的 SVG `<BrandWordmark includeMark={false} />` 改为渲染文本商标 `'JZ_Harness_Assistant'`，使工作区左上角不再残留 `deepseek HARNESS`。
  - **官方与本地构建 Web 标题统一**：同时将 `scripts/client-build-environment.ts:22` 的 `DSH_CLIENT_TITLE`、`apps/web/vite.config.ts:15,28` 的 `DEFAULT_CLIENT_TITLE`、`apps/web/index.html:12` 的初始 `<title>` 以及 `packages/client/locale/src/locales/*.ts` 的 `'brand.localBuild'` 统一更新为 `'JZ_Harness_Assistant'`，确保无论 `build:official` 还是本地 `dsh web` / 未签名构建均显示 `JZ_Harness_Assistant`（`desktop-app-T21`）。
  - 同步更新受品牌文案影响的既有单测与快照基线（`packages/client/ui-brand-official/tests/browser-plugin.client.spec.tsx`、`apps/desktop/tests/pack-local-packages.spec.ts`、`apps/desktop/tests/fatal-recovery.spec.ts`、`apps/web/tests/built-boot.expected.e2e.ts` 等）。
- **`.desktop` 显示名与包描述（R109）**：
  - `apps/desktop/electron-builder.yml:14-15`：将 `linux.synopsis` 与 `linux.description` 中的 `DeepSeek Harness` / `DeepSeek` 更新为 `JZ_Harness_Assistant`（使生成的 `.desktop` `Comment=` 与 `dpkg -I` 描述不再残留旧品牌名），同时保持 `:3` 的 `productName: DeepSeek Harness` 不变。
  - `apps/desktop/linux-electron-builder.config.mjs:56-69`：在 `linux.desktop.entry` 与 `appImage.desktop.entry` 均设置 `Name: 'JZ_Harness_Assistant'` 及匹配的 `Comment`，同时保持 `StartupWMClass: 'deepseek-harness-appimage'` 与 `protocols: [{ name: 'JZ_Harness_Assistant', schemes: ['dsh'] }]`（`dsh://` scheme 不变）。
  - `apps/desktop/src/appimage-shortcut.ts:87-90`：将 `Name=DeepSeek Harness (AppImage)` 改为 `Name=JZ_Harness_Assistant`，保留 `StartupWMClass=deepseek-harness-appimage`、`MimeType=x-scheme-handler/dsh;` 与原有 `desktopPath` 文件名和 `OWNERSHIP` 标记，这样旧版已生成的快捷方式会被原地原子覆盖，不会留下第二个重复图标（`desktop-app-T26`、`desktop-app-T28`、`desktop-app-T29`）。
- **明确不改的项（Q24、Q30、Q39、Q42）**：
  - `apps/desktop/electron-builder.yml:3` 的 `productName: DeepSeek Harness`、`appId`、`executableName: deepseek-harness`、`deb.packageName: deepseek-harness` 保持不变，保证 Electron `userData` 目录与 `/opt/DeepSeek Harness` 安装路径不变，旧版升级后会话与设置全部保留（`desktop-app-T22`、`desktop-app-T27`）。
  - 图标文件 `apps/desktop/resources/icon-windows.png` 及托盘图标不变（Q24）。

### 契约

- 接口：无外部协议或数据目录变更；`dsh://open` 协议处理器与 `StartupWMClass` 保持兼容。

### 数据与迁移

无数据迁移，直接就地升级兼容。

## desktop-app-D5 desktop-app：随包许可声明与原生"关于"面板（第二批）

- 需求：R93

### 调用链

```
打包：
apps/desktop/linux-electron-builder.config.mjs:97-100  extraResources  <- 加入仓库根目录 THIRD_PARTY_NOTICES.md -> resources/THIRD_PARTY_NOTICES.md

运行时：
apps/desktop/src/main.ts:1120-1127                     app.setAboutPanelOptions(...)  <- 这里改
```

### 改什么

- 在 `apps/desktop/linux-electron-builder.config.mjs:97-100` 的 `extraResources` 中新增 `{ from: join(APP_ROOT, '..', '..', 'THIRD_PARTY_NOTICES.md'), to: 'THIRD_PARTY_NOTICES.md' }`，并在 `afterPack` 中校验该文件存在。
- 在 `apps/desktop/src/main.ts:1131-1138` 更新 `app.setAboutPanelOptions(...)`，**并同步更新 `main.ts` 中的自定义 `showAbout()` 对话框**（使 Linux/macOS 原生面板与 Windows/跨平台单测调用的 `showAbout()` 输出完全一致）：
  - `applicationName`: `'JZ_Harness_Assistant'`（R90）。
  - `applicationVersion`: `app.getVersion()`。
  - `copyright` / 对话框详情：`'Copyright © 2026 DeepSeek AI (MIT License)'`，并附带 `THIRD_PARTY_NOTICES.md` 的实际路径（打包态为 `join(process.resourcesPath, 'THIRD_PARTY_NOTICES.md')`，开发态为仓库根路径），确保任何平台每次打开"关于"面板均展示一致的上游版权、MIT 许可声明与许可文件位置（R93、`desktop-app-T24`）。
- 没动的相关模块和原因：按 Q29 不新做自定义前端"关于"页，直接复用 Electron 原生"关于"面板；不涉及 bubblewrap 许可（Q28）。

### 契约

- 接口：安装包内 `resources/THIRD_PARTY_NOTICES.md` 只读存在。

### 数据与迁移

无数据变更。

## desktop-app-D6 desktop-app：客户端产品文件与标识更名 deepseek-harness → jz-harness（变更请求 2026-12-12 追加）

- 需求：R126、R127、R128

### 调用链

```
包名与产物文件名：
apps/desktop/electron-builder.yml:3-5,21      productName / executableName / deb.packageName   <- 改为 jz-harness 系命名（productName 决定 /opt 安装目录）
apps/desktop/linux-electron-builder.config.mjs:55,70    deb / linux artifactName 模板                  <- deepseek-harness_… 与 deepseek-harness-… 改 jz-harness 系
apps/desktop/linux-electron-builder.config.mjs:149-153  afterPack 可执行文件与 .bin 链接              <- jz-harness 启动器 + jz-harness.bin 主可执行文件
scripts/kylin-ci.mjs:234 / scripts/kylin-portable.mjs          产物清单与便携包 .tar.gz 命名 <- 跟随新 AppImage 文件名

桌面入口与展示名：
apps/desktop/electron-builder.yml:13-15 与 config.mjs:56-69  .desktop Name/Comment 与包 synopsis <- JZ Harness / 机载Harness办公助手
apps/desktop/src/locale.ts                  8 语种品牌显示名（含 tray、关于面板）                <- JZ Harness（中文 机载Harness办公助手）
apps/desktop/scripts/portable/entry.desktop / launch.sh / scripts/linux-launcher.sh  便携包入口与启动器 <- 新展示名与新文件名

StartupWMClass（随桌面入口一并更名，保证任务栏窗口与启动器配对）：
apps/desktop/electron-builder.yml:3-4 与 config.mjs:83、appimage-shortcut.ts:90  DEB StartupWMClass=jz-harness；AppImage StartupWMClass=jz-harness-appimage

保持不变的内部标识（R127）：
appId: com.deepseek.harness.desktop、dsh:// 协议、DSH_* 环境变量、@deepseek-ai/* npm 作用域（含 apps/desktop/package.json name: @deepseek-ai/dsh-desktop，即 Electron app.name/userData 基础）、dsh CLI、dsh-enterprise-server:0.1.1-offline 镜像标签、enterprise.json / systemPolicy 字段  <- 不改
```

### 改什么

- **包文件名与安装目录（R126）**：`electron-builder.yml` 的 `productName`、`executableName`、`deb.packageName` 与 `linux.artifactName`，以及 `linux-electron-builder.config.mjs` 中带发行修订号的 `deb.artifactName` / `linux.artifactName` 模板统一改为 `jz-harness` 系命名，使产物为 `jz-harness-<版本>-<架构>.AppImage`、`jz-harness_<版本>_<架构>.deb` 与 `jz-harness-<版本>-<架构>.AppImage.tar.gz`，DEB 安装目录随 `productName` 变为 `/opt/jz-harness`；`afterPack` 中的启动器脚本命名为 `jz-harness`、原 Electron 二进制及其 `.bin` 链接命名为 `jz-harness.bin`；`scripts/kylin-ci.mjs` 的产物清单与 `scripts/kylin-portable.mjs` 的便携包命名同步跟随，相关单测快照同步更新（`apps/desktop/tests/linux-electron-builder.spec.ts` 等）；`StartupWMClass` 随桌面入口一并更新（DEB `jz-harness`、AppImage `jz-harness-appimage`，`linux-electron-builder.spec.ts:142,152` 有断言），保证任务栏窗口与启动器配对。
- **桌面入口与展示名（R127）**：`.desktop` 的 `Name`/`Comment`、包 synopsis/description、启动器、窗口标题与"关于"面板统一显示 `JZ Harness`（中文显示名 `机载Harness办公助手`），替换 desktop-app-D4 阶段的 `JZ_Harness_Assistant` 显示名；便携包 `entry.desktop`、`launch.sh`（`DeepSeek Harness.desktop` 启动器与图标文件名）与 AppImage"添加到应用菜单"注册同步改为新名称——新入口写为 `jz-harness-appimage.desktop`，同时自动清理带 `X-DeepSeek-Harness-AppImage=true` 标记的旧 `deepseek-harness-appimage.desktop` 入口，不残留重复菜单项。
- **明确不改的项（R127）**：`appId: com.deepseek.harness.desktop`、`dsh://` 协议、`DSH_*` 环境变量与 secrets、`@deepseek-ai/*` npm 作用域（含包名 `@deepseek-ai/dsh-desktop`，Electron `app.name` 与 `userData` 随之不变）、`dsh` CLI、`dsh-enterprise-server:0.1.1-offline` 服务端镜像标签、`enterprise.json` 与 `systemPolicy` 字段、`deepseek-harness-enterprise` 仓库名全部保持不变（协议沿用 R109；`productName`/`executableName`/`StartupWMClass` 随更名一并更新，见上）。
- 没动的相关模块和原因：`packages/`、`scripts/` 的源码与流水线改动由并行工作流交付；本节只定命名契约与验收口径。

### 契约

- 接口：`dsh://open` 协议处理器与 `~/.dsh`（`$DSH_HOME`）数据根不变；`productName`/`executableName`/`StartupWMClass` 随用户可见文件名、安装目录与展示名一并变更，Electron `userData`（取自包名 `@deepseek-ai/dsh-desktop`）位置不变。

### 数据与迁移

核心 `dsh` 用户数据（profile、会话、凭证）位于 `~/.dsh`，与包名无关，升级后完整保留、无需重新登录；Electron 的 `app.name` 取自包内 `apps/desktop/package.json` 的 `name`（`@deepseek-ai/dsh-desktop`，未更名），因此 `userData` 目录（Linux 下 `~/.config/@deepseek-ai/dsh-desktop`）位置不变，窗口状态等本地界面偏好照常保留。随更名实际迁移的两个用户目录：语音模型缓存 `~/.local/share/deepseek-harness/voice/<deb|appimage>` 迁移到 `~/.local/share/jz-harness/voice/<deb|appimage>`（离线预置过语音模型的终端需复制/移动或重新预置），兼容模式（默认目录不可写时）的便携数据回退目录由 `.deepseek-harness-data` 更名为 `.jz-harness-data`；AppImage"添加到应用菜单"自动清理带 `X-DeepSeek-Harness-AppImage=true` 标记的旧 `deepseek-harness-appimage.desktop` 入口。旧包（revision 6）与新包（revision 7+）的 DEB 互为独立包，升级指引见 `docs/kylin/enterprise-gateway-harness-jz.md`（R128）。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 打包注入的内嵌配置存放位置 | A 放入 `resources/runtime/enterprise/enterprise.json`（走现有 `extraResources`）；B 注入 `package.json` 的 `extraMetadata` | A | 文件独立、可直接被 `app-boot` 的 `readEnterpriseConfig` 同步读取和做字节级确定性校验，且不污染 Electron `package.json` 元数据 | R106、R110 |
| 保持 `productName` 不变而只改显示名 | A 保留 `productName: DeepSeek Harness`，只改 UI 文案、Web 标题和 `.desktop` 的 `Name`；B 把 `productName` 改成 `JZ_Harness_Assistant` 并做 userData 迁移 | A | 按 Q42 避免 Electron 改变默认 `userData` 目录与 `/opt/DeepSeek Harness` 路径，零迁移风险，已装用户升级后会话和设置自动保留 | R90、R109 |
| 校验工作流是否透传 CI secrets 的方式 | A 新增纯静态单测 `scripts/kylin-package-workflow.spec.ts` 解析 `.github/workflows/kylin-package.yml`；B 只靠人工在 GitHub Actions 触发真实打包验证 | A | 按 Q50 在本地与 PR 阶段即可捕获漏加 `--env` 或误写明文地址的回归，无需消耗真实 CI secrets 和打包机器 | R33、R106、R110 |
| 内嵌配置损坏时的前端提示 | A 复用桌面主进程原生 `DesktopFatalRecovery` 错误对话框；B 启动空白渲染页展示 Web 错误页 | A | 配置损坏发生在 Host 监听端口之前，原生对话框不依赖 Host/Web 资源，能可靠提示"请联系管理员"且支持重试 | R110 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| 打包期 HTTPS 环境变量校验模式 | `apps/desktop/scripts/desktop-policy-environment.mjs:4-44` | 参考并新写 | 现有脚本绑定自动更新 `origin` 与 `feishu-test` 语义，企业内网配置需合并本地文件与 CI 变量并允许路径前缀（`/auth`、`/v1`） |
| 打包资源拷贝与权限归一 | `extraResources` 与 `normalizeLinuxPackagePermissions`（`apps/desktop/linux-electron-builder.config.mjs:97-111`） | 复用 | — |
| 桌面致命错误恢复对话框 | `DesktopFatalRecovery`（`apps/desktop/src/fatal-recovery.ts:52-95`） | 复用 | — |
| 原生"关于"面板 | `app.setAboutPanelOptions`（`apps/desktop/src/main.ts:1120-1127`） | 复用 | — |
| 静态门禁调度 | `ciSharedStaticGates`（`scripts/run-gates.ts:384-401`） | 复用 | — |
| 仓库敏感内嵌值检查与工作流 YAML 校验 | 无 | 新写 | 搜过 `scripts/verify-*.ts`，无针对企业内嵌地址/key 及 `kylin-package.yml` `--env` 透传的检查 |

## 可观测性

值班或发布工程师排查打包与桌面启动问题时会问的 3 个问题：

1. CI 打包失败，是因为漏配了哪个 `DSH_ENTERPRISE_*` secret，还是地址格式不合法？
2. 某终端启动桌面端弹出错误页，是内嵌配置文件缺失/损坏，还是其他 Host 崩溃？
3. 有人不小心把真实内网地址或 `enterprise.local.json` 提交进仓库了吗？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `kylin-ci.mjs build` 与 `package-kylin.ts` 打包预检错误（点名缺失或非法字段名，严禁打印 `clientKey`） | 日志 | 问题 1 | `scripts/kylin-ci.mjs:118`、`apps/desktop/scripts/enterprise-embed.mjs` | R106、R110 |
| `DesktopFatalRecovery` 诊断报告与原生错误页专属标题（区分 `errorKind === 'enterprise-config'`，脱敏 `clientKey`） | 日志 | 问题 2 | `apps/desktop/src/fatal-recovery.ts:70-95`、`apps/desktop/src/host-process.ts:242` | R110 |
| `verify-enterprise-embed` CI 门禁与 `kylin-package-workflow.spec.ts` 单测（报出违规文件路径、行号或缺失 `--env` 项，不回显 key） | 日志 | 问题 1、问题 3 | `scripts/verify-enterprise-embed.ts`、`scripts/kylin-package-workflow.spec.ts` | R33、R106 |

### 告警：无独立线上指标告警

桌面端在内网离线运行，不上报线上监控指标（遵守 R61、R62）。打包与仓库合规问题由 CI 预检、`verify-enterprise-embed` 门禁及 `kylin-package-workflow.spec.ts` 阻断发布（上线前通过 `desktop-app-T8` 与 `desktop-app-T32` 人工造错验证门禁与测试必会失败）。

## 没定、但不改结构的点

- `DesktopFatalRecovery` 展示企业配置错误页时的中英文具体措辞细节（核心语义固定为"请联系管理员"，且不显示 `clientKey`）。
- `apps/desktop/enterprise.local.example.json` 示例文件是否附带字段注释说明（仅使用 `*.intra.test` 与 `<REDACTED>` 占位）。
