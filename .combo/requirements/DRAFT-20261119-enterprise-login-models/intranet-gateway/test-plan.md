# 测试计划 —— intranet-gateway（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的用例，把标题里的编号划掉（例如 `### ~~intranet-gateway-T3~~ …`），下面写原因。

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

只写这次新增或改动的入口：`dsh-llm-intranet-sync` 的内嵌配置、启动与登录时拉取、请求凭据、定时拉取、退避探测、模型不存在或无权时重拉、按用户保存的上次成功列表、模型能力合并、Host 刷新 Remote、发布组合默认挂载，以及第二批的内网诊断页沙箱一项和系统策略锁定网关地址与可用模型列表。R41、R42、R44、R45、R46、R47、R48、R53 属于第一批（核心闭环）；R76（入口"内网诊断报告与沙箱一项"，用例 intranet-gateway-T51 至 T55）与 R85（入口"系统策略锁定网关地址与可用模型列表"，用例 intranet-gateway-T56 至 T60）属于第二批，见 `requirements.md` 交付批次。网关路由 `GET {gatewayBase}/v1/models`、`POST {gatewayBase}/v1/chat/completions` 的服务端校验由 `enterprise-server` 测试计划覆盖，这里只验证客户端发出的请求和对响应的处理。默认模型、选择记忆、选择器界面由 `model-access` 测试计划覆盖。

## 入口：dsh-llm-intranet-sync Config 与内嵌配置

网关地址和内置 key 改从打包时内嵌的配置读取，不再要求部署方在 patch 中写 `baseUrl`、`apiKey`；删除 `fallbackModels`；新增定时拉取间隔（默认 1800000 ms）和退避参数。代码：`packages/llm/dsh-llm-intranet-sync/src/config.ts:33-44`

### intranet-gateway-T1 正常：只靠内嵌配置启动并拉取模型

- 类型：正常
- 需求：R34、R42
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 内嵌配置含 `gatewayBase` 和内置 key，profile 和 home 补丁里都没有 `baseUrl`、`apiKey`
- 当 插件激活且用户已登录
- 那么 插件向内嵌的网关地址发出 `GET /v1/models`；定时间隔取默认值 1800000 ms

### intranet-gateway-T2 边界：间隔配成 1 分钟时按 1 分钟拉取

- 类型：边界
- 需求：R42
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 定时间隔配置为 60000 ms
- 当 假时钟前进 60000 ms
- 那么 正好发出一次新的拉取；前进 59999 ms 时不发

### intranet-gateway-T3 出错：配置里仍有 `fallbackModels` 时启动失败并报出字段名

- 类型：出错
- 需求：R48
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 某个补丁给插件写了 `fallbackModels: ['deepseek-r1','deepseek-v3']`
- 当 插件激活
- 那么 配置校验失败，错误信息含 `fallbackModels`；目录里没有 `deepseek-r1`、`deepseek-v3`

### intranet-gateway-T4 重复请求：重载插件后配置不重复叠加

- 类型：重复请求
- 需求：R42
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 插件已激活，定时器在运行
- 当 插件被重载两次
- 那么 只有一个定时器在运行；60000 ms 间隔下一分钟内只拉取一次

### intranet-gateway-T5 并发：同一配置被两个 Host 读取

- 类型：并发
- 需求：R42
- 优先级：P3
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 不跑：内嵌配置只读，打包后不会被写，不存在并发写；多个 Host 各自独立读取
- 给定 两个 Host 进程使用同一份内嵌配置
- 当 同时启动
- 那么 各自读到相同的网关地址和间隔

## 入口：插件启动与登录、退出时拉取模型

启动和登录成功时立即拉取当前用户的模型并注册；未登录时不注册任何内网模型；去掉激活时一次性的 `assertUsableApiKey`。代码：`packages/llm/dsh-llm-intranet-sync/src/index.ts:49-101`（`:52` 静态 key 校验，`:67` 一次性探测）

### intranet-gateway-T6 正常：客户端关闭期间新增的模型在启动后出现

- 类型：正常
- 需求：R41
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 已登录，上次列表是 A；客户端关闭期间管理员给 U1 开放 B
- 当 客户端启动
- 那么 立即拉取一次，目录是 A、B；发出 `llm/models-updated`

### intranet-gateway-T7 边界：未登录时目录里没有内网模型

- 类型：边界
- 需求：R47
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 本机没有任何用户的刷新令牌
- 当 客户端启动并查看模型目录
- 那么 `intranet-gateway` 下没有模型；没有向网关发出 `GET /v1/models`

### intranet-gateway-T8 出错：退出登录后内网模型立即消失

- 类型：出错
- 需求：R47、R28
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 已登录，目录是 A、B
- 当 U1 退出登录
- 那么 目录中 `intranet-gateway` 下没有模型；发出 `llm/models-updated`；此后不再发拉取请求

### intranet-gateway-T9 重复请求：登录成功事件重复到达只拉取一次

- 类型：重复请求
- 需求：R41
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 刚登录
- 当 同一次登录的成功事件到达两次
- 那么 只发出一次 `GET /v1/models`

### intranet-gateway-T10 并发：启动拉取进行中用户退出

- 类型：并发
- 需求：R47
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 启动时的拉取已发出未返回
- 当 用户退出登录，随后拉取响应（含 A）到达
- 那么 响应被丢弃，目录里没有内网模型

## 入口：请求凭据（用户令牌 + 内置 key）

模型列表和推理请求都使用当前用户的访问令牌，并附带内置 key；`resolveApiKey` 不再返回静态值。代码：`packages/llm/dsh-llm-intranet-sync/src/index.ts:86`；`packages/llm/dsh-llm-intranet-sync/src/discovery.ts:16-36`；内置 key 头经 `packages/llm/llm-pi-ai/src/index.ts:102-114` 的请求头 waterfall 附加

### intranet-gateway-T11 正常：列表和推理请求都带用户令牌和内置 key

- 类型：正常
- 需求：R46、R11
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 已登录，访问令牌 `tok-u1`，内置 key `k-client`
- 当 拉取模型列表并发出一次推理请求（`POST /v1/chat/completions`）
- 那么 两个请求的 `Authorization` 都是 `Bearer tok-u1`，且都带内置 key 头 `k-client`

### intranet-gateway-T12 边界：访问令牌刷新后下一个请求用新令牌

- 类型：边界
- 需求：R46
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 的访问令牌由 `tok-1` 刷新为 `tok-2`
- 当 刷新后发出下一次推理请求
- 那么 请求带 `Bearer tok-2`，不再出现 `tok-1`

### intranet-gateway-T13 出错：网关返回 401 时不改用内置 key 单独重试

- 类型：出错
- 需求：R46、R11
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 网关对 `tok-u1` 返回 401
- 当 推理请求失败
- 那么 不发出只带内置 key、不带用户令牌的请求；交由账号模块刷新令牌，失败时回到登录界面

### intranet-gateway-T14 重复请求：同一次重试的两个请求都带当前令牌

- 类型：重复请求
- 需求：R46
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 推理请求遇到 5xx 被 `llm-retry` 重试一次
- 当 抓取两次请求
- 那么 两次都带当前用户令牌和内置 key

### intranet-gateway-T15 并发：两个会话同时推理各自带当前用户令牌

- 类型：并发
- 需求：R46
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 有两个会话
- 当 两个会话同时发出推理请求
- 那么 两个请求都带 `Bearer tok-u1` 和内置 key；没有请求缺少任一凭据

## 入口：定时拉取

新增定时器，按配置间隔（默认 30 分钟，1800000 ms）重新拉取，列表变化时更新注册并发出 `llm/models-updated`。代码：新增（`packages/llm/dsh-llm-intranet-sync/src/` 内，参照 `packages/llm/llm-deepseek/src/listing-config.ts:9,19,25`）

### intranet-gateway-T16 正常：下线的模型在一个间隔内消失，无需重启

- 类型：正常
- 需求：R42
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 间隔 60000 ms，目录是 A、B
- 当 管理员下线 B，假时钟前进 60000 ms
- 那么 目录只剩 A；发出一次 `llm/models-updated`

### intranet-gateway-T17 边界：列表未变化时不发更新事件

- 类型：边界
- 需求：R42
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 目录是 A、B，网关仍返回 A、B
- 当 定时拉取完成
- 那么 不发出 `llm/models-updated`

### intranet-gateway-T18 出错：定时拉取失败保留当前列表并转入退避探测

- 类型：出错
- 需求：R42、R48、R44
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 目录是 A、B
- 当 定时拉取超时
- 那么 目录仍是 A、B；开始退避探测；Host 日志记录一条警告，不含令牌和 key

### intranet-gateway-T19 重复请求：上一次定时拉取未完成时不叠加新的拉取

- 类型：重复请求
- 需求：R42
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 定时拉取已发出未返回
- 当 下一次定时时间到
- 那么 不发出第二个拉取请求

### intranet-gateway-T20 并发：定时拉取与手动刷新同时发生只更新一次

- 类型：并发
- 需求：R42、R43
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 网关返回 A、C（原为 A、B）
- 当 定时时间到的同一时刻用户点刷新
- 那么 只发出一个 `GET /v1/models`；目录更新为 A、C；`llm/models-updated` 只发一次

## 入口：网关不可用时的退避探测

拉取失败后由同一个定时器退避重试 `GET /v1/models`，成功结果直接更新目录，不另发探测请求。代码：新增（`packages/llm/dsh-llm-intranet-sync/src/` 内）

### intranet-gateway-T21 正常：网络恢复后下一次探测成功即拉到新模型

- 类型：正常
- 需求：R44
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 网关不可用期间管理员给 U1 开放 B
- 当 网关恢复，下一次探测成功
- 那么 本次成功响应直接更新目录并出现 B，不再额外拉取；下一次调度回到正常间隔

### intranet-gateway-T22 边界：退避间隔逐次加长且不超过定时间隔

- 类型：边界
- 需求：R44、R42
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 网关持续不可用，定时间隔 1800000 ms
- 当 连续探测失败
- 那么 每次等待时间不短于上一次；任何一次等待都不超过 1800000 ms

### intranet-gateway-T23 出错：同步得到 401 后续期或提示配置错误

- 类型：出错
- 需求：R44、R46
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 退避探测中
- 当 网关返回 401 `token_expired` 或 `unauthorized`
- 那么 由账号模块续期，成功后本次同步重试一次并按结果调度；刷新令牌失效则回到登录页；若错误是 `client_key_invalid`，停止调度并提示联系管理员，不尝试续期

### intranet-gateway-T24 重复请求：多次失败只保留一个探测计划

- 类型：重复请求
- 需求：R44
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 定时拉取和手动刷新先后都失败
- 当 查看待执行的探测
- 那么 只有一个探测计划，不并行探测

### intranet-gateway-T25 并发：探测成功的同时用户退出

- 类型：并发
- 需求：R44、R47
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 退避探测进行中
- 当 探测成功的同一时刻用户退出登录
- 那么 不注册任何内网模型；探测和定时器都停止

## 入口：模型不存在或未授权时立即重拉

推理被网关以"模型不存在"或"无权使用"拒绝时立即重新拉取列表；`classifyPiAiError` 新增"模型不存在"类别（现在只有 401、403 归为 `AUTH`）。代码：`packages/llm/llm-pi-ai/src/stream.ts:42-50`；重拉钩子新增在 `packages/llm/dsh-llm-intranet-sync/src/`

### intranet-gateway-T26 正常：权限被收回的模型发消息被拒后从列表消失

- 类型：正常
- 需求：R45、R15
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 选中 A，管理员刚收回 U1 的 A 权限
- 当 U1 发消息，网关返回 403
- 那么 立即拉取一次，目录不再有 A；发出 `llm/models-updated`

### intranet-gateway-T27 边界：网关返回 404 模型不存在同样触发重拉

- 类型：边界
- 需求：R45
- 优先级：P1
- 怎么验：单测（`packages/llm/llm-pi-ai/tests/adapter.spec.ts`）
- 给定 网关对模型 A 返回 404，错误信息含 `model_not_found`
- 当 推理失败被分类
- 那么 归为"模型不存在"类别，不归为 `INVALID_REQUEST` 或 `SERVER`；同步插件随即重拉

### intranet-gateway-T28 出错：5xx 与超时不触发重拉

- 类型：出错
- 需求：R45
- 优先级：P2
- 怎么验：单测（`packages/llm/llm-pi-ai/tests/adapter.spec.ts`）
- 给定 网关对推理返回 502 或超时
- 当 推理失败
- 那么 分类仍是 `SERVER` 或 `TIMEOUT`；不立即重拉，按原重试规则处理

### intranet-gateway-T29 重复请求：同一模型连续被拒只重拉一次

- 类型：重复请求
- 需求：R45
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 重拉已发出未返回
- 当 同一模型的第二次推理也被 403 拒绝
- 那么 不发出第二个拉取请求

### intranet-gateway-T30 并发：两个会话同时被拒只重拉一次

- 类型：并发
- 需求：R45
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 两个会话都在用 A，A 权限已被收回
- 当 两个推理同时被 403 拒绝
- 那么 只发出一个 `GET /v1/models`；目录不再有 A

## 入口：按用户保存的上次成功列表

每个用户最近一次成功拉取的列表存在本机，拉取失败时代替远端列表；替代 `fallbackModels` 兜底。代码：`packages/llm/dsh-llm-intranet-sync/src/index.ts:68-73`（现有兜底逻辑）；保存位置新增

### intranet-gateway-T31 正常：网关不可用时启动仍显示上次的列表

- 类型：正常
- 需求：R48
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U 上次拉到 A、B
- 当 网关不可用时启动客户端
- 那么 目录显示 A、B；没有 `(离线兜底)` 后缀，没有 `deepseek-r1`、`deepseek-v3`

### intranet-gateway-T32 边界：从未成功拉取过时目录为空

- 类型：边界
- 需求：R48、R49
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U 从未成功拉取，本机没有 U 的列表
- 当 网关不可用时登录
- 那么 `IntranetAdapter#listModels()` 返回空数组，`catalogStatus()` 为 `'never-fetched'`；不出现写死的兜底模型（前端连接提示在 `model-access-T23` 验证）

### intranet-gateway-T33 出错：保存的列表文件损坏时当作没有列表

- 类型：出错
- 需求：R48
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U 的上次成功列表文件内容不是合法 JSON
- 当 网关不可用时启动
- 那么 目录为空且 `catalogStatus()` 为 `'never-fetched'`；Host 日志记录损坏；下次拉取成功后覆盖为新列表

### intranet-gateway-T34 重复请求：连续拉到相同列表保持缓存一致且不重复广播事件

- 类型：重复请求
- 需求：R48
- 优先级：P3
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 已成功拉取并缓存列表 A、B
- 当 再次拉取仍返回相同的 A、B
- 那么 缓存文件中的模型列表仍为 A、B，且不重复发出 `llm/models-updated` 事件

### intranet-gateway-T35 并发：两个用户的列表互不覆盖

- 类型：并发
- 需求：R48、R28
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 保存了 A，U1 退出时 U2 登录的拉取（返回 B）与 U1 的保存同时进行
- 当 两次写入都完成
- 那么 U1 的保存列表是 A，U2 的是 B；网关不可用时 U2 只看到 B

## 入口：模型能力合并

模型能力优先采用 `/v1/models` 返回的上下文长度、图片和推理标记，缺失时用内嵌的模型能力清单，都没有时用默认值 131072 和 16384。代码：`packages/llm/dsh-llm-intranet-sync/src/index.ts:18-41`（`:21` 名称匹配，`:38` 覆盖）；`packages/llm/dsh-llm-intranet-sync/src/discovery.ts:24-27`

### intranet-gateway-T36 正常：按列表返回的上下文长度计算

- 类型：正常
- 需求：R53
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 列表返回 A 的上下文长度 32768，内嵌清单里 A 是 65536
- 当 注册模型 A
- 那么 A 的上下文窗口是 32768

### intranet-gateway-T37 边界：列表缺字段时用内嵌值，再缺时用默认值

- 类型：边界
- 需求：R53
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 列表里 A 没有上下文长度，内嵌清单里 A 是 65536；B 两边都没有
- 当 注册 A、B
- 那么 A 的上下文窗口是 65536；B 是 131072，最大输出是 16384

### intranet-gateway-T38 出错：列表返回非法能力值时忽略该字段

- 类型：出错
- 需求：R53
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 列表里 A 的上下文长度是 `-1`，内嵌清单里 A 是 65536
- 当 注册 A
- 那么 A 的上下文窗口是 65536；Host 日志记录一条警告；其他模型照常注册

### intranet-gateway-T39 重复请求：列表中同名模型出现两次只注册一项

- 类型：重复请求
- 需求：R53
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 列表里 A 出现两次，上下文长度分别是 32768 和 65536
- 当 注册
- 那么 目录里 A 只有一项，采用第一次出现的 32768

### intranet-gateway-T40 并发：拉取更新能力值时正在进行的推理不受影响

- 类型：并发
- 需求：R53
- 优先级：P3
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 不跑：注册表按整体替换（atomic replace），正在进行的推理持有自己的模型快照，这里没有可争用的共享写
- 给定 A 的推理进行中
- 当 新列表把 A 的上下文长度从 32768 改为 65536
- 那么 当前推理按 32768 完成，下一次按 65536

## 入口：Host 刷新模型 Remote

新增 Host 侧"刷新模型"Remote，供选择器刷新按钮和"无法连接模型服务"的重试调用，立即拉取一次。代码：新增（`packages/llm/dsh-llm-intranet-sync/src/` 或 `packages/llm/llm/src/index.ts:642` 旁）

### intranet-gateway-T41 正常：刷新后立即拿到新增模型

- 类型：正常
- 需求：R43
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 目录是 A，管理员刚开放 B
- 当 客户端调用刷新 Remote
- 那么 Remote 返回后目录是 A、B；发出 `llm/models-updated`

### intranet-gateway-T42 边界：未登录时调用刷新返回未登录错误

- 类型：边界
- 需求：R43、R47
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 未登录
- 当 调用刷新 Remote
- 那么 返回未登录错误；不向网关发请求

### intranet-gateway-T43 出错：刷新失败返回错误并保留当前列表

- 类型：出错
- 需求：R43、R48
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 目录是 A，网关不可用
- 当 调用刷新 Remote
- 那么 返回连接失败错误，错误信息里没有网关地址和 key；目录仍是 A

### intranet-gateway-T44 重复请求：刷新进行中再次调用复用同一次拉取

- 类型：重复请求
- 需求：R43
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 刷新已发出未返回
- 当 再次调用刷新 Remote
- 那么 两次调用得到同一结果；只发出一个 `GET /v1/models`

### intranet-gateway-T45 并发：两个窗口同时刷新只拉取一次

- 类型：并发
- 需求：R43
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 两个窗口连在同一 Host
- 当 同时调用刷新 Remote
- 那么 只发出一个 `GET /v1/models`；两个窗口都收到更新后的目录

## 入口：发布组合默认挂载企业身份与同步插件

desktop 与 web-app 发布组合默认挂载 `dsh-identity-enterprise` 与 `dsh-llm-intranet-sync`，满足 `account-controller` 与同步插件的 `enterpriseIdentity` 注入，不在 `cordis.patch.yml` 里写 `baseUrl`、`apiKey`。代码：`packages/bundle/web-app/cordis.patch.yml:143-144,311-312`；`packages/bundle/web-app/package.json:193`；`apps/desktop/package.json:58`

### intranet-gateway-T46 正常：发布组合挂载企业身份与同步插件且补丁里没有地址和 key

- 类型：正常
- 需求：R20、R33、R34、R40、R47
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts`）
- 给定 desktop 和 web-app 组合
- 当 组合 profile 并读取所有 `cordis.patch.yml`
- 那么 `dsh-identity-enterprise` 与 `dsh-llm-intranet-sync` 均已挂载（`account-controller` 与同步插件均可解析 `enterpriseIdentity` 正常激活）；补丁里没有 `baseUrl`、`apiKey` 字段

### intranet-gateway-T47 边界：headless 与 SDK 组合不挂载

- 类型：边界
- 需求：R34
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts`）
- 给定 headless、sdk、sdk-minimal 组合
- 当 组合 profile
- 那么 这些组合不挂载 `dsh-identity-enterprise` 与 `dsh-llm-intranet-sync`，与现有行为一致

### intranet-gateway-T48 出错：内嵌配置缺失时组合启动报错

- 类型：出错
- 需求：R34
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts`）
- 给定 desktop 组合，没有内嵌配置
- 当 插件激活
- 那么 插件激活失败并给出缺少内嵌配置的错误（启动错误页由 `app-boot` 测试计划 R110 覆盖）；不弹出填写地址或 key 的界面

### intranet-gateway-T49 重复请求：用户补丁再次插入同步插件不产生两行

- 类型：重复请求
- 需求：R34
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts`）
- 给定 发布组合已挂载 `dsh-llm-intranet-sync`
- 当 home 补丁按旧文档再 `insert` 一次该插件
- 那么 启动报出重复的插件行，或只保留一行；不会注册两个 `intranet-gateway` adapter（`DUPLICATE_ADAPTER`）

### intranet-gateway-T50 并发：组合是启动时一次性计算

- 类型：并发
- 需求：R34
- 优先级：P3
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts`）
- 不跑：profile 组合在启动时单线程计算一次，不存在并发入口
- 给定 desktop 组合
- 当 启动
- 那么 组合结果确定

## 入口：内网诊断报告与沙箱一项（第二批）

"设置 → 内网诊断"增加"沙箱"一项，显示当前使用的隔离方式；诊断探测改用用户令牌。代码：`packages/client/ui-settings-intranet/src/index.ts:79-100`；`packages/client/ui-settings-intranet/src/types.ts:8-24`；`packages/client/ui-settings-intranet/src/client/IntranetSection.tsx:71-85`；沙箱查询新增在 `packages/sandbox/sandbox/src/index.ts:192`

### intranet-gateway-T51 正常：沙箱用 bwrap 时诊断页显示 bwrap

- 类型：正常
- 需求：R76
- 优先级：P1
- 怎么验：单测（`packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts`）
- 给定 沙箱以 `bwrap` 运行
- 当 打开内网诊断页
- 那么 "沙箱"一项显示 `bwrap`

### intranet-gateway-T52 边界：退到 Landlock 时显示 Landlock

- 类型：边界
- 需求：R76
- 优先级：P2
- 怎么验：单测（`packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts`）
- 给定 系统没有 `bwrap`，沙箱以 Landlock 运行
- 当 打开内网诊断页
- 那么 "沙箱"一项显示 Landlock

### intranet-gateway-T53 出错：探测失败时报告里不含令牌、key 和网关地址

- 类型：出错
- 需求：R76、R46、R34
- 优先级：P1
- 怎么验：单测（`packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts`）
- 给定 网关不可用
- 当 生成诊断报告并导出
- 那么 报告显示连接失败和沙箱方式；文本中没有用户令牌、内置 key、网关地址

### intranet-gateway-T54 重复请求：连续生成两次报告结果一致

- 类型：重复请求
- 需求：R76
- 优先级：P3
- 怎么验：单测（`packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts`）
- 给定 沙箱方式未变
- 当 连续两次调用 `intranetDiagnostics.report`
- 那么 两次报告的"沙箱"一项相同

### intranet-gateway-T55 并发：报告生成是只读查询

- 类型：并发
- 需求：R76
- 优先级：P3
- 怎么验：单测（`packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts`）
- 不跑：报告只读取状态、不写入，没有可争用的副作用
- 给定 两个窗口
- 当 同时打开诊断页
- 那么 各自显示相同的沙箱方式

## 入口：系统策略锁定网关地址与可用模型列表（第二批）

当 `app-boot` 提供只读 `systemPolicy` 服务且声明 `lockedGatewayBase` 或 `allowedModelIds` 时，`dsh-llm-intranet-sync` 强制向锁定网关发起发现与推理请求，并按 `allowedModelIds` 过滤目录和拦截越界模型推理。代码：`packages/llm/dsh-llm-intranet-sync/src/index.ts`、`packages/llm/dsh-llm-intranet-sync/src/sync-controller.ts`

### intranet-gateway-T56 正常：策略锁定网关地址和允许模型列表生效

- 类型：正常
- 需求：R85
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 `enterpriseConfig.gatewayBase` 为 `https://embed.intra.test/v1`，`systemPolicy` 锁定 `lockedGatewayBase: 'https://policy-gw.intra.test/v1'` 与 `allowedModelIds: ['model-a']`，网关返回 `['model-a', 'model-b']`
- 当 登录后拉取模型并查看目录
- 那么 `GET /v1/models` 发往 `https://policy-gw.intra.test/v1/models`；`listModels('intranet-gateway')` 只含 `model-a`，不含 `model-b`

### intranet-gateway-T57 边界：离线缓存与策略允许列表交集为空时目录为空

- 类型：边界
- 需求：R85、R48
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 本机缓存仅有 `['model-b']`，`systemPolicy.allowedModelIds` 为 `['model-a']`，启动首次拉取网络失败
- 当 回退缓存加载目录
- 那么 交集为空，`listModels('intranet-gateway')` 返回空数组 `[]` 且不抛 `NO_ADAPTER` 或写入 `catalog.failures`

### intranet-gateway-T58 出错：对策略禁止的模型发起推理立即被拒

- 类型：出错
- 需求：R85
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 `systemPolicy.allowedModelIds` 为 `['model-a']`
- 当 调用方直接向 `intranet-gateway` 发起 `model-b` 的推理请求（`prepareCall` / `stream`）
- 那么 本地立即抛出 `LlmError(..., 'MODEL_NOT_FOUND')`，不向网关发出 HTTP 请求

### intranet-gateway-T59 重复请求：连续刷新保持相同策略过滤结果

- 类型：重复请求
- 需求：R85
- 优先级：P2
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 `systemPolicy.allowedModelIds` 为 `['model-a']`，网关两次均返回 `['model-a', 'model-b']`
- 当 连续执行两次手动刷新
- 那么 两次刷新后目录均只含 `model-a`，第二次无变化且不重复发出 `llm/models-updated`

### intranet-gateway-T60 并发：系统策略启动冻结无共享写

- 类型：并发
- 需求：R85
- 优先级：P3
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 不跑：`systemPolicy` 在启动期冻结为只读服务，`currentProfiles` 采用不可变快照整体替换，不存在并发写竞态
- 给定 `systemPolicy` 锁定 `allowedModelIds`
- 当 两个会话并发查询目录与发起允许模型的推理
- 那么 均按同一份策略过滤视图执行

## 受影响的老代码

| 代码 | 为什么受影响 | 覆盖它的现有测试 |
|---|---|---|
| 远程事件转发表（`packages/api/remotes/src/remote-events.ts:47`） | 转发 `llm/models-updated`，同步插件开始频繁发出该事件 | `packages/api/remotes/tests/remote-events.host.spec.ts` |
| 选择器订阅模型更新（`packages/client/ui-model-selection/src/client/service.ts:55`） | 收到 `llm/models-updated` 就 `catalog.refresh()` | `packages/client/ui-model-selection/tests/catalog.client.spec.ts` |
| 会话模型目录（`packages/api/session-controller/src/catalog.ts:27,84`） | 调 `ctx.llm.listModels`，内网目录变为动态、按用户 | `packages/api/session-controller/tests/session-models.host.spec.ts` |
| 模型注册表 `listModels`（`packages/llm/llm/src/index.ts:720`） | adapter 的 profiles 改为随拉取更新 | `packages/llm/llm/tests/service.spec.ts` |
| pi-ai 错误分类调用方（`packages/llm/llm-pi-ai/src/stream.ts:125`） | `classifyPiAiError` 新增"模型不存在"类别 | `packages/llm/llm-pi-ai/tests/adapter.spec.ts`、`packages/llm/llm-pi-ai/tests/auth.spec.ts` |
| 内网诊断探测（`packages/client/ui-settings-intranet/src/index.ts:79-100`） | 调用同步插件的模型发现，凭据改为用户令牌 | `packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts` |
| 生成的 Cordis API 目录（`packages/extensions/tool-cordis/src/api-catalog.ts:5117`） | 列出 `llm/models-updated` 和同步插件服务 | 已有门禁 `pnpm run verify-cordis-catalog`（`scripts/gen-cordis-catalog.ts --check`，由 `scripts/run-gates.ts:843` 调用，Q46） |
