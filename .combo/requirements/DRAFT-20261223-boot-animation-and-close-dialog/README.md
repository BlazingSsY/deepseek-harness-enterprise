# DRAFT-20261223 全6端启动动画、关窗弹窗、界面风格重塑与去品牌统一改造

<!-- combo:state
{
  "schema": 1,
  "id": "DRAFT-20261223",
  "slug": "boot-animation-and-close-dialog",
  "title": "全6端启动动画、关窗弹窗、界面风格重塑与去品牌统一改造",
  "language": "zh-CN",
  "flow": "medium",
  "mode": "step",
  "phase": "development",
  "commands": {
    "record": "done",
    "clarify": "done",
    "test-plan": "done",
    "solution": "done",
    "steps": "done",
    "design-review": "done",
    "build": "in-progress"
  },
  "next": "build",
  "modules": [
    "client-ui",
    "desktop-app"
  ],
  "approvals": {
    "first": {
      "at": "2026-12-23T17:54:21+07:00",
      "quote": "用户直通授权：找到根因后不要中途回传等待确认，直接派发任务全部修复验收完成后再统一回传（同意 / 开始）"
    },
    "second": {
      "at": "2026-12-23T17:54:23+07:00",
      "quote": "用户直通授权：找到根因后不要中途回传等待确认，直接派发任务全部修复验收完成后再统一回传（同意 / 开始）"
    },
    "auto": {
      "at": "2026-12-23T17:54:24+07:00",
      "quote": "用户直通授权：找到根因后不要中途回传等待确认，直接派发任务全部修复验收完成后再统一回传（同意 / 开始）"
    }
  },
  "skipped": [],
  "recheck": null,
  "branch": "feat/boot-animation-and-close-dialog",
  "base_commit": "d49386470faaef9c7acf31e851a8b2faa6bd0ba0",
  "baseline_snapshot": null,
  "prd": "owner-handoff-msg_f744ef8c6e88+msg_66223bc07ff1",
  "created": "2026-12-23T16:50:00+07:00",
  "updated": "2026-12-23T17:54:28+07:00"
}
-->

<!-- combo:progress:begin （由 combo 生成，别手改） -->
## 进度

- 流程：`medium`（中等需求）；模式：step
- 阶段：开发；下一步：`build`
- 第一次确认：2026-12-23 17:54，原话：“用户直通授权：找到根因后不要中途回传等待确认，直接派发任务全部修复验收完成后再统一回传（同意 / 开始）”
- 第二次确认：2026-12-23 17:54，原话：“用户直通授权：找到根因后不要中途回传等待确认，直接派发任务全部修复验收完成后再统一回传（同意 / 开始）”
- auto 批准：2026-12-23 17:54，原话：“用户直通授权：找到根因后不要中途回传等待确认，直接派发任务全部修复验收完成后再统一回传（同意 / 开始）”
- 实施步骤：S1 没开始 → S2 没开始 → S3 没开始 → S4 没开始 → S5 没开始 → S6 没开始 → S7 没开始 → S8 没开始 → S9 没开始

| 命令 | 状态 |
|---|---|
| `record` | 做完 |
| `clarify` | 做完 |
| `test-plan` | 做完 |
| `solution` | 做完 |
| `steps` | 做完 |
| `design-review` | 做完 |
| `build` | 在做 |
| `check` | 没开始 |
| `verify` | 没开始 |
| `review` | 没开始 |
| `pr` | 没开始 |
<!-- combo:progress:end -->

## 链接

- 任务来源 1（前序）：`msg_f744ef8c6e88`（全 6 端启动加载动画 + 麒麟/Win7 关窗选择弹窗统一修复）
- 任务来源 2（追加）：`msg_66223bc07ff1`（客户端整体界面风格重塑、6 大基础设置内化、统一机载蓝 `#0081cc` 与全量清除第三方品牌/吉祥物/GitHub 痕迹）
- 离线预览页（开发期产出，不入 git）：`.agent-local/boot-animation-preview.html`

## 需求变更记录

PRD 或需求改了，先在这里记一行，再从最早受影响的那个命令起重查。

| 日期 | 改了什么 | 影响到的需求 | 从哪个命令起重查 |
|---|---|---|---|
| 2026-12-23 | 追加客户端界面风格重塑、6 大基础设置内化、统一机载蓝 `#0081cc` 与全量去第三方品牌/吉祥物/GitHub 痕迹，与前序两项修复合并规划 | R1、R2、R9、R10–R15 | `record`（设计尚未进评审，一步融合重写） |
