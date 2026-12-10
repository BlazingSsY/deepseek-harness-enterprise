# 卡片改动 —— tool-execution

## ADDED: 决定

### 2026-11-19 发布的组合里拿不到 danger-full-access

桌面、Web、headless 组合中，环境变量、`--permission-mode`、`/permission` 命令、界面预设、bash/pwsh/fs/PTC 工具提权、插件管理工具申请、子 agent 继承及历史 v4 会话 JSONL 恢复（执行源头运行时钳制）都拿不到它；SDK 和 `sdk-minimal` 不对外发布，不改（Q36，R74）。状态：已定，待实现

### 2026-12-07 交互式发布组合普通 Shell 命令逐次询问

严格按 R73 验收标准，桌面与 Web 交互式组合为 `tool-bash` 与 `tool-pwsh` 开启 `requireApprovalPerCommand: true`，在 `workspace-write` + `ask` 默认预设下执行普通 Shell 命令前逐次弹出用户审批，批准后在沙箱内执行（Q51，R73）。状态：已定，待实现

### 2026-11-19 沙箱沿用旧版本打包方案，不随包带 bwrap

安装包不附带 `bwrap`；本机沙箱沿用现有探测顺序：系统 `PATH` 中的 `bwrap`，没有时用 Landlock，都不可用时拒绝执行（`packages/sandbox/sandbox-local/src/index.ts:69-75,161`）。SSH 远端不变（Q28、Q38，R72）。状态：已定
