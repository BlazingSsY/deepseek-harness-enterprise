# 技术方案 —— desktop-app（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~desktop-app-D2~~ …`），下面写原因。

## 不变约束

1. R13：上游模型 key 只保存在内网服务器上，任何返回给客户端的响应、安装包和客户端本地文件里都不出现（PRD §5.3）（落实：由 `enterprise-server` 落实，`desktop-app-D1` 打包注入的 `enterprise.json` 只包含认证地址、网关地址、内置 key 和可选能力清单，不接受上游 key；验证：`desktop-app-T1`、`desktop-app-T3`）
2. R11：网关只受理同时带有合法用户令牌和内置 key 的请求，只带内置 key 的请求一律拒绝（PRD §5.3、§11）（落实：由 `enterprise-server` 和 `intranet-gateway` 落实，本模块只负责在打包时把内置 key 注入安装包；验证：`desktop-app-T1`）
3. R23：客户端不把密码写入磁盘或日志，本机只保存刷新令牌（PRD §5.2、§11）（落实：由 `account` 落实，本模块不接触密码与刷新令牌；验证：见 `account` 测试计划）
4. R15：用户只能看到和使用可见范围内的模型，越权请求被后台拒绝（PRD §5.2、§5.5；Q3）（落实：由 `enterprise-server` 落实，本模块打包注入不写入任何默认模型；验证：`desktop-app-T3`）
5. R33：仓库中提交的文件不含真实的认证地址、网关地址和内置 key（PRD §5.3）（落实：`desktop-app-D1`、`desktop-app-D2`；验证：`desktop-app-T2`、`desktop-app-T6`–`desktop-app-T10`、`desktop-app-T11`、`desktop-app-T31`、`desktop-app-T32`）
6. R34：用户界面不显示、不要求填写网关地址和 key（PRD §5.3）（落实：由 `model-access` 与 `app-boot` 落实，`desktop-app-D3` 在错误页中也严禁回显内置 key；验证：`desktop-app-T18`）
7. R61：全新安装后使用登录、对话、工具调用的全过程不访问任何公网地址（PRD §5.1）（落实：由 `app-boot` 与 `desktop-app-D1` 随包附带内嵌配置和默认策略共同保障；验证：见 `app-boot-T53`）
8. R74：发布的桌面、Web、headless 组合中没有 `danger-full-access` 权限预设，任何途径都选不到它（PRD §6.1；Q36）（落实：由 `tool-execution` 与 `app-boot` 落实，本模块随包打入默认策略；验证：见 `tool-execution` 与 `app-boot` 测试计划）
9. R83：被系统策略锁定的字段，用户的 profile、home 补丁和 `--patch` 都改不了（PRD §6.2）（落实：由 `app-boot` 落实，`desktop-app-D1` 将默认策略打入安装包、`desktop-app-D3` 由主进程把策略路径传给 Host；验证：见 `app-boot-T11`、`app-boot-T21`）
10. R100：一期改动不改变 agent 循环与会话事件格式，升级前保存的会话在新版本中照常打开（PRD §1.3）（落实：`desktop-app-D4` 保持 `productName`、`StartupWMClass`、`dsh://` 协议与用户数据目录不变，升级后原有会话与设置仍在；验证：`desktop-app-T22`、`desktop-app-T27`）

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
      -> beforePack() 校验 runtime/enterprise/enterprise.json（第二批 S69 追加 policy.yml）存在且合法 <- :102-109
      -> extraResources 拷贝 runtime/（含 enterprise/）进 resources/runtime/                             <- :97-100
      -> afterPack() 校验产物 resources/runtime/enterprise/enterprise.json 存在                          <- :110-131
```

### 改什么

- 新增 `apps/desktop/scripts/enterprise-embed.mjs`（参考 `apps/desktop/scripts/desktop-policy-environment.mjs:4-44` 的校验风格）：
  - **来源与优先级（R106）**：读取可选本地未提交文件 `apps/desktop/enterprise.local.json`（若存在）和环境变量 `DSH_ENTERPRISE_AUTH_BASE`、`DSH_ENTERPRISE_GATEWAY_BASE`、`DSH_ENTERPRISE_CLIENT_KEY`、可选 `DSH_ENTERPRISE_MODELS_FILE`。按字段合并：环境变量非空（`trim() !== ''`）时覆盖本地文件同名字段；空字符串按"未提供"处理（`desktop-app-T1`、`desktop-app-T2`、`desktop-app-T12`）。
  - **校验与 fail-loud（R110）**：与 `shared-D4` 保持完全一致的字段规则——`authBase` 与 `gatewayBase` 必须是 `https:` URL 且不含用户信息/查询/片段；`clientKey` 非空；`models`（若提供）逐项校验；拒绝 `defaultModel` 等未知字段。任一必填项缺失或非法即抛出包含缺失/错误字段名的错误，且错误消息严禁输出 `clientKey` 原文，导致 `package-kylin.ts` 在调用 `electron-builder` 之前以非 0 退出、不产出安装包（`desktop-app-T3`）。
  - **确定性写出（`desktop-app-T4`、`desktop-app-T5`）**：写出到架构独立的制备目录 `join(paths.runtime, 'enterprise', 'enterprise.json')`（不修改工作区已跟踪文件，也不在源码树留下临时文件），键固定按 `schema`、`authBase`、`gatewayBase`、`clientKey`、`models`（仅当存在）顺序，2 空格缩进、末尾单个换行符，权限 `0o644`；第二批接入系统策略后（步骤 `S69`），再将 `packages/boot/app-boot/resources/default-policy.yml` 一并复制到 `join(paths.runtime, 'enterprise', 'policy.yml')`。
- 修改 `apps/desktop/scripts/package-kylin.ts:96-129`：在 `prepare:dsh` 之后、`electron-builder` 之前调用 `writeEnterpriseEmbedResources(paths.runtime, environment, join(APP_ROOT, 'enterprise.local.json'))`。
- 修改 `apps/desktop/linux-electron-builder.config.mjs:102-131`：
  - `extraResources`（`:97-100`）已包含 `{ from: runtime, to: 'runtime' }`，因此 `runtime/enterprise/enterprise.json`（以及第二批新增的 `runtime/enterprise/policy.yml`）自动同时进入 DEB 与 AppImage。
  - `beforePack`（`:102-109`）与 `afterPack`（`:110-131`）第一批校验 `enterprise.json` 已被正确写入且合法，第二批（`S69`）追加 `policy.yml` 存在性校验，防止绕过 `package-kylin.ts` 直接调用 `electron-builder` 产出缺少内嵌资源的安装包。
- 没动的相关模块和原因：不改动 macOS/Windows 的 `desktop-policy-environment.mjs` 与打包脚本（一期非目标）。

### 契约

- 接口：环境变量名固定为 `DSH_ENTERPRISE_AUTH_BASE`、`DSH_ENTERPRISE_GATEWAY_BASE`、`DSH_ENTERPRISE_CLIENT_KEY`、`DSH_ENTERPRISE_MODELS_FILE`；本地文件固定为 `apps/desktop/enterprise.local.json`；打包产物路径固定为 `resources/runtime/enterprise/enterprise.json` 和 `resources/runtime/enterprise/policy.yml`（引用 `shared-D4`）。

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
- **CI 预检与透传**：
  - `.github/workflows/kylin-package.yml:119-129`（仓库根目录工作流；若同步维护 `enterprise/.github/workflows/kylin-package.yml` 则同步更新其 `:79-87`）：在 `Test, package and verify native runtime` 步骤的 `env:` 中加入：
    - `DSH_ENTERPRISE_AUTH_BASE: ${{ secrets.DSH_ENTERPRISE_AUTH_BASE }}`
    - `DSH_ENTERPRISE_GATEWAY_BASE: ${{ secrets.DSH_ENTERPRISE_GATEWAY_BASE }}`
    - `DSH_ENTERPRISE_CLIENT_KEY: ${{ secrets.DSH_ENTERPRISE_CLIENT_KEY }}`
    并在 `docker run` 命令中为这三项各增加一个 `--env`（以及可选的 `DSH_ENTERPRISE_MODELS_FILE`），不写任何明文值（`desktop-app-T31`）。
  - `scripts/kylin-ci.mjs:118-127`：在 `build(inputs)` 执行 `install` 与 `package:kylin:${arch}` 之前先调用 `resolveEnterpriseEmbedConfig(process.env, ...)` 做预检；缺失或空字符串立即报错点名字段并以非 0 退出，避免耗时的构建流程空转（`desktop-app-T11`、`desktop-app-T12`、`desktop-app-T13`）。日志中不打印 `DSH_ENTERPRISE_CLIENT_KEY`。
- **工作流回归单测 `scripts/kylin-package-workflow.spec.ts`（Q50）**：
  - 导出纯检查函数 `verifyKylinPackageWorkflow(yamlText)`：解析 `.github/workflows/kylin-package.yml`，定位 `docker run` 打包步骤，断言三项 `DSH_ENTERPRISE_*` 均在 `env` 中引用 `secrets.*`、均在 `docker run` 中有对应 `--env`、工作流全文不含明文 URL 或 key（`desktop-app-T31`）；并用删掉 `--env` 和写成明文 URL 的两份修改副本断言检查均准确失败并点名原因（`desktop-app-T32`）。

### 契约

- 接口：门禁脚本 CLI 遵循 `scripts/verify-*.ts` 约定（退出码 0 通过，非 0 失败并打印违规列表）。

### 数据与迁移

无数据变更。

## desktop-app-D3 desktop-app：主进程路径传递与内嵌配置错误页（第一批 `S63`；第二批 `S69` 追加策略路径）

- 需求：R110（第一批 `S63`）；R80、R107（第二批 `S69` 追加 `DSH_DESKTOP_SYSTEM_POLICY`）

### 调用链

```
桌面启动：
apps/desktop/src/main.ts:251-261             runtimeResources()          <- 第一批 S63 增 enterpriseConfig；第二批 S69 增 systemPolicy
  -> apps/desktop/src/host-process.ts:209-224  DesktopHostProcess.start() <- 第一批 S63 传 DSH_DESKTOP_ENTERPRISE_CONFIG；第二批 S69 追加传 DSH_DESKTOP_SYSTEM_POLICY
    -> apps/desktop-host/src/index.ts:30-38    读取内嵌配置/策略
      -> 失败发 IPC { type: 'fatal', errorKind: 'enterprise-config', code, path, field, message }
        -> apps/desktop/src/host-process.ts:242-260  解析 fatal IPC 为带 errorKind 的错误
          -> apps/desktop/src/fatal-recovery.ts:52-95  DesktopFatalRecovery.report()  <- 展示"请联系管理员"错误页
```

### 改什么

- **`runtimeResources()`**（`apps/desktop/src/main.ts:244-261`）：
  - 第一批（`S63`）：在 `RuntimeResources` 接口新增 `readonly enterpriseConfig: string`；打包态（`app.isPackaged === true`）解析为 `join(process.resourcesPath, 'runtime', 'enterprise', 'enterprise.json')`，开发态（`!app.isPackaged`）支持 `process.env.DSH_DESKTOP_ENTERPRISE_CONFIG` / `apps/desktop/enterprise.local.json`。
  - 第二批（`S69`）：追加 `readonly systemPolicy: string`；打包态解析为 `join(process.resourcesPath, 'runtime', 'enterprise', 'policy.yml')`，开发态支持 `process.env.DSH_DESKTOP_SYSTEM_POLICY` / `packages/boot/app-boot/resources/default-policy.yml`。
- **`DesktopHostProcess.start()`**（`apps/desktop/src/host-process.ts:195-245`）：
  - 第一批（`S63`）：构造函数接收 `enterpriseConfig` 路径，在 `:222` 传入 `desktopNodeEnvironment(...)` 派生的子进程 `env`（`DSH_DESKTOP_ENTERPRISE_CONFIG`）（`desktop-app-T16`）；收到 Host `fatal` IPC 消息时，保留 `errorKind`、`code`、`path`、`field` 结构化属性附着在 `Error` 实例上传递给 `onFailure`。
  - 第二批（`S69`）：追加接收 `systemPolicy` 路径并向子进程 `env` 注入 `DSH_DESKTOP_SYSTEM_POLICY`（与 `app-boot-D3` / `S19` 全链路统一环境变量名，不在第一批 `S63` 注入）。
- **原生错误页与重试**（`apps/desktop/src/fatal-recovery.ts:52-95`、`apps/desktop/src/startup-error.ts:8-13`、`apps/desktop/src/locale.ts:83-96`）：
  - `DesktopFatalRecovery.report()` 检测到 `errorKind === 'enterprise-config'`（含文件 0 字节、缺失、JSON 损坏或字段非法）时，显示专属中文/英文文案："企业配置缺失或无效，请联系管理员重新获取安装包"（不显示"禁用第三方插件"按钮，只提供"退出"与"重试"以及"获取诊断报告"），且 `detail` 与诊断报告中不含任何 `clientKey` 值，不进入空白工作区或空模型列表（`desktop-app-T17`、`desktop-app-T18`）。
  - 用户在错误页点击"重试"时，触发一次全新的 Host 启动并重新读取磁盘上的配置文件；若依然损坏则继续停留在错误页，且确保同时最多只有一个 Host 子进程存活（`desktop-app-T19`）。单实例锁保持现有 `app.requestSingleInstanceLock()` 机制（`desktop-app-T20`）。
- 没动的相关模块和原因：不另起渲染进程页面，复用已有的原生 `DesktopFatalRecovery` 通道，保证在 Host 尚未监听端口前就能可靠展示错误。

### 契约

- 接口：主进程与 `desktop-host` 之间通过环境变量 `DSH_DESKTOP_ENTERPRISE_CONFIG`（第一批 `S63`）与 `DSH_DESKTOP_SYSTEM_POLICY`（第二批 `S69`）传递绝对路径；`fatal` IPC 协议向后兼容扩展 `errorKind?: 'enterprise-config'`。

### 数据与迁移

无数据变更。

## desktop-app-D4 desktop-app / client-build：用户可见品牌改名与内部标识保留（第二批）

- 需求：R90、R109

### 调用链

```
桌面界面文案与托盘：
apps/desktop/src/locale.ts:53-102            en-US / zh-CN 等字典中的品牌显示名      <- 改为 JZ_Harness_Assistant
apps/desktop/src/tray.ts:30-40               DesktopTray.relabel() 读 messages.aboutProduct  <- 自动生效
apps/desktop/src/main.ts:1120-1127           app.setAboutPanelOptions({ applicationName })   <- 改为 JZ_Harness_Assistant

Web 页面标题：
scripts/client-build-environment.ts:20-23    OFFICIAL_CLIENT_BUILD_ENVIRONMENT.DSH_CLIENT_TITLE <- 改为 JZ_Harness_Assistant

Linux .desktop 快捷方式：
apps/desktop/linux-electron-builder.config.mjs:56-69  linux.desktop.entry.Name / appImage.desktop.entry.Name <- 改为 JZ_Harness_Assistant
apps/desktop/src/appimage-shortcut.ts:87-90           Name=JZ_Harness_Assistant (AppImage)   <- 这里改，StartupWMClass 与 MimeType 不变

保持不变的内部标识（R109、Q30、Q39、Q42）：
apps/desktop/electron-builder.yml:2-5                 appId / productName: DeepSeek Harness / executableName: deepseek-harness  <- 不改
apps/desktop/src/main.ts:1473                         app.setAsDefaultProtocolClient('dsh')  <- 不改
apps/desktop/src/linux-distribution.ts:39             StartupWMClass=deepseek-harness-appimage <- 不改
```

### 改什么

- **界面与文案（R90）**：
  - `apps/desktop/src/locale.ts`（所有内置语言字典，含 `en-US`、`zh-CN` 等）：将用户可见的品牌名项（`aboutMenu`、`aboutProduct`、`hideApplication`、`quitApplication`、`openApplication`、`quitTitle`、`linuxCloseTitle`、`startupFailed`、`welcomeTitle`、`welcomeBrand`、`welcomeTaglineBrand` 等）统一替换为 `JZ_Harness_Assistant`；缺少特定语言时仍按既有机制回退到 `en-US`，确保不会出现空串或旧品牌名（`desktop-app-T21`、`desktop-app-T23`）。
  - `apps/desktop/src/tray.ts:34` 已读取 `messages.aboutProduct`、`messages.openApplication`、`messages.quitApplication`，随字典更新自动生效，图标路径 `options.iconPath` 不改（Q24）。
  - `scripts/client-build-environment.ts:22`：`DSH_CLIENT_TITLE` 改为 `'JZ_Harness_Assistant'`，使 Web 页面 `<title>` 显示新品牌（`desktop-app-T21`）。
- **`.desktop` 显示名（R109）**：
  - `apps/desktop/linux-electron-builder.config.mjs:56-69`：在 `linux.desktop.entry` 设置 `Name: 'JZ_Harness_Assistant'`，在 `appImage.desktop.entry` 设置 `Name: 'JZ_Harness_Assistant'`，同时保持 `StartupWMClass: 'deepseek-harness-appimage'` 与 `protocols: [{ name: 'JZ_Harness_Assistant', schemes: ['dsh'] }]`（`dsh://` scheme 不变）。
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
- 在 `apps/desktop/src/main.ts:1120-1127` 更新 `app.setAboutPanelOptions(...)`：
  - `applicationName`: `'JZ_Harness_Assistant'`（R90）。
  - `applicationVersion`: `app.getVersion()`。
  - `copyright`: `'Copyright © 2026 DeepSeek AI (MIT License)'`，并附带 `THIRD_PARTY_NOTICES.md` 的实际路径（打包态为 `join(process.resourcesPath, 'THIRD_PARTY_NOTICES.md')`，开发态为仓库根路径），确保每次打开原生"关于"面板均展示一致的上游版权、MIT 许可声明与许可文件位置（R93、`desktop-app-T24`）。
- 没动的相关模块和原因：按 Q29 不新做自定义前端"关于"页，直接复用 Electron 原生"关于"面板；不涉及 bubblewrap 许可（Q28）。

### 契约

- 接口：安装包内 `resources/THIRD_PARTY_NOTICES.md` 只读存在。

### 数据与迁移

无数据变更。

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
