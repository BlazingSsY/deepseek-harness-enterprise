# 实施步骤 —— sessions（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S66 升级前会话格式 v4 兼容与快照验证（第一批）

- 状态：做完
- 类型：入口
- 依赖：S44
- 预计会改的文件：
  - `packages/core/session/tests/session.spec.ts`
  - `packages/session/session-format-v3-to-v4/tests/migration.spec.ts`
- 需求：R100
- 用例：sessions-T1、sessions-T2、sessions-T3、sessions-T4、sessions-T5、sessions-T16
- 方案：sessions-D1、shared-D8
- 做完的标准：sessions-T1、sessions-T2、sessions-T3、sessions-T4、sessions-T5 对应的单测通过，且 `pnpm run test:snapshot -t session-format` 与 TS/Python SDK 期望输出比对（sessions-T16）零差异；`SESSION_FORMAT_VERSION` 保持为 4，`SessionEventMap` 成员与截断行恢复错误码均未变化（旧会话遗留 `danger-full-access` 的运行时沙箱钳制在第二批 `S82` 叠加验证）。

## ~~S67~~ 本地 JSONL 审计日志插件 `session-audit-jsonl` 写入

不要的原因：属第二批交付（Q43），修正挂载位置（改挂 `web-app` 与 `headless` 而非 `base`，且不写入 `product-package-policy.ts`）与 5 处事件脱敏/采集中断缺陷后，与原 `S68` 合并后移为 `S89`。

## ~~S68~~ 审计日志 `includeConversationBody` 配置开关与默认脱敏

不要的原因：属第二批交付（Q43），将 `sessions-T15` 纳入必跑单测后，与原 `S67` 合并后移为 `S89`。

## S89 本地 JSONL 审计日志插件 `session-audit-jsonl` 采集、凭据脱敏与 `includeConversationBody` 热重载开关（第二批）

- 状态：做完
- 类型：入口
- 依赖：S27、S30、S72、S82
- 预计会改的文件：
  - `packages/session/session-audit-jsonl/package.json`
  - `packages/session/session-audit-jsonl/tsconfig.json`
  - `packages/session/session-audit-jsonl/src/index.ts`
  - `tsconfig.base.json`
  - `tsconfig.host.json`
  - `packages/bundle/web-app/cordis.patch.yml`
  - `packages/bundle/web-app/package.json`
  - `packages/bundle/headless/cordis.patch.yml`
  - `packages/bundle/headless/package.json`
  - `packages/session/session-audit-jsonl/tests/audit-jsonl.spec.ts`
- 需求：R95、R96
- 用例：sessions-T6、sessions-T7、sessions-T8、sessions-T9、sessions-T10、sessions-T11、sessions-T12、sessions-T13、sessions-T14、sessions-T15
- 方案：sessions-D2、sessions-D3、shared-D5、shared-D10
- 做完的标准：sessions-T6 至 sessions-T15（含必跑的热重载并发用例 sessions-T15）单测、`pnpm run typecheck` 及 `pnpm run verify-product-use` 全部通过；新包挂载于 `web-app` 与 `headless`（不污染 `base`/`sdk`/`acp`，不写 `product-package-policy.ts`）；`file_write` 仅从 `tools/result` 写文件工具提取，`model_call` 逆向回扫 `session.events` 补 `request/header` 并覆盖 `turn/end` 报错回合，`signed-out` 读取 `previousUsername`，`shell_command` 做凭据掩码，`includeConversationBody` 严格校验 `boolean` 且仅采集 `source.kind === 'user'` 消息，初始化显式 `chmod` 收紧目录 `0700` 与文件 `0600` 权限。
