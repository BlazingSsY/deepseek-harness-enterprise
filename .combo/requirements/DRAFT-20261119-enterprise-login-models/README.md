# DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期）

<!-- combo:state
{
  "schema": 1,
  "id": "DRAFT-20261119",
  "slug": "enterprise-login-models",
  "title": "企业内网统一登录、后台服务与模型自动接入（一期）",
  "language": "zh-CN",
  "flow": "large",
  "mode": "manual",
  "phase": "design",
  "commands": {
    "record": "done",
    "clarify": "done",
    "test-plan": "done",
    "solution": "done",
    "steps": "done",
    "design-review": "in-progress"
  },
  "next": "design-review",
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
    "second": null,
    "auto": null
  },
  "skipped": [],
  "recheck": null,
  "branch": null,
  "base_commit": null,
  "baseline_snapshot": null,
  "prd": "docs/kylin/PRD-dsh-kylin-enterprise.md",
  "created": "2026-11-19T01:10:53+09:00",
  "updated": "2026-11-20T22:47:38+09:00"
}
-->

<!-- combo:progress:begin （由 combo 生成，别手改） -->
## 进度

- 流程：`large`（大项目）；模式：manual
- 阶段：设计；下一步：`design-review`
- 第一次确认：2026-11-19 21:27，原话：“3, Confirmed correct, yes”
- 第二次确认：还没有
- 实施步骤：S1 没开始 → S2 没开始 → S3 没开始 → S4 没开始 → S5 没开始 → S6 没开始 → S7 没开始 → S8 没开始 → S9 没开始 → S10 没开始 → S11 没开始 → S12 没开始 → S13 没开始 → S14 没开始 → S15 没开始 → S16 没开始 → S17 没开始 → S18 没开始 → S19 没开始 → S20 没开始 → S21 没开始 → S22 没开始 → S23 没开始 → S24 没开始 → S25 没开始 → S26 没开始 → S27 没开始 → S28 没开始 → S29 没开始 → S30 没开始 → S31 没开始 → S32 没开始 → S33 没开始 → S34 没开始 → S35 没开始 → S36 没开始 → S37 没开始 → S38 没开始 → S39 没开始 → S40 没开始 → S41 没开始 → S42 没开始 → S43 没开始 → S44 没开始 → S45 没开始 → S46 没开始 → S47 没开始 → S48 没开始 → S49 没开始 → S50 没开始 → S51 没开始 → S52 没开始 → S53 没开始 → S54 没开始 → S55 没开始 → S56 没开始 → S57 没开始 → S58 没开始 → S59 没开始 → S60 没开始 → S61 没开始 → S62 没开始 → S63 没开始 → S64 没开始 → S65 没开始 → S66 没开始 → S67 没开始 → S68 没开始

| 命令 | 状态 |
|---|---|
| `record` | 做完 |
| `clarify` | 做完 |
| `test-plan` | 做完 |
| `solution` | 做完 |
| `steps` | 做完 |
| `design-review` | 在做 |
| `build` | 没开始 |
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
