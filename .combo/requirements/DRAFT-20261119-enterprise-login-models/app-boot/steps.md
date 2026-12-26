# 实施步骤 —— app-boot（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

- 步骤从 S1 起，整个需求一起排，不是每个模块各排各的。
- 依赖只指向编号更小的步骤，没有依赖写"无"。
- 编号定了就不改；不要的步骤，把标题里的编号划掉（例如 `## ~~S3~~ …`），下面写原因，其余不重排。
- 类型四选一：入口（一个入口的完整改动）、公共（表结构、配置、共用代码）、机械改动（到处改同一个名字）、先整理（只整理，做完老测试照常通过）。
- 状态五选一：没开始、在做、做完、待重查、挂起（只有 `build` 的自动模式会设成挂起）。

## S16 读取内嵌配置、部署地址覆盖与 `enterpriseConfig` 服务挂载（第一批）

- 状态：做完
- 类型：入口
- 依赖：S1
- 预计会改的文件：
  - `packages/boot/app-boot/package.json`
  - `scripts/check-workspace-constraints.ts`
  - `packages/boot/app-boot/src/enterprise-config.ts`
  - `packages/boot/app-boot/src/index.ts`
  - `apps/cli/src/profile-boot.ts`
  - `apps/desktop-host/src/cli.ts`
  - `apps/desktop-host/src/index.ts`
  - `scripts/gen-cordis-catalog.ts`
  - `packages/extensions/tool-cordis/src/api-catalog.ts`
  - `packages/boot/app-boot/tests/enterprise-config.spec.ts`
  - `apps/desktop-host/tests/startup.spec.ts`
- 需求：R30、R32、R110
- 用例：app-boot-T1、app-boot-T2、app-boot-T3、app-boot-T4、app-boot-T5、app-boot-T6、app-boot-T7、app-boot-T23
- 方案：app-boot-D1、shared-D4
- 做完的标准：app-boot-T1、app-boot-T2、app-boot-T3、app-boot-T4、app-boot-T5、app-boot-T6、app-boot-T7、app-boot-T23 单测全部通过；`packages/boot/app-boot/package.json` 的 `files` 与 `scripts/check-workspace-constraints.ts` 的 `packageFileExtras['@deepseek-ai/dsh-app-boot']` 同步包含 `"resources/**"` 且 `pnpm run constraints` 通过；`readEnterpriseConfig` 拒绝 `defaultModel`、非 `https:` URL、`deploy.yml` 越权字段（如 `clientKey`）并以固定脱敏消息包装语法错误（不拼接原始 `SyntaxError.message`，不含 `clientKey` 片段）；`desktop-host/src/cli.ts` 默认从 `supportDir` 传入内嵌配置路径；`dsh web` 配置缺失/损坏时返回只读 HTTP 503“请联系管理员”错误页；`runProfile` 注入只读 `enterpriseConfig` 服务且 `pnpm run verify-cordis-catalog` 通过。

## ~~S17~~ 读取内嵌与 `/etc/dsh-kylin/policy.yml` 系统策略及 `systemPolicy` 只读服务（第二批）

不要的原因：属第二批交付（Q43），后移为 `S75`，保持第一批（`S1–S71`）独立闭环且不穿插第二批步骤。

## ~~S18~~ CLI 启动 `composeProfile` / `runProfile` 注入 `systemPolicy` 与合并锁定网关（第二批）

不要的原因：属第二批交付（Q43），与原 `S21` 合并后移为 `S77`。

## ~~S19~~ 桌面 Host 启动 `loadProfileDirectory` + `runProfile` 注入系统策略（第二批）

不要的原因：属第二批交付（Q43），为消除与原 `S69` 的逆序依赖，与原 `S69` 合并后移为 `desktop-app/steps.md` 中的 `S78`。

## ~~S20~~ `readProfilePatches` 策略锁定校验（拦截 `!!js` 与补丁新行）

不要的原因：属第二批交付（Q43），后移为 `S76`。

## ~~S21~~ 环境变量与命令行参数受系统策略约束

不要的原因：属第二批交付（Q43），与原 `S18` 合并后移为 `S77`。

## ~~S22~~ 设置写路由 `ConfigEditor` / `SettingsController` 策略锁定拒绝与 `lockedFields` 透出

不要的原因：属第二批交付（Q43），后移为 `S80`。

## ~~S23~~ 插件管理写路由 `PluginManager` 策略锁定拒绝

不要的原因：属第二批交付（Q43），后移为 `S81`。

## S24 `webworker-runtime` 的 `AppBootFace` 结构类型与 `app-boot` 导出对齐（第一批）

- 状态：做完
- 类型：机械改动
- 依赖：S16
- 预计会改的文件：
  - `packages/experimental/webworker-runtime/src/worker-host.ts`
  - `packages/experimental/webworker-runtime/tests/worker-host.spec.ts`
- 需求：R30、R110
- 用例：app-boot-T63、app-boot-T64、app-boot-T65
- 方案：app-boot-D7
- 做完的标准：app-boot-T63、app-boot-T64、app-boot-T65 验证通过；`AppBootFace` 通过 `Pick<typeof import('@deepseek-ai/dsh-app-boot'), ...>` 直接派生，避免 `strictFunctionTypes` 参数逆变报错；`pnpm run typecheck` 与 `packages/experimental/webworker-runtime/tests` 全部通过；给 `readProfilePatches` 增加必填参数时 typecheck 失败并指向 `worker-host.ts`，新增可选参数时不误报。

## ~~S25~~ 发布组合移除官方登录/模型/遥测/公网搜索与插件源探测

不要的原因：属第二批交付（Q43），后移为 `S73`。

## ~~S26~~ 构建门禁 `verify-default-product-isolation` 移除清单拦截

不要的原因：属第二批交付（Q43），后移为 `S74`。

## S73 发布组合移除官方登录/模型/上报/公网搜索与插件源探测（第二批）

- 状态：做完
- 类型：入口
- 依赖：S43、S44、S71、S72
- 预计会改的文件：
  - `packages/bundle/base/cordis.patch.yml`
  - `packages/bundle/base/package.json`
  - `packages/bundle/web-app/cordis.patch.yml`
  - `packages/bundle/web-app/package.json`
  - `packages/bundle/web-app/presets/standard.patch.yml`
  - `packages/bundle/web-app/presets/ptc.patch.yml`
  - `packages/bundle/web-app/presets/cordis.patch.yml`
  - `packages/bundle/headless/cordis.patch.yml`
  - `packages/bundle/acp-app/cordis.patch.yml`
  - `packages/bundle/acp-app/package.json`
  - `packages/bundle/sdk-app/cordis.patch.yml`
  - `packages/bundle/sdk-app/package.json`
  - `packages/util/official-bundles/src/bundles.ts`
  - `packages/util/official-bundles/src/plugin-manager.ts`
  - `apps/cli/package.json`
  - `packages/client/ui-plugin-manager/src/index.ts`
  - `scripts/product-package-policy.ts`
  - `docs/upgrade-guide/`
  - `packages/util/official-bundles/tests/official-bundles.spec.ts`
  - `packages/client/ui-plugin-manager/tests/manager-store.client.spec.ts`
  - `apps/cli/tests/optional-bundle-transitions.e2e.ts`
- 需求：R60、R61、R62、R63、R64、R65、R74
- 用例：app-boot-T51、app-boot-T52、app-boot-T53、app-boot-T55
- 方案：app-boot-D5、shared-D7
- 做完的标准：app-boot-T52、app-boot-T55 单测与快照、app-boot-T51 Web 自动化与 app-boot-T53 网络隔离冒烟通过；`base` 与 `web-app` 卸除全部官方账号/模型、遥测/会话日志/统计/反馈、公网搜索与设置页插件；`base` 与 3 个 Web Agent Preset 的 `tool-web` 均显式设 `search: false` 使模型工具列表不含 `web_search`；`OPTIONAL_BUNDLES`、`plugin-manager.ts`（`EXTENSION_BUNDLES`/`MORE_BUNDLES`/`EXPERIMENTAL_BUNDLES`）与 `apps/cli/package.json` 同步移出 `personalized-recommendations` 与 `experimental-auto-review` 并加入 `RETIRED_BUNDLES`（`apps/cli/tests/optional-bundle-transitions.e2e.ts` 同步在 `prepare` 注入测试用 `enterpriseConfig`）；`headless` 删除 `deepseek-account` 悬空补丁；`acp-app` 与 `sdk-app` 显式保留 `llm-deepseek`；`scripts/product-package-policy.ts` 中应恰有下列 11 个脱离默认闭包的非实验包声明，保留并核对 S3 已登记的 `product-telemetry-otel`，补齐其余声明（`ui-message-feedback`、`ui-settings-session-log`、`ui-settings-web-search`、`deepseek-account-platform`、`product-telemetry-otel`、`llm-deepseek-account`、`session-telemetry`、`session-telemetry-otel`、`otel`、`web-deepseek-api`、`web-search-deepseek`；严禁写入实验包以及仍经 `sdk-minimal`、`llm-deepseek-api-key`、`desktop` 或 `api-remotes` 处于 `defaults.packages` 的 `session-log-deepseek`、`anonymous-user-id` 等包）且 `pnpm run verify-product-use` 通过。

## S74 构建门禁 `verify-default-product-isolation` 移除清单与 `tool-web.search` 拦截（第二批）

- 状态：做完
- 类型：入口
- 依赖：S73
- 预计会改的文件：
  - `scripts/verify-default-product-isolation.ts`
  - `scripts/tests/verify-default-product-isolation.spec.ts`
- 需求：R111
- 用例：app-boot-T58、app-boot-T59、app-boot-T60
- 方案：app-boot-D6
- 做完的标准：app-boot-T58、app-boot-T59、app-boot-T60 单测全部通过；`pnpm run hygiene` 中的 `verify-default-product-isolation` 门禁通过；向 `PROFILE_TEMPLATES.web`（含 presets）或 `headless` 注入任一 `FORBIDDEN_SHIPPED_PLUGINS`（含 Exa/Perplexity/session-log/feedback/auto-review）或将 `tool-web.config.search` 置为非 `false` 时门禁非 0 失败并指出组合名与插件名，非发布组合（`acp`/`sdk`）与测试 fixture 不误报。

## S75 读取内嵌默认策略与 `/etc/dsh-kylin/policy.yml` 及 `systemPolicy` 只读服务（第二批）

- 状态：做完
- 类型：入口
- 依赖：S72、S73
- 预计会改的文件：
  - `packages/boot/app-boot/src/system-policy.ts`
  - `packages/boot/app-boot/resources/default-policy.yml`
  - `packages/boot/app-boot/src/index.ts`
  - `scripts/gen-cordis-catalog.ts`
  - `packages/extensions/tool-cordis/src/api-catalog.ts`
  - `packages/boot/app-boot/tests/system-policy.spec.ts`
- 需求：R80、R81、R82、R84、R85、R107、R108
- 用例：app-boot-T9、app-boot-T10、app-boot-T12、app-boot-T13
- 方案：app-boot-D2、shared-D9
- 做完的标准：app-boot-T9、app-boot-T10、app-boot-T12、app-boot-T13 单测通过；`resolveDefaultEmbeddedPolicyPath()` 无条件指向随包 `resources/default-policy.yml`；`readSystemPolicy` 支持顶层 `gatewayBase` / `allowedModelIds` + `patches`（不塞入插件 `config`），拒绝 `!!js` 标签与未知顶层键且不回退内嵌策略；`default-policy.yml` 完整锁定全部禁用插件、核心安全插件 `disabled: false`、`tool-web.search: false`、`registryProbeEnabled: false` 及允许的权限预设，`pnpm run verify-cordis-catalog` 通过。

## S76 `readProfilePatches` 防绕过策略层叠加与合成后终检（第二批）

- 状态：做完
- 类型：入口
- 依赖：S75
- 预计会改的文件：
  - `packages/boot/app-boot/src/profile-context.ts`
  - `packages/boot/app-boot/src/system-policy.ts`
  - `packages/boot/app-boot/tests/profile.spec.ts`
  - `packages/boot/app-boot/tests/profile-resources.spec.ts`
  - `packages/boot/hmr/tests/profile.spec.ts`
- 需求：R65、R83、R84、R85、R108
- 用例：app-boot-T14、app-boot-T26、app-boot-T27、app-boot-T28、app-boot-T29、app-boot-T30、app-boot-T31、app-boot-T32、app-boot-T54、app-boot-T56
- 方案：app-boot-D3
- 做完的标准：app-boot-T14、app-boot-T26–T32、app-boot-T54 单测与 app-boot-T56 升级兼容 e2e 全部通过；递归覆盖匿名 `insert`、重复 `id`、`cordis:group`、`agent-preset.config.plugins` 与 `cordis:include` 子树；剥离整块 `config: !!js` 与锁定路径 `__jsExpr`；对组合中已不存在的被禁插件不追加冗余禁用行（零 `"entry not found"` 告警），对核心安全插件强制保持 `disabled: false` 并完成合成后终检。

## S77 CLI / 打包态 CLI 启动注入 `systemPolicy`、`--dump-config` 摘要与命令行参数约束（第二批）

- 状态：做完
- 类型：入口
- 依赖：S16、S76
- 预计会改的文件：
  - `packages/boot/app-boot/src/enterprise-config.ts`
  - `apps/cli/src/profile-boot.ts`
  - `apps/cli/src/dump-config.ts`
  - `apps/desktop-host/src/cli.ts`
  - `packages/bundle/headless/src/index.ts`
  - `packages/bundle/headless/src/startup.ts`
  - `packages/boot/app-boot/tests/enterprise-config.spec.ts`
  - `apps/cli/tests/resolved-profile-boot.spec.ts`
  - `apps/cli/tests/startup-diagnostics.spec.ts`
  - `apps/cli/tests/args.spec.ts`
  - `packages/boot/app-boot/tests/app-boot.spec.ts`
  - `packages/bundle/headless/tests/startup.spec.ts`
- 需求：R81、R82、R83、R85、R101、R107、R108
- 用例：app-boot-T16、app-boot-T17、app-boot-T18、app-boot-T19、app-boot-T34、app-boot-T35、app-boot-T36、app-boot-T37、app-boot-T38
- 方案：app-boot-D2、app-boot-D3
- 做完的标准：app-boot-T16–T19 与 app-boot-T34–T38 单测全部通过；CLI 与 `desktop-host/src/cli.ts` 启动均注入 `systemPolicy` 并通过 `applySystemPolicyToEnterpriseConfig` 合并 `lockedGatewayBase`；`dsh --dump-config` 输出策略层与只读 `systemPolicy` 摘要且 `dsh --dump-config-schema` 零报错；`DSH_PERMISSION_MODE` 与 headless `--permission-mode` / `--approval-policy`（含 `--session-id` 恢复）均受系统策略强制约束。

## S80 设置写路由 `ConfigEditor` / `SettingsController` 值感知策略锁定拒绝与 `lockedFields` 透出（第二批）

- 状态：做完
- 类型：入口
- 依赖：S49、S76
- 预计会改的文件：
  - `packages/boot/config-editor/src/index.ts`
  - `packages/settings/settings/src/types.ts`
  - `packages/api/settings-controller/src/types.ts`
  - `packages/api/settings-controller/src/index.ts`
  - `packages/api/settings-controller/tests/settings-controller.host.spec.ts`
  - `packages/settings/settings/tests/configuration.spec.ts`
  - `packages/settings/settings/tests/editor-failures.spec.ts`
- 需求：R82、R83、R85、R87
- 用例：app-boot-T40、app-boot-T41、app-boot-T42、app-boot-T43、app-boot-T44、app-boot-T45、client-ui-T1、client-ui-T2、client-ui-T3、client-ui-T4、client-ui-T5
- 方案：app-boot-D4、shared-D9
- 做完的标准：app-boot-T40–T45 及 client-ui-T1–T5 单测全部通过；`SettingsController#describe` 按 `ctx.get('systemPolicy')` 附带 `lockedFields`（策略为空时不附带）；`ConfigEditor.edit` 与 `SettingsController#write` 实行值感知锁定比对——改写任一锁定字段生效值时原子拒绝并返回 `settings/policy-locked`，而整节 `replace`/`update` 仅修改同节未锁定字段且保持锁定值不变时照常成功。

## S81 插件管理写路由 `PluginManager` 策略锁定拒绝与穷举映射同步（第二批）

- 状态：做完
- 类型：入口
- 依赖：S76
- 预计会改的文件：
  - `packages/boot/plugin-manager/src/types.ts`
  - `packages/boot/plugin-manager/src/index.ts`
  - `packages/boot/plugin-manager/src/tools.ts`
  - `packages/client/ui-plugin-manager/src/client/presentation.ts`
  - `packages/client/ui-plugin-manager/src/client/locales.ts`
  - `packages/boot/plugin-manager/tests/manager.spec.ts`
  - `packages/boot/plugin-manager/tests/patch.spec.ts`
  - `packages/boot/plugin-manager/tests/package-reload.spec.ts`
- 需求：R84、R87
- 用例：app-boot-T46、app-boot-T47、app-boot-T48、app-boot-T49、app-boot-T50
- 方案：app-boot-D4、shared-D9
- 做完的标准：app-boot-T46–T50 单测与全仓 `pnpm run typecheck` 全部通过；`ReadOnlyReason` 新增 `'policy-locked'`，`PluginManager.listPlugins` 剥离 `'include:'` 前缀后匹配 `systemPolicy.isPluginLocked` 并返回 `readOnlyReason: 'policy-locked'`；`plugin-manager/src/tools.ts`（`ERROR_STEPS`）与 `ui-plugin-manager/src/client/presentation.ts`（`CODE_KEYS` 及 8 语种文案）同一步补齐 `'policy-locked'` 映射，`setPluginEnabled` 拒绝改写锁定插件且不改补丁文件。
