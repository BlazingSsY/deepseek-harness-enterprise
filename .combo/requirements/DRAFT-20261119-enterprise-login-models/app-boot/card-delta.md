# 卡片改动 —— app-boot

## ADDED: 术语

### 内嵌配置

打包时写进安装包的认证地址、网关地址、内置 key、可选的模型能力清单，不含默认模型（Q49）；不含 CA（Q10），来自本地未提交的配置文件或 CI 变量，两者都有时以 CI 变量为准（Q11，R30、R106）。别叫它：profile、patch、`.env`

### 系统策略

位于所有 patch 来源之上的一层，锁定字段的值任何下层都改不了；来源是内嵌策略，`/etc/dsh-kylin/policy.yml` 存在时覆盖内嵌策略（Q18，R80–R83、R107）。别叫它：home patch、overlay

## ADDED: 决定

### 2026-11-19 系统策略锁定所有途径，DEB 和 AppImage 都强制

profile、home patch、`--patch`、环境变量（如 `DSH_PERMISSION_MODE`）、锁定字段上的 `!!js` 表达式、插入的新行（含匿名 `insert`、`agent-preset.config.plugins` 与 `cordis:include` 子树）都改不了锁定值（Q19，R108）；AppImage 也强制内嵌策略（Q18，R107）；CLI 启动和桌面 Host 启动两条路径都生效（Q37，R101）。策略文件支持标准 patch 数组或顶层 `{ gatewayBase, allowedModelIds, patches }` 格式（均禁 `!!js`，Q25）。状态：已定，待实现

### 2026-11-19 内嵌配置缺失时打包失败，运行时显示错误页

打包时校验内嵌配置，缺失或无效则失败；运行时仍缺失或无效时显示错误页，请用户联系管理员，不只在 stderr 警告（Q33，R110）。状态：已定，待实现

### 2026-11-19 移除的官方插件只从发布的组合卸下

包留在仓库，减少与上游合并冲突；构建检查拦截重新加回（Q34，R111）。R64 关闭插件源探测留在一期（Q20）。状态：已定，待实现

## MODIFIED: 决定

### 2026-10-17 本 fork 的顶层 plugins: 简写（无决策记录）

`parsePatchList` 接受顶层 `plugins:` 对象，每个键转成一条 `insert`（`packages/boot/app-boot/src/index.ts:580-593`，标签 `v0.2.1-alpha.2-kylin.1`）。状态：已删除，删除是有意的（Q25）；patch 与策略文件都用标准 patch 数组格式
