# 实施步骤 —— app-boot（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S16 读取内嵌配置、部署地址覆盖与 `enterpriseConfig` 服务挂载（第一批）

- 状态：没开始
- 类型：入口
- 依赖：无
- 预计会改的文件：
  - `packages/boot/app-boot/src/enterprise-config.ts`
  - `packages/boot/app-boot/src/index.ts`
  - `apps/cli/src/profile-boot.ts`
  - `apps/desktop-host/src/index.ts`
  - `packages/boot/app-boot/tests/enterprise-config.spec.ts`
  - `apps/desktop-host/tests/startup.spec.ts`
- 需求：R30、R32、R110
- 用例：app-boot-T1、app-boot-T2、app-boot-T3、app-boot-T4、app-boot-T5、app-boot-T6、app-boot-T7、app-boot-T23
- 方案：app-boot-D1、shared-D4
- 做完的标准：app-boot-T1、app-boot-T2、app-boot-T3、app-boot-T4、app-boot-T5、app-boot-T6、app-boot-T7、app-boot-T23 单测全部通过；`packages/boot/app-boot/tests/enterprise-config.spec.ts` 与 `apps/desktop-host/tests/startup.spec.ts` 通过；`readEnterpriseConfig` 拒绝 `defaultModel`、非 `https:` URL、`deploy.yml` 越权字段（如 `clientKey`）及损坏文件且错误消息不含 `clientKey` 原文；`runProfile` 注入只读 `enterpriseConfig` 服务，桌面 Host 读取损坏内嵌配置时通过 `fatal` IPC 回传 `{ errorKind: 'enterprise-config', code, path, field }`。

## S17 读取内嵌与 `/etc/dsh-kylin/policy.yml` 系统策略及 `systemPolicy` 只读服务（第二批）

- 状态：没开始
- 类型：入口
- 依赖：无
- 预计会改的文件：
  - `packages/boot/app-boot/src/system-policy.ts`
  - `packages/boot/app-boot/resources/default-policy.yml`
  - `packages/boot/app-boot/src/index.ts`
  - `packages/boot/app-boot/tests/system-policy.spec.ts`
  - `packages/boot/hmr/tests/profile.spec.ts`
- 需求：R80、R81、R82、R84、R85、R107、R108
- 用例：app-boot-T9、app-boot-T10、app-boot-T11、app-boot-T12、app-boot-T13、app-boot-T14
- 方案：app-boot-D2
- 做完的标准：app-boot-T9、app-boot-T10、app-boot-T12、app-boot-T13、app-boot-T14 单测通过，app-boot-T11 在 DEB 与 AppImage 打包验证链路覆盖内嵌策略生效；`readSystemPolicy` 拒绝 `!!js` 标签和非法顶层结构且不回退到内嵌策略，导出冻结的 `SystemPolicy` 与只读服务声明。

## S18 CLI 启动 `composeProfile` / `runProfile` 注入 `systemPolicy` 与合并锁定网关（第二批）

- 状态：没开始
- 类型：入口
- 依赖：S16、S17
- 预计会改的文件：
  - `packages/boot/app-boot/src/enterprise-config.ts`
  - `packages/boot/app-boot/src/profile-context.ts`
  - `apps/cli/src/profile-boot.ts`
  - `apps/cli/src/dump-config.ts`
  - `packages/boot/app-boot/tests/enterprise-config.spec.ts`
  - `apps/cli/tests/resolved-profile-boot.spec.ts`
  - `apps/cli/tests/startup-diagnostics.spec.ts`
  - `apps/cli/tests/args.spec.ts`
- 需求：R81、R83、R85、R101、R107
- 用例：app-boot-T16、app-boot-T17、app-boot-T18、app-boot-T19
- 方案：app-boot-D2、app-boot-D3
- 做完的标准：app-boot-T16、app-boot-T17、app-boot-T18、app-boot-T19 单测全部通过；`packages/boot/app-boot/tests/enterprise-config.spec.ts`、`apps/cli/tests/resolved-profile-boot.spec.ts`、`apps/cli/tests/startup-diagnostics.spec.ts`、`apps/cli/tests/args.spec.ts` 全部通过；CLI 启动注入 `systemPolicy` 并经 `applySystemPolicyToEnterpriseConfig` 将 `lockedGatewayBase` 合入只读 `enterpriseConfig`，策略无效时以非 0 退出并在 stderr 指出文件路径，`dsh dump-config` 稳定输出策略层与来源。

## S19 桌面 Host 启动 `loadProfileDirectory` + `runProfile` 注入系统策略（第二批）

- 状态：没开始
- 类型：入口
- 依赖：S18
- 预计会改的文件：
  - `apps/desktop-host/src/index.ts`
  - `apps/desktop-host/tests/startup.spec.ts`
  - `apps/cli/tests/desktop-host.e2e.ts`
- 需求：R83、R101、R107
- 用例：app-boot-T21、app-boot-T22、app-boot-T24
- 方案：app-boot-D3
- 做完的标准：app-boot-T22 单测与 app-boot-T21、app-boot-T24（`apps/cli/tests/desktop-host.e2e.ts`）全部通过；桌面 Host 缺少策略路径时拒绝启动，策略锁定在桌面启动与重启路径均与 CLI 一致生效。

## S20 `readProfilePatches` 策略锁定校验（拦截 `!!js` 与补丁新行）

- 状态：没开始
- 类型：入口
- 依赖：S17
- 预计会改的文件：
  - `packages/boot/app-boot/src/profile-context.ts`
  - `packages/boot/app-boot/src/system-policy.ts`
  - `packages/boot/app-boot/tests/profile.spec.ts`
  - `packages/boot/app-boot/tests/profile-resources.spec.ts`
- 需求：R83、R84、R85、R108
- 用例：app-boot-T26、app-boot-T27、app-boot-T28、app-boot-T29、app-boot-T30、app-boot-T31、app-boot-T32
- 方案：app-boot-D3
- 做完的标准：app-boot-T26、app-boot-T27、app-boot-T28、app-boot-T29、app-boot-T30、app-boot-T31、app-boot-T32 单测全部通过；`packages/boot/app-boot/tests/profile.spec.ts` 与 `packages/boot/app-boot/tests/profile-resources.spec.ts` 通过；策略层在 resource store 与 telemetry 强制补丁之后叠加，剥离锁定字段 `__jsExpr`，拦截 `insert` 冒充锁定插件并完成合成后终检。

## S21 环境变量与命令行参数受系统策略约束

- 状态：没开始
- 类型：入口
- 依赖：S18、S20
- 预计会改的文件：
  - `packages/bundle/headless/src/index.ts`
  - `packages/bundle/headless/src/startup.ts`
  - `apps/cli/tests/resolved-profile-boot.spec.ts`
  - `packages/boot/app-boot/tests/app-boot.spec.ts`
  - `packages/bundle/headless/tests/startup.spec.ts`
- 需求：R82、R108
- 用例：app-boot-T34、app-boot-T35、app-boot-T36、app-boot-T37、app-boot-T38
- 方案：app-boot-D3
- 做完的标准：app-boot-T34、app-boot-T35、app-boot-T36、app-boot-T37、app-boot-T38 单测全部通过；`DSH_PERMISSION_MODE` 无法覆盖策略锁定预设，`.env` 仍拒绝 `DSH_*`，headless 首次运行与 `--session-id` 恢复时均拒绝策略不允许的 `--permission-mode` 与 `--approval-policy`。

## S22 设置写路由 `ConfigEditor` / `SettingsController` 策略锁定拒绝与 `lockedFields` 透出

- 状态：没开始
- 类型：入口
- 依赖：S20
- 预计会改的文件：
  - `packages/boot/config-editor/src/index.ts`
  - `packages/settings/settings/src/types.ts`
  - `packages/api/settings-controller/src/index.ts`
  - `packages/api/settings-controller/tests/settings-controller.host.spec.ts`
  - `packages/settings/settings/tests/configuration.spec.ts`
  - `packages/settings/settings/tests/editor-failures.spec.ts`
- 需求：R82、R83、R85、R87
- 用例：app-boot-T40、app-boot-T41、app-boot-T42、app-boot-T43、app-boot-T44、app-boot-T45、client-ui-T1、client-ui-T2、client-ui-T3、client-ui-T4、client-ui-T5
- 方案：app-boot-D4
- 做完的标准：app-boot-T40、app-boot-T41、app-boot-T42、app-boot-T43、app-boot-T44、app-boot-T45 及 client-ui-T1、client-ui-T2、client-ui-T3、client-ui-T4、client-ui-T5 单测全部通过；`packages/settings/settings/src/index.ts` 保持与策略无耦合，`ConfigEditor.edit` 抛出 `PolicyLockedError`，`SettingsNamespaceView` 声明可选 `lockedFields`，`SettingsController#describe` 按 `ctx.get('systemPolicy')` 附带 `lockedFields`（策略为空时不附带），`SettingsController` 写路由返回 `settings/policy-locked` 且不改写补丁文件、不影响并发写入未锁字段。

## S23 插件管理写路由 `PluginManager` 策略锁定拒绝

- 状态：没开始
- 类型：入口
- 依赖：S20
- 预计会改的文件：
  - `packages/boot/plugin-manager/src/types.ts`
  - `packages/boot/plugin-manager/src/index.ts`
  - `packages/boot/plugin-manager/tests/manager.spec.ts`
  - `packages/boot/plugin-manager/tests/patch.spec.ts`
  - `packages/boot/plugin-manager/tests/package-reload.spec.ts`
- 需求：R84、R87
- 用例：app-boot-T46、app-boot-T47、app-boot-T48、app-boot-T49、app-boot-T50
- 方案：app-boot-D4
- 做完的标准：app-boot-T46、app-boot-T47、app-boot-T48、app-boot-T49、app-boot-T50 单测全部通过；`ReadOnlyReason` 新增 `'policy-locked'`，`PluginManager.listPlugins` 为锁定插件返回 `readOnlyReason: 'policy-locked'`，`setPluginEnabled` 拒绝改写锁定插件且不改动补丁文件，`setBundleEnabled` 与热重载并发后锁定插件仍保持策略状态。

## S24 `webworker-runtime` 的 `AppBootFace` 结构类型与 `app-boot` 导出对齐

- 状态：没开始
- 类型：机械改动
- 依赖：S16
- 预计会改的文件：
  - `packages/experimental/webworker-runtime/src/worker-host.ts`
- 需求：R30、R110
- 用例：app-boot-T63、app-boot-T64、app-boot-T65
- 方案：app-boot-D7
- 做完的标准：app-boot-T63、app-boot-T64、app-boot-T65 验证通过；`pnpm run typecheck` 与 `packages/experimental/webworker-runtime/tests` 全部通过；给 `readProfilePatches` 增加必填参数时 typecheck 失败并指向 `worker-host.ts`，新增可选参数时不误报。

## S25 发布组合移除官方登录/模型/遥测/公网搜索与插件源探测

- 状态：没开始
- 类型：入口
- 依赖：S20
- 预计会改的文件：
  - `packages/bundle/base/cordis.patch.yml`
  - `packages/bundle/web-app/cordis.patch.yml`
  - `packages/util/official-bundles/src/bundles.ts`
  - `packages/client/ui-plugin-manager/src/index.ts`
  - `packages/util/official-bundles/tests/official-bundles.spec.ts`
  - `packages/boot/app-boot/tests/profile.spec.ts`
  - `packages/client/ui-plugin-manager/tests/manager-store.client.spec.ts`
  - `apps/cli/tests/optional-bundle-transitions.e2e.ts`
- 需求：R60、R61、R62、R63、R64、R65、R84
- 用例：app-boot-T51、app-boot-T52、app-boot-T53、app-boot-T54、app-boot-T55、app-boot-T56
- 方案：app-boot-D5、shared-D7
- 做完的标准：app-boot-T52、app-boot-T54、app-boot-T55 单测与快照通过，app-boot-T51 Web 自动化、app-boot-T53 网络隔离冒烟和 app-boot-T56 升级兼容 e2e 通过；发布的桌面、Web、headless 组合不含官方登录/模型、四类上报、公网搜索、插件源探测与推荐。

## S26 构建门禁 `verify-default-product-isolation` 移除清单拦截

- 状态：没开始
- 类型：入口
- 依赖：S25
- 预计会改的文件：
  - `scripts/verify-default-product-isolation.ts`
  - `scripts/tests/verify-default-product-isolation.spec.ts`
- 需求：R111
- 用例：app-boot-T58、app-boot-T59、app-boot-T60
- 方案：app-boot-D6
- 做完的标准：app-boot-T58、app-boot-T59、app-boot-T60 单测全部通过；`pnpm run doc-sync` 中的 `verify-default-product-isolation` 门禁在当前发布组合下通过，向 `PROFILE_TEMPLATES.web` 或 `headless` 注入违规插件时非 0 失败并指出组合名与插件名，非发布测试 fixture 不误报。
