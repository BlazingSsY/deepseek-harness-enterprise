# 实施步骤 —— account（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S27 账号密码登录、首次改密、HTTPS 校验与 `0600` 刷新令牌存储

- 状态：没开始
- 类型：入口
- 依赖：S2、S16
- 预计会改的文件：
  - `packages/credentials/identity-enterprise/package.json`
  - `packages/credentials/identity-enterprise/tsconfig.json`
  - `packages/credentials/identity-enterprise/src/types.ts`
  - `packages/credentials/identity-enterprise/src/protocol.ts`
  - `packages/credentials/identity-enterprise/src/index.ts`
  - `packages/api/account-controller/src/index.ts`
  - `packages/credentials/identity-enterprise/tests/login.spec.ts`
  - `packages/credentials/identity-enterprise/tests/credential-storage.spec.ts`
  - `packages/api/account-controller/tests/controller.spec.ts`
- 需求：R20、R21、R22、R23、R29
- 用例：account-T1、account-T2、account-T3、account-T4、account-T5、account-T6、account-T7
- 方案：account-D1、account-D4、shared-D1、shared-D2、shared-D4、shared-D5
- 做完的标准：account-T1、account-T2、account-T3、account-T4、account-T5、account-T6、account-T7 对应的 `packages/credentials/identity-enterprise/tests/login.spec.ts`、`packages/credentials/identity-enterprise/tests/credential-storage.spec.ts` 与 `packages/api/account-controller/tests/controller.spec.ts` 全部通过；非 HTTPS 认证地址不发任何请求；凭据记录仅保存刷新令牌且文件权限为 `0600`，debug 日志与磁盘文件均不含明文密码；account-T1、account-T2、account-T3、account-T6 的客户端组件交互部分在 S31 补齐验证。

## S28 启动时用刷新令牌自动续期与单飞互斥

- 状态：没开始
- 类型：入口
- 依赖：S27
- 预计会改的文件：
  - `packages/credentials/identity-enterprise/src/refresh.ts`
  - `packages/credentials/identity-enterprise/src/protocol.ts`
  - `packages/credentials/identity-enterprise/src/index.ts`
  - `packages/api/account-controller/src/index.ts`
  - `packages/credentials/identity-enterprise/tests/refresh.spec.ts`
- 需求：R23、R24、R25
- 用例：account-T8、account-T9、account-T10、account-T11、account-T12
- 方案：account-D2、account-D4、shared-D2、shared-D5
- 做完的标准：account-T8、account-T9、account-T10、account-T11、account-T12 对应的 `packages/credentials/identity-enterprise/tests/refresh.spec.ts` 全部通过；两个并行续期仅发出 1 次 `/refresh`；启动时认证服务不可达保留本机刷新令牌并支持重试续期；已轮换的旧刷新令牌重放不覆盖新令牌也不触发退出；account-T8 的 Web e2e 在 S31 联调通过。

## S29 会话过期、停用、吊销处理

- 状态：没开始
- 类型：入口
- 依赖：S28
- 预计会改的文件：
  - `packages/credentials/identity-enterprise/src/index.ts`
  - `packages/api/account-controller/src/index.ts`
  - `packages/extensions/tool-cordis/src/api-catalog.ts`
  - `packages/credentials/identity-enterprise/tests/expiry.spec.ts`
  - `packages/api/account-controller/tests/controller.spec.ts`
- 需求：R5、R24、R25
- 用例：account-T13、account-T14、account-T15、account-T16、account-T17
- 方案：account-D3、account-D4、shared-D1、shared-D5
- 做完的标准：account-T13、account-T14、account-T15、account-T16、account-T17 对应的 `packages/credentials/identity-enterprise/tests/expiry.spec.ts` 与 `packages/api/account-controller/tests/controller.spec.ts` 全部通过；`pnpm run verify-cordis-catalog` 通过；并发 403 `account_disabled` 短路登出（不调 `/refresh`）与并发 401 均仅清理一次凭据并只推送一次过期事件，旧会话在途请求的晚到 401 不影响重新登录后的新会话；account-T13 的客户端退回登录页展示在 S31 补齐验证。

## S30 `account.signOut` 退出登录、取消任务、中断提示与后台重试吊销

- 状态：没开始
- 类型：入口
- 依赖：S27、S29
- 预计会改的文件：
  - `packages/credentials/identity-enterprise/src/logout.ts`
  - `packages/credentials/identity-enterprise/src/account-tasks.ts`
  - `packages/credentials/identity-enterprise/src/index.ts`
  - `packages/api/account-controller/src/index.ts`
  - `packages/client/ui-chat/src/client/conversation-nodes/turn-error.ts`
  - `packages/client/ui-chat/src/client/locale.ts`
  - `packages/credentials/identity-enterprise/tests/logout.spec.ts`
  - `packages/api/account-controller/tests/signout-impact.spec.ts`
  - `packages/client/ui-chat/tests/conversation-node-definitions.client.spec.ts`
- 需求：R27、R100、R112
- 用例：account-T23、account-T24、account-T25、account-T26、account-T27、account-T28
- 方案：account-D3、account-D4、account-D7、shared-D2、shared-D5、shared-D8
- 做完的标准：account-T23、account-T24、account-T25、account-T26、account-T27、account-T28 对应的 `packages/credentials/identity-enterprise/tests/logout.spec.ts`、`packages/api/account-controller/tests/signout-impact.spec.ts`、`packages/client/ui-chat/tests/conversation-node-definitions.client.spec.ts` 及对应 keyless 会话快照测试全部通过；断网退出立即删除本机令牌并后台指数退避补吊销，切号后旧令牌吊销不影响新账号；退出中断对话显示"已退出登录"且保持 `ACCOUNT_SIGNED_OUT` 与旧会话兼容。

## S31 客户端登录与改密挡板 `shell.overlay`

- 状态：没开始
- 类型：入口
- 依赖：S27、S29、S30
- 预计会改的文件：
  - `packages/client/ui-settings-account/src/client/EnterpriseLoginOverlay.tsx`
  - `packages/client/ui-settings-account/src/client/index.ts`
  - `packages/client/ui-settings-account/src/client/AccountMenu.tsx`
  - `packages/client/ui-settings-account/src/client/onboarding-state.ts`
  - `packages/client/ui-settings-account/src/client/locales.ts`
  - `packages/client/ui-settings-account/tests/enterprise-login.client.spec.tsx`
  - `packages/client/ui-settings-account/tests/apply.client.spec.ts`
  - `packages/client/ui-settings-account/tests/initialization.client.spec.ts`
  - `packages/client/ui-settings-account/tests/onboarding-state.client.spec.ts`
  - `apps/web/tests/enterprise-login.e2e.ts`
- 需求：R20、R21、R22、R24、R25、R27、R29、R34
- 用例：account-T18、account-T19、account-T20、account-T21、account-T22
- 方案：account-D5、shared-D1、shared-D2、shared-D5、shared-D7
- 做完的标准：account-T18、account-T19、account-T20、account-T21、account-T22（以及 S27/S28/S29 关联的客户端组件与 Web e2e 用例 account-T1、account-T2、account-T3、account-T6、account-T8、account-T13）对应的 `enterprise-login.client.spec.tsx`、`apply.client.spec.ts`、`initialization.client.spec.ts`（断言登录成功后不再调用 `session.initializeDefaultModel`）、`onboarding-state.client.spec.ts` 与 `apps/web/tests/enterprise-login.e2e.ts` 全部通过；`verify-client-ui-i18n` 与 `verify-locale-metadata` 通过；未登录与强制改密期间工作区保持 `inert` 不可交互，Web 多标签页退出同步退回登录界面。

## S32 账号资料与"设置 → 账号"页重构及余额接口下线

- 状态：没开始
- 类型：入口
- 依赖：S27、S30
- 预计会改的文件：
  - `packages/api/account-controller/src/index.ts`
  - `packages/client/ui-settings-account/src/client/AccountSection.tsx`
  - `packages/client/ui-settings-account/src/client/index.ts`
  - `packages/client/ui-settings-account/src/client/AccountMenu.tsx`
  - `packages/client/ui-settings-account/src/client/locales.ts`
  - `packages/client/ui-settings-account/tests/account.client.spec.tsx`
  - `packages/client/ui-settings-account/tests/sign-out-dialog.client.spec.tsx`
  - `packages/api/account-controller/tests/controller.spec.ts`
- 需求：R25、R26、R27、R34
- 用例：account-T29、account-T30、account-T31、account-T32、account-T33、account-T34
- 方案：account-D4、account-D6、shared-D2、shared-D5
- 做完的标准：account-T29、account-T30、account-T31、account-T32、account-T33、account-T34 对应的 `packages/client/ui-settings-account/tests/account.client.spec.tsx`、`packages/client/ui-settings-account/tests/sign-out-dialog.client.spec.tsx` 与 `packages/api/account-controller/tests/controller.spec.ts` 全部通过；`verify-client-ui-i18n` 与 `verify-locale-metadata` 通过；余额与赠金接口和 UI 入口全部移除，会话过期时账号页关闭并切回登录界面。

## S33 桌面主进程删除 DeepSeek 登录与欢迎窗口路径

- 状态：没开始
- 类型：入口
- 依赖：S31
- 预计会改的文件：
  - `apps/desktop/src/main.ts`
  - `apps/desktop/src/welcome-api.ts`
  - `apps/desktop/tests/main-startup.spec.ts`
  - `apps/desktop/tests/welcome-startup.spec.ts`
  - `apps/desktop/tests/welcome-window.spec.ts`
  - `packages/credentials/identity-enterprise/tests/login.spec.ts`
- 需求：R20、R61、R100
- 用例：account-T35、account-T36、account-T37、account-T38
- 方案：account-D1、account-D7、shared-D8
- 做完的标准：account-T35、account-T36、account-T37、account-T38 对应的 `apps/desktop/tests/main-startup.spec.ts`、`apps/desktop/tests/welcome-startup.spec.ts`、`apps/desktop/tests/welcome-window.spec.ts` 与 `packages/credentials/identity-enterprise/tests/login.spec.ts` 全部通过；桌面全新启动直接进入主窗口并展示客户端登录挡板，不创建欢迎窗口、不拉起外部浏览器，忽略 OAuth 回调深链，老版本 DeepSeek 凭据不被当作企业登录且旧会话照常打开。

## S34 桌面与 Web Host 信任操作系统证书库（`--use-system-ca`）

- 状态：没开始
- 类型：入口
- 依赖：S16
- 预计会改的文件：
  - `apps/desktop/src/host-process.ts`
  - `package.json`
  - `apps/desktop/scripts/linux-launcher.sh`
  - `packages/credentials/identity-enterprise/src/protocol.ts`
  - `apps/desktop/tests/host-process.spec.ts`
  - `packages/credentials/identity-enterprise/tests/login.spec.ts`
- 需求：R22、R114
- 用例：account-T40、account-T41、account-T42
- 方案：account-D1、account-D8、shared-D1
- 做完的标准：account-T40、account-T42 对应的 `apps/desktop/tests/host-process.spec.ts` 与 `packages/credentials/identity-enterprise/tests/login.spec.ts` 全部通过；测试环境将内网 CA 装入系统证书库后，验证 account-T40（证书校验通过并成功登录拉取模型）与 account-T41（证书主机名不符时拒绝提交密码并提示"无法连接认证服务：证书校验失败"）；`packages/boot/app-boot/src/index.ts` 的 `BOOTSTRAP_NAMES` 安全限制保持不变。
