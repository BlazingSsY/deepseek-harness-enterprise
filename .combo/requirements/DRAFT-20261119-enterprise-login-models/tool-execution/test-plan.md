# 测试计划 —— tool-execution（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的用例，把标题里的编号划掉（例如 `### ~~tool-execution-T3~~ …`），下面写原因。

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

本模块的 R72、R73、R74 都在第二批（Q43），本文件全部用例（tool-execution-T1 至 tool-execution-T30）随第二批实现。只覆盖发布的桌面、Web、headless 组合；SDK 与 `sdk-minimal` 不对外发布，不改（Q36）。沙箱不随包带 `bwrap`，沿用系统 `bwrap` → Landlock → 拒绝执行（Q28、Q38）。

## 入口：权限预设列表与默认预设

去掉 `danger-full-access` 预设；默认预设保持“可执行 Shell、只写工作区与 `/tmp`、逐次询问”。代码：`packages/bundle/base/cordis.patch.yml:274-276`；`packages/interaction/permission-presets/src/index.ts:187-190,369`

### tool-execution-T1 正常：默认安装第一次执行 Shell 弹出审批

- 类型：正常
- 需求：R73
- 优先级：P0
- 怎么验：单测（`packages/shell/tool-bash/tests/tools.spec.ts` 与 `packages/interaction/permission-presets/tests/permission-presets.spec.ts`，挂载真实 `ToolBash` + `ApprovalService` + 沙箱执行器）
- 给定 默认安装（`workspace-write` + `ask`，`requireApprovalPerCommand: true`）、未改任何权限设置
- 当 模型第一次请求执行 `touch ~/x.txt`
- 那么 弹出审批；拒绝审批时命令不执行；批准后命令在 `workspace-write` 沙箱中执行，写主目录失败，写工作区内 `a.txt` 成功

### tool-execution-T2 边界：预设列表中没有 danger-full-access

- 类型：边界
- 需求：R74
- 优先级：P0
- 怎么验：单测（`packages/bundle/base/tests/base.spec.ts`）
- 给定 桌面、Web、headless 三个发布组合
- 当 分别列出可选权限预设
- 那么 三个组合的列表里都没有 `danger-full-access`；其余预设名称与改动前相同

### tool-execution-T3 出错：用户配置里写了 danger-full-access 预设

- 类型：出错
- 需求：R74
- 优先级：P0
- 怎么验：单测（`packages/interaction/permission-presets/tests/initialization.spec.ts`）
- 给定 profile 补丁把当前预设设为 `danger-full-access`
- 当 启动 Host
- 那么 生效的是默认预设；启动日志有一条警告，写明该预设在发布组合中不可用

### tool-execution-T4 重复请求：重复选择默认预设不改变状态

- 类型：重复请求
- 需求：R73
- 优先级：P2
- 怎么验：单测（`packages/interaction/permission-presets/tests/projection.spec.ts`）
- 给定 当前已是默认预设
- 当 连续两次选择默认预设
- 那么 只产生一次 `permission/preset` 事件，审批策略仍是逐次询问

### tool-execution-T5 并发：两个会话同时读取预设列表

- 类型：并发
- 需求：R74
- 优先级：P3
- 怎么验：单测（`packages/interaction/permission-presets/tests/projection.spec.ts`）
- 不跑：预设列表是启动时确定的只读数据，没有并发写入可构造
- 给定 两个会话
- 当 同时请求预设列表
- 那么 不跑之外的期望：两边列表相同且都没有 `danger-full-access`

## 入口：环境变量 `DSH_PERMISSION_MODE` 与 `--permission-mode`

发布组合不再接受把模式设为 `danger-full-access`，审批策略不再因它变成 `never`。代码：`packages/bundle/base/cordis.patch.yml:246,262`；`packages/bundle/headless/cordis.patch.yml:31`；`packages/bundle/headless/src/startup.ts:60`；`packages/bundle/headless/src/index.ts:339,345,403`

### tool-execution-T6 正常：环境变量设为 danger-full-access 不生效

- 类型：正常
- 需求：R74
- 优先级：P0
- 怎么验：单测（`packages/bundle/base/tests/base.spec.ts`）
- 给定 `DSH_PERMISSION_MODE=danger-full-access`
- 当 启动桌面组合
- 那么 沙箱模式是 `workspace-write`，审批策略是 `ask`

### tool-execution-T7 边界：未设环境变量时用默认值

- 类型：边界
- 需求：R73
- 优先级：P1
- 怎么验：单测（`packages/bundle/base/tests/base.spec.ts`）
- 给定 没有 `DSH_PERMISSION_MODE`
- 当 启动桌面组合
- 那么 沙箱模式是 `workspace-write`，审批策略是 `ask`，与改动前相同

### tool-execution-T8 出错：headless 用 --permission-mode danger-full-access 启动

- 类型：出错
- 需求：R74
- 优先级：P0
- 怎么验：单测（`packages/bundle/headless/tests/startup.spec.ts`）
- 给定 headless 组合
- 当 执行 `dsh --profile headless --permission-mode danger-full-access "ls"`
- 那么 启动失败并提示该模式在发布组合中不可用，或以默认模式运行；无论哪种，命令都不在无沙箱状态下执行

### tool-execution-T9 重复请求：环境变量和参数同时给出

- 类型：重复请求
- 需求：R74
- 优先级：P1
- 怎么验：单测（`packages/bundle/headless/tests/startup.spec.ts`）
- 给定 `DSH_PERMISSION_MODE=danger-full-access`
- 当 同时用 `--permission-mode danger-full-access` 启动 headless
- 那么 生效的仍是默认预设，只有一条拒绝提示

### tool-execution-T10 并发：两个 headless 进程同时以该参数启动

- 类型：并发
- 需求：R74
- 优先级：P3
- 怎么验：单测（`packages/bundle/headless/tests/startup.spec.ts`）
- 不跑：进程之间不共享权限状态，没有并发相互影响可构造
- 给定 两个 headless 进程
- 当 同时以 `--permission-mode danger-full-access` 启动
- 那么 两个进程都不进入该模式

## 入口：`/permission` 命令与界面预设选择

`/permission danger-full-access` 被拒绝，界面选择器不再出现它。代码：`packages/interaction/permission-presets/src/index.ts:255-258`；`packages/interaction/commands/src/builtin.ts:9`

### tool-execution-T11 正常：/permission 切到工作区预设成功

- 类型：正常
- 需求：R73
- 优先级：P1
- 怎么验：单测（`packages/interaction/commands/tests/builtin.spec.ts`）
- 给定 当前是默认预设
- 当 执行 `/permission` 切换到另一个发布预设
- 那么 切换成功，产生一次 `permission/preset` 事件

### tool-execution-T12 边界：/permission danger-full-access 被拒绝

- 类型：边界
- 需求：R74
- 优先级：P0
- 怎么验：单测（`packages/interaction/permission-presets/tests/permission-presets.spec.ts`）
- 给定 当前是默认预设
- 当 执行 `/permission danger-full-access`
- 那么 命令返回“该权限预设不可用”，当前预设不变

### tool-execution-T13 出错：/permission 后跟不存在的预设名

- 类型：出错
- 需求：R74
- 优先级：P2
- 怎么验：单测（`packages/interaction/commands/tests/builtin.spec.ts`）
- 给定 当前是默认预设
- 当 执行 `/permission foo`
- 那么 错误提示与改动前相同，可选列表里没有 `danger-full-access`

### tool-execution-T14 重复请求：连续两次 /permission danger-full-access

- 类型：重复请求
- 需求：R74
- 优先级：P2
- 怎么验：单测（`packages/interaction/permission-presets/tests/permission-presets.spec.ts`）
- 给定 当前是默认预设
- 当 连续两次执行 `/permission danger-full-access`
- 那么 两次都被拒绝，预设不变，没有产生 `permission/preset` 事件

### tool-execution-T15 并发：界面选择器与命令同时切换

- 类型：并发
- 需求：R74
- 优先级：P2
- 怎么验：单测（`packages/client/ui-permission-presets/tests/permission-select.client.spec.tsx`）
- 给定 界面选择器打开
- 当 选择器选中一个发布预设的同时执行 `/permission danger-full-access`
- 那么 最终是选择器选中的发布预设；选择器列表里始终没有 `danger-full-access`

## 入口：工具提权到 danger-full-access

bash、pwsh、PTC 工具的 `sandbox_permissions` 申请提权到 `danger-full-access` 时直接拒绝，不再弹出审批；错误文案不再提示“切换到 danger-full-access”。代码：`packages/sandbox/sandbox/src/escalation.ts:29-31,41,173-178`；`packages/shell/tool-bash/src/index.ts:208`；`packages/shell/tool-pwsh/src/index.ts:218`；`packages/core/tool-executor-ptc/src/ptc.ts:106`；`packages/sandbox/sandbox/src/index.ts:142-146`

### tool-execution-T16 正常：Shell 工具申请提权被拒绝

- 类型：正常
- 需求：R74
- 优先级：P0
- 怎么验：单测（`packages/sandbox/sandbox/tests/escalation.spec.ts`）
- 给定 默认预设
- 当 bash 工具以 `sandbox_permissions` 申请 `danger-full-access` 执行 `rm -rf ~/tmp`
- 那么 申请被拒绝，不弹审批，命令不执行；返回给模型的错误不含“danger-full-access”切换建议

### tool-execution-T17 边界：提权到其他更宽模式仍走审批

- 类型：边界
- 需求：R74
- 优先级：P1
- 怎么验：单测（`packages/sandbox/sandbox/tests/escalation.spec.ts`）
- 给定 默认预设
- 当 bash 工具申请提权到 `ESCALATION_TARGETS` 中除 `danger-full-access` 外的模式
- 那么 照旧弹出审批，批准后按该模式执行

### tool-execution-T18 出错：pwsh、fs 与 PTC 工具同样被拒绝

- 类型：出错
- 需求：R74
- 优先级：P0
- 怎么验：单测（`packages/shell/tool-pwsh/tests/tools.spec.ts`、`packages/fs/tool-fs/tests/sandbox.spec.ts`、`packages/core/tool-executor-ptc/tests/ptc.spec.ts`）
- 给定 默认预设
- 当 pwsh 工具、fs 写文件工具（`write`/`edit`）与 PTC 分别申请 `danger-full-access`
- 那么 三者都被拒绝（且参数枚举中不广告 `danger-full-access`），操作不执行

### tool-execution-T19 重复请求：同一回合重复申请提权

- 类型：重复请求
- 需求：R74
- 优先级：P2
- 怎么验：单测（`packages/shell/tool-bash/tests/tools.spec.ts`）
- 给定 默认预设
- 当 同一回合 bash 工具连续两次申请 `danger-full-access`
- 那么 两次都被拒绝，没有任何一次弹出审批或被记成已批准

### tool-execution-T20 并发：两个工具调用同时申请提权

- 类型：并发
- 需求：R74
- 优先级：P1
- 怎么验：单测（`packages/core/tool-executor-ptc/tests/ptc-calls.spec.ts`）
- 给定 默认预设
- 当 PTC 中两个并行 bash 调用同时申请 `danger-full-access`
- 那么 两个都被拒绝，没有任何一个在无沙箱状态下执行

## 入口：插件管理工具与子 agent

插件管理工具不再写死申请 `danger-full-access`；子 agent 继承父级策略时拿不到它。代码：`packages/boot/plugin-manager/src/tools.ts:107`；`packages/subagent/subagent/src/child-agent.ts:251`

### tool-execution-T21 正常：插件管理工具安装插件不申请 danger-full-access

- 类型：正常
- 需求：R74
- 优先级：P0
- 怎么验：单测（`packages/boot/plugin-manager/tests/tools.spec.ts`）
- 给定 默认预设
- 当 模型调用插件管理工具安装一个插件
- 那么 工具申请的模式不是 `danger-full-access`；需要更宽权限时走审批，且审批选项里没有它

### tool-execution-T22 边界：子 agent 继承默认预设

- 类型：边界
- 需求：R74
- 优先级：P1
- 怎么验：单测（`packages/subagent/subagent/tests/child-agent.spec.ts`）
- 给定 父 agent 为默认预设
- 当 启动子 agent
- 那么 子 agent 的沙箱模式与父 agent 相同

### tool-execution-T23 出错：父会话历史日志含 danger-full-access 时子 agent 继承被钳制

- 类型：出错
- 需求：R74
- 优先级：P0
- 怎么验：单测（`packages/subagent/subagent/tests/child-agent.spec.ts`）
- 给定 发布组合下父会话历史日志中带有遗留或注入的 `sandbox/mode: 'danger-full-access'` 与 `permission/preset: 'danger-full-access'`
- 当 启动子 agent（触发 `captureDelegatedPolicyOverrides`）
- 那么 `danger-full-access` 不会被继承写入子会话，子 agent 按钳制后的允许模式（`workspace-write`）运行

### tool-execution-T24 重复请求：插件管理工具连续两次安装

- 类型：重复请求
- 需求：R74
- 优先级：P2
- 怎么验：单测（`packages/boot/plugin-manager/tests/tools.spec.ts`）
- 给定 默认预设
- 当 连续两次调用插件管理工具安装同一插件
- 那么 两次都不申请 `danger-full-access`；第二次按改动前的“已安装”逻辑处理

### tool-execution-T25 并发：两个子 agent 同时启动均不继承 danger-full-access

- 类型：并发
- 需求：R74
- 优先级：P2
- 怎么验：单测（`packages/subagent/subagent/tests/child-agent.spec.ts`）
- 给定 发布组合下父会话历史日志中带有遗留或注入的 `sandbox/mode: 'danger-full-access'`
- 当 同时启动两个子 agent
- 那么 两个子会话均拒绝继承 `danger-full-access`，都以父 agent 生效的受限模式（`workspace-write`）运行

## 入口：本机沙箱探测

沙箱探测沿用系统 `bwrap` → Landlock；两者都不可用时拒绝执行命令（`SANDBOX_UNAVAILABLE`），不在无隔离状态下运行。代码：`packages/sandbox/sandbox-local/src/index.ts:69-75,160-161`

### tool-execution-T26 正常：有系统 bwrap 时写主目录失败

- 类型：正常
- 需求：R72
- 优先级：P0
- 怎么验：测试环境（Kylin V10 虚拟机，`packages/sandbox/sandbox-local/tests/bwrap.e2e.ts`）
- 给定 系统 `PATH` 中有 `bwrap`
- 当 Shell 工具执行 `touch ~/x.txt` 和 `touch /tmp/y.txt`
- 那么 前者失败，后者成功

### tool-execution-T27 边界：没有 bwrap 时改用 Landlock

- 类型：边界
- 需求：R72
- 优先级：P1
- 怎么验：测试环境（Kylin V10 虚拟机，`packages/sandbox/sandbox-local/tests/landlock.e2e.ts`）
- 给定 系统没有 `bwrap`，内核支持 Landlock
- 当 Shell 工具执行 `touch ~/x.txt`
- 那么 写入失败；内网诊断显示的沙箱方式是 Landlock

### tool-execution-T28 出错：两种都不可用时拒绝执行

- 类型：出错
- 需求：R72
- 优先级：P0
- 怎么验：单测（`packages/sandbox/sandbox-local/tests/local.spec.ts`，模拟两种都不可用）
- 给定 `bwrap` 和 Landlock 都不可用
- 当 执行 Shell 命令 `ls`
- 那么 命令不执行，返回 `SANDBOX_UNAVAILABLE` 并提示沙箱不可用

### tool-execution-T29 重复请求：探测结果在进程内复用

- 类型：重复请求
- 需求：R72
- 优先级：P3
- 怎么验：单测（`packages/sandbox/sandbox-local/tests/local.spec.ts`）
- 给定 系统有 `bwrap`
- 当 连续执行两条 Shell 命令
- 那么 探测只执行一次，两条命令都在 `bwrap` 中运行

### tool-execution-T30 并发：两条命令同时触发首次探测

- 类型：并发
- 需求：R72
- 优先级：P2
- 怎么验：单测（`packages/sandbox/sandbox-local/tests/local.spec.ts`）
- 给定 进程刚启动、尚未探测
- 当 两条 Shell 命令同时执行
- 那么 探测只执行一次，两条命令用同一沙箱方式

## 受影响的老代码

| 代码 | 为什么受影响 | 覆盖它的现有测试 |
|---|---|---|
| 沙箱模式词表（`packages/sandbox/sandbox-policy/src/session-mode.ts:42`、`packages/sandbox/sandbox-policy/src/index.ts:137`） | 发布组合中 `danger-full-access` 不再可达，词表本身保留给 SDK | `packages/sandbox/sandbox-policy/tests/policy.spec.ts`、`packages/sandbox/sandbox/tests/vocabulary.spec.ts` |
| `sdk-minimal` 组合（`packages/bundle/sdk-minimal/cordis.patch.yml:73`） | 不改，仍写死 `danger-full-access`，需确认不受发布组合改动影响 | `packages/bundle/sdk-minimal/tests/sdk-minimal.spec.ts` |
| 权限预设展示（`packages/client/ui-permission-presets/src/client/presentation.ts:4`） | 读取的预设列表少了一项 | `packages/client/ui-permission-presets/tests/permission-select.client.spec.tsx`、`packages/client/ui-permission-presets/tests/permission-presets-row.client.spec.tsx` |
| headless 启动（`packages/bundle/headless/src/index.ts:339,345,403`） | `--permission-mode` 取值范围变化 | `packages/bundle/headless/tests/startup.spec.ts` |
| 生成的 Cordis API 目录（`packages/extensions/tool-cordis/src/api-catalog.ts`） | 权限相关接口说明随之变化 | 已有门禁 `pnpm run verify-cordis-catalog`（`scripts/gen-cordis-catalog.ts --check`，由 `scripts/run-gates.ts:843` 调用，Q46） |
