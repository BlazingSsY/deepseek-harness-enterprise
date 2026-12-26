# 测试计划 —— enterprise-server（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的用例，把标题里的编号划掉（例如 `### ~~enterprise-server-T3~~ …`），下面写原因。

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

本模块全部属于第一批（`requirements.md` 的"交付批次"：后台服务、客户端登录、内嵌配置、模型自动发现），覆盖 R1–R17、R102–R105。后台服务是全新代码：由 `dsh --profile enterprise-server` 启动、systemd 托管，数据存 SQLite，管理网页与接口同端口，推理由后台按 OpenAI 兼容协议代理（含流式）。下面的入口都是新增入口，代码位置写 new，具体包路径在技术方案中定。默认设置取 Q7：连续 5 次输错锁定 15 分钟，访问令牌 15 分钟有效，刷新令牌每次使用即轮换、30 天未使用过期。

下文用到的测试数据：管理员 `admin`；用户 `u1001`（账户名"张三"，公司 C1，部门 D1，初始密码已改过，当前密码 `Pw-u1001-ok`）；用户 `u2001`（部门 D2）；模型 A（全员可见）、B（只对部门 D1 可见）；内置 key K1、K2；模型 A 的上游 key `sk-upstream-A-0001`。集成测试用一个假上游记录收到的请求头和请求体。

## 入口：进程启动（`dsh --profile enterprise-server` + systemd unit）

新增服务端 profile 与 systemd unit，进程启动后打开 SQLite、注册全部路由。代码：new（profile bundle `packages/bundle/enterprise-server`；unit 文件随部署文档）

### enterprise-server-T1 正常：服务器重启后服务自动起来，数据不丢

- 类型：正常
- 需求：R1
- 优先级：P0
- 怎么验：测试环境（内网 Linux 服务器，`systemctl enable` 后执行 `reboot`）
- 给定 后台已有用户 `u1001` 和模型 A、B，unit 已 enable
- 当 服务器重启，等待 60 秒
- 那么 `systemctl is-active` 返回 `active`；`u1001` 用 `Pw-u1001-ok` 登录返回 200；`u1001` 拉取模型列表仍是 A、B 两项，与重启前逐字段相同

### enterprise-server-T2 边界：空数据库首次启动

- 类型：边界
- 需求：R1、R2
- 优先级：P1
- 怎么验：单测（集成，`server-boot.spec.ts`，临时目录）
- 给定 数据目录为空，启动配置给出初始管理员用户名 `admin` 和初始密码
- 当 启动 `enterprise-server` profile
- 那么 进程正常监听；数据库建出全部表，`user_version` 等于当前 `SCHEMA_VERSION`；用户表只有 `admin` 一行且被标记为必须改密码；模型表为空，`GET /v1/models`（合法令牌 + key）返回 200 和空数组

### enterprise-server-T3 出错：数据库文件的 schema 版本比程序新

- 类型：出错
- 需求：R1
- 优先级：P1
- 怎么验：单测（集成，`server-boot.spec.ts`）
- 给定 数据库 `user_version` 比程序的 `SCHEMA_VERSION` 大 1
- 当 启动服务
- 那么 进程以非 0 退出码退出，stderr 写明数据库版本和程序支持的版本；数据库文件的字节不变；端口没有被监听

### enterprise-server-T4 重复请求：同一数据目录连续启动两次（旧进程已退出）

- 类型：重复请求
- 需求：R1
- 优先级：P2
- 怎么验：单测（集成，`server-boot.spec.ts`）
- 给定 第一次启动已建表并写入用户 `u1001`，进程正常退出
- 当 用同一数据目录再次启动
- 那么 不重复建表、不覆盖初始管理员密码；`u1001` 仍可登录；用户表行数与第一次退出时相同

### enterprise-server-T5 并发：两个进程同时用同一数据目录和端口启动

- 类型：并发
- 需求：R1
- 优先级：P2
- 怎么验：单测（集成，`server-boot.spec.ts`）
- 给定 数据目录为空
- 当 同时启动两个 `enterprise-server` 进程
- 那么 恰好一个进程在监听；另一个以非 0 退出码退出并报端口占用或数据库被占用；数据库只建一次表、只有一个初始管理员

## 入口：POST {authBase}/login

用户名加密码登录，返回访问令牌、刷新令牌和四项资料；处理锁定、停用和首次改密。代码：new（服务端认证路由）

### enterprise-server-T6 正常：密码正确，返回令牌和资料

- 类型：正常
- 需求：R8、R3
- 优先级：P0
- 怎么验：单测（集成，`auth-login.spec.ts`）
- 给定 用户 `u1001` 已启用、已改过初始密码
- 当 `POST /login`，请求体 `{"username":"u1001","password":"Pw-u1001-ok"}`
- 那么 200；响应含非空 `accessToken`、`refreshToken`，`username`=`u1001`、`displayName`=`张三`、`company`=`C1`、`department`=`D1`；响应中没有 `password` 或密码哈希字段

### enterprise-server-T7 出错：密码错误或用户不存在

- 类型：出错
- 需求：R8
- 优先级：P0
- 怎么验：单测（集成，`auth-login.spec.ts`）
- 给定 用户 `u1001` 存在
- 当 分别提交 `u1001` + 错误密码、`nobody` + 任意密码
- 那么 两次都是 401，响应体不含 `accessToken` 和 `refreshToken`，两次的错误码和提示文字相同（不暴露用户名是否存在）；`u1001` 的失败计数加 1，`nobody` 不建任何记录

### enterprise-server-T8 边界：连续输错 5 次后锁定，15 分钟后解锁

- 类型：边界
- 需求：R7
- 优先级：P0
- 怎么验：单测（集成，`auth-login.spec.ts`，注入可调时钟）
- 给定 默认设置（5 次、15 分钟），`u1001` 失败计数为 0
- 当 连续 5 次错误密码登录，第 6 次用正确密码；时钟前进 14 分 59 秒再用正确密码；再前进 2 秒用正确密码
- 那么 前 4 次返回 401；第 5 次起账号锁定；第 6 次返回 423（错误码 `account_locked`）且不返回令牌；14 分 59 秒时仍是 423；15 分 01 秒时 200 并返回令牌，失败计数清零

### enterprise-server-T9 边界：第 4 次输错后输对，计数清零

- 类型：边界
- 需求：R7
- 优先级：P1
- 怎么验：单测（集成，`auth-login.spec.ts`）
- 给定 `u1001` 已连续输错 4 次
- 当 用正确密码登录，随后再输错 4 次
- 那么 正确密码那次 200；之后 4 次错误都是 401 而不是 423（计数从 0 重新开始）

### enterprise-server-T10 出错：停用账号登录被拒

- 类型：出错
- 需求：R5
- 优先级：P0
- 怎么验：单测（集成，`auth-login.spec.ts`）
- 给定 管理员已停用 `u1001`
- 当 `u1001` 用正确密码登录
- 那么 403，错误码 `account_disabled`，不返回令牌

### enterprise-server-T11 正常：首次登录只拿到改密用的受限令牌

- 类型：正常
- 需求：R6
- 优先级：P0
- 怎么验：单测（集成，`auth-login.spec.ts`）
- 给定 管理员新建用户 `u3001`，初始密码 `Init-3001`，尚未改密
- 当 `u3001` 用 `Init-3001` 登录，再用返回的令牌调用 `GET /v1/models`（带合法内置 key）
- 那么 登录 200，响应 `mustChangePassword`=true，只返回访问令牌、不返回刷新令牌；用这个令牌拉模型列表返回 403，错误码 `password_change_required`

### enterprise-server-T12 重复请求：同一用户连续登录两次，两套令牌都有效

- 类型：重复请求
- 需求：R8、R10
- 优先级：P1
- 怎么验：单测（集成，`auth-login.spec.ts`）
- 给定 `u1001` 未登录
- 当 用正确密码连续 `POST /login` 两次
- 那么 两次都 200，两个 `refreshToken` 不同；两个访问令牌分别拉模型列表都返回 200（多设备登录互不顶替）

### enterprise-server-T13 并发：锁定前最后一次机会同时到达两次错误密码

- 类型：并发
- 需求：R7
- 优先级：P1
- 怎么验：单测（集成，`auth-login.spec.ts`，同时发两个请求）
- 给定 `u1001` 已连续输错 4 次
- 当 同时发出两次错误密码登录
- 那么 两次都不返回令牌；失败计数为 6（两次都计入，没有丢失更新）；随后用正确密码登录返回 423

### enterprise-server-T14 正常：数据库和日志里没有明文密码

- 类型：正常
- 需求：R17
- 优先级：P0
- 怎么验：单测（集成，`password-storage.spec.ts`）
- 给定 创建 `u1001`（初始密码 `Init-Pw-7f3a`），首次登录后改为 `Pw-u1001-ok`，再输错一次 `Wrong-Pw-9c1e`；服务日志级别设为 debug
- 当 读取 SQLite 文件的全部字节和服务日志文件全文
- 那么 `Init-Pw-7f3a`、`Pw-u1001-ok`、`Wrong-Pw-9c1e` 三个字符串都不出现；用户表密码列是慢哈希格式（带算法标识和盐），同一密码给两个用户时两条哈希不同

## 入口：POST {authBase}/refresh

用刷新令牌换新访问令牌和新刷新令牌，旧刷新令牌立即作废。代码：new（服务端认证路由）

### enterprise-server-T15 正常：刷新后旧刷新令牌作废

- 类型：正常
- 需求：R9
- 优先级：P0
- 怎么验：单测（集成，`auth-refresh.spec.ts`）
- 给定 `u1001` 登录得到刷新令牌 A
- 当 用 A 调 `POST /refresh`
- 那么 200，返回新访问令牌和新刷新令牌 B（B≠A）；新访问令牌能拉模型列表

### enterprise-server-T16 重复请求：已轮换的刷新令牌再用一次被拒

- 类型：重复请求
- 需求：R9
- 优先级：P0
- 怎么验：单测（集成，`auth-refresh.spec.ts`）
- 给定 A 已换成 B
- 当 再用 A 调 `POST /refresh`
- 那么 401，错误码 `refresh_token_invalid`，不返回令牌；B 仍然可以刷新成功

### enterprise-server-T17 边界：访问令牌第 15 分钟内有效，16 分钟被拒

- 类型：边界
- 需求：R105
- 优先级：P0
- 怎么验：单测（集成，`auth-refresh.spec.ts`，注入可调时钟）
- 给定 默认设置，`u1001` 在 t0 拿到访问令牌
- 当 在 t0+14 分 59 秒、t0+16 分各用它拉一次模型列表
- 那么 第一次 200；第二次 401，错误码 `token_expired`

### enterprise-server-T18 边界：刷新令牌 30 天内可用，31 天未用被拒

- 类型：边界
- 需求：R105
- 优先级：P0
- 怎么验：单测（集成，`auth-refresh.spec.ts`，注入可调时钟）
- 给定 默认设置，两个设备在 t0 分别拿到刷新令牌 R1、R2
- 当 t0+29 天用 R1 刷新；t0+31 天用 R2 刷新
- 那么 R1 刷新 200；R2 刷新 401，错误码 `refresh_token_invalid`

### enterprise-server-T19 出错：账号停用后刷新被拒

- 类型：出错
- 需求：R5
- 优先级：P0
- 怎么验：单测（集成，`auth-refresh.spec.ts`）
- 给定 `u1001` 已登录，持有有效刷新令牌
- 当 管理员停用 `u1001` 后，客户端用该刷新令牌刷新
- 那么 403，错误码 `account_disabled`；重新启用后这个旧刷新令牌仍被拒（停用时已吊销），只能重新登录

### enterprise-server-T20 出错：伪造或格式错误的刷新令牌

- 类型：出错
- 需求：R9
- 优先级：P1
- 怎么验：单测（集成，`auth-refresh.spec.ts`）
- 给定 无
- 当 分别提交空字符串、随机 32 字节、缺少 `refreshToken` 字段的请求体
- 那么 前两个 401（`refresh_token_invalid`），第三个 400（`invalid_request`）；三次都不返回令牌，服务日志不记录提交的令牌原文

### enterprise-server-T21 并发：同一刷新令牌同时刷新两次

- 类型：并发
- 需求：R9
- 优先级：P0
- 怎么验：单测（集成，`auth-refresh.spec.ts`，同时发两个请求）
- 给定 `u1001` 持有刷新令牌 A
- 当 同时发两次 `POST /refresh`，都带 A
- 那么 恰好一次 200 并返回 B；另一次 401；数据库里由 A 派生的有效刷新令牌只有一个

## 入口：POST {authBase}/logout

吊销本设备的刷新令牌，不影响同一用户其他设备。代码：new（服务端认证路由）

### enterprise-server-T22 正常：设备 1 退出，设备 2 不受影响

- 类型：正常
- 需求：R10
- 优先级：P0
- 怎么验：单测（集成，`auth-logout.spec.ts`）
- 给定 `u1001` 在设备 1、设备 2 分别登录，得到刷新令牌 R1、R2
- 当 设备 1 用 R1 调 `POST /logout`
- 那么 204；之后用 R1 刷新返回 401；用 R2 刷新返回 200

### enterprise-server-T23 重复请求：同一刷新令牌退出两次

- 类型：重复请求
- 需求：R10
- 优先级：P2
- 怎么验：单测（集成，`auth-logout.spec.ts`）
- 给定 设备 1 已用 R1 退出
- 当 再用 R1 调 `POST /logout`
- 那么 204（退出是幂等的，结果都是"已退出"）；R2 仍可刷新

### enterprise-server-T24 边界：用已过期的刷新令牌退出

- 类型：边界
- 需求：R10、R105
- 优先级：P2
- 怎么验：单测（集成，`auth-logout.spec.ts`，注入可调时钟）
- 给定 R1 已 31 天未使用
- 当 用 R1 调 `POST /logout`
- 那么 204；R1 在数据库中被标记为已吊销；不影响 R2

### enterprise-server-T25 出错：请求体缺少刷新令牌

- 类型：出错
- 需求：R10
- 优先级：P2
- 怎么验：单测（集成，`auth-logout.spec.ts`）
- 给定 无
- 当 `POST /logout`，请求体 `{}`
- 那么 400，错误码 `invalid_request`；任何刷新令牌的状态都不变

### enterprise-server-T26 并发：退出与刷新同时到达

- 类型：并发
- 需求：R10、R9
- 优先级：P1
- 怎么验：单测（集成，`auth-logout.spec.ts`，同时发两个请求）
- 给定 设备 1 持有 R1
- 当 同时发 `POST /logout`（R1）和 `POST /refresh`（R1）
- 那么 两种结局之一：刷新 401 且没有新令牌；或刷新 200 拿到 B，且 B 在退出完成后也已吊销（用 B 刷新返回 401）。不存在退出后仍可用的刷新令牌

## 入口：POST {authBase}/change-password

首次登录强制改密，也供用户主动改密；改密后才发放完整令牌。代码：new（服务端认证路由）

### enterprise-server-T27 正常：首次改密后进入正常状态

- 类型：正常
- 需求：R6、R17
- 优先级：P0
- 怎么验：单测（集成，`auth-change-password.spec.ts`）
- 给定 `u3001` 用初始密码 `Init-3001` 登录拿到受限令牌
- 当 带受限令牌 `POST /change-password`，`{"oldPassword":"Init-3001","newPassword":"New-3001-ok"}`
- 那么 200，返回完整的访问令牌和刷新令牌，`mustChangePassword`=false；之后 `Init-3001` 登录 401，`New-3001-ok` 登录 200；数据库中不出现 `New-3001-ok` 字符串

### enterprise-server-T28 边界：新密码与旧密码相同

- 类型：边界
- 需求：R6
- 优先级：P2
- 怎么验：单测（集成，`auth-change-password.spec.ts`）
- 给定 `u3001` 持有受限令牌
- 当 `newPassword` 等于 `Init-3001`
- 那么 400，错误码 `password_unchanged`；`mustChangePassword` 仍为 true

### enterprise-server-T29 出错：旧密码错误或令牌无效

- 类型：出错
- 需求：R6
- 优先级：P1
- 怎么验：单测（集成，`auth-change-password.spec.ts`）
- 给定 `u3001` 持有受限令牌
- 当 `oldPassword` 填错；另一次不带令牌
- 那么 前者 401（`invalid_credentials`）并计入失败次数；后者 401（`unauthorized`）；两次密码都没变

### enterprise-server-T30 重复请求：同一改密请求提交两次

- 类型：重复请求
- 需求：R6
- 优先级：P2
- 怎么验：单测（集成，`auth-change-password.spec.ts`）
- 给定 第一次 `Init-3001`→`New-3001-ok` 已成功
- 当 用同一受限令牌、同一请求体再提交一次
- 那么 401（受限令牌在改密成功后已作废）；当前密码仍是 `New-3001-ok`

### enterprise-server-T31 并发：两次改密同时提交不同新密码

- 类型：并发
- 需求：R6
- 优先级：P2
- 怎么验：单测（集成，`auth-change-password.spec.ts`，同时发两个请求）
- 给定 `u3001` 持有受限令牌
- 当 同时提交新密码 `New-A-3001` 和 `New-B-3001`
- 那么 恰好一次 200；另一次 401 或 409；能登录的密码恰好是成功那次的新密码

## 入口：GET {gatewayBase}/v1/models

按用户可见范围返回模型列表，带上下文长度和能力标记，不带默认模型标记（Q49）；校验用户令牌加内置 key。代码：new（服务端网关路由与鉴权中间件）

### enterprise-server-T32 正常：返回用户可见的模型及能力

- 类型：正常
- 需求：R16、R12
- 优先级：P0
- 怎么验：单测（集成，`gateway-models.spec.ts`）
- 给定 `u1001`（D1）可见 A、B；A 上下文长度 64000，支持工具调用
- 当 带 `u1001` 的访问令牌和内置 key K1 请求
- 那么 200，`data` 恰好两项 A、B；每项有 `id`、`contextLength`、能力标记；没有任何一项带 `default` 字段

### enterprise-server-T33 出错：只带内置 key 或只带用户令牌

- 类型：出错
- 需求：R11
- 优先级：P0
- 怎么验：单测（集成，`gateway-auth.spec.ts`）
- 给定 `u1001` 有有效访问令牌，K1 有效
- 当 依次请求：只带 K1；只带用户令牌；带 K1 和伪造令牌；带用户令牌和不存在的 key；两者都合法
- 那么 前四次都是 401，响应体不含模型数据；第五次 200

### enterprise-server-T34 出错：越权看不到部门外的模型

- 类型：出错
- 需求：R15
- 优先级：P0
- 怎么验：单测（集成，`gateway-models.spec.ts`）
- 给定 模型 B 的可见范围是部门 D1；`u2001` 属于 D2；另把模型 C 设为只对用户 `u2001` 可见
- 当 `u1001`、`u2001` 分别请求模型列表
- 那么 `u1001` 得到 A、B，没有 C；`u2001` 得到 A、C，没有 B

### enterprise-server-T35 正常：响应中不含上游 key

- 类型：正常
- 需求：R13
- 优先级：P0
- 怎么验：单测（集成，`secret-leak.spec.ts`）
- 给定 模型 A 的上游 key 为 `sk-upstream-A-0001`，上游地址为 `https://upstream.test/v1`
- 当 依次调用 `/login`、`/refresh`、`/v1/models`、`/v1/chat/completions`（流式和非流式各一次），收集全部响应头和响应体
- 那么 所有响应都不含 `sk-upstream-A-0001` 子串，也不含上游地址

### enterprise-server-T36 边界：模型下线后列表即时变化

- 类型：边界
- 需求：R12
- 优先级：P1
- 怎么验：单测（集成，`gateway-models.spec.ts`）
- 给定 `u1001` 列表中有 A、B
- 当 管理员新增全员可见的模型 M 后请求一次；再把 M 下线后请求一次
- 那么 第一次列表为 A、B、M，M 带能力信息；第二次列表回到 A、B，没有 M

### enterprise-server-T37 边界：用户无任何可见模型

- 类型：边界
- 需求：R15、R16
- 优先级：P2
- 怎么验：单测（集成，`gateway-models.spec.ts`）
- 给定 只存在模型 B（部门 D1）
- 当 `u2001`（D2）请求模型列表
- 那么 200，`data` 为空数组（不是 403）

### enterprise-server-T38 重复请求：连续两次拉取结果相同

- 类型：重复请求
- 需求：R16
- 优先级：P3
- 怎么验：单测（集成，`gateway-models.spec.ts`）
- 给定 模型配置不变
- 当 `u1001` 连续请求两次
- 那么 解析后的模型 ID、能力和可见范围相同，模型与授权配置未改变；不约束 JSON 序列化或访问记录更新时间

### enterprise-server-T39 并发：拉取列表与管理员下线模型同时发生

- 类型：并发
- 需求：R12、R15
- 优先级：P2
- 怎么验：单测（集成，`gateway-models.spec.ts`，同时发两个请求）
- 给定 `u1001` 可见 A、B
- 当 同时发 `u1001` 拉列表和管理员下线 B
- 那么 拉列表结果只能是 {A,B} 或 {A}；之后再拉一次一定是 {A}

## 入口：POST {gatewayBase}/v1/chat/completions

按 OpenAI 兼容协议代理推理（含流式），校验令牌、key 和模型可见范围，上游 key 只在服务端注入。代码：new（服务端网关路由）

### enterprise-server-T40 正常：流式请求逐段返回，上游收到 A 的 key

- 类型：正常
- 需求：R103、R13
- 优先级：P0
- 怎么验：单测（集成，`gateway-chat.spec.ts`，假上游分 3 段以 SSE 返回）
- 给定 `u1001` 可见 A，A 的上游 key 为 `sk-upstream-A-0001`
- 当 带 `u1001` 令牌和 K1 发 `{"model":"A","stream":true,...}`
- 那么 客户端按到达顺序收到 3 个 `data:` 段和 `data: [DONE]`，第一段在上游发出第二段之前到达；假上游收到的 `Authorization` 为 `Bearer sk-upstream-A-0001`，没有收到用户令牌和 K1；客户端响应头不含上游 key

### enterprise-server-T41 正常：非流式请求原样返回上游结果

- 类型：正常
- 需求：R103
- 优先级：P1
- 怎么验：单测（集成，`gateway-chat.spec.ts`）
- 给定 同 T40
- 当 发 `{"model":"A","stream":false,...}`
- 那么 200，响应体的 `choices[0].message.content` 与假上游返回的一致

### enterprise-server-T42 出错：越权请求部门外的模型

- 类型：出错
- 需求：R15
- 优先级：P0
- 怎么验：单测（集成，`gateway-chat.spec.ts`）
- 给定 B 只对 D1 可见，`u2001` 属于 D2
- 当 `u2001` 带合法令牌和 K1 请求 `{"model":"B"}`；`u1001` 发同样请求
- 那么 `u2001` 得到 403，错误码 `model_not_permitted`，假上游没有收到任何请求；`u1001` 得到 200

### enterprise-server-T43 出错：缺少任一凭据或账号已停用

- 类型：出错
- 需求：R11、R5
- 优先级：P0
- 怎么验：单测（集成，`gateway-auth.spec.ts`）
- 给定 `u1001` 持有有效访问令牌
- 当 只带 K1 请求；只带用户令牌请求；管理员停用 `u1001` 后带令牌和 K1 请求
- 那么 前两次 401（`unauthorized` / `client_key_invalid`），第三次 403（`account_disabled`），假上游一次请求都没收到

### enterprise-server-T44 出错：上游失败及流内错误帧脱敏

- 类型：出错
- 需求：R103、R13
- 优先级：P1
- 怎么验：单测（集成，`gateway-chat.spec.ts`）
- 给定 假上游第一次对 A 返回 500 且错误体含 `sk-upstream-A-0001`；第二次拒绝连接；第三次先返回 `200 text/event-stream` 吐出一帧正常内容后再写出 `data: {"error":{"message":"bad key sk-upstream-A-0001"}}`
- 当 `u1001` 三次请求 A
- 那么 前两次返回 502（`upstream_error`）；第三次流内拦截上游错误并替换为标准 `upstream_error` 帧后发 `data: [DONE]` 结束；三次响应体与 SSE 流中均不含 `sk-upstream-A-0001` 和上游地址

### enterprise-server-T45 边界：更换上游 key 后下一次请求用新 key

- 类型：边界
- 需求：R14
- 优先级：P0
- 怎么验：单测（集成，`gateway-chat.spec.ts`）
- 给定 `u1001` 刚用 A 成功请求过一次（上游收到 `sk-upstream-A-0001`）
- 当 管理员把 A 的上游 key 换为 `sk-upstream-A-0002`，`u1001` 不重新登录直接再发一次
- 那么 200；假上游这次收到 `Bearer sk-upstream-A-0002`

### enterprise-server-T46 边界：请求不存在的模型

- 类型：边界
- 需求：R15
- 优先级：P2
- 怎么验：单测（集成，`gateway-chat.spec.ts`）
- 给定 不存在模型 Z
- 当 `u1001` 请求 `{"model":"Z"}`
- 那么 403，错误码 `model_not_permitted`（与越权相同，不暴露模型是否存在）；假上游没有收到请求

### enterprise-server-T47 重复请求：同一推理请求发两次

- 类型：重复请求
- 需求：R103
- 优先级：P3
- 怎么验：单测（集成，`gateway-chat.spec.ts`）
- 不跑：推理请求本身不幂等，客户端重发就是两次独立推理，后台按两次转发是业务预期；这一点由 T48 的"两次都转发"顺带验证，不单独设用例
- 给定 同 T41
- 当 同一请求体连续发两次
- 那么 假上游收到两次请求，两次都 200

### enterprise-server-T48 并发：同一用户同时发两条流式请求

- 类型：并发
- 需求：R103、R14
- 优先级：P1
- 怎么验：单测（集成，`gateway-chat.spec.ts`）
- 给定 `u1001` 可见 A，假上游每段间隔 100 ms
- 当 同时发两条流式请求，内容分别为 `q1`、`q2`
- 那么 两条都完整收到各自的段和 `[DONE]`，内容不串流；假上游收到两次请求

## 入口：管理员登录与同端口管理网页

管理员用账号密码登录管理后台，普通用户被拒；管理网页与接口同端口。代码：new（服务端管理路由与静态页）

### enterprise-server-T49 正常：管理员登录后能用用户和模型管理

- 类型：正常
- 需求：R2
- 优先级：P0
- 怎么验：单测（集成，`admin-auth.spec.ts`）
- 给定 管理员 `admin`
- 当 `admin` 登录管理后台，再请求用户列表和模型列表接口，并打开管理页面根路径
- 那么 登录 200；两个列表接口 200；管理页面返回 200 的 HTML，含"用户管理""模型管理"两个入口

### enterprise-server-T50 出错：普通用户登录管理后台被拒

- 类型：出错
- 需求：R2
- 优先级：P0
- 怎么验：单测（集成，`admin-auth.spec.ts`）
- 给定 普通用户 `u1001`
- 当 `u1001` 登录管理后台；另一次用 `u1001` 的客户端访问令牌直接调用户列表接口
- 那么 两次都 403，错误码 `admin_required`，不返回任何用户数据

### enterprise-server-T51 边界：管理员访问令牌过期

- 类型：边界
- 需求：R2、R105
- 优先级：P2
- 怎么验：单测（集成，`admin-auth.spec.ts`，注入可调时钟）
- 给定 `admin` 在 t0 登录
- 当 t0+16 分钟调用户列表接口
- 那么 401；管理页面跳回登录页

### enterprise-server-T52 重复请求：管理员连续登录两次

- 类型：重复请求
- 需求：R2
- 优先级：P3
- 怎么验：单测（集成，`admin-auth.spec.ts`）
- 给定 `admin`
- 当 连续登录两次
- 那么 两个会话令牌都能调用户列表接口

### enterprise-server-T53 并发：管理员登录同时触发锁定

- 类型：并发
- 需求：R2、R7
- 优先级：P2
- 怎么验：单测（集成，`admin-auth.spec.ts`）
- 给定 `admin` 已输错 4 次
- 当 同时提交两次错误密码
- 那么 `admin` 被锁定，随后正确密码返回 423；15 分钟后可登录

## 入口：管理路由——用户（创建、编辑、重置密码、停用启用、解锁）

管理员维护用户五个字段、重置密码、停用启用和解锁。代码：new（服务端管理路由）

### enterprise-server-T54 正常：创建五字段用户后可登录

- 类型：正常
- 需求：R3
- 优先级：P0
- 怎么验：单测（集成，`admin-users.spec.ts`）
- 给定 管理员已登录
- 当 创建用户 `{"username":"u4001","displayName":"李四","company":"C1","department":"D2","password":"Init-4001"}`，`u4001` 首次登录并改密为 `New-4001-ok`
- 那么 创建 201；改密后登录响应 `username`=`u4001`、`displayName`=`李四`、`company`=`C1`、`department`=`D2`

### enterprise-server-T55 出错：缺字段创建失败

- 类型：出错
- 需求：R3
- 优先级：P1
- 怎么验：单测（集成，`admin-users.spec.ts`）
- 给定 管理员已登录
- 当 分别缺少 `username`、`displayName`、`company`、`department`、`password` 中的一个创建用户
- 那么 5 次都 400，错误信息指出缺少的字段名；用户表行数不变

### enterprise-server-T56 重复请求：用户名重复创建被拒

- 类型：重复请求
- 需求：R3
- 优先级：P0
- 怎么验：单测（集成，`admin-users.spec.ts`）
- 给定 已有 `u1001`
- 当 再次创建 `username`=`u1001` 的用户（其他字段不同）
- 那么 409，错误码 `username_taken`；原 `u1001` 的资料和密码不变

### enterprise-server-T57 正常：重置密码后旧密码失效

- 类型：正常
- 需求：R4、R6
- 优先级：P0
- 怎么验：单测（集成，`admin-users.spec.ts`）
- 给定 `u1001` 当前密码 `Pw-u1001-ok`，已在一台设备登录持有刷新令牌 R1
- 当 管理员把 `u1001` 密码重置为 `Reset-1001`
- 那么 `Pw-u1001-ok` 登录 401；`Reset-1001` 登录 200 且 `mustChangePassword`=true；R1 刷新返回 401

### enterprise-server-T58 正常：停用后已登录用户的刷新、拉模型、推理都被拒

- 类型：正常
- 需求：R5
- 优先级：P0
- 怎么验：单测（集成，`admin-users.spec.ts`）
- 给定 `u1001` 已登录，持有未过期的访问令牌和刷新令牌
- 当 管理员停用 `u1001`，随后 `u1001` 依次刷新令牌、拉模型列表、发推理请求
- 那么 三次都返回 403（`account_disabled`）；重新启用后用正确密码登录 200

### enterprise-server-T59 边界：管理员手动解锁被锁定的用户

- 类型：边界
- 需求：R7
- 优先级：P1
- 怎么验：单测（集成，`admin-users.spec.ts`）
- 给定 `u1001` 刚被锁定（输错 5 次）
- 当 管理员解锁 `u1001`，`u1001` 立即用正确密码登录
- 那么 解锁 200；登录 200，失败计数为 0

### enterprise-server-T60 边界：编辑用户资料与部门后可见模型随之变化

- 类型：边界
- 需求：R3、R4、R15
- 优先级：P1
- 怎么验：单测（集成，`admin-users.spec.ts`）
- 给定 `u2001` 属于公司 C2、部门 D2、账户名"李四"，B 只对 D1 可见
- 当 管理员把 `u2001` 的公司改为 C1、部门改为 D1、账户名改为"李四（新）"，`u2001` 用原访问令牌再拉列表并刷新令牌
- 那么 列表包含 B；刷新返回的资料中 `company` 为 C1、`department` 为 D1、`displayName` 为"李四（新）"

### enterprise-server-T61 出错：唯一活跃管理员停用或降级自己

- 类型：出错
- 需求：R2
- 优先级：P2
- 怎么验：单测（集成，`admin-users.spec.ts`）
- 给定 只有一个活跃管理员 `admin`
- 当 `admin` 请求停用自己；另一次请求 `PATCH /admin/api/users/:id` 把自己的 `role` 改为 `user`
- 那么 两次都返回 409，错误码 `last_admin`；`admin` 仍是启用状态的管理员

### enterprise-server-T62 并发：两个管理员同时创建同名用户

- 类型：并发
- 需求：R3
- 优先级：P1
- 怎么验：单测（集成，`admin-users.spec.ts`，同时发两个请求）
- 给定 不存在 `u5001`
- 当 同时发两次创建 `u5001` 的请求
- 那么 恰好一次 201，另一次 409；用户表只有一行 `u5001`

## 入口：管理路由——CSV 批量导入用户

按 CSV 导入多个用户，单行出错不影响其他行。代码：new（服务端管理路由）

### enterprise-server-T63 正常：导入 3 个用户全部成功

- 类型：正常
- 需求：R102
- 优先级：P0
- 怎么验：单测（集成，`admin-import.spec.ts`）
- 给定 CSV 表头 `username,displayName,company,department,password`，3 行 `u6001`、`u6002`、`u6003`
- 当 管理员上传导入
- 那么 200，结果 `created`=3、`failed`=0；三个用户都能用各自初始密码登录且 `mustChangePassword`=true

### enterprise-server-T64 出错：有一行用户名重复，其余照常导入

- 类型：出错
- 需求：R102
- 优先级：P0
- 怎么验：单测（集成，`admin-import.spec.ts`）
- 给定 已有 `u1001`；CSV 3 行为 `u7001`、`u1001`、`u7002`
- 当 导入
- 那么 200，`created`=2、`failed`=1，失败项给出行号 2 和原因 `username_taken`；`u7001`、`u7002` 已创建；`u1001` 的资料不变

### enterprise-server-T65 边界：只有表头、缺列、空行

- 类型：边界
- 需求：R102
- 优先级：P2
- 怎么验：单测（集成，`admin-import.spec.ts`）
- 给定 三份 CSV：只有表头；缺少 `department` 列；第 2 行是空行、第 3 行合法
- 当 分别导入
- 那么 第一份 200 且 `created`=0；第二份 400，错误信息指出缺少 `department` 列，不创建任何用户；第三份跳过空行，`created`=1

### enterprise-server-T66 重复请求：同一文件导入两次

- 类型：重复请求
- 需求：R102
- 优先级：P1
- 怎么验：单测（集成，`admin-import.spec.ts`）
- 给定 T63 的文件已导入一次
- 当 再导入同一文件
- 那么 `created`=0、`failed`=3，三行原因都是 `username_taken`；三个用户的密码不被覆盖

### enterprise-server-T67 并发：两个含相同用户的文件同时导入

- 类型：并发
- 需求：R102
- 优先级：P2
- 怎么验：单测（集成，`admin-import.spec.ts`）
- 给定 两份 CSV 都含 `u8001`
- 当 同时导入
- 那么 两次结果中 `u8001` 恰好一次成功、一次 `username_taken`；用户表只有一行 `u8001`

## 入口：管理路由——模型（增删改、上游地址与 key、可见范围）

管理员维护模型、上游地址和 key（只写不回显）和可见范围；后台不提供默认模型设置（Q49）。代码：new（服务端管理路由）

### enterprise-server-T68 正常：新增模型并设部门可见范围

- 类型：正常
- 需求：R12、R15
- 优先级：P0
- 怎么验：单测（集成，`admin-models.spec.ts`）
- 给定 管理员已登录
- 当 新增模型 M：上游地址 `https://upstream.test/v1`、上游 key `sk-upstream-M-0001`、上下文长度 128000、可见范围"部门 D1"
- 那么 201；`u1001`（D1）拉列表出现 M 和能力信息；`u2001`（D2）拉列表没有 M

### enterprise-server-T69 正常：管理接口不回显上游 key

- 类型：正常
- 需求：R13
- 优先级：P0
- 怎么验：单测（集成，`admin-models.spec.ts`）
- 给定 模型 M 的上游 key 为 `sk-upstream-M-0001`
- 当 管理员查询模型列表和模型 M 详情
- 那么 响应不含 `sk-upstream-M-0001`，只给出"已设置"标记或掩码（最多显示末 4 位）

### enterprise-server-T70 边界：编辑时不填上游 key 则保留原值

- 类型：边界
- 需求：R14
- 优先级：P1
- 怎么验：单测（集成，`admin-models.spec.ts`）
- 给定 M 的上游 key 为 `sk-upstream-M-0001`
- 当 管理员只改 M 的上下文长度，请求体不含上游 key 字段
- 那么 200；`u1001` 请求 M 时假上游收到的仍是 `sk-upstream-M-0001`

### enterprise-server-T71 出错：可见范围非法或上游地址无效

- 类型：出错
- 需求：R15、R12
- 优先级：P1
- 怎么验：单测（集成，`admin-models.spec.ts`）
- 给定 管理员已登录
- 当 可见范围选"指定部门"但部门列表为空；上游地址填 `not-a-url`
- 那么 两次都 400，错误信息指出字段名；模型表不变

### enterprise-server-T72 重复请求：同一模型 ID 新增两次

- 类型：重复请求
- 需求：R12
- 优先级：P1
- 怎么验：单测（集成，`admin-models.spec.ts`）
- 给定 已有模型 A
- 当 再新增 ID 为 A 的模型
- 那么 409，错误码 `model_exists`；原 A 的配置和上游 key 不变

### enterprise-server-T73 出错：管理接口不接受默认模型字段

- 类型：出错
- 需求：R16、R50
- 优先级：P1
- 怎么验：单测（集成，`admin-models.spec.ts`）
- 给定 已有模型 A、B
- 当 管理员修改 B 时请求体带 `default: true`，然后 `u1001` 拉列表
- 那么 修改请求 400，错误信息指出字段 `default`；B 的配置不变；`u1001` 拉到的列表中没有任何一项带 `default` 字段

### enterprise-server-T74 并发：两个管理员同时改同一模型的上游 key

- 类型：并发
- 需求：R14
- 优先级：P2
- 怎么验：单测（集成，`admin-models.spec.ts`）
- 给定 A 的上游 key 为 `sk-upstream-A-0001`
- 当 同时提交 `sk-upstream-A-0002` 和 `sk-upstream-A-0003`
- 那么 两次都 200 或一次 409；之后 `u1001` 请求 A，假上游收到的 key 是两者之一，且之后多次请求都一致

## 入口：管理路由——内置 key（新增、停用，多把并存）

管理员新增和停用内置 key，多把 key 同时有效，便于轮换。代码：new（服务端管理路由）

### enterprise-server-T75 正常：两把 key 都能用，停用一把后被拒

- 类型：正常
- 需求：R104
- 优先级：P0
- 怎么验：单测（集成，`admin-client-keys.spec.ts`）
- 给定 后台有 K1、K2 两把有效 key
- 当 `u1001` 分别带 K1、K2 拉列表；管理员停用 K1 后再分别带 K1、K2 拉列表
- 那么 停用前两次都 200；停用后带 K1 返回 401，带 K2 返回 200

### enterprise-server-T76 正常：新增 key 只在创建时显示一次

- 类型：正常
- 需求：R104、R13
- 优先级：P1
- 怎么验：单测（集成，`admin-client-keys.spec.ts`）
- 给定 管理员已登录
- 当 新增 key K3，再查询 key 列表
- 那么 新增响应返回 K3 明文一次；列表只返回 K3 的 ID、名称、状态和末 4 位；数据库中不存 K3 明文（存哈希）

### enterprise-server-T77 边界：停用最后一把有效 key

- 类型：边界
- 需求：R104
- 优先级：P2
- 怎么验：单测（集成，`admin-client-keys.spec.ts`）
- 给定 只有 K1 有效
- 当 管理员停用 K1
- 那么 409，错误码 `last_client_key`，提示先新增一把；K1 仍有效

### enterprise-server-T78 重复请求：停用已停用的 key

- 类型：重复请求
- 需求：R104
- 优先级：P3
- 怎么验：单测（集成，`admin-client-keys.spec.ts`）
- 给定 K1 已停用，K2 有效
- 当 再次停用 K1
- 那么 200，K1 仍是停用状态，K2 不受影响

### enterprise-server-T79 并发：同时停用 K1 和 K2

- 类型：并发
- 需求：R104
- 优先级：P2
- 怎么验：单测（集成，`admin-client-keys.spec.ts`，同时发两个请求）
- 给定 只有 K1、K2 有效
- 当 同时停用 K1 和 K2
- 那么 恰好一次成功、一次 409（`last_client_key`）；之后恰好剩一把有效 key

### enterprise-server-T85 出错：新增 key 缺少名称或停用不存在的 key

- 类型：出错
- 需求：R104
- 优先级：P1
- 怎么验：单测（集成，`admin-client-keys.spec.ts`）
- 给定 管理员已登录；系统里只有 K1、K2 两把 key
- 当 提交名称为空的新增 key 请求；再停用 id 为 `K9` 的 key
- 那么 前者返回 400，错误字段为 `name`，不生成 key；后者返回 404；K1、K2 状态不变

## 入口：管理路由——设置（锁定次数与时长、令牌有效期）

管理员调整锁定次数、锁定时长、访问令牌和刷新令牌有效期。代码：new（服务端管理路由）

### enterprise-server-T80 正常：修改锁定次数后按新值生效

- 类型：正常
- 需求：R7
- 优先级：P1
- 怎么验：单测（集成，`admin-settings.spec.ts`）
- 给定 默认锁定次数 5
- 当 管理员改为 3，`u1001` 连续输错 3 次后用正确密码登录
- 那么 第 4 次返回 423

### enterprise-server-T81 正常：修改访问令牌有效期后新签发的令牌按新值过期

- 类型：正常
- 需求：R105
- 优先级：P1
- 怎么验：单测（集成，`admin-settings.spec.ts`，注入可调时钟）
- 给定 访问令牌有效期改为 5 分钟
- 当 `u1001` 登录后第 4 分 59 秒、第 6 分钟各拉一次列表
- 那么 第一次 200，第二次 401

### enterprise-server-T82 出错：非法设置值

- 类型：出错
- 需求：R7、R105
- 优先级：P1
- 怎么验：单测（集成，`admin-settings.spec.ts`）
- 给定 管理员已登录
- 当 分别提交锁定次数 0、锁定时长 -1、访问令牌有效期 0、刷新令牌有效期为字符串 `"abc"`
- 那么 4 次都 400，错误信息指出字段名；设置保持原值

### enterprise-server-T83 重复请求：同一设置提交两次

- 类型：重复请求
- 需求：R7
- 优先级：P3
- 怎么验：单测（集成，`admin-settings.spec.ts`）
- 给定 锁定次数为 5
- 当 两次提交锁定次数 3
- 那么 两次都 200，最终值为 3

### enterprise-server-T84 并发：两个管理员同时改同一设置

- 类型：并发
- 需求：R7
- 优先级：P3
- 怎么验：单测（集成，`admin-settings.spec.ts`）
- 给定 锁定次数为 5
- 当 同时提交 3 和 4
- 那么 最终值是 3 或 4 之一，再读取两次结果一致；锁定行为与读到的值一致

### enterprise-server-T86 边界：锁定次数和访问令牌有效期设为最小合法值 1

- 类型：边界
- 需求：R7、R105
- 优先级：P1
- 怎么验：单测（集成，`admin-settings.spec.ts`，注入可调时钟）
- 给定 管理员已登录；用户 `u1001` 未被锁定
- 当 把锁定次数设为 1、访问令牌有效期设为 1 分钟；`u1001` 输错一次密码；另一用户登录后把时钟拨快 61 秒再用访问令牌调用 `GET {gatewayBase}/v1/models`
- 那么 两项设置都保存成功；`u1001` 第一次输错后即被锁定；拨快 61 秒后的请求返回 401

## 受影响的老代码

| 代码 | 为什么受影响 | 覆盖它的现有测试 |
|---|---|---|
| `WebServer#register`（`packages/host/webserver/src/index.ts:445`） | 后台的认证、网关、管理路由都经它注册；重复路径会抛错 | `packages/host/webserver/tests/webserver.spec.ts` |
| `WebServer#registerFallback`（`packages/host/webserver/src/index.ts:477`） | 同端口管理网页的静态资源挂在这里 | `packages/host/webserver/tests/webserver.spec.ts` |
| `SqliteStorageBackend`（`packages/storage/storage-sqlite/src/index.ts:57`）与 `STORAGE_SQLITE_SCHEMA_VERSION`（`packages/storage/storage-sqlite/src/schema.ts:20`） | 后台数据存 SQLite；若复用该后端或其版本校验，新表与版本规则会碰到它 | `packages/storage/storage-sqlite/tests/sqlite-backend.spec.ts` |
| `Storage`（`packages/storage/storage/src/index.ts:47`） | 后台 profile 若经存储中枢注册后端，会走它的注册逻辑 | `packages/storage/storage/tests/registry.spec.ts` |
| `PROFILE_TEMPLATES`（`packages/util/official-bundles/src/bundles.ts:10`） | 新增 `enterprise-server` profile 模板 | `packages/util/official-bundles/tests/official-bundles.spec.ts` |
| profile 模板解析（`packages/boot/app-boot/src/profile.ts:598`） | `dsh --profile enterprise-server` 要按模板解析出新 bundle | `packages/boot/app-boot/tests/profile.spec.ts` |
| `applicationEntrypointViolations`（`scripts/verify-application-entrypoints.ts:182`） | 新增的服务端包不得带 `bin`，只能经 dsh profile 启动 | `scripts/verify-application-entrypoints.spec.ts` |
