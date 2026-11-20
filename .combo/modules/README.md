# 功能模块

<!-- combo:index -->

先按用户看得到的功能分，再写它落在哪些服务或子模块。名字用英文小写加连字符，定了就不改，因为需求文件夹、用例编号和实施步骤都会用到它。

| 功能模块 | 中文名 | 服务或子模块 | 一句话 | 卡片 |
|---|---|---|---|---|
| `account` | 账号与凭据 | `packages/credentials/*`、`packages/identity/*`、`packages/api/account-controller`、`packages/client/ui-settings-account` | 登录、退出、首次启动引导，以及凭据在本机的存储 | [account.md](account.md) |
| `model-access` | 模型接入与选择 | `packages/llm/*`（`dsh-llm-intranet-sync` 除外）、`packages/core/agent-default-model`、`packages/client/ui-model-selection`、`packages/client/ui-settings-models` | 注册模型服务、发现模型、在模型选择器里选模型、记住默认模型 | [model-access.md](model-access.md) |
| `intranet-gateway` | 内网网关接入 | `packages/llm/dsh-llm-intranet-sync`、`packages/client/ui-settings-intranet`、`packages/web/web-fetch-http`（内网部分） | 从内网网关同步模型、内网连接诊断、内网网页抓取 | [intranet-gateway.md](intranet-gateway.md) |
| `app-boot` | 启动与组合 | `packages/boot/app-boot`、`packages/bundle/*`、`packages/util/official-bundles`、`apps/cli` | 决定一个 profile 挂载哪些插件、带什么配置 | [app-boot.md](app-boot.md) |
| `desktop-app` | 桌面应用与麒麟打包 | `apps/desktop`、`apps/desktop-host`、`scripts/kylin-*`、`.github/workflows/kylin-package.yml` | Electron 外壳、Linux/麒麟兼容、打出 DEB/AppImage 安装包 | [desktop-app.md](desktop-app.md) |
| `plugin-market` | 插件市场与插件管理 | `packages/boot/plugin-manager`、`packages/boot/plugin-market`、`packages/host/plugin-inventory`、`apps/plugin-market-generator`、`packages/extensions/*` | 浏览插件源，安装、启用、卸载插件 | [plugin-market.md](plugin-market.md) |
| `skills` | 技能 | `packages/skill/*` | 加载和使用技能 | [skills.md](skills.md) |
| `conversation` | 对话与智能体 | `packages/core/*`、`packages/context/*`、`packages/compaction/*`、`packages/subagent/*`、`packages/goal/*`、`packages/plan/*`、`packages/todo/*`、`packages/guard/*`、`packages/preset/*` | 智能体循环、提示词、上下文和子智能体 | [conversation.md](conversation.md) |
| `tool-execution` | 工具执行 | `packages/shell/*`、`packages/fs/*`、`packages/terminal/*`、`packages/sandbox/*`、`packages/web/*`、`packages/browser-use/*`、`packages/computer-use/*`、`packages/ptc-runtime/*`、`packages/jobs/*` 等 | 智能体调用的各类工具，以及进程沙箱 | [tool-execution.md](tool-execution.md) |
| `sessions` | 会话存储与查询 | `packages/session/*`、`packages/session-query/*`、`packages/storage/*`、`packages/attachment/*`、`packages/spill/*` | 会话持久化、格式迁移、浏览与导出 | [sessions.md](sessions.md) |
| `client-ui` | 客户端界面 | `packages/client/*`（已归入其他模块的除外）、`packages/host/*`、`apps/web` | Web 和桌面共用的界面，以及界面的托管 | [client-ui.md](client-ui.md) |
| `remote-api` | 客户端与 Host 通信 | `packages/api/*`（`account-controller` 除外）、`packages/typert/*`、`packages/sdk/*`、`packages/acp/*` | Typert Remote RPC、JSON-RPC SDK、ACP | [remote-api.md](remote-api.md) |
| `enterprise-server` | 企业后台服务（新建） | `apps/enterprise-server`（计划中，尚无代码） | 内网常驻服务：账号认证、用户与组织管理、模型管理与模型网关；二期增加插件和技能源 | [enterprise-server.md](enterprise-server.md) |

## 模块之间

- `app-boot` → 其余模块：profile 组合决定挂载哪些插件、用什么配置；麒麟内嵌配置从这里注入
- `desktop-app` → `app-boot`：Electron 用 `desktop` profile 启动 Host
- `intranet-gateway` → `model-access`：同步插件通过 `ctx.llm.registerAdapter` / `registerModelDiscovery` 注册网关上的模型
- `account` → `model-access`：`llm-deepseek-account` 通过 `resolveToken` 取用户令牌拉模型列表；改造后由企业账号向 `intranet-gateway` 提供用户令牌
- `client-ui` → `remote-api` → 各 Host 服务：界面通过 Remote 命名空间（`account`、`llm`、`settingsController`、`intranetDiagnostics` 等）调用 Host
- `plugin-market` → `app-boot`：插件装进 profile 后，下次组合时挂载
- `account`、`intranet-gateway` → `enterprise-server`（计划中）：客户端向它登录、续期、拉取 `/v1/models` 并发送推理请求；二期 `plugin-market`、`skills` 以它为内置插件源

## 改动记录

| 日期 | 改了什么 | 原因 |
|---|---|---|
| 2026-11-19 | 建立索引，登记 13 个功能模块 | 企业内网定制版一期需求开始前梳理仓库 |
