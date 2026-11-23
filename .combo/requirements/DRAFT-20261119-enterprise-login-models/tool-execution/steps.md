# 实施步骤 —— tool-execution（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S50 权限预设列表移除 `danger-full-access` 并保留默认预设

- 状态：没开始
- 类型：入口
- 依赖：S17、S25
- 预计会改的文件：
  - `packages/bundle/base/cordis.patch.yml`
  - `packages/interaction/permission-presets/src/index.ts`
  - `packages/bundle/base/tests/base.spec.ts`
  - `packages/interaction/permission-presets/tests/permission-presets.spec.ts`
  - `packages/interaction/permission-presets/tests/initialization.spec.ts`
  - `packages/interaction/permission-presets/tests/projection.spec.ts`
- 需求：R73、R74
- 用例：tool-execution-T1、tool-execution-T2、tool-execution-T3、tool-execution-T4
- 方案：tool-execution-D1
- 做完的标准：tool-execution-T1、tool-execution-T2、tool-execution-T3、tool-execution-T4 对应的单测通过；桌面、Web、headless 三个发布组合的预设列表均不含 `danger-full-access`，默认预设保持 `workspace-write` + `ask`，`PermissionPresetService` 协同 `ctx.get('systemPolicy')` 过滤预设并对无效默认预设告警回退，`packages/bundle/sdk-minimal/tests/sdk-minimal.spec.ts` 与 `packages/sandbox/sandbox-policy/tests/policy.spec.ts` 照常通过。

## S51 环境变量 `DSH_PERMISSION_MODE` 与 `--permission-mode` 拦截

- 状态：没开始
- 类型：入口
- 依赖：S21、S50
- 预计会改的文件：
  - `packages/bundle/base/cordis.patch.yml`
  - `packages/bundle/headless/cordis.patch.yml`
  - `packages/bundle/headless/src/index.ts`
  - `packages/bundle/base/tests/base.spec.ts`
  - `packages/bundle/headless/tests/startup.spec.ts`
- 需求：R73、R74
- 用例：tool-execution-T6、tool-execution-T7、tool-execution-T8、tool-execution-T9
- 方案：tool-execution-D1
- 做完的标准：tool-execution-T6、tool-execution-T7、tool-execution-T8、tool-execution-T9 对应的单测通过；`DSH_PERMISSION_MODE=danger-full-access` 在 base 与 headless 组合均不生效且审批策略固定为 `ask`，headless `--permission-mode danger-full-access` 经 `permissionPresets.resolve` 拒绝且输出单条拒绝提示，绝不在无沙箱状态下运行命令。

## S52 `/permission` 命令与界面预设选择拦截

- 状态：没开始
- 类型：入口
- 依赖：S50
- 预计会改的文件：
  - `packages/interaction/permission-presets/src/index.ts`
  - `packages/interaction/commands/tests/builtin.spec.ts`
  - `packages/interaction/permission-presets/tests/permission-presets.spec.ts`
  - `packages/client/ui-permission-presets/tests/permission-select.client.spec.tsx`
- 需求：R73、R74
- 用例：tool-execution-T11、tool-execution-T12、tool-execution-T13、tool-execution-T14、tool-execution-T15
- 方案：tool-execution-D1
- 做完的标准：tool-execution-T11、tool-execution-T12、tool-execution-T13、tool-execution-T14、tool-execution-T15 对应的单测通过；`/permission danger-full-access` 直接返回不可用提示且不追加 `permission/preset` 事件，可选列表与界面选择器均不含 `danger-full-access`。

## S53 工具提权 `approveEscalation` 阻断 `danger-full-access`

- 状态：没开始
- 类型：入口
- 依赖：S50
- 预计会改的文件：
  - `packages/sandbox/sandbox/src/escalation.ts`
  - `packages/shell/tool-bash/src/index.ts`
  - `packages/shell/tool-pwsh/src/index.ts`
  - `packages/core/tool-executor-ptc/src/ptc.ts`
  - `packages/sandbox/sandbox/tests/escalation.spec.ts`
  - `packages/shell/tool-bash/tests/tools.spec.ts`
  - `packages/shell/tool-pwsh/tests/tools.spec.ts`
  - `packages/core/tool-executor-ptc/tests/ptc.spec.ts`
  - `packages/core/tool-executor-ptc/tests/ptc-calls.spec.ts`
- 需求：R74
- 用例：tool-execution-T16、tool-execution-T17、tool-execution-T18、tool-execution-T19、tool-execution-T20
- 方案：tool-execution-D2
- 做完的标准：tool-execution-T16、tool-execution-T17、tool-execution-T18、tool-execution-T19、tool-execution-T20 对应的单测通过；`approveEscalation` 支持 `allowedTargets` 并在弹审批前直接拒绝 `danger-full-access`，bash、pwsh 与 PTC 工具均接入该门禁，提权到其他允许更宽模式照旧走审批，返回给模型的错误不含 `danger-full-access` 切换建议。

## S54 插件管理工具审批与子 agent 策略继承阻断

- 状态：没开始
- 类型：入口
- 依赖：S50
- 预计会改的文件：
  - `packages/boot/plugin-manager/src/tools.ts`
  - `packages/subagent/subagent/src/child-agent.ts`
  - `packages/boot/plugin-manager/tests/tools.spec.ts`
  - `packages/subagent/subagent/tests/child-agent.spec.ts`
- 需求：R74
- 用例：tool-execution-T21、tool-execution-T22、tool-execution-T23、tool-execution-T24、tool-execution-T25
- 方案：tool-execution-D2
- 做完的标准：tool-execution-T21、tool-execution-T22、tool-execution-T23、tool-execution-T24、tool-execution-T25 对应的单测通过；`plugin_manager` 工具不再申请 `danger-full-access` 而改走 `ctx.approval.request` 一次性审批，子 agent 继承父级模式且拒绝 `danger-full-access` 覆盖。

## S55 本机沙箱 fail-closed 探测与 `SandboxProvider#activeBackend()`

- 状态：没开始
- 类型：入口
- 依赖：S50
- 预计会改的文件：
  - `packages/sandbox/sandbox/src/index.ts`
  - `packages/sandbox/sandbox-local/src/index.ts`
  - `packages/extensions/tool-cordis/src/api-catalog.ts`
  - `packages/sandbox/sandbox-local/tests/local.spec.ts`
  - `packages/sandbox/sandbox-local/tests/bwrap.e2e.ts`
  - `packages/sandbox/sandbox-local/tests/landlock.e2e.ts`
- 需求：R72、R74、R76
- 用例：tool-execution-T26、tool-execution-T27、tool-execution-T28、tool-execution-T29、tool-execution-T30
- 方案：tool-execution-D3
- 做完的标准：tool-execution-T28、tool-execution-T29、tool-execution-T30 单测及 Kylin V10 测试环境下的 tool-execution-T26、tool-execution-T27 通过；`SandboxUnavailableError` 移除 `danger-full-access` 切换建议并保留 `SANDBOX_UNAVAILABLE`；`packages/sandbox/sandbox/src/index.ts` 导出 `SandboxBackendName`（`'bwrap' | 'landlock' | 'seatbelt' | 'windows-acl' | 'custom' | 'unavailable'`）与具体方法 `SandboxProvider#activeBackend(signal?: AbortSignal): Promise<SandboxBackendName>`（默认 `'unavailable'`），`LocalSandboxProvider#activeBackend()` 返回当前已选后端且首次探测在并发下仅执行一次；`pnpm run verify-cordis-catalog` 门禁通过。
