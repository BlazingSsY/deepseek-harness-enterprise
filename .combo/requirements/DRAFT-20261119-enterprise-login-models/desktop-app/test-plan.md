# 测试计划 —— desktop-app（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的用例，把标题里的编号划掉（例如 `### ~~desktop-app-T3~~ …`），下面写原因。

## 不变约束

1. R13：上游模型 key 只保存在内网服务器上，任何返回给客户端的响应、安装包和客户端本地文件里都不出现（PRD §5.3）
2. R11：网关只受理同时带有合法用户令牌和内置 key 的请求，只带内置 key 的请求一律拒绝（PRD §5.3、§11）
3. R23：客户端不把密码写入磁盘或日志，本机只保存刷新令牌（PRD §5.2、§11）
4. R15：用户只能看到和使用可见范围内的模型，越权请求被后台拒绝（PRD §5.2、§5.5；Q3）
5. R33：仓库中提交的文件不含真实的认证地址、网关地址和内置 key（PRD §5.3）
6. R34：用户界面不显示、不要求填写网关地址和 key（PRD §5.3）
7. R61：全新安装后使用登录、对话、工具调用的全过程不访问任何公网地址（PRD §5.1）
8. R74：发布的桌面、Web、headless 组合中没有 `danger-full-access` 权限预设，任何途径都选不到它（PRD §6.1；Q36）
9. R83：被系统策略锁定的字段，用户的 profile、home 补丁和 `--patch` 都改不了（PRD §6.2）
10. R100：一期改动不改变 agent 循环与会话事件格式，升级前保存的会话在新版本中照常打开（PRD §1.3）

## 范围

第一批：打包时注入内嵌配置（R106、R110）、仓库不含真实值（R33）、CI 透传内嵌值（R33、R106）、运行时内嵌配置缺失或损坏时的错误页（R110，需求行属 `app-boot`，桌面入口写在这里）。第二批：用户看得到的品牌名（R90）、"关于"面板（R93）、`.desktop` 显示名（R109）。`productName` 保持 `DeepSeek Harness`（Q42），数据目录、`StartupWMClass`、`dsh://` 协议和图标不改。

## 入口：打包脚本注入内嵌配置

`package-kylin` 从本地未提交的配置文件或 CI 变量读取认证地址、网关地址、内置 key，CI 变量优先，解析校验后放进安装包；缺项或无效时打包失败并指出缺的项。代码：`apps/desktop/scripts/package-kylin.ts:96-102`；校验为 new（`apps/desktop/scripts`，参照 `apps/desktop/scripts/desktop-policy-environment.mjs:4-11`）；放入安装包 `apps/desktop/linux-electron-builder.config.mjs:97-100`

### desktop-app-T1 正常：本地文件和 CI 变量都有时以 CI 变量为准

- 类型：正常
- 需求：R106
- 优先级：P0
- 怎么验：单测（`apps/desktop/tests/package-kylin.spec.ts`）
- 给定 本地配置文件写网关地址 `https://g1.example.test`，CI 变量写网关地址 `https://g2.example.test`，认证地址和内置 key 两边都填齐
- 当 执行打包的配置注入步骤
- 那么 写入安装包资源的内嵌配置里网关地址是 `https://g2.example.test`；只删掉 CI 变量再跑一次，网关地址是 `https://g1.example.test`

### desktop-app-T2 边界：只有 CI 变量、没有本地配置文件

- 类型：边界
- 需求：R106、R33
- 优先级：P1
- 怎么验：单测（`apps/desktop/tests/package-kylin.spec.ts`）
- 给定 工作区没有本地内嵌配置文件，CI 变量给齐认证地址、网关地址和内置 key
- 当 执行打包的配置注入步骤
- 那么 打包成功，内嵌配置的三项都等于 CI 变量的值；工作区里没有生成任何需要提交的新文件（`git status` 无新增）

### desktop-app-T3 出错：缺网关地址时打包失败并指出缺的项

- 类型：出错
- 需求：R110
- 优先级：P0
- 怎么验：单测（`apps/desktop/tests/package-kylin.spec.ts`）
- 给定 本地文件和 CI 变量都没有网关地址，认证地址和内置 key 已填
- 当 执行打包
- 那么 打包以非零退出码结束，错误信息里点名网关地址这一项；没有产出安装包；认证地址填成 `http://` 或不是 URL 时同样失败并点名认证地址

### desktop-app-T4 重复请求：同一份输入连续打包两次

- 类型：重复请求
- 需求：R106
- 优先级：P2
- 怎么验：单测（`apps/desktop/tests/package-kylin.spec.ts`）
- 给定 同一份本地文件和 CI 变量
- 当 连续执行两次配置注入步骤
- 那么 两次写出的内嵌配置内容逐字节相同；第二次不叠加、不残留第一次的临时文件

### desktop-app-T5 并发：x64 和 arm64 同时打包

- 类型：并发
- 需求：R106
- 优先级：P3
- 怎么验：测试环境（`pnpm run package:kylin:all`）
- 不跑：两种架构并行打包要两套 Docker 构建环境，测试环境造不出来；脚本按架构分目录写入，由 T4 的确定性保证结果一致
- 给定 同一份 CI 变量
- 当 同时打 x64 和 arm64 两个包
- 那么 两个包里的内嵌配置内容相同，互不覆盖

## 入口：仓库不含真实值的门禁

新增一个门禁脚本，提交前在仓库中搜索内嵌配置文件和看起来像真实地址或 key 的值；本地内嵌配置文件名写进 `.gitignore`。代码：new（`scripts/verify-*.ts`，由 `scripts/run-gates.ts:384-396` 调用）；`.gitignore:2-4`

### desktop-app-T6 正常：只有示例值时门禁通过

- 类型：正常
- 需求：R33
- 优先级：P0
- 怎么验：单测（新门禁脚本的 spec，放在 `scripts/`）
- 给定 仓库里只有带 `example.test` 地址和 `<REDACTED>` 占位的示例内嵌配置
- 当 运行门禁
- 那么 门禁通过

### desktop-app-T7 边界：本地内嵌配置文件存在但被 `.gitignore` 忽略

- 类型：边界
- 需求：R33
- 优先级：P0
- 怎么验：单测（新门禁脚本的 spec，放在 `scripts/`）
- 给定 工作区有填了真实地址的本地内嵌配置文件，文件名在 `.gitignore` 里
- 当 运行门禁并执行 `git status --porcelain`
- 那么 门禁只检查已跟踪文件，通过；`git status` 不列出这个文件

### desktop-app-T8 出错：已跟踪文件里出现真实值时门禁失败

- 类型：出错
- 需求：R33
- 优先级：P0
- 怎么验：单测（新门禁脚本的 spec，放在 `scripts/`）
- 给定 一个已跟踪的 yml 里写了非示例域名的网关地址和一个内置 key 值
- 当 运行门禁
- 那么 门禁失败，报出文件路径和行号，输出里不回显 key 的值

### desktop-app-T9 重复请求：门禁连跑两次结果一致

- 类型：重复请求
- 需求：R33
- 优先级：P3
- 怎么验：单测（新门禁脚本的 spec，放在 `scripts/`）
- 不跑：门禁只读文件、不写状态，重复运行没有可观察的差别
- 给定 同一个仓库状态
- 当 连续运行两次门禁
- 那么 两次结论相同

### desktop-app-T10 并发：门禁与其他门禁并行运行

- 类型：并发
- 需求：R33
- 优先级：P3
- 怎么验：单测（`scripts/run-gates.spec.ts`）
- 不跑：门禁只读文件，没有共享写入，并发没有可构造的冲突
- 给定 `run-gates` 并行调度全部门禁
- 当 新门禁和其他门禁同时运行
- 那么 新门禁结论与单独运行相同

## 入口：CI 透传内嵌值

CI 从 `secrets.*` 读取内嵌值，经 `docker run --env` 传进构建容器，`kylin-ci.mjs build` 先预检再打包。代码：`scripts/kylin-ci.mjs:118-127,167`；`.github/workflows/kylin-package.yml:79-87`

### desktop-app-T11 正常：CI 变量进入安装包

- 类型：正常
- 需求：R106、R33
- 优先级：P0
- 怎么验：单测（`scripts/kylin-ci.spec.ts`）
- 给定 环境变量里有认证地址、网关地址和内置 key
- 当 执行 `kylin-ci.mjs build`
- 那么 传给打包步骤的环境里带着这三项；CI 日志里 key 的值被遮盖

### desktop-app-T12 边界：CI 变量是空字符串

- 类型：边界
- 需求：R110、R106
- 优先级：P1
- 怎么验：单测（`scripts/kylin-ci.spec.ts`）
- 给定 CI 变量网关地址设成空字符串，本地文件也没有
- 当 执行 `kylin-ci.mjs build`
- 那么 空字符串按"缺失"处理，预检失败并点名网关地址，不进入打包

### desktop-app-T13 出错：预检失败时不启动构建容器

- 类型：出错
- 需求：R110
- 优先级：P1
- 怎么验：单测（`scripts/kylin-ci.spec.ts`）
- 给定 缺内置 key
- 当 执行 `kylin-ci.mjs build`
- 那么 以非零退出码结束，错误信息点名内置 key，没有调用打包命令

### desktop-app-T14 重复请求：同一提交重跑工作流

- 类型：重复请求
- 需求：R106
- 优先级：P3
- 怎么验：人工（在 GitHub Actions 上重跑同一次工作流）
- 不跑：重跑工作流依赖真实 CI secrets，测试环境没有；结果一致性由 T4 覆盖
- 给定 同一提交、同一组 secrets
- 当 重跑工作流
- 那么 产出的安装包里内嵌配置相同

### desktop-app-T15 并发：两次工作流同时运行

- 类型：并发
- 需求：R106
- 优先级：P3
- 怎么验：人工（在 GitHub Actions 上同时触发两次）
- 不跑：每次运行用独立 runner 和容器，没有共享状态；测试环境造不出共享冲突
- 给定 两次 workflow_dispatch 同时触发
- 当 两次都打包
- 那么 各自的产物独立，内嵌配置都来自各自运行时的 secrets

### desktop-app-T31 正常：工作流把三项内嵌值从 secrets 传进构建容器

- 类型：正常
- 需求：R106、R33
- 优先级：P0
- 怎么验：单测（新增 `scripts/kylin-package-workflow.spec.ts`，解析 `.github/workflows/kylin-package.yml`；Q50）
- 给定 仓库里的打包工作流
- 当 解析工作流 yml，找到运行 `docker run` 的步骤
- 那么 该步骤的 `env` 中认证地址、网关地址、内置 key 三个变量都取自 `secrets.*`，`docker run` 命令对这三个变量各有一个 `--env`；工作流里没有这三项的明文值

### desktop-app-T32 出错：工作流漏传一项内嵌值时检查失败

- 类型：出错
- 需求：R106、R110
- 优先级：P1
- 怎么验：单测（`scripts/kylin-package-workflow.spec.ts`，用改过的工作流副本；Q50）
- 给定 工作流副本删掉了内置 key 的 `--env`；另一份副本把网关地址写成明文 `https://gw.intra.test/v1`
- 当 对两份副本运行检查
- 那么 两次都失败：第一份点名缺少内置 key 的 `--env`，第二份点名网关地址没有取自 `secrets.*`

## 入口：运行时读取内嵌配置与错误页

桌面主进程从安装包资源定位内嵌配置并传给 Host；配置缺失或损坏时显示"请联系管理员"错误页，不进入空的模型列表。代码：`apps/desktop/src/main.ts:251-261`；`apps/desktop/src/host-process.ts:209-222`；`apps/desktop/src/startup-error.ts:8`；`apps/desktop/src/fatal-recovery.ts:52`

### desktop-app-T16 正常：内嵌配置完好时 Host 拿到配置路径

- 类型：正常
- 需求：R110
- 优先级：P0
- 怎么验：单测（`apps/desktop/tests/host-process.spec.ts`）
- 给定 安装包资源目录里有有效的内嵌配置
- 当 主进程启动 Host
- 那么 Host 进程的启动参数或环境里带着内嵌配置的路径，界面进入登录页

### desktop-app-T17 边界：内嵌配置文件存在但内容为空

- 类型：边界
- 需求：R110
- 优先级：P1
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`）
- 给定 内嵌配置文件 0 字节
- 当 启动桌面应用
- 那么 显示错误页，文案请用户联系管理员；不显示模型列表

### desktop-app-T18 出错：内嵌配置被损坏时显示错误页

- 类型：出错
- 需求：R110
- 优先级：P0
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`、`apps/desktop/tests/fatal-recovery.spec.ts`）
- 给定 安装后内嵌配置文件被改成无法解析的内容，或网关地址不是 URL
- 当 启动桌面应用
- 那么 显示"请联系管理员"错误页，错误详情不包含内置 key 的值（含 JSON 语法错误上下文脱敏）；不出现空的模型列表

### desktop-app-T19 重复请求：错误页上点重试

- 类型：重复请求
- 需求：R110
- 优先级：P2
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`）
- 给定 内嵌配置损坏，主进程预检拦截并已显示错误页
- 当 连续点两次重试（第一次仍损坏，或第二次修复后通过）
- 那么 每次都重新从磁盘读取配置；配置仍然损坏期间停留在错误页且未启动任何 Host 子进程（修复后重试通过时仅启动 1 个 Host 子进程）

### desktop-app-T20 并发：两个窗口同时启动

- 类型：并发
- 需求：R110
- 优先级：P3
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`）
- 不跑：桌面应用是单实例，第二次启动只聚焦已有窗口，造不出两个进程同时读配置
- 给定 内嵌配置有效
- 当 快速双击启动两次
- 那么 只有一个实例、一个 Host

## 入口：用户看得到的品牌名与"关于"面板

窗口标题、菜单与对话框文案、托盘、"关于"、Web 标题改为 `JZ_Harness_Assistant`；"关于"面板显示上游版权、MIT 许可和 `THIRD_PARTY_NOTICES.md` 位置。代码：`apps/desktop/src/locale.ts:53-54`；`apps/desktop/src/tray.ts:34`；`apps/desktop/src/main.ts:1120-1127`；`scripts/client-build-environment.ts:21`

### desktop-app-T21 正常：各处显示新品牌名

- 类型：正常
- 需求：R90
- 优先级：P1
- 怎么验：单测（`apps/desktop/tests/locale.spec.ts`、`apps/desktop/tests/tray.spec.ts`、`packages/client/ui-brand-official/tests/browser-plugin.client.spec.tsx`、`scripts/client-build-environment.client.spec.ts`）
- 给定 新版本的全部内置语种文案与前端构建配置
- 当 读取窗口标题、托盘提示、菜单与对话框文案、侧边栏左上角品牌文字以及官方/本地构建 Web 标题
- 那么 都是 `JZ_Harness_Assistant`；任何用户可见文案里不再出现 `DeepSeek Harness` 或 `DSH Local Build`；鲸鱼图标与托盘图标文件与旧版相同

### desktop-app-T22 边界：`productName` 与数据目录不变

- 类型：边界
- 需求：R90、R109
- 优先级：P1
- 怎么验：单测（`apps/desktop/tests/linux-electron-builder.spec.ts`）
- 给定 新版本打包配置
- 当 读取 `productName` 和 userData 目录名
- 那么 `productName` 仍是 `DeepSeek Harness`，userData 目录与旧版相同

### desktop-app-T23 出错：缺少某种语言的品牌文案

- 类型：出错
- 需求：R90
- 优先级：P2
- 怎么验：单测（`apps/desktop/tests/locale.spec.ts`）
- 给定 系统语言是没有专门文案的语言
- 当 显示窗口标题
- 那么 回退到英文文案，仍显示 `JZ_Harness_Assistant`，不显示空字符串或旧品牌名

### desktop-app-T24 重复请求："关于"面板打开两次

- 类型：重复请求
- 需求：R93
- 优先级：P2
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`）
- 给定 应用已启动
- 当 两次打开"关于"面板
- 那么 两次都显示上游版权、MIT 许可和 `THIRD_PARTY_NOTICES.md` 的位置，内容相同

### desktop-app-T25 并发：切换语言时同时打开菜单

- 类型：并发
- 需求：R90
- 优先级：P3
- 怎么验：人工（麒麟 桌面上操作）
- 不跑：品牌名是静态文案，不随运行状态变化，没有可构造的竞争
- 给定 应用已启动
- 当 切换界面语言的同时打开托盘菜单
- 那么 菜单里的品牌名是 `JZ_Harness_Assistant`

## 入口：`.desktop` 文件显示名

AppImage 和 DEB 生成的 `.desktop` 文件 `Name` 改为新品牌，`StartupWMClass` 和 `dsh://` 协议不变。代码：`apps/desktop/src/appimage-shortcut.ts:87`；`apps/desktop/linux-electron-builder.config.mjs:79`

### desktop-app-T26 正常：`Name` 是新品牌，其余不变

- 类型：正常
- 需求：R109
- 优先级：P1
- 怎么验：单测（`apps/desktop/tests/appimage-shortcut.spec.ts`、`apps/desktop/tests/linux-electron-builder.spec.ts`）
- 给定 新版本
- 当 生成 AppImage 快捷方式和 DEB 的 `.desktop` 文件
- 那么 `Name=JZ_Harness_Assistant`；`StartupWMClass` 和 `MimeType=x-scheme-handler/dsh` 与旧版相同

### desktop-app-T27 边界：从旧版升级后会话和设置仍在

- 类型：边界
- 需求：R109
- 优先级：P1
- 怎么验：测试环境（麒麟 V10 虚拟机，先装旧版 DEB 再升级）
- 给定 旧版本里有 2 个会话和改过的设置
- 当 安装新版本并启动
- 那么 2 个会话和设置都在，桌面图标显示新品牌名

### desktop-app-T28 出错：旧版快捷方式残留

- 类型：出错
- 需求：R109
- 优先级：P2
- 怎么验：单测（`apps/desktop/tests/appimage-shortcut.spec.ts`）
- 给定 用户目录里有旧版 AppImage 写的 `Name=DeepSeek Harness` 快捷方式
- 当 新版 AppImage 启动并刷新快捷方式
- 那么 原文件被改写为新品牌名，不另建第二个快捷方式

### desktop-app-T29 重复请求：AppImage 多次启动

- 类型：重复请求
- 需求：R109
- 优先级：P2
- 怎么验：单测（`apps/desktop/tests/appimage-shortcut.spec.ts`）
- 给定 新版 AppImage
- 当 连续启动两次
- 那么 只有一个 `.desktop` 文件，内容两次相同

### desktop-app-T30 并发：两个用户同时安装 DEB

- 类型：并发
- 需求：R109
- 优先级：P3
- 怎么验：测试环境（麒麟 V10 虚拟机）
- 不跑：DEB 由系统包管理器加锁安装，同一台机器不能并行安装
- 给定 同一台机器
- 当 两个终端同时 `apt install` 新版 DEB
- 那么 第二个等锁或失败，装好的 `.desktop` 文件 `Name` 是新品牌

## 受影响的老代码

| 代码 | 为什么受影响 | 覆盖它的现有测试 |
|---|---|---|
| `createLinuxElectronBuilderConfig`（`apps/desktop/linux-electron-builder.config.mjs:23`） | extraResources 加内嵌配置，beforePack 加校验 | `apps/desktop/tests/linux-electron-builder.spec.ts` |
| `main()`（`apps/desktop/scripts/package-kylin.ts:96`） | 打包环境加内嵌值来源 | `apps/desktop/tests/package-kylin.spec.ts` |
| `build()`（`scripts/kylin-ci.mjs:118`） | 透传内嵌值并预检 | `scripts/kylin-ci.spec.ts` |
| `runtimeResources`（`apps/desktop/src/main.ts:251`） | 多定位一个内嵌配置文件 | `apps/desktop/tests/main-startup.spec.ts` |
| `DesktopHostProcess.start`（`apps/desktop/src/host-process.ts:209`） | 传内嵌配置路径给 Host | `apps/desktop/tests/host-process.spec.ts` |
| `DesktopFatalRecovery`（`apps/desktop/src/fatal-recovery.ts:52`） | 新增配置缺失的错误页文案 | `apps/desktop/tests/fatal-recovery.spec.ts` |
| `scripts/run-gates.ts:384` | 加新门禁 | `scripts/run-gates.spec.ts` |
| 打包工作流（`.github/workflows/kylin-package.yml:119-129`，`enterprise/` 同步副本 `:79-87`） | 从 `secrets.*` 注入内嵌值 | `scripts/kylin-package-workflow.spec.ts`（新增，见 desktop-app-T31、T32、Q50） |
| 文案与托盘（`apps/desktop/src/locale.ts:53`、`apps/desktop/src/tray.ts:34`） | 品牌名改变 | `apps/desktop/tests/locale.spec.ts`、`apps/desktop/tests/tray.spec.ts` |
| `DSH_CLIENT_TITLE`（`scripts/client-build-environment.ts:21`） | Web 标题改变 | `scripts/client-build-environment.client.spec.ts` |
| AppImage 快捷方式（`apps/desktop/src/appimage-shortcut.ts:87`） | `Name` 改变 | `apps/desktop/tests/appimage-shortcut.spec.ts` |
