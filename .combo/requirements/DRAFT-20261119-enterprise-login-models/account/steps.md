# 实施步骤 —— account（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S27 账号密码登录、首次改密、HTTPS 校验与 `0600` 刷新令牌存储

- 状态：做完
- 类型：入口
- 依赖：S2、S16
- 预计会改的文件：
  - `packages/credentials/identity-enterprise/package.json`
  - `packages/credentials/identity-enterprise/tsconfig.json`
  - `packages/credentials/identity-enterprise/src/types.ts`
  - `packages/credentials/identity-enterprise/src/protocol.ts`
  - `packages/credentials/identity-enterprise/src/index.ts`
  - `packages/credentials/identity-enterprise/tests/login.spec.ts`
  - `packages/credentials/identity-enterprise/tests/credential-storage.spec.ts`
- 需求：R6、R20、R21、R22、R23、R29
- 用例：account-T1、account-T3、account-T4、account-T5、account-T7、account-T47、account-T49、account-T50、account-T51
- 方案：account-D1、shared-D1、shared-D2、shared-D4、shared-D5
- 做完的标准：`packages/credentials/identity-enterprise/tests/login.spec.ts` 与 `credential-storage.spec.ts` 全部通过（覆盖登录、首次强制改密 `changePassword`、非 HTTPS 零请求拦截、`0600` 刷新令牌存储及密码零落盘零日志）；本步不提前改 `account-controller`，保持全仓 Host/Client `pnpm run typecheck` 通过。

## S28 启动时用刷新令牌自动续期与单飞互斥

- 状态：做完
- 类型：入口
- 依赖：S27
- 预计会改的文件：
  - `packages/credentials/identity-enterprise/src/refresh.ts`
  - `packages/credentials/identity-enterprise/src/protocol.ts`
  - `packages/credentials/identity-enterprise/src/index.ts`
  - `packages/credentials/identity-enterprise/tests/refresh.spec.ts`
- 需求：R23、R24、R25
- 用例：account-T8、account-T9、account-T10、account-T11、account-T12
- 方案：account-D2、shared-D2、shared-D5
- 做完的标准：account-T8～account-T12 对应的 `packages/credentials/identity-enterprise/tests/refresh.spec.ts` 全部通过；并行续期单飞合并、启动断网保留令牌可重试、旧会话晚到结果不覆盖新登录状态；当前刷新令牌无效时重新登录，不恢复丢失的响应；Web e2e 联调在 S71 执行。

## S29 会话过期、停用、吊销处理

- 状态：做完
- 类型：入口
- 依赖：S28
- 预计会改的文件：
  - `packages/credentials/identity-enterprise/src/index.ts`
  - `scripts/gen-cordis-catalog.ts`
  - `packages/extensions/tool-cordis/src/api-catalog.ts`
  - `packages/credentials/identity-enterprise/tests/expiry.spec.ts`
- 需求：R5、R24、R25
- 用例：account-T13、account-T14、account-T15、account-T16、account-T17
- 方案：account-D3、shared-D1、shared-D5
- 做完的标准：account-T13～account-T17 对应的 `packages/credentials/identity-enterprise/tests/expiry.spec.ts` 全部通过；`signed-out` 附带退出前 `previousUsername`；`pnpm run verify-cordis-catalog` 与 `pnpm run typecheck` 通过。

## S30 退出登录、取消运行中任务、中断提示与后台重试吊销

- 状态：做完
- 类型：入口
- 依赖：S27、S29
- 预计会改的文件：
  - `packages/credentials/identity-enterprise/src/logout.ts`
  - `packages/credentials/identity-enterprise/src/account-tasks.ts`
  - `packages/credentials/identity-enterprise/src/index.ts`
  - `packages/client/ui-chat/src/client/conversation-nodes/turn-error.ts`
  - `packages/client/ui-chat/src/client/locale.ts`
  - `packages/credentials/identity-enterprise/tests/logout.spec.ts`
  - `packages/client/ui-chat/tests/conversation-node-definitions.client.spec.ts`
- 需求：R27、R100、R112
- 用例：account-T23、account-T24、account-T25、account-T26、account-T27、account-T28
- 方案：account-D3、account-D7、shared-D2、shared-D5、shared-D8
- 做完的标准：account-T23～account-T28 对应的 `logout.spec.ts`、`conversation-node-definitions.client.spec.ts` 及 keyless 会话快照测试通过；断网退出立即删本机令牌并后台指数退避补吊销，切号后旧令牌吊销不影响新账号；退出中断对话显示 8 语种中性"已退出登录"且兼容旧会话。

## ~~S31~~ 客户端登录与改密挡板 `shell.overlay`

为避免 `account-controller` 与 `ui-settings-account` 跨步拆分导致 Client `typecheck` 断裂及前向依赖 `S43`，客户端组件与控制器原子切换并入 `S32`，Web 端到端闭环测试移至第一批收尾步骤 `S71`（RL-11、RL-12、RL-29）。

## S32 `AccountController`、`liveshare`、登录/改密挡板、"设置 → 账号"页与默认测试快照原子切换

- 状态：做完
- 类型：入口
- 依赖：S29、S30
- 预计会改的文件：
  - `packages/bundle/web-app/cordis.patch.yml`
  - `packages/bundle/web-app/package.json`
  - `scripts/product-package-policy.ts`（删除 S2 的身份包临时分类）
  - `packages/api/account-controller/package.json`
  - `packages/api/account-controller/tsconfig.json`
  - `packages/api/account-controller/src/index.ts`
  - `packages/experimental/liveshare/src/endpoint-classification.ts`
  - `packages/test-support/client-runtime/package.json`
  - `packages/test-support/client-runtime/tsconfig.json`
  - `packages/test-support/client-runtime/src/assembly/remote-default-responses.ts`
  - `apps/web/tests/assembled-remote.ts`
  - `apps/web/tests/scaffold.ts`
  - `packages/client/ui-settings-account/package.json`
  - `packages/client/ui-settings-account/tsconfig.json`
  - `packages/client/ui-settings-account/src/client/EnterpriseLoginOverlay.tsx`
  - `packages/client/ui-settings-account/src/client/AccountSection.tsx`
  - `packages/client/ui-settings-account/src/client/index.ts`
  - `packages/client/ui-settings-account/src/client/AccountMenu.tsx`
  - `packages/client/ui-settings-account/src/client/onboarding-state.ts`
  - `packages/client/ui-settings-account/src/client/locales.ts`
  - `packages/api/account-controller/tests/controller.spec.ts`
  - `packages/api/account-controller/tests/signout-impact.spec.ts`
  - `packages/test-support/client-runtime/tests/remote-default-responses.client.spec.ts`
  - `packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`
  - `packages/client/ui-settings-account/tests/account.client.spec.tsx`
  - `packages/client/ui-settings-account/tests/sign-out-dialog.client.spec.tsx`
  - `packages/client/ui-settings-account/tests/apply.client.spec.ts`
  - `packages/client/ui-settings-account/tests/initialization.client.spec.ts`
  - `packages/client/ui-settings-account/tests/onboarding-state.client.spec.ts`
- 需求：R6、R20、R21、R22、R24、R25、R26、R27、R29、R34
- 用例：account-T1、account-T2、account-T3、account-T6、account-T13、account-T18、account-T19、account-T20、account-T21、account-T22、account-T29、account-T30、account-T31、account-T32、account-T33、account-T34、account-T46、account-T47、account-T48、account-T49、account-T50、account-T51
- 方案：account-D4、account-D5、account-D6、shared-D1、shared-D2、shared-D5
- 做完的标准：上述全部控制器测试、客户端组件测试与存量 Web 组装测试通过；`web-app` 同一步默认挂载 `dsh-identity-enterprise` 使 `account-controller` 正常激活，并从 `scripts/product-package-policy.ts` 移除身份包的临时 `optional` 分类，`verify-product-use` 通过；`apps/web/tests/assembled-remote.ts` 与 `apps/web/tests/scaffold.ts` 默认提供测试 `enterpriseConfig` 与 `'signed-in'` 夹具（保留 `enterpriseAuth: 'signed-out'` 选项供 `S71` 使用）；`liveshare` `VIEWER_ENDPOINT_CLASSES` 完备性断言、Typert 生成声明、`verify-client-ui-i18n`、`verify-locale-metadata` 及全仓 Host/Client `pnpm run typecheck` 通过。

## S33 桌面主进程删除 DeepSeek 登录与欢迎窗口路径并保留语言同步通道

- 状态：做完
- 类型：入口
- 依赖：S32
- 预计会改的文件：
  - `apps/desktop/src/main.ts`
  - `apps/desktop/src/welcome-backend.ts`
  - `apps/desktop/src/account-backend.ts`
  - `apps/desktop/src/welcome-api.ts`
  - `apps/desktop/tests/main-startup.spec.ts`
  - `apps/desktop/tests/welcome-host.spec.ts`
  - `apps/desktop/tests/welcome-startup.spec.ts`
  - `apps/desktop/tests/welcome-window.spec.ts`
  - `apps/desktop/tests/account-backend.spec.ts`
  - `packages/credentials/identity-enterprise/tests/login.spec.ts`
- 需求：R20、R61、R100
- 用例：account-T35、account-T36、account-T37、account-T38
- 方案：account-D1、account-D7、shared-D8
- 做完的标准：account-T35～account-T38 对应的桌面启动与登录测试全部通过；保留轻量 Host `settings/describe` `localePreference` 通道使 `DESKTOP_IPC.localeBootstrap` 与原生菜单语言正常初始化，剥离 `account-backend.ts` 对 `links` 的旧校验与欢迎窗口 IPC。

## S34 桌面与 Web Host 信任操作系统证书库（`--use-system-ca`）

- 状态：做完
- 类型：入口
- 依赖：S16、S27
- 预计会改的文件：
  - `apps/desktop/src/host-process.ts`
  - `package.json`
  - `scripts/dev-web.ts`
  - `apps/desktop/scripts/linux-launcher.sh`
  - `packages/credentials/identity-enterprise/src/protocol.ts`
  - `apps/desktop/tests/host-process.spec.ts`
  - `packages/credentials/identity-enterprise/tests/login.spec.ts`
- 需求：R22、R114
- 用例：account-T40、account-T41、account-T42
- 方案：account-D1、account-D8、shared-D1
- 做完的标准：account-T40、account-T42 单测（含 `host-process.spec.ts` 与 `scripts/dev-web.ts` 启动参数校验）通过；测试环境装入内网 CA 后验证 account-T40 与 account-T41；`BOOTSTRAP_NAMES` 安全限制保持不变。

## S71 第一批 Web 端到端登录、强制改密、自动续期与模型发现闭环联调（第一批收口门禁）

- 状态：做完
- 类型：入口
- 依赖：S12、S13、S14、S15、S24、S33、S34、S38、S39、S40、S41、S47、S49、S61、S62、S63、S66
- 预计会改的文件：
  - `apps/web/tests/enterprise-login.e2e.ts`
- 需求：R6、R20、R21、R24、R25、R40、R50
- 用例：account-T1、account-T8、account-T13、account-T18、account-T47、model-access-T1、model-access-T6
- 方案：account-D5、intranet-gateway-D1、model-access-D2、model-access-D4、shared-D7
- 做完的标准：`apps/web/tests/enterprise-login.e2e.ts` 端到端测试通过（验证在挂载 `dsh-identity-enterprise` 与 `dsh-llm-intranet-sync` 的真实 `web-app` 组合下，未登录挡板拦截、首次改密、登录成功首次模型留空、选择模型对话、重启自动续期及会话过期退回登录页全链路闭合），证明第一批（Q43）在不依赖任何第二批步骤时可独立构建与交付。
