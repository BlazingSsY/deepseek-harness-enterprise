# 启动与组合（app-boot）

<!-- combo:card
{
  "module": "app-boot",
  "checked_commit": ":/sync application updates and offline plugin sources",
  "checked_at": "2026-11-19",
  "paths": [
    "packages/boot/app-boot",
    "packages/bundle",
    "packages/util/official-bundles",
    "apps/cli"
  ]
}
-->

面向部署方和其余各模块：`dsh` 按 profile 名选出 bundle 列表，从空 entry 列表开始逐层叠加 patch，组成 Cordis 插件树并挂载。哪些插件被挂载、带什么配置，都在这里决定。

## 做什么

`dsh` 是 Node 应用唯一的启动入口（`docs/architecture.md:15-25`，`apps/cli/src/profile-boot.ts:1-5`）。patch 按以下顺序叠加：profile 的 bundles（按 `dsh.profile.bundles` 顺序）→ profile 的 `cordis.patch.yml` → `$DSH_HOME/cordis.patch.yml` → `--patch` overlay → resource store patch → telemetry patch（`packages/boot/app-boot/src/profile-context.ts:114-130`）。挂载后由 `auditStartupEntries` 检查：只有全局必需列表里的 entry 激活失败才中止启动，其余只在 stderr 警告（`packages/boot/app-boot/src/index.ts:955-971`、`:1167-1181`）。

## 入口

### CLI dsh

- 种类：命令行（`apps/cli/src/bin.ts:32-45` 先 `loadLayeredEnv('dsh')`，再 `runProfile`）
- 代码：`apps/cli/src/args.ts:146`（`parseDshArgs`）
- 做什么：`--profile <name>`、`--from-default-profile`、`--patch <path>`（可重复，相对 cwd）、`--dump-config`、`--dump-config-schema`、`--dump-default-config`（`:168-173`）；`dsh <name>` 等同 `--profile <name>`（`:205-207`）；`dsh plugin --profile <name> <pnpm args>` 管理 profile 依赖（`:194-201`）；profile 名 `desktop` 被拒绝，只归 Electron 使用（`:83-85`）

### 导出的启动函数

- 种类：TypeScript API（`@deepseek-ai/dsh-app-boot`）
- 代码：`packages/boot/app-boot/src/index.ts`（`boot` `:1214`、`mountRootInclude` `:752`、`auditStartupEntries` `:1167`、`loadOptionalPatches` `:516`、`loadOverlayPatches` `:536`、`loadLayeredEnv` `:236`、`resolveConfigPath` `:102`）；`packages/boot/app-boot/src/profile.ts`（`loadProfile` `:728`、`loadProfileDirectory` `:678`、`initProfile` `:198`）
- 做什么：解析 profile 与 patch、分层加载环境变量、挂载并审计插件树；Desktop 通过它们以 `desktop` profile 启动 Host

### 读取的配置文件

- 种类：文件
- 代码：`packages/boot/app-boot/src/profile.ts:684-711`，`apps/cli/src/profile-boot.ts:73-88`
- 做什么：`$DSH_HOME/profiles/<name>/package.json` 的 `dsh.profile.bundles`；各 bundle `package.json` 的 `dsh.bundle.patch`（单文件或有序列表）；profile 与 home 的 `cordis.patch.yml`；`--patch` 文件。`profiles/<name>/cordis.yml` 每次启动重写为 `[]`，手改无效。profile 不存在时，名字在 `PROFILE_TEMPLATES` 里就自动初始化，否则报错 `profile "<name>" does not exist; create it with 'dsh plugin --profile <name> add <package>'`（`profile.ts:733-741`）

### 环境变量

- 种类：进程环境与 `.env`
- 代码：`packages/util/home-paths/src/index.ts:101-135`，`packages/boot/app-boot/src/index.ts:102-262`
- 做什么：`DSH_HOME`（显式路径 > `$DSH_HOME` > `~/.dsh`）、`DSH_TELEMETRY_DISABLED`、`DSH_SNAPSHOT=replay`（改读 `cordis.snapshot.yml`）。分层为继承的进程环境 > cwd `.env` > `$DSH_HOME/.env`，文件值不覆盖已有值

## 代码位置

### packages/boot/app-boot/src

- `index.ts`：patch 解析（`parsePatchList`）、环境分层、`boot`、启动审计
- `profile.ts`：profile 发现与初始化；bundle 先从安装目录解析，再从 profile 目录解析
- `profile-context.ts`：各层叠加顺序、resource store
- `profile-resolution/`：运行时模块解析
- `config-schema/`：配置 schema 导出
- `compatibility-preflight.ts`、`plugin-compatibility.ts`、`bundle-platform.ts`：版本与平台准入
- `profile-sanitize.ts`：Desktop 恢复用，把出错的 patch 改名为 `.bak-*`

### apps/cli

- `src/`：参数解析、分发、profile 组合与运行、dump config、`dsh plugin` 转发 pnpm、启动诊断
- `config/examples/intranet/`：内网部署 overlay 示例

### packages/util/official-bundles/src/bundles.ts

- `PROFILE_TEMPLATES`（`:10-26`）：`acp`、`web`、`headless`、`sdk` 都是 `dsh-base` 加一个模式 bundle，`sdk-minimal` 只有自身
- `DEFAULT_PROFILE_BUNDLES`、`OPTIONAL_BUNDLES`、`ON_DEMAND_BUNDLES`、`RETIRED_BUNDLES`：安装附带与可选 bundle 的清单

### packages/bundle

- `base/`：共享核心，包括模型 adapter、工具、持久化、设置、凭据
- `web-app/`：浏览器界面，patch 是有序列表（含 `presets/standard`、`ptc`、`minimal`）；挂载 `ui-settings-intranet`，依赖但不挂载 `dsh-llm-intranet-sync`
- `headless/`：一次性 runner，没有 Host 和 HTTP
- `sdk-app/`、`acp-app/`：stdio JSON-RPC 与 ACP 自动化
- `sdk-minimal/`：独立完整树，不叠 base

## 术语

### profile

`$DSH_HOME/profiles/<name>` 目录，含 manifest、profile 自装的依赖和用户 patch（`docs/architecture.md:17`）。别叫它：bundle、配置文件

### profile template

随安装附带、首次使用某个 profile 名时用来初始化的 bundle 列表（`packages/util/official-bundles/src/bundles.ts:9-10`）。别叫它：profile

### bundle

通过 `dsh.bundle.patch` 提供 patch 层的 npm 包（`docs/architecture.md:19-21`）。别叫它：插件；`dsh-llm-intranet-sync` 是插件，不是 bundle

### patch / patch list

顶层 YAML 数组，每项按 id 整行替换 config，或用 `insert` 插入新行，支持 `!!js`（`packages/boot/app-boot/src/index.ts:560-570`）。别叫它：配置合并、diff

### overlay

`--patch` 传入的 patch 文件，格式同 patch，但文件必须存在（`packages/boot/app-boot/src/index.ts:527-536`）。别叫它：preset

### preset

`web-app` bundle 内部的 `presets/*.patch.yml` 组成部分（`docs/architecture.md:25`）。别叫它：profile、overlay

### home patch 与 profile patch

都叫 `cordis.patch.yml`，分别在 `$DSH_HOME/` 和 `profiles/<name>/` 下，home 优先级更高（`packages/boot/app-boot/README.md:63`）。别叫它：用户配置（不区分层级时）

### resource store

启动方（如 Desktop 语音）拥有的私有目录，带默认值和私有 `cordis.patch.yml`（`packages/boot/app-boot/src/profile-context.ts:9-15`）。别叫它：profile

## 决定

### 2026-08-05 profile + bundle 取代固定 surface overlay 和 config.yaml

只有一个有序 `bundles` 列表，结果确定；bundle 一律先从安装目录解析，所以安装附带的 bundle 不能被 profile 自己覆盖（`.agents/notes/implemented/architecture/2026-08-05-profile-plugin-bundles.md`）。状态：有效

### 2026-09-19 patch 整行替换 config，不做深合并

改一个字段也要写全该行要保留的字段；设置表单编辑会把完整 config 固定进 profile，之后 bundle 对这些字段的更新不再传到该 profile；编辑会被 home patch 或 overlay 遮蔽时写入前就失败（`.agents/notes/implemented/architecture/2026-09-19-profile-owned-live-configuration.md`，`docs/architecture.md:25`）。层级上 home patch 高于 profile patch，`--patch` 又在两者之上（`packages/boot/app-boot/src/profile-context.ts:116-121`），部署方注入配置并压过用户表单就靠这一点。状态：有效

### 现行代码（无对应决策记录） 失败处理不对称

- bundle 解析失败、manifest 缺失、patch 解析错误、平台或版本不兼容：跳过整个 bundle，只打印一次，继续启动（`packages/boot/app-boot/src/profile.ts:689-706`）
- profile manifest、profile/home/overlay patch 出错：启动失败；空文件或只有注释也失败，关闭这一层要写 `[]`（`packages/boot/app-boot/README.md:63`）
- patch 指向不存在的行：只警告（`packages/boot/app-boot/src/index.ts:563-566`）
- 插件激活失败：只有 `requiredStartupEntryIds`（`agent-loop`、`webserver`、`acp` 等，`packages/boot/app-boot/src/index.ts:960-971`）中止启动。`dsh-llm-intranet-sync` 不在其中，`baseUrl`/`apiKey` 配错时应用照常启动，只有 stderr 警告

状态：有效

### 2026-08-04 发现的 .env 不能设置 bootstrap 变量

cwd 和 home 的 `.env` 不能设置 `DSH_`、`XDG_`、`DYLD_`、`BASH_FUNC_` 前缀及 `PATH`、`NODE_OPTIONS` 等，违反即抛错；只有 home `.env` 可以设代理变量（`packages/boot/app-boot/src/index.ts:133-167`，`.agents/notes/implemented/architecture/2026-08-04-configuration-source-ownership.md`）。用 `!!js process.env.DSH_*` 读部署变量时，值只能来自继承的进程环境。状态：有效

### 2026-07-24 / 2026-08-22 只有一个 home 解析器和一个启动器

`.agents/notes/implemented/architecture/2026-07-24-single-harness-home-resolver.md`、`.agents/notes/implemented/architecture/2026-08-22-single-dsh-application-launcher.md`；package bin、demo 和 SDK argv 不得另开启动路径。状态：有效

### 2026-10-17 本 fork 的顶层 plugins: 简写（无决策记录）

`parsePatchList` 接受顶层 `plugins:` 对象，每个键转成一条 `insert`；以 `dsh-` 开头的 id 补成 `@deepseek-ai/dsh-...`（`packages/boot/app-boot/src/index.ts:580-593`，标签 `v0.2.1-alpha.2-kylin.1`）。所有 patch 来源都经过它，没有测试，且与 `packages/llm/dsh-llm-intranet-sync/README.md:54`「A top-level `plugins:` object is not a profile patch list.」矛盾。工作区未提交的改动删除了这段。状态：有效（HEAD）；工作区待删除

## 现有测试

### app-boot

- 位置：`packages/boot/app-boot/tests/`（`app-boot`、`user-patches`、`profile`、`profile-resolution*`、`profile-resources`、`profile-plugins`、`profile-sanitize`、`config-*`、`compatibility-preflight`、`plugin-compatibility`、`bundle-platform`、`startup-diagnostics`）
- 覆盖：按文件名判断为 profile 解析、patch 分层、兼容性准入、配置 schema；`user-patches.spec.ts:145-149` 断言非数组报 `must be a top-level YAML array of loader patch entries`
- 怎么跑：`pnpm exec vitest run packages/boot/app-boot/tests`

### official-bundles 与 bundle

- 位置：`packages/util/official-bundles/tests/official-bundles.spec.ts`、`packages/bundle/*/tests/`
- 覆盖：按文件名判断为模板与 bundle 清单、各 bundle 的组合结果
- 怎么跑：`pnpm exec vitest run packages/util/official-bundles/tests packages/bundle`

### apps/cli

- 位置：`apps/cli/tests/`（`args`、`profile-initialization`、`resolved-profile-boot`、`telemetry-switch`、`startup-diagnostics`、`plugin`、`profile-hmr` 等）
- 覆盖：按文件名判断为参数解析、profile 初始化与启动、`dsh plugin`
- 怎么跑：单元 `pnpm exec vitest run apps/cli/tests`；e2e `pnpm exec vitest run --config vitest.e2e.config.ts apps/cli/tests`；expected `pnpm run test:expected`

## 改动记录

| 日期 | 改了什么 | 原因 |
|---|---|---|
| 2026-11-19 | 建立卡片 | 企业内网定制版一期需求开始前梳理模块 |
