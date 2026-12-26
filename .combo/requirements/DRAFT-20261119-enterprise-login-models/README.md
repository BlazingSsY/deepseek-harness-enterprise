# DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期）

<!-- combo:state
{
  "schema": 1,
  "id": "DRAFT-20261119",
  "slug": "enterprise-login-models",
  "title": "企业内网统一登录、后台服务与模型自动接入（一期）",
  "language": "zh-CN",
  "flow": "large",
  "mode": "auto",
  "phase": "development",
  "commands": {
    "record": "done",
    "clarify": "done",
    "test-plan": "done",
    "solution": "done",
    "steps": "done",
    "design-review": "done",
    "build": "done"
  },
  "next": "check",
  "modules": [
    "enterprise-server",
    "account",
    "model-access",
    "intranet-gateway",
    "app-boot",
    "desktop-app",
    "tool-execution",
    "client-ui",
    "sessions",
    "plugin-market"
  ],
  "approvals": {
    "first": {
      "at": "2026-11-19T21:27:28+09:00",
      "quote": "3, Confirmed correct, yes"
    },
    "second": {
      "at": "2026-12-09T16:41:55+07:00",
      "quote": "按现有方案自动分批实施，遇到业务取舍再问我"
    },
    "auto": {
      "at": "2026-12-09T16:42:00+07:00",
      "quote": "按现有方案自动分批实施，遇到业务取舍再问我"
    }
  },
  "skipped": [],
  "recheck": null,
  "branch": "codex/enterprise-login-models",
  "base_commit": "75c886a5c11df5b83f9e5c6c0bb91bf1f774a9e5",
  "baseline_snapshot": "22cb3b6065ff6ef6fe24e1b5983940165b94aa56",
  "prd": "docs/kylin/PRD-dsh-kylin-enterprise.md",
  "created": "2026-11-19T01:10:53+09:00",
  "updated": "2026-12-10T16:01:49+07:00"
}
-->

<!-- combo:progress:begin （由 combo 生成，别手改） -->
## 进度

- 流程：`large`（大项目）；模式：auto
- 阶段：开发；下一步：`check`
- 第一次确认：2026-11-19 21:27，原话：“3, Confirmed correct, yes”
- 第二次确认：2026-12-09 16:41，原话：“按现有方案自动分批实施，遇到业务取舍再问我”
- auto 批准：2026-12-09 16:42，原话：“按现有方案自动分批实施，遇到业务取舍再问我”
- 实施步骤：S1 做完 → S2 做完 → S3 做完 → S4 做完 → S5 做完 → S6 做完 → S7 做完 → S8 做完 → S9 做完 → S10 做完 → S11 做完 → S12 做完 → S13 做完 → S14 做完 → S15 做完 → S16 做完 → S24 做完 → S27 做完 → S28 做完 → S29 做完 → S30 做完 → S32 做完 → S33 做完 → S34 做完 → S35 做完 → S36 做完 → S37 做完 → S38 做完 → S39 做完 → S40 做完 → S41 做完 → S42 做完 → S43 做完 → S44 做完 → S45 做完 → S46 做完 → S47 做完 → S48 做完 → S49 做完 → S60 做完 → S61 做完 → S62 做完 → S63 做完 → S66 做完 → S71 做完 → S72 做完 → S73 做完 → S74 做完 → S75 做完 → S76 做完 → S77 做完 → S78 做完 → S79 做完 → S80 做完 → S81 做完 → S82 做完 → S83 做完 → S84 做完 → S85 做完 → S86 做完 → S87 做完 → S88 做完 → S89 做完

| 命令 | 状态 |
|---|---|
| `record` | 做完 |
| `clarify` | 做完 |
| `test-plan` | 做完 |
| `solution` | 做完 |
| `steps` | 做完 |
| `design-review` | 做完 |
| `build` | 做完 |
| `check` | 没开始 |
| `verify` | 没开始 |
| `impact` | 没开始 |
| `review` | 没开始 |
| `pr` | 没开始 |
| `ship` | 没开始 |
| `retro` | 没开始 |
| `archive` | 没开始 |
<!-- combo:progress:end -->

## 链接

- [2026-12-07 设计简化记录](design-simplification.md)：主会话删减重复约束、认证恢复与同步调度复杂度；当前尚未开始实施。

- PRD：docs/kylin/PRD-dsh-kylin-enterprise.md

## 需求变更记录

PRD 或需求改了，先在这里记一行，再从最早受影响的那个命令起重查。

| 日期 | 改了什么 | 影响到的需求 | 从哪个命令起重查 |
|---|---|---|---|
| 2026-11-19 | 澄清第一轮：需求方委托按开发方建议定下 32 个问题（见 questions.md），改写 R1、R3、R7、R8、R15、R20–R22、R27、R44、R49–R51、R74、R90、R93、R95，划掉 R86、R91，新增 R101–R112 | 上述各行 | 无（尚未开始测试计划） |
| 2026-11-19 | 澄清第二轮：需求方答复 Q10、Q23、Q24、Q28、Q40、Q41；划掉 R29、R31、R70、R71、R75、R92、R97，改写 R30、R72、R76、R90，新增 R113；不变约束第 4 条改为 R15 | 上述各行 | 无（尚未开始测试计划） |
| 2026-11-19 | 澄清第三轮：Q10 更正为内网走 HTTPS、信任系统证书库（恢复 R29，划掉 R113，新增 R114）；Q24 品牌名改为 JZ_Harness_Assistant（改 R90）；需求方确认复述 | R29、R90、R113、R114 | 无（尚未开始测试计划） |
| 2026-11-19 | 测试计划入口确认：Q42 定 `productName` 不变、只改显示名；Q43 把需求分成两批，第一批为核心闭环（见 requirements.md"交付批次"） | R90、R109；全部（排期） | 无（测试计划进行中，需求行未改） |
| 2026-11-20 | 测试计划答疑：Q49 定首次登录不预设模型、删除管理员默认模型和内嵌默认模型，所选模型下线后清空选择；Q50 定为打包工作流加回归检查 | R30、R50、R52；desktop-app 测试计划 | model-access、enterprise-server、app-boot、intranet-gateway 测试计划中涉及默认模型的用例要改写；desktop-app 补工作流回归用例 |
| 2026-11-20 | 测试计划答疑：Q44 退出登录不改变用户保存的模型选择；Q45、Q47 补单测，Q46 沿用已有 `verify-cordis-catalog` 门禁，Q48 改为 typecheck 检查 webworker 运行时的 `AppBootFace` | R51；account、model-access、app-boot、intranet-gateway、tool-execution 测试计划 | 新增 account-T45、T46，app-boot-T63，改写 model-access-T20 |
| 2026-12-07 | 设计评审答疑：Q51 明确严格按 R73 验收标准在交互式组合的 `tool-bash`/`tool-pwsh` 实现普通 Shell 命令逐次询问；补齐客户端首次改密用例 account-T47–T51、将 sessions-T15 转为必跑热重载并发单测，并按第一批（`S1–S71`）→ 第二批（`S72–S89`）重排步骤拓扑 | R6、R73、R96；全模块方案与步骤 | `design-review` 账本 `RL-1`–`RL-38` 修复并做 targeted 复审 |
| 2026-12-11 | 追加变更请求：企业网关访问方式由固定 IP+端口改为自建域名 `https://harness.jz/v1`（DNS → `10.128.4.9`）：客户端内嵌域名地址（零 IP 字面量）、内网 DNS A 记录、证书 SAN `DNS:harness.jz`（过渡期加 `IP:10.128.4.9`）、443 直绑或反代（SSE 不缓冲）、旧包经 `policy.yml` `lockedGatewayBase=https://harness.jz/v1` 迁移、DNS 失败诊断复用既有退避/缓存回退；详见 requirements.md 末节"变更请求（2026-12-11 追加）" | 新增 R115–R120；不动历史行 | 从 `solution` 起需为 R115–R120 补方案与用例（方案已追加 enterprise-server-D7、app-boot-D8、intranet-gateway-D7；前两者为部署/打包配置变更，intranet-gateway-D7 含两处小代码改动：`dsh-llm-intranet-sync` 新增 `INTRANET_DNS_RESOLUTION_FAILED` 错误分类、`ui-settings-intranet` 新增 DNS 诊断归类与 8 语言 `diagnosis.dns` 文案）；测试计划与 `trace build` 待补 |
| 2026-12-12 | 追加变更请求：纯内网离线 Docker 镜像包部署（零外网依赖）：`nginx:stable-alpine` 固定 `linux/amd64` digest 导出 `.tar`、`enterprise-server` 离线运行镜像（`node:24-slim` + 预构建产物与 Ant Design `static/`，零在线 `npm install`，入口脚本解析非通配容器 IPv4）、`docker-compose.yml`（nginx 443 TLS + SSE 无缓冲 + SQLite 持久卷）+ `load-and-deploy.sh` + `SHA256SUMS.txt`、纯中文离线部署指南（复用既有 `harness.jz` 证书/DNS 资产，构建机零残留容器）；需求方决定不做可选 caddy 备份路径（原拟 R125 取消，离线包不含 caddy 镜像与 `docker-compose.caddy.yml`）；详见 requirements.md 末节"变更请求（2026-12-12 追加）" | 新增 R121–R124；不动历史行 | 从 `solution` 起需为 R121–R124 补方案与用例（方案已追加 enterprise-server-D8，纯部署/打包交付物变更，`packages/` 与 `apps/` 无源码改动；`deploy/` 构建产物由并行工作流交付；部署指南见 `docs/kylin/enterprise-gateway-harness-jz.md` 离线部署章节）；测试计划与 `trace build` 待补 |
| 2026-12-12 | 追加变更请求：客户端产品文件与标识更名（`deepseek-harness` → `jz-harness`）：包文件名、DEB 包名、安装目录 `/opt/jz-harness` 与主可执行文件 `jz-harness.bin` 更名（R126），桌面入口/启动器/窗口标题/"关于"面板统一 `JZ Harness`（中文显示名 `机载Harness办公助手`）且内部技术标识（仓库、npm 作用域、`DSH_*`、`dsh` CLI、服务端镜像标签、`dsh://` 协议等）全部保留（R127），旧包（revision 6）升级到新包（revision 7+）的迁移指引（R128）；详见 requirements.md 末节"变更请求（2026-12-12 追加）——产品文件与标识更名" | 新增 R126–R128；不动历史行 | 从 `solution` 起需为 R126–R128 补方案与用例（方案已追加 desktop-app-D6；`apps/`、`packages/`、`scripts/` 源码改动由并行工作流交付；客户端升级说明见 `docs/kylin/enterprise-gateway-harness-jz.md` 升级章节）；测试计划与 `trace build` 待补 |
| 2026-12-12 | 评审修正与追加：按评审意见修正 R126–R128 表述使其与已实施代码一致（Linux `productName`/`executableName`/`StartupWMClass` 随更名一并更新为 DEB `jz-harness` / AppImage `jz-harness-appimage`；Electron `userData` 取自包名 `@deepseek-ai/dsh-desktop` 保持不变，`~/.dsh` 核心数据与窗口状态均不重置；语音模型缓存与便携数据回退目录随更名迁移，AppImage"添加到应用菜单"自动清理旧 `deepseek-harness-appimage.desktop`），并新增 R129 记录手动 GitHub Release 重发布工作流 `.github/workflows/publish-release-artifacts.yml`（校验输入、逐架构核对 `kylin-build.json` `sourceCommit` 与 `SHA256SUMS` 后发布 6 个 `jz-harness*` 包） | 修正 R126–R128 行文；新增 R129；不动历史编号 | 从 `solution` 起需为 R129 补方案与用例（工作流已由并行工作流交付）；测试计划与 `trace build` 待补 |
