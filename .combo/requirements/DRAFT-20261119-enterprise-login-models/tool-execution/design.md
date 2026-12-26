# 技术方案 —— tool-execution（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的那一节，把标题里的编号划掉（例如 `## ~~tool-execution-D2~~ …`），下面写原因。

## 不变约束

遵守 [需求中的不变约束](../requirements.md#不变约束)。跨模块契约以 [共用方案](../shared/design.md) 为准；本模块只描述自身改动。

## 边界

- 这个模块管：发布组合（桌面、Web、headless）中的权限预设集合与默认值、`DSH_PERMISSION_MODE` 环境变量与 `--permission-mode` 参数的准入、`/permission` 命令与权限预设解析、`bash`/`pwsh`/PTC `run_code`/`plugin_manager` 工具的沙箱提权门禁、子 agent 权限继承过滤、本机沙箱探测与无可用后端时的拒绝执行及错误文案。
- 这个模块不管：系统策略文件 `/etc/dsh-kylin/policy.yml` 的解析和配置合并优先级（归 `app-boot`，R80–R85）；设置界面与权限选择器的只读展示及“由管理员配置”标注（归 `client-ui`，R87）；内网诊断页的 UI 展示（归 `intranet-gateway`，R76）；SDK 与 `sdk-minimal` 组合的权限词表（不对外发布，Q36）；安装包打包与 `bwrap` 分发（归 `desktop-app`，Q28）。
- 允许依赖：`app-boot` 提供的只读 `systemPolicy` 服务（可选注入 `ctx.get('systemPolicy')`，仅读取允许的权限预设集合与锁定后的默认审批策略，不直接读取策略文件）；现有 `ctx.sandbox`、`ctx.sandboxPolicy`、`ctx.approval`、`ctx.permissionPresets`、`ctx.commands`、`ctx.sessionProjections`。
- 这些改动要触发下游复查：`PermissionCatalog` 返回字段或选项过滤规则变更（触发 `client-ui` 的 `PermissionSelect`/`PermissionRow` 复查）；`SandboxProvider` 暴露当前选定 runner 名称（触发 `intranet-gateway` 内网诊断页 R76 复查）；`SandboxUnavailableError` 错误文案变更（触发依赖该错误文本的测试与快照复查）；权限服务或工具 schema 变更后需运行 `pnpm run gen-cordis-catalog` 并通过 `verify-cordis-catalog` 门禁。

## tool-execution-D1 组合配置与权限预设服务：移除 `danger-full-access`、保持默认预设并协同系统策略

- 需求：R73、R74（并协同 `app-boot` 的 R82 允许权限预设约束）

### 调用链

```
启动 / 环境变量 / CLI 参数 / 用户补丁 / 历史会话恢复
  -> base 组合配置                      packages/bundle/base/cordis.patch.yml:247-281         <- 这里改（删 danger-full-access 预设、限制 allowedModes、拦截 DSH_PERMISSION_MODE；保持顶层 tool-bash/pwsh 默认 requireApprovalPerCommand: false 以兼容 headless/acp/sdk）
  -> Web/Desktop Agent Presets          packages/bundle/web-app/presets/*.patch.yml           <- 这里改（3 个交互式 preset 内 tool-bash/pwsh 设 requireApprovalPerCommand: true，并在 default-policy.yml 锁定 preset-* 子树该字段）
  -> headless 组合配置                  packages/bundle/headless/cordis.patch.yml:28-34       <- 这里改（限制 allowedModes、拦截 DSH_PERMISSION_MODE、显式 allowRuntimeNever: true）
  -> headless CLI 解析与校验            packages/bundle/headless/src/startup.ts:60
    -> headless runner 校验             packages/bundle/headless/src/index.ts:339-346,403     <- 这里改（经 permissionPresets.resolve 校验并拒绝不可用预设）
  -> SandboxPolicyService#resolve       packages/sandbox/sandbox-policy/src/index.ts:197-214  <- 这里改（按 allowedModes + systemPolicy 运行时钳制会话 JSONL 中的 sandbox/mode）
  -> ApprovalService#effectivePolicy    packages/interaction/user-approval/src/index.ts:270-281 <- 这里改（对非 delegation 会话钳制历史 JSONL 中的 approval/policy: 'never' -> 'ask'）
  -> PermissionPresetService 构造与查询 packages/interaction/permission-presets/src/index.ts:176-229,255-298,369-400 <- 这里改（过滤预设表、读 systemPolicy、无效默认回退并告警）
  -> tool-bash / tool-pwsh 逐次询问     packages/shell/tool-bash/src/index.ts:478-497 & tool-pwsh/src/index.ts:502-520 <- 这里改（R73/Q51：requireApprovalPerCommand 为 true、非 subagent 且未走提权审批时调用 ctx.approval.request 逐次询问）
```

### 改什么

1. **发布组合配置（`packages/bundle/base/cordis.patch.yml:247-281`、`packages/bundle/web-app/presets/{standard,ptc,cordis}.patch.yml` 与 `packages/bundle/headless/cordis.patch.yml:28-34`）**：
   - 从 `permission` 条目的 `presets` 表中删除 `danger-full-access`（原 `packages/bundle/base/cordis.patch.yml:278-280`），只保留 `read-only`（`read-only` + `ask`）和 `workspace-write`（`workspace-write` + `ask`），默认预设保持 `workspace-write`（可执行 Shell、只能写工作区与 `/tmp`、逐次询问，满足 R73）。（注：`OPTIONAL_BUNDLES` 中硬编码注册 `danger-full-access` 的 `@deepseek-ai/dsh-experimental-auto-review` 已由 `app-boot-D5` / `S73` 移出企业安装并由默认策略锁定禁用。）
   - `sandbox-policy`（`packages/bundle/base/cordis.patch.yml:247-252`、`packages/bundle/headless/cordis.patch.yml:28-34`）：配置 `allowedModes: ['read-only', 'workspace-write']`，并将 `mode` 表达式（`base:250`、`headless:31`）改为仅接受允许集合（当 `process.env.DSH_PERMISSION_MODE` 为 `danger-full-access` 或其他非允许值时忽略并回退为 `workspace-write`）。
   - `approval`（`packages/bundle/base/cordis.patch.yml:263-266`）：删除 `(process.env.DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'` 分支，固定 `policy: 'ask'` 且设置 `allowRuntimeNever: false`（`headless` 非交互组合显式覆写 `allowRuntimeNever: true` 以保留 CI `--approval-policy never` 确定性拒单能力）。
   - **R73 普通 Shell 命令逐次询问（Q51 用户决议，精准作用于交互式桌面与 Web 组合）**：在 `packages/shell/tool-bash/src/index.ts` 与 `packages/shell/tool-pwsh/src/index.ts` 的插件 `Config` 新增布尔配置项 `requireApprovalPerCommand: z.boolean().default(false)`。**保持顶层 `packages/bundle/base/cordis.patch.yml:285-292` 默认 `false` 不变**（使继承 `base` 但无交互审批器的 `headless`、`acp`、`sdk` 及单测夹具天然保持免交互兼容），**仅在桌面与 Web 实际挂载的 3 个交互式 Agent Preset（`packages/bundle/web-app/presets/{standard,ptc,cordis}.patch.yml:21-29`）中显式配置 `requireApprovalPerCommand: true`，并在同一步（`S82`）同步写入 `packages/boot/app-boot/resources/default-policy.yml` 仅锁定 `preset-standard` / `preset-ptc` / `preset-cordis` 子树内 `tool-bash` 与 `tool-pwsh` 的 `requireApprovalPerCommand: true`**（`headless` 不含 `preset-*` 行，按 `S76` 缺失目标零告警规则自动跳过而不会被误锁为 `true`，同时不存在 `S75`/`S77` 提前引用未定义 Schema 字段的时序冲突）。当 `requireApprovalPerCommand === true`、本次调用未通过 `sandbox_permissions` 走过 `approveEscalation`（避免重复弹窗）、且当前会话不是子 agent 会话（通过 `exec.agent?.session.header.origin !== 'subagent'` 判定，`packages/core/session/src/types.ts:122`）时，`execute()` 在启动进程前调用 `ctx.get('approval')?.request({ agent: exec.agent, toolName: 'bash' | 'pwsh', callId: exec.callId, reason: args.command, signal: exec.signal })`：仅当返回 `'allowed-once'` 时在 `workspace-write`（或 `read-only`）沙箱中执行命令；返回 `'rejected'` / `'cancelled'` / `'unavailable'` 时直接拒绝并不启动子进程（严格落实 `R73` 与 `tool-execution-T1`）。
2. **执行源头运行时钳制——封堵历史 v4 会话恢复（R100）与本地会话 JSONL 直通绕过（`packages/sandbox/sandbox-policy/src/index.ts:197-214`、`packages/interaction/user-approval/src/index.ts:83-95,270-281`）**：
   - `SandboxPolicyService`：`Config` 新增可选 `allowedModes?: readonly SandboxMode[]`（`sdk-minimal` 不配则不限制，Q36），并在 `resolve(request)` 中求取 `allowedModes` 与 `ctx.get('systemPolicy')` 允许预设对应沙箱模式的交集；若 `request.mode`、会话持久投影 `this.overrideOf(session)`（如升级前旧会话 JSONL 中遗留或本地手工篡改的 `sandbox/mode: { mode: 'danger-full-access' }`）或 `this.defaultMode` 不在允许集合内，**不改写原会话 JSONL 文件（遵守 R100），但在运行时强制钳制回退为 `'workspace-write'`** 并记录一条 `permission.preset.rejected`（`source: 'session-log'`）警告。
   - `ApprovalService`：在 `ApprovalState` 投影（`:83-95`）中同时记录最后一条 `approval/policy` 事件的 `source`（区分顶层会话切换与子 agent 的 `source: 'delegation'`）。当 `config.allowRuntimeNever === false` 或 `ctx.get('systemPolicy')?.lockedApprovalPolicy === 'ask'` 时，对 `source !== 'delegation'` 的顶层会话若历史日志投影为 `'never'`（旧版 `danger-full-access` 预设一并写入的 `approval/policy: { policy: 'never' }`），`effectivePolicy(session)` 在运行时强制钳制为 `'ask'`，保证旧会话打开后正常弹审批继续工作（而子 agent 的 `source: 'delegation'` 仍保持 `'never'` 确定性静默拒单语义）。
3. **`PermissionPresetService`（`packages/interaction/permission-presets/src/index.ts:176-229,255-298,369-400`）**：
   - 新增可选只读依赖 `ctx.get('systemPolicy')`（由 `app-boot` 在企业组合中提供）。当 `systemPolicy` 指定 `allowedPermissionPresets` 时，`names`（`:283-285`）、`catalog()`（`:291-298`）、`resolve()`（`:369-375`）和 `set()`（`:398-400`）仅允许交集内的预设；`AUTO_PRESET`（`:83-86` 使用 `danger-full-access`）在 `danger-full-access` 不被允许时也拒绝 `registerAuto` 或选用。同时在 `PermissionCatalog` 返回值中增加可选布尔字段 `lockedByPolicy?: boolean`（当 `systemPolicy.allowedPermissionPresets` 生效且仅剩单一预设或锁定了默认预设时为 `true`，供 `client-ui-D3` 的 `PermissionSelect` 渲染锁定态）。
   - 启动时若用户补丁把 `defaultPreset` 设为已移除或被策略禁止的预设（如 `danger-full-access`），不直接放行也不崩溃：记录一条明确警告日志（写明该预设在发布组合或系统策略下不可用），并回退到组合默认预设 `workspace-write`（验证 `tool-execution-T3`）。
   - `/permission` 命令（`packages/interaction/permission-presets/src/index.ts:255-275`）与 `catalog()` 自动反映过滤后的 `names`，执行 `/permission danger-full-access` 时直接返回错误提示且不追加 `permission/preset` 事件（验证 `tool-execution-T12`、`tool-execution-T14`）。
   - 重复选择当前已是默认的预设保持幂等，不重复写入 `permission/preset` 事件（验证 `tool-execution-T4`）。
4. **headless 启动路径（`packages/bundle/headless/src/index.ts:339-346,403`）**：
   - `--permission-mode` 经 `permissions.resolve(permissionMode)` 校验；当传入 `danger-full-access`（无论来自 CLI 参数还是同时设置了 `DSH_PERMISSION_MODE`），统一拒绝并输出单条错误提示，绝不在无沙箱状态下运行命令（验证 `tool-execution-T8`、`tool-execution-T9`）。
4. **没动的相关模块和原因**：
   - `packages/bundle/sdk-minimal/cordis.patch.yml` 与 `packages/sandbox/sandbox-policy/src/index.ts:137` 的静态联合类型 `SANDBOX_MODES`：SDK 与 `sdk-minimal` 不对外发布（Q36），保留词表避免破坏非发布 SDK 契约，但发布组合通过配置与服务校验确保 `danger-full-access` 不可达。
   - `packages/interaction/commands/src/builtin.ts`：命令注册框架无需改动，`/permission` 由 `PermissionPresetService` 注册。

### 契约

- 接口：`PermissionPresetService.catalog()`、`resolve(name)`、`set(session, name)` 参数签名不变；`PermissionCatalog` 新增可选字段 `lockedByPolicy?: boolean`（与 `client-ui-D3` 一致）；当 `systemPolicy` 限制了 `allowedPermissionPresets` 时，`catalog().options` 与 `catalog().defaultOptions` 只含允许项，`resolve()` / `set()` 对非允许项抛出错误。
- 事件：不新增或修改 `SessionEventMap`；复用现有 `permission/preset`、`sandbox/mode`、`approval/policy`。

### 数据与迁移

无持久化表或文件格式改动；升级前已保存会话中若历史日志含 `permission/preset: 'danger-full-access'`，读取时由 `derive()` 匹配不到可用预设而映射为 `custom` 或受策略钳制，不破坏旧会话打开（遵循 `shared-D8`）。

## tool-execution-D2 沙箱提权、插件管理工具与子 agent：阻断 `danger-full-access` 提权与继承

- 需求：R74

### 调用链

```
模型调用 bash / pwsh / fs (write/edit/apply_patch) / PTC run_code（带 sandbox_permissions）
  -> tool-bash / tool-pwsh / tool-fs / tool-executor-ptc
       packages/shell/tool-bash/src/index.ts:208
       packages/shell/tool-pwsh/src/index.ts:218
       packages/fs/tool-fs/src/sandbox.ts:43-50,59-72,102-112
       packages/core/tool-executor-ptc/src/ptc.ts:106                     <- 这里改（按允许模式过滤广告与校验）
    -> approveEscalation   packages/sandbox/sandbox/src/escalation.ts:29-32,42,172-200 <- 这里改（传入允许目标集合，禁止项在弹审批前直接拒绝）
      -> ctx.approval.request（仅允许目标到达审批）

模型调用 plugin_manager 工具
  -> plugin_manager execute packages/boot/plugin-manager/src/tools.ts:88,105-110 <- 这里改（不再写死 requestedMode: 'danger-full-access'，改直接走 ctx.approval.request）

父 agent 派发子 agent
  -> captureDelegatedPolicyOverrides packages/subagent/subagent/src/child-agent.ts:248-255 <- 这里改（过滤父会话历史/注入的 danger-full-access 与 auto，不增加虚构覆盖参数）
```

### 改什么

1. **沙箱提权门禁（`packages/sandbox/sandbox/src/escalation.ts:29-32,42,172-200`）**：
   - `EscalationRequest` 增加可选字段 `allowedTargets?: readonly SandboxMode[]`（默认 `ESCALATION_TARGETS`，保持 SDK 向后兼容）。
   - `approveEscalation()` 在校验严格加宽（`WIDER_MODES[effectiveMode]`）后、调用 `approval.approver.request()` 之前，检查 `requestedMode` 是否在 `allowedTargets` 中；不在时立即抛出错误拒绝，**不弹出审批、不执行命令、不写入已批准记录**，且错误文本（含 `sandboxPermissionsDescription` 与 `escalationHintMarker`）在 `allowedTargets` 不含 `danger-full-access` 时不再建议切换到 `danger-full-access`（验证 `tool-execution-T16`、`tool-execution-T19`、`tool-execution-T20`）。
   - 当请求提权到其他被允许的更宽模式（例如会话处于 `read-only` 时提权到 `workspace-write`）时，照旧走 `approval.approver.request()` 审批流程（验证 `tool-execution-T17`）。
2. **工具层全覆盖接入（`packages/shell/tool-bash/src/index.ts:208`、`packages/shell/tool-pwsh/src/index.ts:218`、`packages/fs/tool-fs/src/sandbox.ts:43-50,59-72,102-112`、`packages/core/tool-executor-ptc/src/ptc.ts:106`）**：
   - 四个工具（含负责 `write`/`edit`/`apply_patch` 文件写提权的 `FsSandboxController`！）统一从 `ctx.sandboxPolicy`（结合 `allowedModes` / `ctx.get('permissionPresets')` / `ctx.get('systemPolicy')` 可达的沙箱模式集合）推导当前组合允许的提权目标 `allowedEscalationTargets`：发布组合中仅含 `['workspace-write']`，绝不含 `'danger-full-access'`。
   - 工具参数 schema 的 `sandbox_permissions.enum`（含 `FsSandboxController#schemaFields`）与执行时传给 `approveEscalation` 的 `allowedTargets`（含 `FsSandboxController#resolvePolicy:102-111`）均使用该集合；即使模型绕过 schema 提示硬传 `danger-full-access`，执行期门禁仍在审批前直接拒绝（验证 `tool-execution-T16`、`tool-execution-T18`）。
3. **插件管理工具（`packages/boot/plugin-manager/src/tools.ts:88,105-110`）**：
   - 删除硬编码的 `approveEscalation({ requestedMode: 'danger-full-access', ... })` 及其描述中的 `"Every action requires danger-full-access permission"`。
   - 改为直接通过 `ctx.get('approval')?.request(...)` 请求针对本次插件管理操作（`plugin_manager`）的一次性用户审批（无审批服务、无 agent 或结果非 `'allowed-once'` 时 fail-closed 拒绝），审批选项不涉及 `danger-full-access`（验证 `tool-execution-T21`、`tool-execution-T24`）。
4. **子 agent 策略继承钳制（`packages/subagent/subagent/src/child-agent.ts:248-255`）**：
   - 不在 `subagent` 工具上新增任何虚构的沙箱覆盖入参；直接收紧 `captureDelegatedPolicyOverrides(parent)`：查询 `parent.ctx.get('sandboxPolicy')` 允许模式集合与 `parent.ctx.get('permissionPresets')` 允许预设集合，当父会话日志中因历史遗留或手工写入含有被当前发布组合/系统策略禁止的 `permission/preset`（`'danger-full-access'` 或 `'auto'`）或 `sandbox/mode: 'danger-full-access'` 时，拒绝将其写入 `DelegatedPolicyOverrides`（`permissionPreset` 置 `undefined`，`sandboxMode` 按 `sandboxPolicy.resolve({ session: parent.session }).mode` 钳制为 `'workspace-write'`），确保子 agent 始终以父 agent 生效的受限模式（`workspace-write` + `approvalPolicy: 'never'`）运行（验证 `tool-execution-T22`、`tool-execution-T23`、`tool-execution-T25`）。
5. **没动的相关模块和原因**：
   - `packages/interaction/user-approval`：通用审批通道本身不绑定具体沙箱模式，复用即可。

### 契约

- 接口：`approveEscalation(request, approval)` 仅新增可选属性 `request.allowedTargets?: readonly SandboxMode[]`，旧调用方不传时默认沿用 `ESCALATION_TARGETS`，完全兼容。
- 接口：`plugin_manager` 工具的输入参数与输出 JSON 不变，仅改变内部审批触发方式与描述文本。

### 数据与迁移

无数据改动；工具拒绝直接返回结构化错误结果，不写新的会话事件类型。

## tool-execution-D3 本机沙箱探测与无后端拒绝：沿用 `bwrap` → Landlock 并清理错误文案

- 需求：R72、R74（并为 `intranet-gateway` 的 R76 暴露只读 runner 名称）

### 调用链

```
Shell 工具请求沙箱包装命令
  -> SandboxLocalProvider#confine     packages/sandbox/sandbox-local/src/index.ts:160-167,69-75 <- 沿用探测顺序；暴露只读 activeRunner
    -> 探测缓存（进程内仅探测一次：系统 PATH bwrap -> Landlock）
    -> 均不可用 -> throw SandboxUnavailableError  packages/sandbox/sandbox/src/index.ts:132,139-152 <- 这里改（移除 danger-full-access 切换建议）
```

### 改什么

1. **探测顺序与并发复用（`packages/sandbox/sandbox-local/src/index.ts:69-75,160-167`）**：
   - 保持 `PLATFORM_CHAINS.linux = ['bwrap', 'landlock']` 不变：先用 `defaultProbeBwrap()` 探测系统 `PATH` 中的 `bwrap`，不可用时探测 `landlock-run`，两者均不可用时 fail-closed 抛出 `SandboxUnavailableError`（错误码 `SANDBOX_UNAVAILABLE`，不回退到无隔离执行，验证 `tool-execution-T26`、`tool-execution-T27`、`tool-execution-T28`）。
   - 确保首次探测结果（含成功选定的 runner 或均不可用的判定）在 `SandboxLocalProvider` 实例内以单次同步/单飞方式缓存，并发触发多条命令时只探测一次（验证 `tool-execution-T29`、`tool-execution-T30`）。
2. **清理错误文案（`packages/sandbox/sandbox/src/index.ts:139-152`）**：
   - `SandboxUnavailableError` 保留 `SANDBOX_UNAVAILABLE` 错误码，删除原消息中的 `" — otherwise switch the consumer to danger-full-access."`（`:145-146`），改为明确提示本机缺少可用沙箱后端（`bwrap` 或 Landlock）并拒绝在无隔离状态下执行命令。
3. **只读暴露当前沙箱方式（本节为唯一属主，协同 `intranet-gateway` R76）**：
   - 在 `packages/sandbox/sandbox/src/index.ts:174-193` 导出类型 `export type SandboxBackendName = 'bwrap' | 'landlock' | 'seatbelt' | 'windows-acl' | 'custom' | 'unavailable'`，并在 `SandboxProvider` 抽象基类声明具体只读方法 `activeBackend(signal?: AbortSignal): Promise<SandboxBackendName>`（基类默认返回 `Promise.resolve('unavailable')`）。
   - 在 `packages/sandbox/sandbox-local/src/index.ts:252-267` 的 `LocalSandboxProvider` 实现 `activeBackend(signal?: AbortSignal): Promise<SandboxBackendName>`，复用单次探测缓存 `selectedRunner`（已探测则直接返回缓存的 runner 名称，配置了 `runnerCommand` 返回 `'custom'`，全部不可用返回 `'unavailable'`）。`intranet-gateway-D5`（`S85`）直接从 `@deepseek-ai/dsh-sandbox` 导入 `SandboxBackendName` 并调用该方法，不重复修改 `packages/sandbox/*`。
4. **没动的相关模块和原因**：
   - `packages/ssh/*`：SSH 远端沙箱不在一期范围（Q38），保持不变。
   - `apps/desktop/scripts/linux-launcher.sh`：不随包附带 `bwrap`（Q28），无需修改 `PATH`。

### 契约

- 接口：`SandboxUnavailableError` 的 `code` 保持 `'SANDBOX_UNAVAILABLE'`；消息文本移除 `danger-full-access` 建议。
- 接口：`export type SandboxBackendName = 'bwrap' | 'landlock' | 'seatbelt' | 'windows-acl' | 'custom' | 'unavailable'`；`SandboxProvider#activeBackend(signal?: AbortSignal): Promise<SandboxBackendName>` 为具体只读异步方法（基类默认返回 `'unavailable'`，与 `intranet-gateway-D5` 完全一致），返回当前已解析的后端名称，无可用后端时返回 `'unavailable'`。

### 数据与迁移

无持久化数据改动。

## 决定

| 决定 | 候选路线 | 选哪条 | 为什么 | 需求 |
|---|---|---|---|---|
| 如何在发布组合中消除 `danger-full-access` | A：从 `SANDBOX_MODES` 全局类型删除；B：保留底层词表给 SDK，但在发布组合配置、`PermissionPresetService`、`approveEscalation`、子 agent 继承四处以允许集合门禁阻断 | B | SDK 与 `sdk-minimal` 不对外发布且有既有单测（Q36）；路线 B 接口变更最小，同时对发布组合的所有入口（环境变量、CLI、命令、UI、工具提权、子 agent）做到完全不可达 | R74 |
| `plugin_manager` 工具如何授权 | A：保留 `approveEscalation` 并新增专用伪沙箱模式；B：改为直接调用 `ctx.approval.request()` 请求本次管理操作审批 | B | 插件管理本来就在 Host 进程执行，不经过子进程沙箱；直接走审批通道去掉了虚假的沙箱提权耦合，也不引入新的沙箱模式枚举 | R74 |
| 策略允许预设集合如何从 `app-boot` 传给 `tool-execution` | A：`permission-presets` 直接读 `/etc/dsh-kylin/policy.yml`；B：通过可选注入 `ctx.get('systemPolicy')` 只读查询 | B | 单一事实源在 `app-boot`（策略合并与校验），`tool-execution` 不重复解析 YAML，非企业组合不挂载 `systemPolicy` 时零影响 | R74、R82 |

## 复用清单

| 需要的能力 | 现有实现（`path:line`） | 复用了吗 | 没复用的原因，或查过的关键词 |
|---|---|---|---|
| 权限预设表、解析与 `/permission` 命令 | `PermissionPresetService`（`packages/interaction/permission-presets/src/index.ts:174-400`） | 复用并扩展 | — |
| 沙箱提权统一校验与审批编排 | `approveEscalation`（`packages/sandbox/sandbox/src/escalation.ts:172-200`） | 复用并扩展 | — |
| 一次性用户审批通道 | `ctx.approval.request`（`packages/interaction/user-approval/src/types.ts:87`） | 复用 | — |
| Linux `bwrap` → Landlock 沙箱探测与 fail-closed | `SandboxLocalProvider`、`PLATFORM_CHAINS`（`packages/sandbox/sandbox-local/src/index.ts:69-75,160-167`） | 复用 | — |
| 无沙箱错误类型与错误码 | `SandboxUnavailableError`、`SANDBOX_UNAVAILABLE`（`packages/sandbox/sandbox/src/index.ts:132,139-152`） | 复用并改文案 | — |

## 可观测性

值班/支持人员半夜排查权限与沙箱问题时会问的 3 个问题：

1. 某台麒麟机上 Shell 命令全部被拒，是因为 `bwrap` 和 Landlock 都不可用，还是因为策略/提权被拦截？
2. 有没有用户或脚本在尝试通过环境变量、CLI 参数、补丁或工具提权绕过 `danger-full-access` 限制？
3. 本机当前实际生效的是 `bwrap` 还是 Landlock？

| 加什么 | 种类 | 回答哪个问题 | 在哪里 | 需求 |
|---|---|---|---|---|
| `permission.preset.rejected`（`warn`，含 `preset`、`source`：`env`/`cli`/`patch`/`command`/`escalation`/`subagent`、`reason`；不含命令正文或凭据） | 日志 | 问题 2 | `PermissionPresetService`、`approveEscalation`、`captureDelegatedPolicyOverrides` | R74 |
| `sandbox.backend.selected`（`info/warn`，含 `runner`：`bwrap`/`landlock`/`unavailable`、`enforcement`） | 日志 | 问题 1、3 | `SandboxLocalProvider` 首次探测完成处 | R72 |
| `sandbox.confine.unavailable`（`error`，含 `mode`、`reason`） | 日志 | 问题 1 | `SandboxLocalProvider#confine` 抛出 `SandboxUnavailableError` 前 | R72 |
| `sandbox_unavailable_count`（按进程内拒单计数，反映在诊断日志与内网诊断页状态） | 指标 | 问题 1 | `SandboxLocalProvider`（通过 `activeBackend()` 暴露给 R76 诊断页） | R72 |

### 告警：沙箱后端不可用（Host 侧错误日志 + 内网诊断页红灯状态）

- 意思：客户端所在麒麟机既没有可用的 `bwrap` 也没有启用 Landlock，所有 Shell 命令均已 fail-closed 拒绝执行。
- 先查：查看 Host 日志中的 `sandbox.backend.selected` 与 `sandbox.confine.unavailable`，以及“设置 → 内网诊断”中的沙箱项；在宿主机确认 `which bwrap` 及内核 Landlock ABI 状态。
- 升级给：终端运维 / 麒麟系统镜像维护人员（由其安装系统 `bwrap` 或启用内核 Landlock，不放开无隔离执行）。

每条新告警上线前人为触发一次，确认真的会响。

## 没定、但不改结构的点

- `PermissionPresetService` 拒绝 `danger-full-access` 时的具体中文提示措辞（遵循 `dsh-client-ui-i18n` 字典规范微调，不改错误码与拦截位置）。
- `SandboxUnavailableError` 英文/中文诊断提示中是否附带联系管理员的指引链接。
