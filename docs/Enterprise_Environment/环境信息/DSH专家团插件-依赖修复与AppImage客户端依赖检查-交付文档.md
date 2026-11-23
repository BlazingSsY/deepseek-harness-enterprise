# DSH 专家团插件依赖修复与 AppImage 客户端依赖检查 — 统一交付文档

> - **生成时间**：2026-11-18
> - **生成团队**：软件交付全流程团队（Leader / 产品与体验 / 架构师 / 前端 / 后端 / 集成 / QA / Code Reviewer）
> - **插件**：`@michengai/dsh-agency-agents@1.2.34`
> - **客户端**：DeepSeek Harness `0.2.1-rc.5-kylin.1` AMD64（AppImage）
> - **参照物**：完整离线安装包 `dsh-offline-0.2.0-rc.2-linux-x64/`、参照插件 `dsh-claude-style-master/`
> - **决策**：本机 `/home/kongn04/Harness` 实测可写，插件 `package.json` 已按「只删除 5 个」方案落地修改

---

## 一、任务概述

本交付文档覆盖两项任务：

1. **任务 1 — 插件依赖声明修复**：核实 `@michengai/dsh-agency-agents@1.2.34` 的 `package.json` 依赖声明，给出需要添加 / 删除 / 保留的依赖清单及理由，并落地修改。
2. **任务 2 — AppImage 客户端缺失依赖检查**：标记新版本 rc.5 客户端缺失的依赖，对比新旧版本（rc.5 vs rc.2/rc.3）依赖，评估是否为新版本引入的回归。

---

## 二、任务 1：插件依赖声明修复

### 2.1 分析依据

对插件 `lib/` 目录下编译产物（`index.js`、`client.js`、`remote.js`、`src-DJ9Wmt83.js`、`*.d.ts`）做全量 import/require 静态引用分析，逐条核对 `package.json` 的 `peerDependencies`。

**源码实际引用清单（lib/ 编译产物）：**

| 文件 | 实际 import/require |
| --- | --- |
| `src-DJ9Wmt83.js`（服务端主包） | `@deepseek-ai/dsh-session`、`@deepseek-ai/dsh-system-prompt`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`、`zod`、`node:*` |
| `remote.js` | `@deepseek-ai/dsh-typert-protocol`、`zod` |
| `client.js`（浏览器 bundle） | `@deepseek-ai/dsh-client-ui-primitives`、`react`、`react-dom`、`react-dom/client`、`react/jsx-runtime` |
| `index-BaN3r1Yj.d.ts` | `@deepseek-ai/cordis`、`@deepseek-ai/schemastery`、`@deepseek-ai/dsh-settings`（类型引用） |
| `remote.d.ts` | `@deepseek-ai/cordis`、`@deepseek-ai/dsh-typert-protocol`、`zod` |

**动态宿主模块加载（非插件直接依赖）：**
- `yaml` — 通过 `loadHostModule("yaml")` 从宿主加载（`src-DJ9Wmt83.js:1721`）
- `@deepseek-ai/dsh-agent-team`、`@deepseek-ai/dsh-experimental-agent-team` — 通过 `resolveHostModule` 在 try/catch 中探测（`src-DJ9Wmt83.js:2748`），`MODULE_NOT_FOUND` 时优雅降级，**非硬失败**

> **关键说明**：`loadHostModule` / `resolveHostModule` 从**宿主安装位置**解析模块，解析不到时抛出 `MODULE_NOT_FOUND` 并**不回退到插件自身依赖**。因此 `yaml`、`dsh-agent-team`、`dsh-experimental-agent-team` 属于**宿主能力探测**，不应声明为插件自身的 peerDependencies。

### 2.2 关键澄清：`e.<svc>` 是宿主注入服务，非 import

插件 `client.js` 声明了客户端所需的宿主服务注入清单：
```js
Bu = [`slots`, `inputTriggers`, `locale`, `remote`, `sessions`, `conversation`]
```

这些服务在运行时通过 cordis 上下文 `e` 使用：

| 注入服务 | 使用次数 | 对应模块 |
| --- | --- | --- |
| `e.remote` | 73 | `@deepseek-ai/dsh-api-remotes` |
| `e.locale` | 23 | `@deepseek-ai/dsh-client-locale` |
| `e.slots` | 15 | `@deepseek-ai/dsh-client-ui-slots` |
| `e.sessions` | 7 | `@deepseek-ai/dsh-client-connection` / `@deepseek-ai/dsh-session` |
| `e.inputTriggers` | 2 | `@deepseek-ai/dsh-client-ui-input-trigger` |
| `e.conversation` | 0（声明于 Bu） | `@deepseek-ai/dsh-client-ui-conversation` |

**这些服务由宿主注入，插件源码不直接 `import` 对应包，但运行时确实依赖这些宿主模块。** 插件 README（`README.zh-CN.md` 第 152 行）明确声明：
> 「`dsh-client-ui-slots`、`dsh-client-ui-primitives` 等 required peer 仍表达运行时契约；关闭 `auto-install-peers` 的 Profile 可能出现 unmet peer 提示，严格 peer 检查还可能阻止安装，需核对宿主版本及浏览器模块是否提供，不能据 npm 包树缺失直接判定运行失败。」

### 2.3 最终依赖清单（按老板决策：只删除 5 个）

#### ✅ 需要添加的依赖（源码引用但未声明）

| 依赖 | 引用位置 | 理由 |
| --- | --- | --- |
| **`react-dom`** | `client.js`（`e("react-dom")`、`e("react-dom/client")`） | 硬 require，但当前**仅存在于 devDependencies**，未在 peerDependencies 声明。这是「其他机器安装时依赖缺失」的直接根因。 |

> 版本范围与 `react` 一致：`"react-dom": "^18.2.0"`（当前 devDependencies 为 `18.3.1`，peer 建议放宽到 `^18.2.0` 以兼容宿主）。`react-dom/client` 与 `react/jsx-runtime` 是子路径，随 `react-dom`/`react` 一起解析，无需单独声明。

#### ✅ 需要保留的 peerDependencies（源码确实引用）

| 依赖 | 引用位置 | 理由 |
| --- | --- | --- |
| `@deepseek-ai/cordis` | `index-BaN3r1Yj.d.ts`、`remote.d.ts` | 类型引用 |
| `@deepseek-ai/dsh-client-ui-primitives` | `client.js` | 硬 require，UI 原语（Input/Button/Modal/Switch） |
| `@deepseek-ai/dsh-session` | `src-DJ9Wmt83.js` | 硬 import |
| `@deepseek-ai/dsh-settings` | `index-BaN3r1Yj.d.ts` | 类型引用 |
| `@deepseek-ai/dsh-system-prompt` | `src-DJ9Wmt83.js` | 硬 import |
| `@deepseek-ai/dsh-tools` | `src-DJ9Wmt83.js` | 硬 import |
| `@deepseek-ai/dsh-typert-protocol` | `src-DJ9Wmt83.js`、`remote.js` | 硬 import |
| `@deepseek-ai/schemastery` | `src-DJ9Wmt83.js` | 硬 import |
| `react` | `client.js` | 硬 require |

#### ✅ 需要保留的运行时契约依赖（经宿主注入服务实际使用）

| 依赖 | 使用证据 | 理由 |
| --- | --- | --- |
| `@deepseek-ai/dsh-api-remotes` | `e.remote` 73 处 | 客户端经宿主注入服务实际使用 |
| `@deepseek-ai/dsh-client-connection` | `e.sessions` 7 处 | 客户端经宿主注入服务实际使用 |
| `@deepseek-ai/dsh-client-locale` | `e.locale` 23 处 | 客户端经宿主注入服务实际使用 |
| `@deepseek-ai/dsh-client-ui-input-trigger` | `e.inputTriggers` 2 处 | 客户端经宿主注入服务实际使用 |
| `@deepseek-ai/dsh-client-ui-slots` | `e.slots` 15 处 | 客户端经宿主注入服务实际使用 |
| `@deepseek-ai/dsh-client-ui-settings` | 位于 `dsh.client.inject` 清单 | 宿主按清单加载 |
| `@deepseek-ai/dsh-client-ui-conversation` | 声明于注入服务数组 `Bu` | 代码注入声明 |

> **决策说明**：后端工程师独立核实指出，任务简报「删除 12 个」的主张仅对其中 5 个成立，其余 7 个虽无直接 `import`，但插件客户端代码通过宿主注入的 cordis 服务（`e.<svc>`）在运行时**实际使用**，且插件 README 明确声明这些是「required peer 表达运行时契约」。**老板已决策采用「只删除 5 个」方案**，保留这 7 个运行时契约依赖，避免删除后宿主未提供服务导致插件 UI 失败。

#### 🗑️ 需要删除的 peerDependencies（源码 0 引用且不在任何注入声明）

| 依赖 | 引用数 | 说明 |
| --- | --- | --- |
| `@deepseek-ai/dsh` | 0 | 未引用，且 `peerDependenciesMeta` 标记 optional |
| `@deepseek-ai/dsh-host-webserver` | 0 | 未引用 |
| `@deepseek-ai/dsh-llm` | 0 | 未引用 |
| `@deepseek-ai/dsh-subagent` | 0 | 未引用 |
| `@deepseek-ai/dsh-typert-registry` | 0 | 未引用 |

> **同时删除**：`peerDependenciesMeta` 中 `@deepseek-ai/dsh` 的 optional 标记（随依赖一并删除）。

### 2.4 落地修改结果

**已修改** `/home/kongn04/Harness/Plugin/dsh-agency-agents-1.2.34/package.json`（原文件备份为 `package.json.bak`）。

**修改后 peerDependencies（17 项）：**
```
@deepseek-ai/cordis
@deepseek-ai/dsh-api-remotes
@deepseek-ai/dsh-client-connection
@deepseek-ai/dsh-client-locale
@deepseek-ai/dsh-client-ui-conversation
@deepseek-ai/dsh-client-ui-input-trigger
@deepseek-ai/dsh-client-ui-primitives
@deepseek-ai/dsh-client-ui-settings
@deepseek-ai/dsh-client-ui-slots
@deepseek-ai/dsh-session
@deepseek-ai/dsh-settings
@deepseek-ai/dsh-system-prompt
@deepseek-ai/dsh-tools
@deepseek-ai/dsh-typert-protocol
@deepseek-ai/schemastery
react
react-dom
```

**`dependencies`：** `zod`（`^4.4.3`）

**`peerDependenciesMeta`：** 已删除（`@deepseek-ai/dsh` 被删除，其 optional 标记随之移除）

---

## 三、任务 2：AppImage 客户端缺失依赖检查

### 3.1 缺失依赖标记

对 rc.5 AppImage 解包后全树搜索，确认以下 5 个插件需要的依赖在 **node_modules 层**均不存在：

| 依赖 | rc.5 `resources/app/node_modules` | rc.5 `resources/app/dsh/node_modules` | rc.5 全树 |
| --- | --- | --- | --- |
| `@deepseek-ai/dsh-client-ui-primitives` | ❌ 缺失 | ❌ 缺失 | ❌ 未找到 |
| `@deepseek-ai/dsh-client-ui-slots` | ❌ 缺失 | ❌ 缺失 | ❌ 未找到 |
| `@deepseek-ai/dsh-agent-team` | ❌ 缺失 | ❌ 缺失 | ❌ 未找到 |
| `react` | ❌ 缺失 | ❌ 缺失 | ❌ 未找到 |
| `react-dom` | ❌ 缺失 | ❌ 缺失 | ❌ 未找到 |

> rc.5 的 `dsh` 运行时中存在 `@deepseek-ai/dsh-experimental-agent-team`（插件动态探测的可选能力包），但**不存在** `dsh-agent-team`。

### 3.2 关键修正：UI 依赖已打包进前端模块表（staticModules）

**排查报告结论需修正**。排查报告（`DSH专家团插件-离线安装排查报告.md`）用 `find / -type d -name "dsh-client-ui-primitives"` 搜索，**只查找 node_modules 目录**，未检查前端 bundle 内的模块表，因此得出「缺失」的错误结论。

实际上，这些 UI 依赖以**打包形式**存在于客户端 web bundle 的静态模块注册表中：

**rc.5 web bundle**（`dsh-web-frontend/dist/assets/index-BXV-oxvX.js`）的 `OZ()` 静态模块注册表：
```js
function OZ() {
  return {
    react: aC,
    "react/jsx-runtime": dC,
    "react-dom": gC,
    "react-dom/client": _C,
    "@deepseek-ai/cordis": Ub,
    zod: Vj,
    "@tanstack/react-virtual": Xj,
    "@deepseek-ai/dsh-client-store": xI,
    "@deepseek-ai/dsh-client-ui-slots": jI,
    "@deepseek-ai/dsh-client-ui-primitives": TU,
    "@deepseek-ai/dsh-client-ui-dockkit": SZ
  };
}
```

其中 `TU` 是**真实可用的 primitives 实现**（导出 `Input`、`Modal`、`Button`、`Menu`、`Checkbox`、`CodeBlock` 等），`jI` 是**真实可用的 slots 实现**（导出 `SlotCore`、`SlotOwnership` 等）。

**模块加载器解析机制**（`dsh-client-modules/lib/client.js`）：
```js
this.seed = new Map(Object.entries(options.staticModules));  // 行 681
// makeRequire 解析：
if (this.seed.has(spec)) return this.seed.get(spec);  // 行 835
```

前端启动时调用 `r.create({ boot: ..., staticModules: OZ(), ... })`，将模块表注入模块系统。

**插件 client.js 的 5 个外部 require 全部命中模块表：**
```
@deepseek-ai/dsh-client-ui-primitives  → 命中 TU
react                                  → 命中 aC
react-dom                              → 命中 gC
react-dom/client                       → 命中 _C
react/jsx-runtime                      → 命中 dC
```

**结论**：插件 client.js 通过 `window.__ModuleLoader__` 解析，命中静态注册表，**运行时并非缺失，大概率可正常加载**。

### 3.3 新旧版本依赖对比（rc.5 vs rc.2 / rc.3）

**dsh 运行时 `@deepseek-ai` 包集合：**

| 版本 | 包数量 | 与 rc.5 差异 |
| --- | --- | --- |
| rc.2 | 309 | 缺少 `dsh-client-ui-entry-customization`（rc.5 新增） |
| rc.3 | 310 | **与 rc.5 完全一致** |
| rc.5 | 310 | 基准 |

**app 运行时 `@deepseek-ai` 包集合：**

| 版本 | 包数量 | 说明 |
| --- | --- | --- |
| rc.2 | 0 | app 层未内置任何 `@deepseek-ai` 包 |
| rc.3 | 11 | 与 rc.5 完全一致 |
| rc.5 | 11 | 基准 |

**前端模块表对比：**

| 版本 | 前端 bundle | primitives | slots | react | react-dom |
| --- | --- | --- | --- | --- | --- |
| rc.2 | `index-CN7NIWNw.js` | ✅ | ✅ | ✅ | ✅ |
| rc.3 | `index-BXV-oxvX.js` | ✅ | ✅ | ✅ | ✅ |
| rc.5 | `index-BXV-oxvX.js` | ✅ | ✅ | ✅ | ✅ |

**`dsh-agent-team` 与 `dsh-experimental-agent-team`：**

| 版本 | `dsh-agent-team` | `dsh-experimental-agent-team` |
| --- | --- | --- |
| rc.2 | ❌ | ✅ |
| rc.3 | ❌ | ✅ |
| rc.5 | ❌ | ✅ |

插件 `hostHasAgentTeam()` 探测逻辑（`src-DJ9Wmt83.js:2748`）：
```js
for (const pkg of ["@deepseek-ai/dsh-agent-team", "@deepseek-ai/dsh-experimental-agent-team"])
  try { resolveHostModule(pkg); return agentTeamInstalled = true; } catch ...
```
任一存在即判定团队引擎可用。`dsh-experimental-agent-team` 在三个版本均存在，**插件团队引擎功能不受影响**。

**结论：**
1. **rc.5 缺失这 5 个依赖，不是 rc.5 版本引入的回归**。rc.2、rc.3 同样从未内置这些依赖（作为独立 node_modules 包）。
2. rc.5 相对旧版本**只增不减**，未遗漏任何旧版本已有的依赖。
3. 参照完整离线安装包 `dsh-offline-0.2.0-rc.2-linux-x64`：内置 `dsh-client-ui-primitives` 与 `dsh-client-ui-slots`，但同样**不内置** `react`、`react-dom`、`dsh-agent-team`。印证这些依赖属于宿主运行时 / 可选能力包，非 AppImage 内置范畴。

### 3.4 根因定性

- `react` / `react-dom`：宿主 Electron 渲染进程提供，AppImage 不将其作为独立 `node_modules` 包内置。
- `dsh-client-ui-primitives` / `dsh-client-ui-slots`：宿主 UI 原语库，正常安装路径下由 profile 的 pnpm 依赖树补齐（参照离线包即含这两个包），AppImage 本体不内置。
- `dsh-agent-team`：可选能力包，插件运行时探测，缺失时降级到普通子代理。

---

## 四、风险与影响

| # | 风险 | 位置/触发 | 影响 | 验证方法 |
| --- | --- | --- | --- | --- |
| R1 | 插件 client 加载失败 | rc.5 无 `dsh-client-ui-primitives`；插件 client.js 模块加载期硬 import | 插件图形界面（设置→专家、`@` 列表、任务推荐）无法渲染，甚至整体加载失败 | 在 rc.5 客户端实际安装插件并启动，观察控制台报错 |
| R2 | 删除 peer 声明后宿主未提供注入服务 | 插件 client.js 使用 `e.slots` 15 次、`e.remote` 73 次、`e.locale` 23 次、`e.inputTriggers` 2 次 | 若宿主未提供这些服务，插件 UI 槽位/推荐/`@` 列表可能失效 | 修改后实际安装验证 UI 槽位渲染 |
| R3 | 排查报告误判导致错误处置 | 排查报告结论「rc.5 缺失 5 依赖」 | 若据此回滚到 rc.2/rc.3 或盲目补包，问题依旧（旧版本同样不内置独立包），且可能引入版本冲突 | 在 rc.5 实际安装插件并启动，观察 UI 是否正常渲染 |
| R4 | 插件 client.js 直接 require primitives 违反 DSH 官方约定 | `lib/client.js` 硬 require `dsh-client-ui-primitives` | 若未来前端模块表移除该模块，插件 UI 将加载失败；当前 rc.5 模块表含该模块，暂不阻塞 | 检查目标客户端前端模块表是否含 primitives |
| R5 | `react-dom` 加入 peer 后版本与宿主 react 不匹配 | `package.json` peerDependencies | peer 冲突 | `pnpm install` 检查 |
| R6 | 离线环境无法联网 | 目标机完全离线 | 若确需独立包补齐（非模块表提供），无法联网下载 | 尝试 `pnpm add` 观察是否联网失败 |

---

## 五、缺陷清单

| 编号 | 严重级别 | 描述 | 复现/证据 | 状态 |
| --- | --- | --- | --- | --- |
| DEF-001 | 🔴 高 | 插件 `peerDependencies` 未声明 `react-dom`，但 client.js 直接 import | `lib/client.js` 含 `e("react-dom")`、`e("react-dom/client")`；`package.json` peerDependencies 无 `react-dom` | ✅ 已修复（已添加 `react-dom`） |
| DEF-002 | 🔴 高 | rc.5 AppImage 客户端 node_modules 层缺失 `dsh-client-ui-primitives`、`dsh-client-ui-slots` | rc.5 解包全树搜索零结果；插件 client.js 硬 import primitives、使用 slots 服务 | ⚠️ 已确认（UI 依赖已打包进前端模块表，运行时非缺失） |
| DEF-003 | 🟠 中 | rc.5 AppImage 客户端 node_modules 层缺失 `react`、`react-dom` | rc.5 解包全树搜索零结果；插件 client.js 硬 import | ⚠️ 已确认（宿主 Electron 提供，且已打包进前端模块表） |
| DEF-004 | 🟠 中 | rc.5 AppImage 客户端缺失 `dsh-agent-team` | rc.5 解包全树搜索零结果；插件动态探测该可选包 | ⚠️ 可选能力，缺失时降级到 `dsh-experimental-agent-team`，不阻塞 |
| DEF-005 | 🟡 低 | 删除 peer 声明后，宿主需提供 slots/remote/locale/inputTriggers 服务 | 插件 client.js 使用 `e.slots` 15 次、`e.remote` 73 次、`e.locale` 23 次、`e.inputTriggers` 2 次 | ⚠️ 待宿主确认 |

---

## 六、回归测试用例（修复后需执行）

| 用例编号 | 前置条件 | 步骤 | 预期结果 |
| --- | --- | --- | --- |
| TC-001 | 修改后 package.json | 在干净环境执行 `pnpm install` | 依赖解析成功，无 peer 依赖缺失告警 |
| TC-002 | 插件安装成功 | 启动 DSH 客户端，加载插件 | 插件核心工具（`list_experts`/`summon_expert` 等）可用 |
| TC-003 | 插件安装成功 | 打开「设置→专家」面板 | UI 面板正常渲染（验证宿主提供 primitives/slots 服务） |
| TC-004 | 插件安装成功 | 在聊天输入 `@` | `@` 快捷召唤列表正常弹出 |
| TC-005 | 插件安装成功 | 触发任务智能推荐 | 推荐下拉正常显示 |
| TC-006 | 宿主缺失 `dsh-client-ui-slots` | 加载插件 | **预期失败**（验证宿主必须提供 slots 服务，回归用例） |
| TC-007 | 宿主缺失 `dsh-api-remotes` | 加载插件 | **预期失败**（验证宿主必须提供 remote 服务，回归用例） |
| TC-008 | 删除 `dsh-client-connection` 后 | 加载插件 | 预期正常（验证该依赖确可删除） |

---

## 七、验收清单

| # | 验收标准 | 状态 |
| --- | --- | --- |
| 1 | 核实 12 个疑似删除的 peerDependencies 的源码引用情况 | ✅ 已核实：仅 5 个确为 0 引用，其余 7 个为运行时契约依赖（按老板决策保留） |
| 2 | 确认 `react-dom` 被源码引用但未声明 | ✅ 已确认（client.js 调用 `e("react-dom")` / `e("react-dom/client")`） |
| 3 | 产出最终添加 / 删除 / 保留依赖清单 | ✅ 见 2.3 |
| 4 | 落地修改插件 `package.json` | ✅ 已修改（备份 `package.json.bak`） |
| 5 | 标记 rc.5 缺失的依赖 | ✅ 见 3.1（node_modules 层缺失，但 UI 依赖已打包进前端模块表） |
| 6 | 对比新旧版本依赖，判断是否回归 | ✅ 非回归，rc.5 只增不减 |
| 7 | 结果写入 md 文档到 `/home/kongn04/Harness/环境信息/` | ✅ 本文档 |

---

## 八、建议的下一步

1. **任务 1 落地**：插件 `package.json` 已修改（添加 `react-dom`、删除 5 个未引用 peer、保留 7 个运行时契约依赖、清理 peerDependenciesMeta）。需重新执行 `pnpm install` 验证依赖解析无冲突。
2. **任务 2 定性**：**不要回滚到 rc.2/rc.3**（旧版本同样缺失这些 node_modules 依赖，回滚无法解决问题）。rc.5 的 UI 依赖已打包进前端模块表，**实际安装验证**是唯一确定 UI 是否可用的方式。
3. **`dsh-agent-team`**：可选能力，缺失时插件降级到 `dsh-experimental-agent-team`，不阻塞核心工具。
4. **实测验证**：在 rc.5 客户端实际安装插件并启动，观察设置→专家面板、`@` 列表、任务推荐是否渲染。这是唯一能确定「UI 可用」还是「加载失败」的方式。
5. **manifest 优化（非阻塞）**：插件 `dsh.client.inject` 字段与 client.js 实际使用的注入服务存在不一致（`e.slots`、`e.sessions` 未在 inject 声明；`dsh-client-connection`、`dsh-client-ui-settings` 在 inject 但未使用），建议后续修正使 manifest 与实际使用一致。

---

*本交付文档由「软件交付全流程团队」8 位专家协同产出，整合了 Leader、产品与体验、架构师、前端、后端、集成、QA、Code Reviewer 的独立分析结论。任务 1 的依赖删除范围按老板决策采用「只删除 5 个」方案。*