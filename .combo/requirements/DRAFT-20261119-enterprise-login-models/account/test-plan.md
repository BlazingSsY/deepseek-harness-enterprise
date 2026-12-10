# 测试计划 —— account（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的用例，把标题里的编号划掉（例如 `### ~~account-T3~~ …`），下面写原因。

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

第一批（核心闭环）。只写这次新增或改动的入口：

- 企业身份服务 `dsh-identity-enterprise`（新）：登录、续期、退出、状态、资料、状态推送；出站 `POST {authBase}/login`、`/refresh`、`/logout`。
- `account.*` Remote：`startSignIn`、`cancelSignIn`、`getProfile`、`signOut`、`watch`、`watchExpiry` 改为依赖企业身份服务；`getBalance`、`getUnnotifiedBonuses`、`ackBonusNotified` 在企业版下线。
- 客户端登录界面（`shell.overlay`，桌面与 Web 共用），未登录挡住工作区。
- 会话过期、停用、吊销的处理：网关 401（令牌过期/无效）或 403 `account_disabled`（账号停用）触发身份服务续期或短路过期，客户端退回登录界面并说明原因。
- 退出登录：本机删除刷新令牌、撤销模型、取消运行中的任务、后台重试吊销；对话显示"已退出登录"。
- "设置 → 账号"页：四项资料和退出按钮。
- 桌面主进程删除 DeepSeek 登录与欢迎窗口路径。
- 桌面 Host 与 Web Host 的 Node 进程信任操作系统证书库。

第二批（公网插件卸载、权限锁定、系统策略、品牌、审计）不在本计划内。

## 入口：账号密码登录（`account.startSignIn` / `account.cancelSignIn` → `POST {authBase}/login`）

`startSignIn` 改为提交用户名（工号，Q1）和密码，由企业身份服务向内嵌认证地址发 `POST {authBase}/login`；返回中文失败原因；认证地址不是 HTTPS 时不发请求。代码：`packages/api/account-controller/src/index.ts:65-67,74-75`；身份服务 new（`packages/credentials/identity-enterprise/src/index.ts`）

### account-T1 正常：正确用户名和密码登录成功并进入工作区

- 类型：正常
- 需求：R20、R21
- 优先级：P0
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/login.spec.ts`）+ 客户端组件测试（`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 全新用户目录；认证服务（测试替身）对用户名 `E10001`、密码 `Passw0rd!` 返回访问令牌、刷新令牌和资料（账户名"张三"、公司"示例公司"、部门"研发部"）
- 当 在登录界面输入 `E10001` / `Passw0rd!` 并点击"登录"
- 那么 `account.watch` 推送已登录状态；登录界面关闭，工作区可用；不出现任何配置向导（API key、模型、地址）

### account-T2 边界：用户名或密码为空、首尾带空格

- 类型：边界
- 需求：R20、R22
- 优先级：P2
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 登录界面
- 当 用户名为空或密码为空时点击"登录"；以及用户名输入 ` E10001 `
- 那么 空字段时"登录"按钮不可用，不发请求；用户名去掉首尾空格后提交为 `E10001`，密码原样提交

### account-T3 出错：密码错误、账号锁定、账号停用、认证服务不可达

- 类型：出错
- 需求：R22
- 优先级：P0
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/login.spec.ts`）+ 客户端组件测试（`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 认证服务替身依次返回：密码错误、账号锁定（连续失败 5 次，Q6）、账号停用；最后一次让认证服务连接被拒绝
- 当 每种情况下点击"登录"
- 那么 依次提示"用户名或密码错误"、"账号已锁定，请 15 分钟后再试"、"账号已停用，请联系管理员"、"无法连接认证服务，请检查网络后重试"；客户端不崩溃，仍停在登录界面，可以再次登录

### account-T4 出错：认证地址不是 HTTPS 时拒绝提交密码

- 类型：出错
- 需求：R29
- 优先级：P0
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/login.spec.ts`）
- 给定 内嵌认证地址为 `http://10.0.0.5:8443`
- 当 输入用户名和密码并点击"登录"
- 那么 不发出任何网络请求（替身收到 0 次请求）；提示"连接不安全：认证地址不是 HTTPS，已拒绝提交密码"；地址为 `https://` 时正常提交

### account-T5 出错：登录过程中密码不落盘、不进日志

- 类型：出错
- 需求：R23
- 优先级：P0
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/credential-storage.spec.ts`）+ 测试环境（真实安装包，`grep -r` 用户目录与日志目录）
- 给定 一次失败登录（密码 `WrongPass#1`）和一次成功登录（密码 `Passw0rd!`），日志级别调到 debug
- 当 检查用户目录下所有文件、Host 日志和桌面主进程日志
- 那么 搜不到 `WrongPass#1` 和 `Passw0rd!`；凭据记录里只有刷新令牌，没有访问令牌和密码；刷新令牌所在文件权限为 `0600`

### account-T6 重复请求：登录按钮连点两次

- 类型：重复请求
- 需求：R21
- 优先级：P1
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 认证服务替身延迟 500 ms 才返回成功
- 当 连续点击"登录"两次
- 那么 第一次点击后按钮变为"登录中…"且不可用；认证服务只收到 1 次 `/login`；只保存一份刷新令牌

### account-T7 并发：登录进行中取消，再重新登录

- 类型：并发
- 需求：R20、R21
- 优先级：P2
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/login.spec.ts`）
- 给定 第一次 `/login` 挂起未返回
- 当 调用 `account.cancelSignIn`，随后立刻用同一账号再次 `startSignIn`，然后第一次请求才返回成功
- 那么 第一次请求的结果被丢弃，不写入凭据；最终状态只来自第二次登录；本机只有一份刷新令牌

## 入口：启动时用刷新令牌续期（身份服务启动 → `POST {authBase}/refresh`）

身份服务启动时读取本机刷新令牌，调用 `/refresh` 换取新访问令牌并轮换刷新令牌（Q6）。代码：new（`packages/credentials/identity-enterprise/src/index.ts`）；参考 `packages/credentials/deepseek-account-platform/src/index.ts:167-175`

### account-T8 正常：重新打开客户端直接进入工作区

- 类型：正常
- 需求：R24
- 优先级：P0
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/refresh.spec.ts`）+ e2e（`apps/web/tests/enterprise-login.e2e.ts`）
- 给定 已登录后关闭客户端，本机保存刷新令牌 `rt-1`
- 当 重新打开客户端
- 那么 身份服务用 `rt-1` 调 `/refresh`，拿到新访问令牌和新刷新令牌 `rt-2`；本机记录换成 `rt-2`；不显示登录界面，直接进入工作区

### account-T9 边界：刷新令牌 30 天未使用已过期

- 类型：边界
- 需求：R24、R25
- 优先级：P1
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/refresh.spec.ts`）
- 给定 本机刷新令牌最后使用于 30 天零 1 分钟前，认证服务对它返回已过期
- 当 启动客户端
- 那么 删除本机刷新令牌；显示登录界面，提示"登录已过期，请重新登录"

### account-T10 出错：启动时认证服务不可达

- 类型：出错
- 需求：R24
- 优先级：P1
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/refresh.spec.ts`）
- 给定 本机有有效刷新令牌，认证服务连接被拒绝
- 当 启动客户端
- 那么 保留本机刷新令牌（不当作退出）；显示登录界面并提示"无法连接认证服务，请检查网络后重试"；认证服务恢复后点击"重试"即续期成功并进入工作区，不要求输入密码

### account-T11 重复请求：旧会话的续期结果晚到

- 类型：重复请求
- 需求：R24、R25
- 优先级：P1
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/refresh.spec.ts`）
- 给定 旧会话的续期请求尚未完成，用户已重新登录并保存新凭据
- 当 旧请求返回成功或失败
- 那么 当前登录状态和新凭据不变；下一次请求使用新会话凭据，不主动重放旧令牌

### account-T12 并发：两个续期请求同时使用同一个刷新令牌

- 类型：并发
- 需求：R24
- 优先级：P0
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/refresh.spec.ts`）
- 给定 访问令牌刚过期，本机刷新令牌为 `rt-1`
- 当 两个模型请求同时触发续期
- 那么 认证服务只收到 1 次带 `rt-1` 的 `/refresh`；两个请求都拿到同一个新访问令牌；本机只保存 `rt-2`；用户不被退出

## 入口：会话过期、停用、吊销（网关 401 / 403 `account_disabled` → 身份服务过期 → `account.watchExpiry` → 登录界面）

网关对过期/无效令牌返回 401（`token_expired` / `unauthorized`，续期时认证服务对吊销令牌返回 401 `refresh_token_invalid`）或对停用账号返回 403 `account_disabled` 时，模型请求错误监听触发企业身份续期或短路过期，客户端退回登录界面并说明原因。代码：`packages/llm/llm-deepseek-account/src/index.ts:45-49`（参考，企业版在新身份服务里实现）；`packages/api/account-controller/src/index.ts:96-119`；`packages/client/ui-settings-account/src/client/index.ts:199`；新事件登记在 `packages/api/remotes/src/remote-events.ts:35-36`

### account-T13 正常：管理员停用账号后下一次请求退回登录界面

- 类型：正常
- 需求：R25
- 优先级：P0
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/expiry.spec.ts`）+ 客户端组件测试（`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 用户已登录并在使用中
- 当 管理员停用该账号，用户发出下一次对话，网关返回 403（错误码 `account_disabled`）
- 那么 本机刷新令牌被删除；客户端显示登录界面，提示"账号已停用，请联系管理员"；工作区被挡住

### account-T14 边界：访问令牌恰好过期但刷新令牌有效

- 类型：边界
- 需求：R24、R25
- 优先级：P1
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/expiry.spec.ts`）
- 给定 访问令牌签发已满 15 分钟，网关返回 401（原因：访问令牌过期），刷新令牌有效
- 当 用户发出对话
- 那么 身份服务先续期再重试一次请求，对话正常完成；不显示登录界面

### account-T15 出错：令牌被吊销

- 类型：出错
- 需求：R25
- 优先级：P0
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/expiry.spec.ts`）
- 给定 管理员在后台吊销该用户的刷新令牌
- 当 访问令牌过期后续期，认证服务返回已吊销
- 那么 本机刷新令牌被删除；显示登录界面，提示"登录已失效，请重新登录"

### account-T16 重复请求：同一次停用收到多个并行 403 `account_disabled`

- 类型：重复请求
- 需求：R5、R25
- 优先级：P2
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/expiry.spec.ts`、`packages/api/account-controller/tests/controller.spec.ts`）
- 给定 账号已停用
- 当 三个并行请求先后都收到 403（错误码 `account_disabled`）并触发 `invalidateAccessToken(token, 'account_disabled')`
- 那么 走 403 短路登出路径（不发起 `/refresh`），三个并行通知被合并：本机刷新令牌只删除一次，过期事件只推送一次，登录界面只出现一次，提示只显示一条

### account-T17 并发：过期发生时用户正在登录界面重新登录

- 类型：并发
- 需求：R25
- 优先级：P2
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/expiry.spec.ts`）
- 给定 旧会话的一个请求在途；用户已在登录界面用新密码登录成功
- 当 旧请求随后收到 401
- 那么 旧请求的 401 不删除新登录的刷新令牌，用户保持已登录

## 入口：登录界面挡住工作区（`shell.overlay`）

新登录界面放在客户端 UI 里，桌面与 Web 共用（Q35）；未登录时侧边栏和会话不可用。代码：`packages/client/ui-settings-account/src/client/index.ts:279-311`；`packages/client/ui-settings-account/src/client/onboarding-state.ts:221`

### account-T18 正常：全新用户目录启动只显示登录界面

- 类型：正常
- 需求：R20
- 优先级：P0
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）+ e2e（`apps/web/tests/enterprise-login.e2e.ts`）
- 给定 全新用户目录，本机没有刷新令牌
- 当 启动客户端（桌面和 Web 各一次）
- 那么 只显示登录界面（用户名、密码、登录按钮）；侧边栏、会话列表、新建对话都不可用；不显示 DeepSeek 登录、API key 引导和配置向导

### account-T19 边界：身份状态还在加载时

- 类型：边界
- 需求：R20、R24
- 优先级：P2
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 `account.watch` 第一条状态还没到
- 当 渲染工作区
- 那么 显示加载状态，工作区不可操作；不先闪出登录界面再消失

### account-T20 出错：`account.watch` 流中断

- 类型：出错
- 需求：R20
- 优先级：P2
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 已登录，`account.watch` 流异常结束
- 当 客户端重连流
- 那么 重连前工作区保持当前状态不被误挡；重连后按最新状态显示

### account-T21 重复请求：重复推送同一已登录状态

- 类型：重复请求
- 需求：R21
- 优先级：P3
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 已登录
- 当 `account.watch` 连续推送两条相同的已登录状态
- 那么 工作区不重新挂载，当前输入框内容不丢失

### account-T22 并发：Web 两个标签页同时打开

- 类型：并发
- 需求：R20、R27
- 优先级：P2
- 怎么验：测试环境（e2e，`apps/web/tests/enterprise-login.e2e.ts`）
- 给定 Web 端两个标签页连到同一 Host，都已登录
- 当 在标签页 A 退出登录
- 那么 标签页 B 也显示登录界面

## 入口：退出登录（`account.signOut` → 本机删令牌、撤销模型、取消任务、后台 `POST {authBase}/logout`）

本机立即删除刷新令牌、撤销模型并回到登录界面，服务端吊销失败时后台退避重试（Q17）；运行中的任务以"已退出登录"取消（Q35）。代码：`packages/api/account-controller/src/index.ts:89-90`；`packages/credentials/deepseek-account/src/account-tasks.ts:27-31`（换 hook reason）；`packages/client/ui-chat/src/client/conversation-nodes/turn-error.ts:42-43`；吊销重试参考 `packages/credentials/deepseek-account-platform/src/logout.ts:21-37`

### account-T23 正常：退出登录回到登录界面并吊销令牌

- 类型：正常
- 需求：R27
- 优先级：P0
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/logout.spec.ts`）+ 客户端组件测试（`packages/client/ui-settings-account/tests/sign-out-dialog.client.spec.tsx`）
- 给定 已登录，认证服务可达
- 当 在"设置 → 账号"点击"退出登录"并确认
- 那么 本机凭据记录被删除；模型选择器没有模型；显示登录界面；认证服务收到 1 次 `/logout`，该刷新令牌被吊销

### account-T24 正常：退出时运行中的对话显示"已退出登录"

- 类型：正常
- 需求：R112
- 优先级：P0
- 怎么验：单测（`packages/client/ui-chat/tests/conversation-node-definitions.client.spec.ts`）+ 快照（keyless 录制会话，覆盖取消原因文本）
- 给定 一轮对话正在运行
- 当 用户退出登录
- 那么 该轮被取消，显示"已退出登录"；界面上没有 "DeepSeek" 字样；错误代码仍为 `ACCOUNT_SIGNED_OUT`

### account-T25 边界：没有运行中的任务时退出

- 类型：边界
- 需求：R27、R112
- 优先级：P3
- 怎么验：单测（`packages/api/account-controller/tests/signout-impact.spec.ts`）
- 给定 已登录，没有运行中的对话
- 当 退出登录
- 那么 不调用 `agent.cancel`；已完成的会话记录不被改动

### account-T26 出错：认证服务不可达时退出，恢复后补吊销

- 类型：出错
- 需求：R27
- 优先级：P0
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/logout.spec.ts`，假时钟）
- 给定 已登录，认证服务连接被拒绝
- 当 点击"退出登录"
- 那么 立即回到登录界面，本机不再有刷新令牌，模型选择器没有模型；后台按退避重试 `/logout`；认证服务恢复后该刷新令牌被吊销，重试停止

### account-T27 重复请求：连点两次退出登录

- 类型：重复请求
- 需求：R27
- 优先级：P2
- 怎么验：单测（`packages/api/account-controller/tests/signout-impact.spec.ts`）
- 给定 已登录
- 当 连续调用两次 `account.signOut`
- 那么 两次都返回未登录状态，不报错；认证服务只收到 1 次 `/logout`

### account-T28 并发：退出后立即换另一个账号登录

- 类型：并发
- 需求：R27
- 优先级：P1
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/logout.spec.ts`）
- 给定 U1 退出时认证服务不可达，后台吊销重试未完成
- 当 U2 立即登录成功，随后 U1 的吊销重试成功
- 那么 只吊销 U1 的刷新令牌；U2 的刷新令牌和登录状态不受影响

### account-T45 正常：退出和过期事件转发到远程客户端

- 类型：正常
- 需求：R25、R26
- 优先级：P1
- 怎么验：单测（`packages/api/remotes/tests/remote-events.host.spec.ts`，Q45）
- 给定 一个远程客户端已连接 Host，U1 已登录
- 当 Host 上 U1 退出登录；另一次 U1 的刷新令牌过期
- 那么 远程客户端各收到一次企业身份退出事件和过期事件；`API_REMOTE_FORWARDED_EVENTS` 包含这两个事件名

### account-T46 正常：测试用默认账号快照是企业账号形态

- 类型：正常
- 需求：R20
- 优先级：P2
- 怎么验：单测（新增 `packages/test-support/client-runtime/tests/remote-default-responses.client.spec.ts`；`pnpm run typecheck`，Q47）
- 给定 测试运行时用默认远程响应启动，没有覆盖 `account/watch`
- 当 读取 `account/watch` 的第一条快照
- 那么 快照是未登录的企业账号状态，字段与企业账号快照类型一致；不含 `usageUrl`、`topUpUrl`，不出现 `platform.deepseek.com`

## 入口：首次登录强制修改密码（`account.changePassword` → `POST {authBase}/change-password`）

管理员新建或重置密码的用户首次登录返回 `mustChangePassword=true`，客户端显示强制改密界面并保持工作区不可操作，改密成功后落盘 `0600` 刷新令牌并进入工作区。代码：new（`packages/credentials/identity-enterprise/src/index.ts`、`packages/api/account-controller/src/index.ts`、`packages/client/ui-settings-account/src/client/EnterpriseLoginOverlay.tsx`）

### account-T47 正常：首次登录拦截进入改密界面，改密成功后落盘并解锁工作区

- 类型：正常
- 需求：R6、R20、R21、R23
- 优先级：P0
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/login.spec.ts`）+ 客户端组件测试（`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 新建用户 `E10002` 提交初始密码 `Init#123` 后，认证服务返回 `mustChangePassword=true` 与 `password-change` 受限令牌
- 当 登录界面自动切换为强制改密表单（工作区仍为 `inert` 且本机未写入刷新令牌），随后输入旧密码 `Init#123`、新密码 `NewPass#456` 与一致的确认密码并提交
- 那么 调用 `POST {authBase}/change-password` 成功后刷新令牌以 `0600` 写入本机，状态切换为 `signed-in` 并释放工作区遮罩；文件与日志中不含 `Init#123` 和 `NewPass#456`

### account-T48 边界：新密码为空或确认新密码不一致时不发请求

- 类型：边界
- 需求：R6、R20
- 优先级：P2
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 处于 `password-change-required` 强制改密界面
- 当 旧密码或新密码为空，或确认新密码与新密码不一致时尝试提交
- 那么 提交按钮禁用或前端校验拦截，不向 Host 发起 `account.changePassword` 请求，工作区保持不可用

### account-T49 出错：新旧密码相同、旧密码错误或锁定期内改密被拒

- 类型：出错
- 需求：R6、R22、R23
- 优先级：P1
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/login.spec.ts`）+ 客户端组件测试（`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 处于 `password-change-required` 状态，认证服务依次返回 400 `password_unchanged`、401 `invalid_credentials`、423 `account_locked`
- 当 依次提交改密表单
- 那么 分别展示对应中文错误提示（含锁定剩余分钟），状态保持 `password-change-required`，不写本机凭据，任何日志均不含新旧密码明文

### account-T50 重复请求：改密提交防连点

- 类型：重复请求
- 需求：R6、R21
- 优先级：P2
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/login.spec.ts`、`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 认证服务延迟返回改密结果
- 当 用户连续点击两次提交改密按钮
- 那么 提交期间按钮禁用且服务层去重，只向认证服务发出 1 次 `POST {authBase}/change-password` 请求

### account-T51 并发：改密请求进行中并发触发取消返回或新登录尝试

- 类型：并发
- 需求：R6、R21
- 优先级：P2
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/login.spec.ts`、`packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`）
- 给定 首次改密请求已发出、认证服务尚未返回
- 当 同一时刻用户点击返回/取消（或另一客户端窗口并发发起新的 `startSignIn` / `changePassword`）
- 那么 旧改密尝试的世代号失效，晚到的旧响应被丢弃，不会把已取消或切换后的状态覆写为旧账号已登录，也不写入旧刷新令牌

## 入口：账号资料与"设置 → 账号"页（`account.getProfile`、`settings.section` account；`account.getBalance` 等下线）

`getProfile` 返回用户名、账户名、公司、部门；账号页显示这四项和"退出登录"，不显示充值、余额、赠金；`getBalance`、`getUnnotifiedBonuses`、`ackBonusNotified` 在企业版不提供。代码：`packages/api/account-controller/src/index.ts:25-28,34-37,43-46,54-56`；`packages/client/ui-settings-account/src/client/index.ts:313-352`；`packages/client/ui-settings-account/src/client/AccountSection.tsx:112-115`

### account-T29 正常：账号页显示四项资料和退出按钮

- 类型：正常
- 需求：R26
- 优先级：P0
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/account.client.spec.tsx`）
- 给定 已登录，资料为用户名 `E10001`、账户名"张三"、公司"示例公司"、部门"研发部"
- 当 打开"设置 → 账号"
- 那么 依次显示这四项和"退出登录"按钮；没有充值、余额、赠金入口

### account-T30 边界：部门为空

- 类型：边界
- 需求：R26
- 优先级：P3
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/account.client.spec.tsx`）
- 给定 资料中部门为空
- 当 打开账号页
- 那么 部门一栏显示"—"，其余三项正常

### account-T31 出错：获取资料失败

- 类型：出错
- 需求：R26
- 优先级：P2
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/account.client.spec.tsx`）
- 给定 `account.getProfile` 因认证服务不可达失败
- 当 打开账号页
- 那么 显示"无法获取账号资料"和重试按钮；"退出登录"按钮仍可用

### account-T32 出错：企业版不再提供余额与赠金

- 类型：出错
- 需求：R26
- 优先级：P1
- 怎么验：单测（`packages/api/account-controller/tests/controller.spec.ts`）
- 给定 企业版组合
- 当 客户端加载账号模块
- 那么 不调用 `account.getBalance`、`account.getUnnotifiedBonuses`、`account.ackBonusNotified`；不出现赠金通知和额度提示

### account-T33 重复请求：反复打开账号页

- 类型：重复请求
- 需求：R26
- 优先级：P3
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/account.client.spec.tsx`）
- 给定 已登录
- 当 一分钟内打开账号页三次
- 那么 资料显示一致，不报错

### account-T34 并发：账号页打开时会话过期

- 类型：并发
- 需求：R25、R26
- 优先级：P2
- 怎么验：单测（客户端组件，`packages/client/ui-settings-account/tests/account.client.spec.tsx`）
- 给定 账号页已打开
- 当 收到会话过期事件
- 那么 账号页关闭，显示登录界面；不显示上一位用户的资料

## 入口：桌面主进程删除 DeepSeek 登录路径

删除桌面主进程的 DeepSeek 登录与欢迎窗口路径，欢迎窗口保持关闭（Q35）。代码：`apps/desktop/src/main.ts:618-660,1397-1401,1449`；`apps/desktop/src/welcome-api.ts:74`

### account-T35 正常：桌面全新安装启动不打开欢迎窗口和浏览器

- 类型：正常
- 需求：R20
- 优先级：P1
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`）
- 给定 全新用户目录
- 当 启动桌面客户端
- 那么 不创建欢迎窗口，不打开外部浏览器，主窗口显示客户端登录界面

### account-T36 边界：老版本留下的 DeepSeek 登录凭据

- 类型：边界
- 需求：R20、R100
- 优先级：P1
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/login.spec.ts`）
- 给定 用户目录里有旧版本保存的 DeepSeek 账户凭据
- 当 启动企业版
- 那么 不把旧凭据当作企业登录，显示登录界面；旧会话照常可打开

### account-T37 出错：收到 DeepSeek 登录回调深链

- 类型：出错
- 需求：R20
- 优先级：P2
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`）
- 给定 未登录
- 当 系统把一个 DeepSeek OAuth 回调深链交给桌面应用
- 那么 被忽略，不写入任何凭据，仍显示登录界面

### account-T38 重复请求：二次启动实例

- 类型：重复请求
- 需求：R20
- 优先级：P3
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`）
- 给定 桌面应用已运行
- 当 再次启动应用
- 那么 聚焦已有窗口，不打开欢迎窗口

### account-T39 并发：不适用

- 类型：并发
- 需求：R20
- 优先级：P3
- 怎么验：单测（`apps/desktop/tests/main-startup.spec.ts`）
- 不跑：这里只删除代码路径，没有新的共享状态，二次启动由 account-T38 覆盖
- 给定 —
- 当 —
- 那么 —

## 入口：Host 信任操作系统证书库

桌面 Host 与 Web Host 的 Node 进程启用系统证书库，认证服务和网关的 HTTPS 证书由已装进系统证书库的内网 CA 签发即可通过校验，安装包不内嵌 CA（Q10）。代码：`apps/desktop/src/host-process.ts:212-224`；Web Host 启动参数位置 new（设计时确定）；`packages/boot/app-boot/src/index.ts:137` 不改

### account-T40 正常：系统证书库里的内网 CA 签发的证书校验通过

- 类型：正常
- 需求：R114
- 优先级：P0
- 怎么验：单测（`apps/desktop/tests/host-process.spec.ts`，检查 Host 启动参数）+ 测试环境（内网 CA 装进 macOS 钥匙串和 Linux 系统证书库，真实安装包登录并拉模型）
- 给定 认证服务和网关的证书由内网 CA 签发，该 CA 已装进操作系统证书库，安装包未内嵌 CA
- 当 用户登录并拉取模型
- 那么 证书校验通过，登录成功，模型选择器显示可用模型

### account-T41 边界：证书链缺中间证书或主机名不符

- 类型：边界
- 需求：R114
- 优先级：P2
- 怎么验：测试环境（替换服务端证书）
- 给定 服务端证书的主机名与认证地址不一致
- 当 点击"登录"
- 那么 不提交密码；提示"无法连接认证服务：证书校验失败"

### account-T42 出错：CA 未装进系统证书库

- 类型：出错
- 需求：R114、R22
- 优先级：P1
- 怎么验：单测（`packages/credentials/identity-enterprise/tests/login.spec.ts`，替身返回证书校验错误）
- 给定 服务端证书由系统证书库中没有的 CA 签发
- 当 点击"登录"
- 那么 登录失败，提示"无法连接认证服务：证书校验失败"；客户端不崩溃，不退回到不校验证书

### account-T43 重复请求：不适用

- 类型：重复请求
- 需求：R114
- 优先级：P3
- 怎么验：单测（`apps/desktop/tests/host-process.spec.ts`）
- 不跑：证书库在 Host 进程启动时一次性启用，没有可重复提交的请求；登录重复点击由 account-T6 覆盖
- 给定 —
- 当 —
- 那么 —

### account-T44 并发：不适用

- 类型：并发
- 需求：R114
- 优先级：P3
- 怎么验：单测（`apps/desktop/tests/host-process.spec.ts`）
- 不跑：证书信任是进程级启动设置，没有共享可变状态；并发登录与续期由 account-T7、account-T12 覆盖
- 给定 —
- 当 —
- 那么 —

## 受影响的老代码

| 代码 | 为什么受影响 | 覆盖它的现有测试 |
|---|---|---|
| `AccountController`（`packages/api/account-controller/src/index.ts:11`） | `inject` 从 `deepseekAccount` 改为企业身份服务 | `packages/api/account-controller/tests/controller.spec.ts`、`packages/api/account-controller/tests/signout-impact.spec.ts` |
| `account.getProfile` / `watch` / `startSignIn` / `signOut` 调用方（`packages/client/ui-settings-account/src/client/index.ts:104,123,252,273`） | Remote 的参数和返回值改为企业登录 | `packages/client/ui-settings-account/tests/account.client.spec.tsx`、`packages/client/ui-settings-account/tests/sign-in-dialog.client.spec.tsx`、`packages/client/ui-settings-account/tests/sign-out-dialog.client.spec.tsx`、`packages/client/ui-settings-account/tests/browser-login.client.spec.ts` |
| 会话过期监听（`packages/client/ui-settings-account/src/client/index.ts:199`） | 过期事件改为企业身份事件，结果从 Toast 改为登录界面 | `packages/client/ui-settings-account/tests/apply.client.spec.ts`、`packages/client/ui-settings-account/tests/access-revocation.client.spec.ts` |
| 引导状态自动完成（`packages/client/ui-settings-account/src/client/onboarding-state.ts:228`） | 依赖 `account.status` 的 `signed-out` 值决定是否走 API key 引导 | `packages/client/ui-settings-account/tests/onboarding-state.client.spec.ts` |
| 取消原因文本（`packages/client/ui-chat/src/client/conversation-nodes/turn-error.ts:42-43`）与展示（`packages/client/ui-chat/src/client/chat/MessageItem.tsx:56,140`） | hook reason 和文案改为"已退出登录" | `packages/client/ui-chat/tests/conversation-node-definitions.client.spec.ts`、`packages/client/ui-chat/tests/chat-view.client.spec.tsx` |
| 退出时取消任务（`packages/credentials/deepseek-account/src/account-tasks.ts:27-31`） | 企业退出事件要触发同样的取消 | `packages/credentials/deepseek-account/tests/account-tasks.spec.ts` |
| 模型请求 401 处理（`packages/llm/llm-deepseek-account/src/index.ts:34,45-49`） | 企业版不挂载，401 改由企业身份服务处理 | `packages/llm/llm-deepseek-account/tests/account-quota.spec.ts`、`packages/llm/llm-deepseek-account/tests/provider.spec.ts` |
| 联网搜索与抓取取令牌（`packages/web/web-deepseek-api/src/transport.ts:83,110`；`packages/web/web-search-deepseek/src/index.ts:118,158`） | `ctx.get('deepseekAccount')` 在企业版为空，需走无账户分支 | `packages/web/web-deepseek-api/tests/transport.spec.ts`、`packages/web/web-search-deepseek/tests/deepseek.spec.ts` |
| 产品统计设备标识（`packages/client/product-analytics/src/index.ts:34,109`） | `inject` 了 `deepseekAccount`，卸下后插件不启动 | `packages/client/product-analytics/tests/collection.host.spec.ts` |
| 思维链翻译的过期监听与付费选项（`packages/experimental/client-ui-cot-translation/src/client/mount.ts:35`；`TranslationSettings.tsx:24`） | 监听 `deepseek-account/session-expired`，企业版不再发出 | `packages/experimental/client-ui-cot-translation/tests/mount.client.spec.ts` |
| 桌面 Host 平台会话发布（`apps/desktop-host/src/platform-session.ts:11-17`；`apps/desktop-host/src/index.ts:141`） | `deepseekAccount` 卸下后不再运行 | `apps/desktop-host/tests/platform-session.spec.ts` |
| 桌面主进程登录与欢迎窗口（`apps/desktop/src/main.ts:618-660,1397-1401,1449`；`apps/desktop/src/welcome-api.ts:74`） | 删除 DeepSeek 登录路径 | `apps/desktop/tests/main-startup.spec.ts`、`apps/desktop/tests/welcome-startup.spec.ts`、`apps/desktop/tests/welcome-window.spec.ts` |
| 桌面 Host 启动参数（`apps/desktop/src/host-process.ts:212-224`） | 新增信任系统证书库 | `apps/desktop/tests/host-process.spec.ts` |
| 模型目录（`packages/api/session-controller/src/catalog.ts:21-25`，`buildModelCatalog`） | 退出后撤销模型，目录要变为空；用户保存的选择不变 | `packages/api/session-controller/tests/session-models.host.spec.ts`（新增断言，见 model-access-T20、Q44） |
| 远程事件转发表（`packages/api/remotes/src/remote-events.ts:35-36`，`API_REMOTE_FORWARDED_EVENTS`） | 新增企业身份退出/过期事件 | `packages/api/remotes/tests/remote-events.host.spec.ts`（新增断言，见 account-T45、Q45） |
| 生成的 Cordis API 目录（`packages/extensions/tool-cordis/src/api-catalog.ts:1019,4997,5005`） | 由 `scripts/gen-cordis-catalog.ts` 生成，服务和事件改名后要重新生成 | 已有门禁 `pnpm run verify-cordis-catalog`（`scripts/gen-cordis-catalog.ts --check`，由 `scripts/run-gates.ts:843` 调用，Q46） |
| 测试默认响应（`packages/test-support/client-runtime/src/assembly/remote-default-responses.ts:53`） | 默认 `account/watch` 是 DeepSeek 形态和 platform.deepseek.com 链接，改为企业账号快照 | `pnpm run typecheck`（默认响应按账号快照类型声明）；新增 `packages/test-support/client-runtime/tests/remote-default-responses.client.spec.ts`（见 account-T46、Q47） |
