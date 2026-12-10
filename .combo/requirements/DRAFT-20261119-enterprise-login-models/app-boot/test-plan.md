# 测试计划 —— app-boot（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的用例，把标题里的编号划掉（例如 `### ~~app-boot-T3~~ …`），下面写原因。

## 不变约束

最多 10 条。每条复述一行需求，写上它的编号。验收标准写在那一行上，这里只是随时看得到的副本。之后的测试计划和技术方案，开头原样照抄这一段。超出 10 条的约束照样有效，靠的是各自那一行。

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

只写这次新增或改动的入口。批次按 `requirements.md` 的 `## 交付批次`（Q43）。

| 入口 | 批次 | 需求 |
|---|---|---|
| 读取内嵌配置与部署地址 | 第一批 | R30、R32、R110 |
| 读取系统策略 | 第二批 | R80、R81、R107 |
| CLI 启动：`composeProfile` / `runProfile` | 第二批 | R83、R101 |
| 桌面 Host 启动：`loadProfileDirectory` + `runProfile` | 第二批 | R101、R107 |
| 合成：`readProfilePatches` 锁定校验 | 第二批 | R83、R84、R85、R108 |
| 环境变量与命令行参数：`loadLayeredEnv`、`--permission-mode` | 第二批 | R82、R108 |
| 设置写路由：`SettingsController`、`ConfigEditor.edit` | 第二批 | R82、R83、R85 |
| 插件管理写路由：`setPluginEnabled`、`setBundleEnabled` | 第二批 | R84 |
| 发布组合：`PROFILE_TEMPLATES`、`createPluginProfile` | 第二批 | R60–R65 |
| 构建门禁：移除清单检查 | 第二批 | R111 |

桌面主进程的 `runtimeResources`、错误页和打包脚本属于 `desktop-app`，不在本计划。

## 入口：读取内嵌配置与部署地址

新增：启动时读取安装包内嵌的认证地址、网关地址、内置 key 和可选模型能力清单（不内嵌默认模型，Q49）；`/etc/dsh-kylin/deploy.yml` 存在时其中的地址覆盖内嵌地址；缺失或无效时给出可识别的失败，供桌面错误页使用。代码：new（`packages/boot/app-boot/src`，调用方 `apps/cli/src/profile-boot.ts:224`、`apps/desktop-host/src/index.ts:30-37`）

### app-boot-T1 正常：只有内嵌配置时用内嵌值

- 类型：正常
- 需求：R30
- 优先级：P0
- 怎么验：单测（app-boot 内嵌配置读取）
- 给定 内嵌配置含认证地址 `https://sso.intra.test`、网关地址 `https://gw.intra.test/v1`、内置 key；没有 `/etc/dsh-kylin/deploy.yml`
- 当 读取配置
- 那么 得到的认证地址、网关地址、内置 key 与内嵌值一致；得到的配置中没有默认模型字段，内嵌文件里多写的 `defaultModel` 被拒绝并报出字段名

### app-boot-T2 正常：deploy.yml 的地址覆盖内嵌地址

- 类型：正常
- 需求：R32
- 优先级：P1
- 怎么验：单测（app-boot 内嵌配置读取，部署文件路径由参数传入）
- 给定 内嵌网关地址 `https://gw.intra.test/v1`；`deploy.yml` 写网关地址 `https://gw2.intra.test/v1`，不写认证地址
- 当 读取配置
- 那么 网关地址为 `https://gw2.intra.test/v1`，认证地址和内置 key 仍是内嵌值

### app-boot-T3 边界：deploy.yml 只能覆盖地址，不能覆盖内置 key

- 类型：边界
- 需求：R32
- 优先级：P1
- 怎么验：单测（app-boot 内嵌配置读取）
- 给定 `deploy.yml` 里写了地址，还写了一个 key 字段
- 当 读取配置
- 那么 读取失败并指出 `deploy.yml` 中不允许的字段名，不静默忽略

### app-boot-T4 边界：deploy.yml 是空文件

- 类型：边界
- 需求：R32
- 优先级：P2
- 怎么验：单测（app-boot 内嵌配置读取）
- 给定 `deploy.yml` 存在但内容为空
- 当 读取配置
- 那么 全部使用内嵌值，不报错

### app-boot-T5 出错：内嵌配置缺失网关地址

- 类型：出错
- 需求：R110
- 优先级：P0
- 怎么验：单测（app-boot 内嵌配置读取）
- 给定 内嵌配置文件存在但没有网关地址
- 当 读取配置
- 那么 返回类型化的失败，指出缺的是网关地址；不回退到 DeepSeek 官方地址，不返回空模型列表

### app-boot-T6 出错：内嵌配置文件被损坏或 deploy.yml 地址不是 https

- 类型：出错
- 需求：R110、R30
- 优先级：P1
- 怎么验：单测（app-boot 内嵌配置读取）
- 给定 情形一：内嵌配置文件不是合法 YAML/JSON；情形二：`deploy.yml` 把网关地址写成 `http://gw.intra.test/v1`
- 当 读取配置
- 那么 两种情形都返回类型化的失败并指出文件路径和字段；情形二不接受明文地址

### app-boot-T7 重复请求：同一进程多次读取结果一致

- 类型：重复请求
- 需求：R30
- 优先级：P3
- 怎么验：单测（app-boot 内嵌配置读取）
- 给定 内嵌配置与 `deploy.yml` 都不变
- 当 连续读取两次
- 那么 两次结果相同，不改写任何文件

### app-boot-T8 并发：CLI 与桌面同时启动读取同一份配置

- 类型：并发
- 需求：R30
- 优先级：P3
- 怎么验：单测（并行调用读取）
- 不跑：读取是只读操作，不写文件，没有共享状态，并发不产生新行为
- 给定 两个进程同时启动
- 当 同时读取
- 那么 各自得到相同结果

## 入口：读取系统策略

新增：读取内嵌策略；`/etc/dsh-kylin/policy.yml` 存在时以它为准（整份覆盖）。格式为标准 patch 数组（Q25），复用 `parsePatchList`（`packages/boot/app-boot/src/index.ts:571`）。代码：new（`packages/boot/app-boot/src`）

### app-boot-T9 正常：没有 /etc 策略文件时内嵌策略生效

- 类型：正常
- 需求：R80
- 优先级：P0
- 怎么验：单测（app-boot 策略读取）
- 给定 内嵌策略锁定 `deepseek-account` 为禁用；没有 `/etc/dsh-kylin/policy.yml`
- 当 读取策略
- 那么 策略层包含该锁定项

### app-boot-T10 正常：/etc 策略文件覆盖内嵌策略

- 类型：正常
- 需求：R81
- 优先级：P0
- 怎么验：单测（app-boot 策略读取）
- 给定 内嵌策略只允许 `workspace-write`；`/etc/dsh-kylin/policy.yml` 只允许 `read-only`
- 当 读取策略
- 那么 策略层只允许 `read-only`，内嵌策略的锁定项不再出现

### app-boot-T11 边界：AppImage 没有 /etc 策略文件时也强制内嵌策略

- 类型：边界
- 需求：R107
- 优先级：P0
- 怎么验：测试环境（CI 中 AppImage 验证步骤，`.github/workflows/kylin-package.yml:98`）
- 给定 AppImage 安装，没有 `/etc/dsh-kylin/policy.yml`；用户 `$DSH_HOME/cordis.patch.yml` 启用 `deepseek-account`
- 当 启动
- 那么 `deepseek-account` 仍是禁用状态；DEB 同样验证一次

### app-boot-T12 出错：/etc 策略文件格式无效

- 类型：出错
- 需求：R81
- 优先级：P1
- 怎么验：单测（app-boot 策略读取）
- 给定 `policy.yml` 使用已删除的顶层 `plugins:` 写法，或不是合法 YAML
- 当 读取策略
- 那么 启动失败并指出文件路径和原因；不回退到内嵌策略，不当作没有策略

### app-boot-T13 出错：策略文件里写 `!!js` 表达式

- 类型：出错
- 需求：R108
- 优先级：P1
- 怎么验：单测（app-boot 策略读取）
- 给定 `policy.yml` 的锁定值写成 `!!js process.env.X`
- 当 读取策略
- 那么 读取失败并指出该字段；策略值只接受字面量

### app-boot-T14 重复请求：热重载时重复读取策略

- 类型：重复请求
- 需求：R80
- 优先级：P2
- 怎么验：单测（`packages/boot/hmr` 重组 profile）
- 给定 已启动，策略文件不变
- 当 profile 触发一次热重组（`packages/boot/hmr/src/index.ts:943`）
- 那么 锁定项不变，不重复叠加同一条策略

### app-boot-T15 并发：启动过程中管理员改写 policy.yml

- 类型：并发
- 需求：R81
- 优先级：P3
- 怎么验：单测
- 不跑：策略只在启动和重组时一次性读取，不监听文件；改写在下次启动生效，没有可测的竞态
- 给定 启动读取策略的同时文件被改写
- 当 启动完成
- 那么 使用读取时刻的完整内容

## 入口：CLI 启动 `composeProfile` / `runProfile`

改动：`composeProfile` 读取系统策略与部署地址，`runProfile` 把策略层写进 `ProfileContext`（`packages/boot/app-boot/src/profile-context.ts:25`）。代码：`apps/cli/src/profile-boot.ts:224,273,316-326`

### app-boot-T16 正常：dsh 命令启动时策略生效

- 类型：正常
- 需求：R101、R83
- 优先级：P0
- 怎么验：单测（`apps/cli/tests/resolved-profile-boot.spec.ts` 增加用例）
- 给定 策略锁定插件 `web-search` 为禁用；profile 的 `cordis.patch.yml` 启用它
- 当 用 `dsh --profile headless` 启动
- 那么 `web-search` 是禁用状态

### app-boot-T17 边界：没有任何用户补丁时结果等于原组合加策略

- 类型：边界
- 需求：R83
- 优先级：P2
- 怎么验：单测（`apps/cli/tests/resolved-profile-boot.spec.ts`）
- 给定 profile、home、`--patch` 都没有补丁
- 当 启动
- 那么 合成结果等于 bundle 组合叠加策略层，没有多出的行

### app-boot-T18 出错：策略文件无效时 CLI 启动失败

- 类型：出错
- 需求：R81
- 优先级：P1
- 怎么验：单测（`apps/cli/tests/startup-diagnostics.spec.ts`）
- 给定 `policy.yml` 无效
- 当 `dsh` 启动
- 那么 进程以非零码退出，stderr 指出策略文件路径；不只是警告后继续

### app-boot-T19 重复请求：`dsh dump-config` 输出含策略层

- 类型：重复请求
- 需求：R83
- 优先级：P2
- 怎么验：单测（`apps/cli/tests/args.spec.ts`）
- 给定 策略锁定某字段
- 当 连续两次运行 `dsh dump-config`
- 那么 两次输出相同，都含策略层且标出锁定字段的来源

### app-boot-T20 并发：同一 profile 同时启动两个 dsh 进程

- 类型：并发
- 需求：R101
- 优先级：P3
- 怎么验：单测
- 不跑：策略层只读，不写 profile 目录；两个进程各自合成，没有共享写入
- 给定 两个 `dsh` 进程同时启动
- 当 合成 profile
- 那么 两者锁定值相同

## 入口：桌面 Host 启动 `loadProfileDirectory` + `runProfile`

改动：桌面 Host 不经过 `composeProfile`（Q37），需要接收内嵌策略与配置路径并写进 `ProfileContext`。代码：`apps/desktop-host/src/index.ts:30-37`

### app-boot-T21 正常：桌面版启动时策略生效

- 类型：正常
- 需求：R101、R83
- 优先级：P0
- 怎么验：测试环境（e2e，`apps/cli/tests/desktop-host.e2e.ts` 增加用例）
- 给定 策略锁定插件 `web-search` 为禁用；profile 补丁启用它
- 当 用桌面 Host 启动
- 那么 `web-search` 是禁用状态，与 app-boot-T16 结果一致

### app-boot-T22 边界：Host 未收到策略路径

- 类型：边界
- 需求：R107
- 优先级：P1
- 怎么验：单测（desktop-host 启动参数）
- 给定 主进程没有传入策略路径
- 当 Host 启动
- 那么 Host 启动失败并指出缺少策略路径；不在没有策略的情况下继续运行

### app-boot-T23 出错：内嵌配置在 Host 读取时无效

- 类型：出错
- 需求：R110
- 优先级：P1
- 怎么验：单测（desktop-host 启动）
- 给定 内嵌配置被损坏
- 当 Host 启动
- 那么 Host 报出类型化的配置错误交给主进程（错误页由 `desktop-app` 计划覆盖），不加载空模型列表

### app-boot-T24 重复请求：Host 重启后策略仍生效

- 类型：重复请求
- 需求：R101
- 优先级：P2
- 怎么验：测试环境（e2e，`apps/cli/tests/desktop-host.e2e.ts`）
- 给定 策略锁定某插件
- 当 Host 退出后再次启动
- 那么 两次启动锁定值相同

### app-boot-T25 并发：两个桌面窗口共享一个 Host

- 类型：并发
- 需求：R101
- 优先级：P3
- 怎么验：测试环境（e2e）
- 不跑：桌面应用只启动一个 Host 进程，窗口不各自合成 profile
- 给定 两个窗口
- 当 同时打开
- 那么 使用同一份合成结果

## 入口：合成 `readProfilePatches` 锁定校验

改动：在所有 patch 来源（bundle、profile、home、`--patch`、resource store、telemetry）之后追加策略层，并在合成后校验锁定值未被改动。代码：`packages/boot/app-boot/src/profile-context.ts:114-129`

### app-boot-T26 正常：home 补丁与 --patch 都改不了锁定插件

- 类型：正常
- 需求：R83、R84
- 优先级：P0
- 怎么验：单测（`packages/boot/app-boot/tests/profile.spec.ts` 增加用例）
- 给定 策略锁定 `deepseek-account` 为禁用；`$DSH_HOME/cordis.patch.yml` 和 `--patch` 都启用它
- 当 合成
- 那么 `deepseek-account` 的 `disabled` 为 `true`

### app-boot-T27 正常：锁定网关地址与可用模型后补丁改写无效

- 类型：正常
- 需求：R85
- 优先级：P0
- 怎么验：单测（`packages/boot/app-boot/tests/profile.spec.ts`、`packages/boot/app-boot/tests/enterprise-config.spec.ts`）
- 给定 内嵌配置 `enterpriseConfig.gatewayBase` 为 `https://embed.intra.test/v1`，策略锁定 `lockedGatewayBase: 'https://gw.intra.test/v1'` 与 `allowedModelIds: ['model-a']`；profile 补丁企图给 `llm-intranet-sync` 写入 `baseUrl: 'https://evil.example/v1'`
- 当 调用 `applySystemPolicyToEnterpriseConfig` 与 `readProfilePatches` 合成
- 那么 生效的 `enterpriseConfig.gatewayBase` 为 `https://gw.intra.test/v1`，`systemPolicy.allowedModelIds` 为 `['model-a']`，补丁中的 `baseUrl` 被剥离/无效（运行时过滤与拦截另见 `intranet-gateway-T56`–`T59`）

### app-boot-T28 边界：锁定字段上的 `!!js` 表达式

- 类型：边界
- 需求：R108
- 优先级：P0
- 怎么验：单测（`packages/boot/app-boot/tests/profile.spec.ts`）
- 给定 权限预设被锁定为 `workspace-write`；home 补丁把该字段写成 `!!js 'danger-full-access'`
- 当 合成并求值
- 那么 生效值仍是 `workspace-write`

### app-boot-T29 边界：补丁插入一条新行冒充锁定插件

- 类型：边界
- 需求：R108、R84
- 优先级：P0
- 怎么验：单测（`packages/boot/app-boot/tests/profile.spec.ts`）
- 给定 策略锁定 `deepseek-account` 为禁用；`--patch` 用 `insert` 插入一条同一包、不同 id 的新行
- 当 合成
- 那么 新插入的行也被禁用或被拒绝，启动后不出现官方登录

### app-boot-T30 边界：未锁定字段仍可被用户修改

- 类型：边界
- 需求：R83
- 优先级：P1
- 怎么验：单测（`packages/boot/app-boot/tests/profile.spec.ts`）
- 给定 策略只锁定权限预设
- 当 home 补丁修改主题设置
- 那么 主题设置按补丁生效

### app-boot-T31 出错：策略锁定一个组合中不存在的插件

- 类型：出错
- 需求：R84
- 优先级：P2
- 怎么验：单测（`packages/boot/app-boot/tests/profile.spec.ts`）
- 给定 策略锁定 id `no-such-plugin`
- 当 合成
- 那么 锁定为禁用时不报错（目标本就不存在）；锁定为启用时启动失败并指出缺少的插件 id

### app-boot-T32 重复请求：resource store 与 telemetry 强制补丁之后再叠策略

- 类型：重复请求
- 需求：R83
- 优先级：P2
- 怎么验：单测（`packages/boot/app-boot/tests/profile-resources.spec.ts`）
- 给定 resource store 和 telemetry 强制补丁（`packages/boot/app-boot/src/profile-context.ts:126-128`）都改了锁定字段
- 当 连续合成两次
- 那么 两次锁定值相同，都等于策略值

### app-boot-T33 并发：插件管理器与热重载同时调用合成

- 类型：并发
- 需求：R83
- 优先级：P3
- 怎么验：单测
- 不跑：`readProfilePatches` 是同步纯读取，各调用方（`packages/boot/hmr/src/index.ts:943`、`packages/boot/plugin-manager/src/index.ts:466,1252`）各自得到独立结果，没有共享可变状态
- 给定 两个调用方
- 当 同时合成
- 那么 锁定值相同

## 入口：环境变量与命令行参数

改动：`DSH_PERMISSION_MODE`（`packages/bundle/base/cordis.patch.yml:246`）和 headless 的 `--permission-mode`（`packages/bundle/headless/src/startup.ts:60`）不能越过策略。代码：`packages/boot/app-boot/src/index.ts:236`；`packages/bundle/headless/src/startup.ts:60,143`

### app-boot-T34 正常：DSH_PERMISSION_MODE 改不了锁定预设

- 类型：正常
- 需求：R108、R82
- 优先级：P0
- 怎么验：单测（`apps/cli/tests/resolved-profile-boot.spec.ts`）
- 给定 策略只允许 `workspace-write`；启动环境设置 `DSH_PERMISSION_MODE=read-only`
- 当 启动
- 那么 生效预设为 `workspace-write`

### app-boot-T35 正常：--permission-mode 不能选策略不允许的预设

- 类型：正常
- 需求：R82
- 优先级：P0
- 怎么验：单测（`packages/bundle/headless/tests/startup.spec.ts`）
- 给定 策略只允许 `workspace-write`
- 当 `dsh --profile headless --permission-mode read-only "task"`
- 那么 启动失败并指出该预设被策略禁止；不静默改用别的预设

### app-boot-T36 边界：环境变量值正好等于锁定值

- 类型：边界
- 需求：R108
- 优先级：P2
- 怎么验：单测（`apps/cli/tests/resolved-profile-boot.spec.ts`）
- 给定 策略锁定 `workspace-write`；`DSH_PERMISSION_MODE=workspace-write`
- 当 启动
- 那么 正常启动，不报错

### app-boot-T37 出错：.env 文件试图设置 DSH_PERMISSION_MODE

- 类型：出错
- 需求：R108
- 优先级：P2
- 怎么验：单测（`packages/boot/app-boot/tests/app-boot.spec.ts`）
- 给定 项目 `.env` 写 `DSH_PERMISSION_MODE=danger-full-access`
- 当 `loadLayeredEnv`
- 那么 仍抛出 `only the launching environment may set`（现有行为保持）

### app-boot-T38 重复请求：恢复会话时再次传 --permission-mode

- 类型：重复请求
- 需求：R82
- 优先级：P2
- 怎么验：单测（`packages/bundle/headless/tests/startup.spec.ts`）
- 给定 策略只允许 `workspace-write`；一个已有会话
- 当 用 `--session-id` 恢复并传 `--permission-mode read-only`
- 那么 与首次启动一样被拒绝

### app-boot-T39 并发：不适用

- 类型：并发
- 需求：R108
- 优先级：P3
- 怎么验：单测
- 不跑：环境变量和参数在启动时一次性读取，进程内没有并发写入点
- 给定 无
- 当 无
- 那么 无

## 入口：设置写路由

改动：`SettingsController.update/replace/mutate` 与 `ConfigEditor.edit` 拒绝改写锁定字段（`SettingsForms` 保持无策略耦合，通过 `ConfigEditor.edit` 自动受保护）；`SettingsController.describe` 返回 `lockedFields` 供界面置灰（界面渲染属 `client-ui`，R87）。代码：`packages/api/settings-controller/src/index.ts:98,116,133,152,187`；`packages/settings/settings/src/types.ts:22-45`；`packages/boot/config-editor/src/index.ts:87`

### app-boot-T40 正常：设置中选择被禁止的权限预设被拒绝

- 类型：正常
- 需求：R82、R83
- 优先级：P0
- 怎么验：单测（`packages/api/settings-controller/tests/settings-controller.host.spec.ts`）
- 给定 策略只允许 `workspace-write`
- 当 通过 `update` 把权限预设改成 `read-only`
- 那么 返回类型化的"策略锁定"错误，`$DSH_HOME/cordis.patch.yml` 内容不变

### app-boot-T41 正常：ConfigEditor 改写策略锁定的网关/模型字段被拒绝

- 类型：正常
- 需求：R85
- 优先级：P0
- 怎么验：单测（`packages/settings/settings/tests/configuration.spec.ts`）
- 给定 `systemPolicy` 锁定 `llm-intranet-sync` 的 `lockedGatewayBase` / `allowedModelIds`（已在 `lockedConfigPaths['llm-intranet-sync']` 登记 `baseUrl`、`gatewayBase`、`allowedModelIds`）
- 当 `ConfigEditor.edit` 尝试向 `llm-intranet-sync` 写入 `baseUrl`、`gatewayBase` 或 `allowedModelIds`
- 那么 在 `writeFileAtomic` 前抛出 `PolicyLockedError`，补丁文件不变

### app-boot-T42 边界：一次写入同时含锁定和未锁定字段

- 类型：边界
- 需求：R83
- 优先级：P1
- 怎么验：单测（`packages/api/settings-controller/tests/settings-controller.host.spec.ts`）
- 给定 策略锁定权限预设
- 当 `replace` 一次提交权限预设和主题两个字段
- 那么 整次写入被拒绝，两个字段都不写入

### app-boot-T43 出错：describe 标出锁定字段

- 类型：出错
- 需求：R83
- 优先级：P2
- 怎么验：单测（`packages/api/settings-controller/tests/settings-controller.host.spec.ts`）
- 给定 策略锁定权限预设
- 当 调用 `describe`
- 那么 该字段带锁定标记和锁定值，客户端可据此禁止编辑

### app-boot-T44 重复请求：拒绝后重试同一写入

- 类型：重复请求
- 需求：R83
- 优先级：P2
- 怎么验：单测（`packages/api/settings-controller/tests/settings-controller.host.spec.ts`）
- 给定 一次写入已被锁定拒绝
- 当 同样的写入再提交一次
- 那么 结果相同，文件不变

### app-boot-T45 并发：两个客户端同时写设置

- 类型：并发
- 需求：R83
- 优先级：P2
- 怎么验：单测（`packages/settings/settings/tests/editor-failures.spec.ts`）
- 给定 客户端 A 改主题，客户端 B 改锁定字段，同时提交
- 当 两次写入并发执行
- 那么 A 成功，B 被拒绝；锁定字段在文件中保持原值

## 入口：插件管理写路由

改动：`setPluginEnabled` / `writePluginEnabled` 拒绝改锁定插件；`setBundleEnabled` 不能加回移除清单插件；`listPlugins` 的 `readOnlyReason` 新增"策略锁定"。代码：`packages/boot/plugin-manager/src/index.ts:465-477,832,837,850`；`packages/boot/plugin-manager/src/patch.ts:25`

### app-boot-T46 正常：启用锁定插件被拒绝

- 类型：正常
- 需求：R84
- 优先级：P0
- 怎么验：单测（`packages/boot/plugin-manager/tests/manager.spec.ts`）
- 给定 策略锁定 `deepseek-account` 为禁用
- 当 `setPluginEnabled('deepseek-account', true)`
- 那么 返回锁定错误；`listPlugins` 中该插件 `readOnlyReason` 为策略锁定

### app-boot-T47 边界：启用一个含移除清单插件的 bundle

- 类型：边界
- 需求：R84
- 优先级：P1
- 怎么验：单测（`packages/boot/plugin-manager/tests/manager.spec.ts`）
- 给定 某可选 bundle 包含 `deepseek-account`
- 当 `setBundleEnabled` 启用该 bundle
- 那么 bundle 其他插件按原逻辑启用，`deepseek-account` 仍禁用

### app-boot-T48 出错：禁用一个被锁定为启用的插件

- 类型：出错
- 需求：R84
- 优先级：P2
- 怎么验：单测（`packages/boot/plugin-manager/tests/manager.spec.ts`）
- 给定 策略锁定 `llm-intranet-sync` 为启用
- 当 `setPluginEnabled('llm-intranet-sync', false)`
- 那么 返回锁定错误，补丁文件不变

### app-boot-T49 重复请求：重复提交被拒绝的启用请求

- 类型：重复请求
- 需求：R84
- 优先级：P3
- 怎么验：单测（`packages/boot/plugin-manager/tests/patch.spec.ts`）
- 给定 一次启用已被拒绝
- 当 再提交一次
- 那么 结果相同，补丁文件不变

### app-boot-T50 并发：插件管理器写补丁时热重载

- 类型：并发
- 需求：R84
- 优先级：P2
- 怎么验：单测（`packages/boot/plugin-manager/tests/package-reload.spec.ts`）
- 给定 用户启用一个普通插件，同时 profile 热重组
- 当 两者并发
- 那么 重组后锁定插件仍禁用，普通插件按用户选择

## 入口：发布组合

改动：从桌面、Web、headless 发布组合卸下 `deepseek-account`、遥测/统计/反馈上报、公网搜索、插件源探测与推荐（Q34：包留在仓库）；`createPluginProfile` 随包生效。代码：`packages/util/official-bundles/src/bundles.ts:14-16`；`apps/desktop/src/project-manager.ts:33,201`；`packages/client/ui-plugin-manager/src/index.ts:27`

### app-boot-T51 正常：全新用户目录不出现 DeepSeek 登录、充值、余额、官方模型

- 类型：正常
- 需求：R60、R65
- 优先级：P0
- 怎么验：测试环境（e2e，Web 浏览器自动化，`pnpm dsh web --patch apps/web/tests/pin-browse-picker.overlay.yml`）
- 给定 全新 `$DSH_HOME`，没有补丁文件
- 当 启动并登录
- 那么 所有页面没有上述内容；模型列表只有网关返回的模型

### app-boot-T52 正常：上报插件、公网搜索、插件源探测都不在生效组合

- 类型：正常
- 需求：R62、R63、R64
- 优先级：P0
- 怎么验：单测（`packages/util/official-bundles/tests/official-bundles.spec.ts`）+ 快照（工具列表）
- 给定 默认安装
- 当 查看生效插件组合和模型可用工具列表
- 那么 没有会话遥测、产品统计、消息反馈、使用量上报四类插件，没有公网搜索工具；插件管理器不向插件源发请求、不显示推荐；设置中没有开启上报的选项

### app-boot-T53 正常：全流程不访问公网（网络隔离冒烟）

- 类型：正常
- 需求：R61
- 优先级：P0
- 怎么验：测试环境（只放行内网网段的网络隔离环境，抓包）
- 给定 全新安装，防火墙只放行内网地址并记录被拦截的连接
- 当 完成登录、一次对话、一次 Shell 工具调用
- 那么 抓到的目标地址全部是内网地址，没有被拦截的公网连接

### app-boot-T54 边界：用户把移除的插件写进自己的补丁

- 类型：边界
- 需求：R65、R84
- 优先级：P1
- 怎么验：单测（`packages/boot/app-boot/tests/profile.spec.ts`）
- 给定 默认策略；用户 profile 补丁启用 `deepseek-account`
- 当 启动
- 那么 R60 至 R64 仍全部成立

### app-boot-T55 出错：移除后依赖官方插件的代码路径

- 类型：出错
- 需求：R60
- 优先级：P1
- 怎么验：单测（`packages/api/session-controller` 默认模型初始化）
- 给定 组合中没有 `deepseek-account`
- 当 新建会话（`initializeDefaultModel` 原本写死 `deepseek-account`）
- 那么 不抛错、不显示官方登录提示；用户从未选过模型时不选中任何模型，选过且仍可见时恢复为该内网网关模型

### app-boot-T56 重复请求：升级安装后旧补丁中的启用项不恢复插件

- 类型：重复请求
- 需求：R65
- 优先级：P2
- 怎么验：测试环境（e2e，`apps/cli/tests/optional-bundle-transitions.e2e.ts`）
- 给定 旧版本用户目录的补丁里启用过 `web-search`
- 当 新版本启动两次
- 那么 两次都没有公网搜索工具

### app-boot-T57 并发：不适用

- 类型：并发
- 需求：R65
- 优先级：P3
- 怎么验：单测
- 不跑：发布组合是构建产物里的静态数据，运行时没有并发修改
- 给定 无
- 当 无
- 那么 无

## 入口：构建门禁 移除清单检查

新增：发布组合出现 R60–R63 移除的插件即失败，注册到 `ciSharedStaticGates`。代码：new（扩展 `scripts/verify-default-product-isolation.ts`，注册 `scripts/run-gates.ts:384-396`）

### app-boot-T58 正常：组合干净时检查通过

- 类型：正常
- 需求：R111
- 优先级：P1
- 怎么验：单测（门禁脚本测试，`scripts/tests/verify-default-product-isolation.spec.ts` 及 `pnpm run hygiene`）
- 给定 当前发布组合
- 当 运行 `pnpm run hygiene` 中的 `verify-default-product-isolation` 门禁
- 那么 通过

### app-boot-T59 出错：有人把 deepseek-account 加回发布组合

- 类型：出错
- 需求：R111
- 优先级：P0
- 怎么验：单测（门禁脚本测试，使用临时组合）
- 给定 `PROFILE_TEMPLATES.web` 加回 `deepseek-account`
- 当 运行门禁
- 那么 失败并指出组合名和插件名

### app-boot-T60 边界：移除插件只在非发布的测试组合中出现

- 类型：边界
- 需求：R111
- 优先级：P2
- 怎么验：单测（门禁脚本测试）
- 给定 测试 fixture 组合包含 `deepseek-account`
- 当 运行门禁
- 那么 通过；门禁只检查发布的桌面、Web、headless 组合

### app-boot-T61 重复请求：门禁多次运行结果稳定

- 类型：重复请求
- 需求：R111
- 优先级：P3
- 怎么验：单测
- 不跑：门禁是对静态文件的纯检查，没有状态，重复运行结果必然相同
- 给定 无
- 当 无
- 那么 无

### app-boot-T62 并发：不适用

- 类型：并发
- 需求：R111
- 优先级：P3
- 怎么验：单测
- 不跑：门禁单进程顺序执行，没有并发入口
- 给定 无
- 当 无
- 那么 无

## 入口：webworker 运行时对 app-boot 的结构类型

webworker 运行时用本地接口 `AppBootFace` 声明 app-boot 的函数，并以 `require('@deepseek-ai/dsh-app-boot') as AppBootFace` 强转，app-boot 签名变化时 typecheck 不报错。改为让 app-boot 的实际导出类型必须能赋给 `AppBootFace`，签名一变 `pnpm run typecheck` 就失败（Q48）。代码：`packages/experimental/webworker-runtime/src/worker-host.ts:225,350-362`

### app-boot-T64 正常：签名一致时 typecheck 通过，webworker 照常启动

- 类型：正常
- 需求：R30
- 优先级：P1
- 怎么验：单测（`pnpm run typecheck`；`packages/experimental/webworker-runtime/tests` 现有启动用例）
- 给定 `worker-host.ts` 用 app-boot 的实际导出类型检查 `AppBootFace`，app-boot 签名未变
- 当 运行 typecheck 和 webworker 运行时的测试
- 那么 都通过；运行时行为与改动前一致

### app-boot-T65 边界：app-boot 只新增可选参数时不误报

- 类型：边界
- 需求：R30
- 优先级：P2
- 怎么验：单测（`pnpm run typecheck`）
- 给定 在本地副本里给 `loadLayeredEnv` 增加一个可选参数
- 当 运行 typecheck
- 那么 通过，webworker 运行时不需要改

### app-boot-T66 重复请求：不适用

- 类型：重复请求
- 需求：R30
- 优先级：P3
- 怎么验：单测（`pnpm run typecheck`）
- 不跑：这是编译期类型检查，没有请求，重复运行结果相同
- 给定 同一份代码
- 当 连续运行两次 typecheck
- 那么 结果相同

### app-boot-T67 并发：不适用

- 类型：并发
- 需求：R30
- 优先级：P3
- 怎么验：单测（`pnpm run typecheck`）
- 不跑：编译期检查没有共享运行状态
- 给定 同一份代码
- 当 两个终端同时运行 typecheck
- 那么 结果相同

### app-boot-T63 出错：app-boot 签名变化时 typecheck 失败

- 类型：出错
- 需求：R30、R110
- 优先级：P1
- 怎么验：单测（`pnpm run typecheck`，Q48）
- 给定 `worker-host.ts` 用 app-boot 的实际导出类型检查 `AppBootFace`，不再强转
- 当 在本地副本里给 `readProfilePatches` 增加一个必填参数，运行 typecheck
- 那么 typecheck 失败并指向 `packages/experimental/webworker-runtime/src/worker-host.ts`；还原后通过

## 受影响的老代码

| 代码 | 为什么受影响 | 覆盖它的现有测试 |
|---|---|---|
| `HmrService` 重组 profile（`packages/boot/hmr/src/index.ts:943`） | 调用 `readProfilePatches`，结果将含策略层 | `packages/boot/hmr/tests/profile.spec.ts`、`packages/boot/hmr/tests/package-reload.spec.ts` |
| `PluginManager.listPlugins`（`packages/boot/plugin-manager/src/index.ts:466`） | 调用 `readProfilePatches` 计算行，将含策略层 | `packages/boot/plugin-manager/tests/manager.spec.ts` |
| `PluginManager` 重组（`packages/boot/plugin-manager/src/index.ts:1252`） | 同上 | `packages/boot/plugin-manager/tests/manager.spec.ts`、`packages/boot/plugin-manager/tests/package-reload.spec.ts` |
| `writePluginEnabled` 读补丁（`packages/boot/plugin-manager/src/patch.ts:40`） | 调用 `loadOptionalPatches` / `parsePatchList` | `packages/boot/plugin-manager/tests/patch.spec.ts` |
| `ConfigEditor` 合成前后对比（`packages/boot/config-editor/src/index.ts:95,136`） | 调用 `readProfilePatches`，对比结果将含策略层 | `packages/settings/settings/tests/configuration.spec.ts`、`packages/settings/settings/tests/editor-failures.spec.ts` |
| resource store 补丁读取（`packages/boot/app-boot/src/profile-context.ts:52`） | 调用 `loadOptionalPatches`，位于策略层之下 | `packages/boot/app-boot/tests/profile-resources.spec.ts` |
| `collectConfigDumpLayers`（`apps/cli/src/dump-config.ts:51,65`）及 `apps/cli/src/dump-config-schema.ts:31` | 导出各层，需包含策略层 | `apps/cli/tests/args.spec.ts`、`apps/cli/tests/dump-config-schema.expected.e2e.ts` |
| CLI `loadLayeredEnv`（`apps/cli/src/bin.ts:36`） | 环境层需被策略压过 | `packages/boot/app-boot/tests/app-boot.spec.ts`、`apps/cli/tests/built-bin.e2e.ts` |
| 桌面 Host `loadLayeredEnv`（`apps/desktop-host/src/index.ts:33`） | 同上 | `apps/cli/tests/desktop-host.e2e.ts` |
| Web 测试脚手架（`apps/web/tests/scaffold.ts:852`） | 调用 `readProfilePatches('dsh', …)`，签名或结果变化需同步 | 本身是测试代码 |
| webworker 运行时（`packages/experimental/webworker-runtime/src/worker-host.ts:359-360,438,448`） | 以结构类型声明 `readProfilePatches`、`loadLayeredEnv` 并调用，签名变化会破坏它 | `pnpm run typecheck`（见 app-boot-T63、Q48） |
| `SettingsController.describe`（`packages/api/settings-controller/src/index.ts:98`） | 新增锁定字段返回 | `packages/api/settings-controller/tests/settings-controller.host.spec.ts` |
| 插件管理界面 `readOnlyReason` 展示（`packages/client/ui-plugin-manager/src/index.ts:27`） | 新增"策略锁定"原因与 R64 默认值变化 | `packages/client/ui-plugin-manager/tests/manager-store.client.spec.ts` |
| headless `--permission-mode`（`packages/bundle/headless/src/startup.ts:60,143`） | 需按策略拒绝 | `packages/bundle/headless/tests/startup.spec.ts` |
| 官方组合模板测试（`packages/util/official-bundles/src/bundles.ts:14-16`） | 卸下插件后模板变化 | `packages/util/official-bundles/tests/official-bundles.spec.ts` |
| 测试辅助对 `readProfilePatches` 的调用（`packages/settings/settings/tests/profile-composition.ts:34`、`packages/settings/settings/tests/configuration-fixture.ts:41` 等） | 签名变化需同步 | 本身是测试代码 |
