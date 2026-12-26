# 测试计划 —— sessions（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的用例，把标题里的编号划掉（例如 `### ~~sessions-T3~~ …`），下面写原因。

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

第一批：R100（旧会话照常打开，会话格式不变）。第二批：R95、R96（本地 JSONL 审计日志，sessions-T6 至 sessions-T15）。审计日志是单独的文件，不新增 `SessionEventMap` 成员，不写进会话日志。

## 入口：打开升级前保存的会话

这次不改会话格式，只回归：`SESSION_FORMAT_VERSION` 仍是 4，会话事件种类不增不减。代码：`packages/core/session/src/types.ts:90`

### sessions-T1 正常：旧版本保存的会话在新版本中完整打开并能继续对话

- 类型：正常
- 需求：R100
- 优先级：P0
- 怎么验：单测（`packages/core/session/tests/session.spec.ts`，用 v0.2.2-rc.1 写出的会话目录作夹具）
- 给定 用 v0.2.2-rc.1 保存的会话，含 3 轮对话、1 次 Shell 工具调用和 1 次审批
- 当 用新版本打开该会话并发送一条新消息
- 那么 3 轮对话、工具调用和审批全部按原顺序显示；新消息得到回复；会话文件头的格式版本仍是 4

### sessions-T2 边界：更早格式的会话照旧迁移

- 类型：边界
- 需求：R100
- 优先级：P1
- 怎么验：单测（`packages/session/session-format-v3-to-v4/tests/migration.spec.ts`）
- 给定 一个格式版本 3 的会话
- 当 用新版本打开
- 那么 迁移结果与改动前同一夹具的期望输出逐字节相同；新生成的版本保存在新文件里，原文件未被移动或覆盖

### sessions-T3 出错：损坏的旧会话给出与改动前相同的错误

- 类型：出错
- 需求：R100
- 优先级：P2
- 怎么验：单测（`packages/core/session/tests/session.spec.ts`）
- 给定 一个最后一行 JSON 被截断的旧会话
- 当 用新版本打开
- 那么 行为与改动前相同：截断行之前的内容照常显示，错误码与改动前一致；不出现新的错误码

### sessions-T4 重复请求：同一旧会话连续打开两次内容一致

- 类型：重复请求
- 需求：R100
- 优先级：P2
- 怎么验：单测（`packages/core/session/tests/session.spec.ts`）
- 给定 用 v0.2.2-rc.1 保存的会话
- 当 连续打开两次
- 那么 两次得到的事件序列完全相同，会话文件不新增任何内容

### sessions-T5 并发：两个窗口同时打开同一旧会话

- 类型：并发
- 需求：R100
- 优先级：P1
- 怎么验：单测（`packages/core/session/tests/session.spec.ts`）
- 给定 用 v0.2.2-rc.1 保存的格式版本 4 会话
- 当 两个客户端窗口同时打开它
- 那么 两边显示的事件序列相同；会话目录只多出与改动前相同的锁或索引文件，没有新的格式版本文件

### sessions-T16 正常：会话事件种类与 SDK 期望输出不变

- 类型：正常
- 需求：R100
- 优先级：P0
- 怎么验：测试环境（`pnpm run test:snapshot -t session-format`，以及 TS 与 Python SDK 期望输出比对）
- 给定 改动前提交的会话快照与 TS、Python SDK 期望输出
- 当 一期全部改动之后重跑快照
- 那么 快照与两边 SDK 期望输出都没有差异

## 入口：本地审计日志写入

新增审计插件，只监听已有事件，逐条追加写入 `$DSH_HOME` 下的 JSONL 文件，每行带时间和用户名。代码：new（`packages/session/session-audit-jsonl`；路径取自 `packages/util/home-paths/src/index.ts:160`；挂载于 `packages/bundle/web-app/cordis.patch.yml` 与 `packages/bundle/headless/cordis.patch.yml`）

### sessions-T6 正常：登录、对话、Shell、文件写入、审批各记一条

- 类型：正常
- 需求：R95
- 优先级：P1
- 怎么验：单测（新增审计插件测试，事件用测试替身发出）
- 给定 用户 E1001 已登录
- 当 依次完成一次登录、一次对话、一次 Shell 命令 `ls`、一次文件写入 `a.txt`、一次批准审批
- 那么 审计文件新增 5 行，种类依次为登录、模型调用（带模型名和 token 数）、Shell 命令、文件写入、审批决定；每行都有时间和用户名 `E1001`

### sessions-T7 边界：插件安装卸载与策略变更也被记录

- 类型：边界
- 需求：R95
- 优先级：P2
- 怎么验：单测（新增审计插件测试）
- 给定 用户 E1001 已登录
- 当 安装一个插件、再卸载它，然后修改一次权限预设
- 那么 审计文件新增 3 行：插件安装、插件卸载、策略变更，各带插件名或变更的字段名

### sessions-T8 出错：审计文件不可写时不中断对话

- 类型：出错
- 需求：R95
- 优先级：P1
- 怎么验：单测（新增审计插件测试，把审计目录设为只读）
- 给定 审计目录只读
- 当 用户完成一次对话
- 那么 对话照常得到回复；Host 日志出现一条审计写入失败的警告，写明文件路径；恢复可写后下一条事件正常写入

### sessions-T9 重复请求：同一事件只记一次

- 类型：重复请求
- 需求：R95
- 优先级：P2
- 怎么验：单测（新增审计插件测试）
- 给定 审计插件已启动
- 当 插件被重新加载一次后用户完成一次 Shell 命令
- 那么 审计文件只新增 1 行 Shell 命令记录，没有因重复注册监听而出现 2 行

### sessions-T10 并发：两个会话同时写审计不会交错

- 类型：并发
- 需求：R95
- 优先级：P1
- 怎么验：单测（新增审计插件测试，两个会话同时发出事件）
- 给定 两个会话同时运行
- 当 两个会话在同一时刻各执行一次 Shell 命令
- 那么 审计文件新增 2 行，每行都是完整的 JSON，可逐行解析

## 入口：审计日志是否记录对话正文

新增审计插件配置项，默认不记录提示词和回复正文。代码：new（审计插件 `Config`）

### sessions-T11 正常：默认配置不记录正文

- 类型：正常
- 需求：R96
- 优先级：P1
- 怎么验：单测（新增审计插件测试）
- 给定 默认配置
- 当 用户发送提示词“你好”并收到回复
- 那么 模型调用记录有模型名和 token 数，但整个审计文件中搜不到“你好”和回复正文

### sessions-T12 边界：开启后记录正文

- 类型：边界
- 需求：R96
- 优先级：P2
- 怎么验：单测（新增审计插件测试）
- 给定 配置开启记录正文
- 当 用户发送提示词“你好”并收到回复
- 那么 模型调用记录中带有提示词“你好”和回复正文

### sessions-T13 出错：配置值类型错误时启动报错

- 类型：出错
- 需求：R96
- 优先级：P2
- 怎么验：单测（新增审计插件测试）
- 给定 记录正文的配置项写成字符串 `"yes"`
- 当 启动 Host
- 那么 审计插件启动失败，错误信息指出该配置项，类型应为布尔值；不会悄悄按开启处理

### sessions-T14 重复请求：配置开关来回切换不产生重复记录

- 类型：重复请求
- 需求：R96
- 优先级：P3
- 怎么验：单测（新增审计插件测试）
- 给定 默认配置
- 当 把开关打开再关闭，然后完成一次对话
- 那么 审计文件只新增 1 条模型调用记录，且不含正文

### sessions-T15 并发：对话进行中切换开关触发插件热重载

- 类型：并发
- 需求：R96
- 优先级：P3
- 怎么验：单测（`packages/session/session-audit-jsonl/tests/audit-jsonl.spec.ts`，模拟活跃回合中途插件 `dispose` 排空并以新配置重挂载）
- 给定 默认配置（`includeConversationBody: false`），一轮对话已发出 `user/message` 正在等待回复
- 当 对话进行中将开关切换为 `true` 触发审计插件热重载，随后该轮产出 `assistant/message` 并紧接着发起下一轮对话
- 那么 进行中的第一轮调用不混入旧提示词且不产生重复或交错的 JSON 行，热重载完成后的下一轮对话按新配置完整记录提示词与回复正文

## 受影响的老代码

| 代码 | 为什么受影响 | 覆盖它的现有测试 |
|---|---|---|
| 会话格式版本常量（`packages/core/session/src/types.ts:90`） | R100 要求保持为 4，任何改动都会破坏旧会话 | `packages/core/session/tests/session.spec.ts`、`packages/core/session/tests/canonical-envelopes.spec.ts` |
| 格式迁移（`packages/session/session-format-v3-to-v4`） | 旧会话打开时经过它 | `packages/session/session-format-v3-to-v4/tests/migration.spec.ts` |
| 发布组合挂载（`packages/bundle/web-app/cordis.patch.yml`、`packages/bundle/headless/cordis.patch.yml`） | 新增默认发布组合审计插件挂载（不污染 `base`/`sdk`/`acp`） | `scripts/verify-product-use.spec.ts`、`packages/util/official-bundles/tests/official-bundles.spec.ts` |
| 插件管理事件（`packages/boot/plugin-manager/src/types.ts:424,432`） | 审计插件新增监听者 | `packages/boot/plugin-manager/tests/operations.spec.ts` |
