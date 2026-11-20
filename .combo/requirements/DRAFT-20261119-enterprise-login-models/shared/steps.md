# 实施步骤 —— shared（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S1 企业后台 SQLite Schema v1 与共用错误响应工具

- 状态：没开始
- 类型：公共
- 依赖：无
- 预计会改的文件：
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
- 做完的标准：`packages/host/enterprise-server/tests/schema.spec.ts` 全部通过（验证 `ENTERPRISE_SERVER_SCHEMA_VERSION = 1` 建表、初始管理员与默认 `settings` 写入、`PRAGMA user_version` 版本高于程序时拒绝启动、`0700`/`0600` 权限及 `shared-D1` 错误体序列化）；`pnpm run typecheck` 通过。

## S2 `enterprise-identity` 公共类型、Cordis 事件声明与 Remote 转发事件切换

- 状态：没开始
- 类型：公共
- 依赖：无
- 预计会改的文件：
  - `packages/credentials/identity-enterprise/package.json`
  - `packages/credentials/identity-enterprise/tsconfig.json`
  - `packages/credentials/identity-enterprise/src/types.ts`
  - `packages/api/remotes/src/remote-events.ts`
  - `packages/test-support/client-runtime/src/assembly/remote-default-responses.ts`
  - `packages/extensions/tool-cordis/src/api-catalog.ts`
  - `packages/api/remotes/tests/remote-events.spec.ts`
  - `packages/test-support/client-runtime/tests/remote-default-responses.spec.ts`
- 需求：R20、R23、R25、R27
- 用例：account-T45、account-T46
- 方案：shared-D5、account-D4
- 做完的标准：account-T45、account-T46 对应测试通过；执行 `pnpm run gen-cordis-catalog` 更新目录后 `verify-cordis-catalog` 与 `pnpm run typecheck` 通过。
