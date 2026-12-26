# 实施步骤 —— tool-execution（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## ~~S50~~ 权限预设列表移除 `danger-full-access` 并保留默认预设

不要的原因：属第二批交付（Q43），与原 `S51` 合并后移为 `S82`，保持第一批（`S1–S71`）独立闭环。

## ~~S51~~ 环境变量 `DSH_PERMISSION_MODE` 与 `--permission-mode` 拦截

不要的原因：属第二批交付（Q43），与原 `S50` 合并后移为 `S82`。

## ~~S52~~ `/permission` 命令与界面预设选择拦截

不要的原因：属第二批交付（Q43），与原 `S53`、`S54` 合并后移为 `S83`。

## ~~S53~~ 工具提权 `approveEscalation` 阻断 `danger-full-access`

不要的原因：属第二批交付（Q43），补齐 `packages/fs/tool-fs/src/sandbox.ts` 后与原 `S52`、`S54` 合并后移为 `S83`。

## ~~S54~~ 插件管理工具审批与子 agent 策略继承阻断

不要的原因：属第二批交付（Q43），与原 `S52`、`S53` 合并后移为 `S83`。

## ~~S55~~ 本机沙箱 fail-closed 探测与 `SandboxProvider#activeBackend()`

不要的原因：属第二批交付（Q43），后移为 `S84`。

## S82 权限预设移除 `danger-full-access`、会话日志执行源头钳制、环境变量/参数拦截与 Shell 逐次询问（第二批）

- 状态：做完
- 类型：入口
- 依赖：S73、S75、S77、S78
- 预计会改的文件：
  - `packages/bundle/base/cordis.patch.yml`
  - `packages/bundle/web-app/presets/standard.patch.yml`
  - `packages/bundle/web-app/presets/ptc.patch.yml`
  - `packages/bundle/web-app/presets/cordis.patch.yml`
  - `packages/boot/app-boot/resources/default-policy.yml`
  - `packages/bundle/headless/cordis.patch.yml`
  - `packages/bundle/headless/src/index.ts`
  - `packages/sandbox/sandbox-policy/src/index.ts`
  - `packages/interaction/user-approval/src/index.ts`
  - `packages/interaction/permission-presets/src/index.ts`
  - `packages/shell/tool-bash/src/index.ts`
  - `packages/shell/tool-pwsh/src/index.ts`
  - `packages/bundle/base/tests/base.spec.ts`
  - `packages/bundle/headless/tests/startup.spec.ts`
  - `packages/sandbox/sandbox-policy/tests/policy.spec.ts`
  - `packages/interaction/user-approval/tests/approval.spec.ts`
  - `packages/interaction/permission-presets/tests/permission-presets.spec.ts`
  - `packages/interaction/permission-presets/tests/initialization.spec.ts`
  - `packages/interaction/permission-presets/tests/projection.spec.ts`
  - `packages/shell/tool-bash/tests/tools.spec.ts`
  - `packages/shell/tool-pwsh/tests/tools.spec.ts`
  - `apps/cli/tests/optional-bundle-transitions.e2e.ts`
- 需求：R73、R74、R82、R100
- 用例：tool-execution-T1、tool-execution-T2、tool-execution-T3、tool-execution-T4、tool-execution-T6、tool-execution-T7、tool-execution-T8、tool-execution-T9
- 方案：tool-execution-D1、shared-D9
- 做完的标准：tool-execution-T1–T4、T6–T9 单测全部通过；三个发布组合预设列表均不含 `danger-full-access`（`apps/cli/tests/optional-bundle-transitions.e2e.ts` 同步将预设切换夹具改为允许预设）；`SandboxPolicyService#resolve` 与 `ApprovalService#effectivePolicy`（区分 `source: 'delegation'`）在执行源头将历史 v4 会话或篡改 JSONL 中的 `sandbox/mode: 'danger-full-access'` 与非委派 `approval/policy: 'never'` 运行时钳制为 `workspace-write` + `ask`（不改旧会话文件）；`tool-bash` 与 `tool-pwsh` 新增 `requireApprovalPerCommand`（`base` 保持 `false` 使 `headless`/`acp`/`sdk` 免交互兼容，3 个交互式 Web/Desktop Agent Preset 启用 `true` 并在 `default-policy.yml` 锁定 `preset-*` 子树，通过 `session.header.origin !== 'subagent'` 识别顶层会话逐次询问，Q51）；`DSH_PERMISSION_MODE=danger-full-access` 与 headless `--permission-mode danger-full-access` 均被拦截；`dsh --dump-config-schema` 与 `sdk-minimal.spec.ts` 照常通过。

## S83 `/permission` 命令、全工具（bash/pwsh/fs/PTC）沙箱提权、`plugin_manager` 审批与子 agent 继承阻断（第二批）

- 状态：做完
- 类型：入口
- 依赖：S81、S82
- 预计会改的文件：
  - `packages/sandbox/sandbox/src/escalation.ts`
  - `packages/shell/tool-bash/src/index.ts`
  - `packages/shell/tool-pwsh/src/index.ts`
  - `packages/fs/tool-fs/src/sandbox.ts`
  - `packages/core/tool-executor-ptc/src/ptc.ts`
  - `packages/boot/plugin-manager/src/tools.ts`
  - `packages/subagent/subagent/src/child-agent.ts`
  - `packages/interaction/commands/tests/builtin.spec.ts`
  - `packages/interaction/permission-presets/tests/permission-presets.spec.ts`
  - `packages/client/ui-permission-presets/tests/permission-select.client.spec.tsx`
  - `packages/sandbox/sandbox/tests/escalation.spec.ts`
  - `packages/shell/tool-bash/tests/tools.spec.ts`
  - `packages/shell/tool-pwsh/tests/tools.spec.ts`
  - `packages/fs/tool-fs/tests/sandbox.spec.ts`
  - `packages/core/tool-executor-ptc/tests/ptc.spec.ts`
  - `packages/core/tool-executor-ptc/tests/ptc-calls.spec.ts`
  - `packages/boot/plugin-manager/tests/tools.spec.ts`
  - `packages/subagent/subagent/tests/child-agent.spec.ts`
- 需求：R73、R74
- 用例：tool-execution-T11、tool-execution-T12、tool-execution-T13、tool-execution-T14、tool-execution-T15、tool-execution-T16、tool-execution-T17、tool-execution-T18、tool-execution-T19、tool-execution-T20、tool-execution-T21、tool-execution-T22、tool-execution-T23、tool-execution-T24、tool-execution-T25
- 方案：tool-execution-D1、tool-execution-D2
- 做完的标准：tool-execution-T11–T25 单测全部通过；`/permission danger-full-access` 拒绝并不写事件；`approveEscalation` 支持 `allowedTargets` 且 `tool-bash`、`tool-pwsh`、`tool-fs`（`FsSandboxController`）和 `tool-executor-ptc` 均不广告并在弹审批前拒绝 `danger-full-access`；`plugin_manager` 改走 `ctx.approval.request` 一次性审批；`captureDelegatedPolicyOverrides` 钳制父会话历史 `danger-full-access`/`auto` 继承。

## S84 本机沙箱 fail-closed 探测与 `SandboxProvider#activeBackend()`（第二批）

- 状态：做完
- 类型：入口
- 依赖：S72、S82
- 预计会改的文件：
  - `packages/sandbox/sandbox/src/index.ts`
  - `packages/sandbox/sandbox-local/src/index.ts`
  - `packages/extensions/tool-cordis/src/api-catalog.ts`
  - `packages/sandbox/sandbox-local/tests/local.spec.ts`
  - `packages/sandbox/sandbox-local/tests/bwrap.e2e.ts`
  - `packages/sandbox/sandbox-local/tests/landlock.e2e.ts`
- 需求：R72、R74、R76
- 用例：tool-execution-T26、tool-execution-T27、tool-execution-T28、tool-execution-T29、tool-execution-T30
- 方案：tool-execution-D3、shared-D11
- 做完的标准：tool-execution-T28、tool-execution-T29、tool-execution-T30 单测及 Kylin V10 测试环境下的 tool-execution-T26、tool-execution-T27 通过；`SandboxUnavailableError` 移除 `danger-full-access` 切换建议并保留 `SANDBOX_UNAVAILABLE`；`packages/sandbox/sandbox/src/index.ts` 导出 `SandboxBackendName` 与 `SandboxProvider#activeBackend()`，`LocalSandboxProvider#activeBackend()` 返回当前已选后端且首次探测并发单飞；`pnpm run verify-cordis-catalog` 门禁通过。
