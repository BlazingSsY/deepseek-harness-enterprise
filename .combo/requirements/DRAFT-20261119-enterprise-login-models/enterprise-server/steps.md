# 实施步骤 —— enterprise-server（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S3 进程启动（`dsh --profile enterprise-server` + `GET /healthz` + systemd unit）

- 状态：做完
- 类型：入口
- 依赖：S1
- 预计会改的文件：
  - `tsconfig.base.json`
  - `tsconfig.host.json`
  - `packages/host/enterprise-server/src/index.ts`
  - `packages/bundle/enterprise-server/package.json`
  - `packages/bundle/enterprise-server/cordis.patch.yml`
  - `packages/util/official-bundles/src/bundles.ts`
  - `packages/util/official-bundles/src/plugin-manager.ts`
  - `apps/cli/package.json`
  - `docs/architecture.md`
  - `docs/architecture.zh.md`
  - `docs/architecture.i18n.yaml`
  - `deploy/enterprise-server/dsh-enterprise-server.service`
  - `deploy/enterprise-server/enterprise-server.env.example`
  - `packages/host/enterprise-server/tests/server-boot.spec.ts`
  - `packages/util/official-bundles/tests/official-bundles.spec.ts`
- 需求：R1、R2、R17、R105、R114
- 用例：enterprise-server-T1、enterprise-server-T2、enterprise-server-T3、enterprise-server-T4、enterprise-server-T5
- 方案：enterprise-server-D1、shared-D6、shared-D7
- 做完的标准：enterprise-server-T2、enterprise-server-T3、enterprise-server-T4、enterprise-server-T5 及 `GET /healthz`（`SELECT 1` 返回 `200 {"ok":true}`）的集成测试（`server-boot.spec.ts`）通过；`dsh-enterprise-server.service` 默认携带 `NODE_OPTIONS=--use-system-ca`；不向 `scripts/product-package-policy.ts` 写入默认模板包，`verify-product-use`、`verify-application-entrypoints`、`verify-translation-pairing` 与 `pnpm run typecheck` 通过；enterprise-server-T1 在内网 Linux 测试环境完成 `systemctl enable` 与重启验收。

## S4 `POST {authBase}/login` 密码登录与锁定

- 状态：做完
- 类型：入口
- 依赖：S3
- 预计会改的文件：
  - `packages/host/enterprise-server/src/crypto/password.ts`
  - `packages/host/enterprise-server/src/crypto/jwt.ts`
  - `packages/host/enterprise-server/src/services/auth-service.ts`
  - `packages/host/enterprise-server/src/http/auth-routes.ts`
  - `packages/host/enterprise-server/src/db/repository.ts`
  - `packages/host/enterprise-server/src/index.ts`
  - `packages/host/enterprise-server/tests/auth-login.spec.ts`
  - `packages/host/enterprise-server/tests/password-storage.spec.ts`
- 需求：R3、R5、R6、R7、R8、R17
- 用例：enterprise-server-T6、enterprise-server-T7、enterprise-server-T8、enterprise-server-T9、enterprise-server-T10、enterprise-server-T13
- 方案：enterprise-server-D2、shared-D1、shared-D2、shared-D6
- 做完的标准：enterprise-server-T6、enterprise-server-T7、enterprise-server-T8、enterprise-server-T9、enterprise-server-T10、enterprise-server-T13 的集成测试（`auth-login.spec.ts`、`password-storage.spec.ts`，直接断言登录响应 `userId`/`mustChangePassword` 与数据库密码哈希及锁定字段，不前向调用未实现的 `/auth/change-password` 或 `/v1/models`）全部通过。

## S5 `POST {authBase}/refresh` 令牌刷新与轮换

- 状态：做完
- 类型：入口
- 依赖：S4
- 预计会改的文件：
  - `packages/host/enterprise-server/src/services/auth-service.ts`
  - `packages/host/enterprise-server/src/http/auth-routes.ts`
  - `packages/host/enterprise-server/src/db/repository.ts`
  - `packages/host/enterprise-server/tests/auth-refresh.spec.ts`
- 需求：R5、R9、R105
- 用例：enterprise-server-T16、enterprise-server-T18、enterprise-server-T19、enterprise-server-T20、enterprise-server-T21
- 方案：enterprise-server-D2、shared-D1、shared-D2、shared-D6
- 做完的标准：enterprise-server-T16、enterprise-server-T18、enterprise-server-T19、enterprise-server-T20、enterprise-server-T21 的集成测试（`auth-refresh.spec.ts`，验证轮换、重放拒绝、停用拒绝与 30 天过期）全部通过；依赖 `/v1/models` 端到端验签的 T15、T17 在 S8 闭合验证。

## S6 `POST {authBase}/logout` 退出与设备吊销

- 状态：做完
- 类型：入口
- 依赖：S5
- 预计会改的文件：
  - `packages/host/enterprise-server/src/services/auth-service.ts`
  - `packages/host/enterprise-server/src/http/auth-routes.ts`
  - `packages/host/enterprise-server/src/db/repository.ts`
  - `packages/host/enterprise-server/tests/auth-logout.spec.ts`
- 需求：R9、R10、R105
- 用例：enterprise-server-T22、enterprise-server-T23、enterprise-server-T24、enterprise-server-T25、enterprise-server-T26
- 方案：enterprise-server-D2、shared-D1、shared-D2、shared-D6
- 做完的标准：enterprise-server-T22、enterprise-server-T23、enterprise-server-T24、enterprise-server-T25、enterprise-server-T26 的集成测试（`auth-logout.spec.ts`）全部通过。

## S7 `POST {authBase}/change-password` 首次改密与主动改密

- 状态：做完
- 类型：入口
- 依赖：S5
- 预计会改的文件：
  - `packages/host/enterprise-server/src/services/auth-service.ts`
  - `packages/host/enterprise-server/src/http/auth-routes.ts`
  - `packages/host/enterprise-server/src/db/repository.ts`
  - `packages/host/enterprise-server/tests/auth-change-password.spec.ts`
  - `packages/host/enterprise-server/tests/password-storage.spec.ts`
- 需求：R6、R7、R17
- 用例：enterprise-server-T14、enterprise-server-T27、enterprise-server-T28、enterprise-server-T29、enterprise-server-T30、enterprise-server-T31
- 方案：enterprise-server-D2、shared-D1、shared-D2、shared-D6
- 做完的标准：enterprise-server-T14、enterprise-server-T27、enterprise-server-T28、enterprise-server-T29、enterprise-server-T30、enterprise-server-T31 的集成测试（`auth-change-password.spec.ts`、`password-storage.spec.ts`，含锁定期内拒绝调用 `/auth/change-password` 与密码零明文落库/零日志断言）全部通过。

## S8 `GET {gatewayBase}/v1/models` 双凭据校验与可见模型列表

- 状态：做完
- 类型：入口
- 依赖：S6、S7
- 预计会改的文件：
  - `packages/host/enterprise-server/src/http/gateway-guard.ts`
  - `packages/host/enterprise-server/src/http/gateway-routes.ts`
  - `packages/host/enterprise-server/src/services/model-service.ts`
  - `packages/host/enterprise-server/src/db/repository.ts`
  - `packages/host/enterprise-server/src/index.ts`
  - `packages/host/enterprise-server/tests/gateway-auth.spec.ts`
  - `packages/host/enterprise-server/tests/gateway-models.spec.ts`
  - `packages/host/enterprise-server/tests/secret-leak.spec.ts`
- 需求：R6、R8、R9、R10、R11、R12、R13、R15、R16、R104、R105
- 用例：enterprise-server-T11、enterprise-server-T12、enterprise-server-T15、enterprise-server-T17、enterprise-server-T32、enterprise-server-T33、enterprise-server-T34、enterprise-server-T35、enterprise-server-T36、enterprise-server-T37、enterprise-server-T38、enterprise-server-T39
- 方案：enterprise-server-D2、enterprise-server-D3、shared-D1、shared-D2、shared-D3、shared-D6
- 做完的标准：enterprise-server-T11、enterprise-server-T12、enterprise-server-T15、enterprise-server-T17、enterprise-server-T32～T39 的集成测试（`gateway-auth.spec.ts`、`gateway-models.spec.ts`、`secret-leak.spec.ts`）全部通过。

## S9 `POST {gatewayBase}/v1/chat/completions` OpenAI 流式代理转发

- 状态：做完
- 类型：入口
- 依赖：S8
- 预计会改的文件：
  - `packages/host/enterprise-server/src/services/proxy-service.ts`
  - `packages/host/enterprise-server/src/http/gateway-routes.ts`
  - `packages/host/enterprise-server/src/http/gateway-guard.ts`
  - `packages/host/enterprise-server/src/db/repository.ts`
  - `packages/host/enterprise-server/tests/gateway-chat.spec.ts`
  - `packages/host/enterprise-server/tests/gateway-auth.spec.ts`
- 需求：R5、R11、R13、R14、R15、R103
- 用例：enterprise-server-T40、enterprise-server-T41、enterprise-server-T42、enterprise-server-T43、enterprise-server-T44、enterprise-server-T45、enterprise-server-T46、enterprise-server-T48
- 方案：enterprise-server-D3、shared-D1、shared-D3、shared-D6
- 做完的标准：enterprise-server-T40、enterprise-server-T41、enterprise-server-T42、enterprise-server-T43、enterprise-server-T44、enterprise-server-T45、enterprise-server-T46、enterprise-server-T48 的集成测试（`gateway-chat.spec.ts`、`gateway-auth.spec.ts`）全部通过。

## S10 管理员登录、管理端改密与同端口原生 ESM 管理网页壳

- 状态：做完
- 类型：入口
- 依赖：S7
- 预计会改的文件：
  - `packages/host/enterprise-server/package.json`
  - `scripts/check-workspace-constraints.ts`
  - `packages/host/enterprise-server/src/http/admin-guard.ts`
  - `packages/host/enterprise-server/src/http/admin-routes.ts`
  - `packages/host/enterprise-server/src/http/admin-static.ts`
  - `packages/host/enterprise-server/src/index.ts`
  - `packages/host/enterprise-server/static/index.html`
  - `packages/host/enterprise-server/static/main.js`
  - `packages/host/enterprise-server/static/styles.css`
  - `packages/host/enterprise-server/tests/admin-auth.spec.ts`
- 需求：R2、R6、R7
- 用例：enterprise-server-T52、enterprise-server-T53
- 方案：enterprise-server-D4、enterprise-server-D6、shared-D1、shared-D2
- 做完的标准：enterprise-server-T52、enterprise-server-T53 及 `POST /admin/api/change-password`（不写 `refresh_tokens`）的集成测试（`admin-auth.spec.ts`）通过；根路径 `/` 直接托管 `static/` 原生浏览器 ESM 页面，在 `scripts/check-workspace-constraints.ts` 的 `packageFileExtras` 登记 `'@deepseek-ai/dsh-enterprise-server': ['static/**']` 且 `pnpm run constraints` 通过；跨 `/admin/api/users` 与 `/admin/api/models` 的 T49～T51 在 S13 闭合验证。

## S11 管理路由——用户 CRUD、重置密码、停用与解锁

- 状态：做完
- 类型：入口
- 依赖：S9、S10
- 预计会改的文件：
  - `packages/host/enterprise-server/src/services/user-admin-service.ts`
  - `packages/host/enterprise-server/src/http/admin-routes.ts`
  - `packages/host/enterprise-server/src/db/repository.ts`
  - `packages/host/enterprise-server/static/users-view.js`
  - `packages/host/enterprise-server/tests/admin-users.spec.ts`
- 需求：R2、R3、R4、R5、R6、R7、R15
- 用例：enterprise-server-T54、enterprise-server-T55、enterprise-server-T56、enterprise-server-T57、enterprise-server-T58、enterprise-server-T59、enterprise-server-T60、enterprise-server-T61、enterprise-server-T62
- 方案：enterprise-server-D4、enterprise-server-D6、shared-D1、shared-D6
- 做完的标准：enterprise-server-T54～T62（含唯一活跃管理员停用与降级双重 `last_admin` 拦截、编辑公司/部门/账户名立即生效）的集成测试（`admin-users.spec.ts`）全部通过。

## S12 管理路由——CSV 批量导入用户

- 状态：做完
- 类型：入口
- 依赖：S11
- 预计会改的文件：
  - `packages/host/enterprise-server/src/csv/user-csv.ts`
  - `packages/host/enterprise-server/src/services/user-admin-service.ts`
  - `packages/host/enterprise-server/src/http/admin-routes.ts`
  - `packages/host/enterprise-server/static/users-view.js`
  - `packages/host/enterprise-server/tests/admin-import.spec.ts`
- 需求：R102
- 用例：enterprise-server-T63、enterprise-server-T64、enterprise-server-T65、enterprise-server-T66、enterprise-server-T67
- 方案：enterprise-server-D4、enterprise-server-D6、shared-D1、shared-D6
- 做完的标准：enterprise-server-T63、enterprise-server-T64、enterprise-server-T65、enterprise-server-T66、enterprise-server-T67 的集成测试（`admin-import.spec.ts`）全部通过。

## S13 管理路由——模型增删改与可见范围及管理后台鉴权全联调

- 状态：做完
- 类型：入口
- 依赖：S11
- 预计会改的文件：
  - `packages/host/enterprise-server/src/services/model-admin-service.ts`
  - `packages/host/enterprise-server/src/http/admin-routes.ts`
  - `packages/host/enterprise-server/src/db/repository.ts`
  - `packages/host/enterprise-server/static/models-view.js`
  - `packages/host/enterprise-server/tests/admin-models.spec.ts`
  - `packages/host/enterprise-server/tests/admin-auth.spec.ts`
- 需求：R2、R12、R13、R14、R15、R16、R50、R105
- 用例：enterprise-server-T49、enterprise-server-T50、enterprise-server-T51、enterprise-server-T68、enterprise-server-T69、enterprise-server-T70、enterprise-server-T71、enterprise-server-T72、enterprise-server-T73、enterprise-server-T74
- 方案：enterprise-server-D4、enterprise-server-D5、enterprise-server-D6、shared-D1、shared-D6
- 做完的标准：enterprise-server-T49～T51 与 enterprise-server-T68～T74 的集成测试（`admin-models.spec.ts`、`admin-auth.spec.ts`）全部通过。

## S14 管理路由——多把内置 key 管理

- 状态：做完
- 类型：入口
- 依赖：S10
- 预计会改的文件：
  - `packages/host/enterprise-server/src/services/client-key-service.ts`
  - `packages/host/enterprise-server/src/http/admin-routes.ts`
  - `packages/host/enterprise-server/src/db/repository.ts`
  - `packages/host/enterprise-server/static/client-keys-view.js`
  - `packages/host/enterprise-server/tests/admin-client-keys.spec.ts`
- 需求：R13、R104
- 用例：enterprise-server-T75、enterprise-server-T76、enterprise-server-T77、enterprise-server-T78、enterprise-server-T79、enterprise-server-T85
- 方案：enterprise-server-D5、enterprise-server-D6、shared-D1、shared-D6
- 做完的标准：enterprise-server-T75、enterprise-server-T76、enterprise-server-T77、enterprise-server-T78、enterprise-server-T79、enterprise-server-T85 的集成测试（`admin-client-keys.spec.ts`）全部通过。

## S15 管理路由——安全设置（锁定与令牌有效期）

- 状态：做完
- 类型：入口
- 依赖：S10
- 预计会改的文件：
  - `packages/host/enterprise-server/src/services/settings-service.ts`
  - `packages/host/enterprise-server/src/http/admin-routes.ts`
  - `packages/host/enterprise-server/src/db/repository.ts`
  - `packages/host/enterprise-server/static/settings-view.js`
  - `packages/host/enterprise-server/tests/admin-settings.spec.ts`
- 需求：R7、R105
- 用例：enterprise-server-T80、enterprise-server-T81、enterprise-server-T82、enterprise-server-T83、enterprise-server-T84、enterprise-server-T86
- 方案：enterprise-server-D5、enterprise-server-D6、shared-D1、shared-D6
- 做完的标准：enterprise-server-T80、enterprise-server-T81、enterprise-server-T82、enterprise-server-T83、enterprise-server-T84、enterprise-server-T86 的集成测试（`admin-settings.spec.ts`）全部通过。
