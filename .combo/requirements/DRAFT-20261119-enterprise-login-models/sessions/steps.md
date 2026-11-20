# 实施步骤 —— sessions（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S66 升级前会话格式 v4 兼容与快照验证

- 状态：没开始
- 类型：入口
- 依赖：S44
- 预计会改的文件：
  - `packages/core/session/tests/session.spec.ts`
  - `packages/session/session-format-v3-to-v4/tests/migration.spec.ts`
- 需求：R100
- 用例：sessions-T1、sessions-T2、sessions-T3、sessions-T4、sessions-T5、sessions-T16
- 方案：sessions-D1
- 做完的标准：sessions-T1、sessions-T2、sessions-T3、sessions-T4、sessions-T5 对应的单测通过，且 `pnpm run test:snapshot -t session-format` 与 TS/Python SDK 期望输出比对（sessions-T16）零差异；`SESSION_FORMAT_VERSION` 保持为 4，`SessionEventMap` 成员与截断行恢复错误码均未变化。

## S67 本地 JSONL 审计日志插件 `session-audit-jsonl` 写入

- 状态：没开始
- 类型：入口
- 依赖：S27、S30、S50
- 预计会改的文件：
  - `packages/session/session-audit-jsonl/package.json`
  - `packages/session/session-audit-jsonl/tsconfig.json`
  - `packages/session/session-audit-jsonl/src/index.ts`
  - `scripts/product-package-policy.ts`
  - `packages/bundle/base/cordis.patch.yml`
  - `packages/session/session-audit-jsonl/tests/audit-jsonl.spec.ts`
  - `scripts/verify-product-use.spec.ts`
- 需求：R95
- 用例：sessions-T6、sessions-T7、sessions-T8、sessions-T9、sessions-T10
- 方案：sessions-D2
- 做完的标准：sessions-T6、sessions-T7、sessions-T8、sessions-T9、sessions-T10 对应的单测及 `scripts/verify-product-use.spec.ts` 通过；新包 `@deepseek-ai/dsh-session-audit-jsonl` 通过 `ctx.on` 订阅全部 7 类既有事件并经串行队列写入 `$DSH_HOME/audit/audit.jsonl`（权限 `0600`），目录只读时告警不中断对话、恢复后继续写入，插件重载不产生重复行。

## S68 审计日志 `includeConversationBody` 配置开关与默认脱敏

- 状态：没开始
- 类型：入口
- 依赖：S67
- 预计会改的文件：
  - `packages/session/session-audit-jsonl/src/index.ts`
  - `packages/session/session-audit-jsonl/tests/audit-jsonl.spec.ts`
- 需求：R96
- 用例：sessions-T11、sessions-T12、sessions-T13、sessions-T14
- 方案：sessions-D3
- 做完的标准：sessions-T11、sessions-T12、sessions-T13、sessions-T14 对应的单测通过；`includeConversationBody` 严格校验为 `boolean`（默认 `false`），默认状态下审计文件不含提示词与回复正文，开启后在 `model_call` 中附带 `detail.prompt` 与 `detail.response`，传入非布尔值时启动期明确报错，来回切换开关重载不产生重复记录。
