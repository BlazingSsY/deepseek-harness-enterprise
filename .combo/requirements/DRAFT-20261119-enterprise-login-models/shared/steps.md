# 实施步骤 —— shared（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S1 企业后台 SQLite Schema v1 与共用错误响应工具

- 状态：做完
- 类型：公共
- 依赖：无
- 预计会改的文件：
  - `tsconfig.base.json`
  - `tsconfig.host.json`
  - `pnpm-lock.yaml`
  - `packages/host/enterprise-server/README.md`
  - `packages/host/enterprise-server/README.zh.md`
  - `packages/host/enterprise-server/README.i18n.yaml`
  - `packages/host/enterprise-server/src/index.ts`
  - `packages/host/enterprise-server/package.json`
  - `packages/host/enterprise-server/tsconfig.json`
  - `packages/host/enterprise-server/src/types.ts`
  - `packages/host/enterprise-server/src/db/schema.ts`
  - `packages/host/enterprise-server/src/db/repository.ts`
  - `packages/host/enterprise-server/src/http/errors.ts`
  - `packages/host/enterprise-server/tests/schema.spec.ts`
- 需求：R1、R5、R7、R11、R13、R15、R17、R104、R105
- 用例：无
- 方案：shared-D1、shared-D6
- 做完的标准：`packages/host/enterprise-server/tests/schema.spec.ts` 全部通过（验证 `ENTERPRISE_SERVER_SCHEMA_VERSION = 1` 建表、初始管理员与默认 `settings` 写入、`PRAGMA user_version` 版本高于程序时拒绝启动、POSIX 上以 `0700`/`0600` 创建目录和文件、遇到权限过宽的现有目录或数据库时以 `unsafe-database-permissions` 拒绝启动并保留原有数据和权限，以及 `shared-D1` 错误体序列化）；`pnpm run gen-tsconfig-paths` 与 `pnpm run typecheck` 通过。

## S2 `enterprise-identity` 公共类型、Cordis 事件声明与 Remote 转发事件追加

- 状态：做完
- 类型：公共
- 依赖：无
- 预计会改的文件：
  - `tsconfig.base.json`
  - `tsconfig.host.json`
  - `pnpm-lock.yaml`
  - `packages/credentials/identity-enterprise/package.json`
  - `packages/credentials/identity-enterprise/tsconfig.json`
  - `packages/credentials/identity-enterprise/src/types.ts`（Client 可用的纯类型子路径 `@deepseek-ai/dsh-identity-enterprise/types`）
  - `packages/credentials/identity-enterprise/src/provider-id.ts`（Client 可用的值子路径 `@deepseek-ai/dsh-identity-enterprise/provider-id`）
  - `packages/credentials/identity-enterprise/src/index.ts`
  - `packages/credentials/identity-enterprise/README.md`
  - `packages/credentials/identity-enterprise/README.zh.md`
  - `packages/credentials/identity-enterprise/README.i18n.yaml`
  - `packages/api/remotes/package.json`
  - `packages/api/remotes/tsconfig.host.json`
  - `packages/api/remotes/tsconfig.client.json`
  - `packages/api/remotes/src/index.ts`
  - `packages/api/remotes/src/remote-events.ts`
  - `scripts/gen-cordis-catalog.ts`
  - `scripts/product-package-policy.ts`（身份包临时 `optional` 分类，S32 默认挂载时移除）
  - `scripts/verify-package-readme-model-experience.ts`
  - `docs/subsystems/credentials.md`
  - `docs/subsystems/credentials.zh.md`
  - `docs/subsystems/credentials.i18n.yaml`
  - `packages/extensions/tool-cordis/src/api-catalog.ts`
  - `packages/api/remotes/tests/remote-events.host.spec.ts`
- 需求：R20、R23、R25、R27
- 用例：account-T45
- 方案：shared-D5、account-D4
- 做完的标准：account-T45（`packages/api/remotes/tests/remote-events.host.spec.ts`）通过；`remote-events.ts` 保留既有 `deepseek-account/*` 表项并追加 `enterprise-identity/signed-out` 与 `enterprise-identity/session-expired`，使 `client-ui-cot-translation` 与全部存量客户端测试继续通过（`remote-default-responses.ts` 随 `S32` 联合切换）；清单与 `pnpm-lock.yaml` 的工作区链接一致；执行 `pnpm run gen-cordis-catalog` 后 `verify-cordis-catalog`、`verify-translation-pairing` 与全仓 `pnpm run typecheck` 通过。
- 补充核对：`verify-package-readme-model-experience` 核对 `packages/credentials/identity-enterprise` 的 README 与模型体验登记，`verify-product-use` 核对同一身份包的运行时闭包与临时分类。S2 实测该包既不在默认闭包，也不在可选闭包。保留临时 `optional` 条目时，该包无分类错误；在内存中移除该条目时，报 `no product runtime use`。其他包的发现照常报告；完整的 `verify-product-use` 验收仍在 S3，随企业服务端生产 profile 接入执行。

## S72 第二批跨模块共享类型与服务契约声明（第二批起点）

- 状态：做完
- 类型：公共
- 依赖：S71
- 预计会改的文件：
  - `packages/boot/app-boot/src/system-policy-types.ts`
  - `packages/settings/settings/src/types.ts`
  - `packages/api/settings-controller/src/types.ts`
  - `packages/interaction/permission-presets/src/types.ts`
  - `packages/sandbox/sandbox/src/index.ts`
  - `scripts/gen-cordis-catalog.ts`
  - `packages/extensions/tool-cordis/src/api-catalog.ts`
- 需求：R72、R74、R76、R80、R82、R83、R85、R87
- 用例：无
- 方案：shared-D9、shared-D10、shared-D11
- 做完的标准：`SystemPolicy`、`SettingsNamespaceView.lockedFields`（`Readonly<Record<string, { value, source }>>`）、`packages/api/settings-controller/src/types.ts` 中的 `RemoteErrorDetailsMap['settings/policy-locked']`、`PermissionCatalog.lockedByPolicy`、6 成员联合类型 `SandboxBackendName` 与异步方法 `SandboxProvider#activeBackend(signal?: AbortSignal): Promise<SandboxBackendName>` 类型声明全部到位；`verify-cordis-catalog` 与全仓 `pnpm run typecheck` 通过。
