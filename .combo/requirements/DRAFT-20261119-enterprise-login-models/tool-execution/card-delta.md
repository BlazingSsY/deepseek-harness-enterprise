# 卡片改动 —— tool-execution

## ADDED: 决定

### 2026-11-19 发布的组合里拿不到 danger-full-access

桌面、Web、headless 组合中，环境变量、`--permission-mode`、`/permission` 命令、界面预设、bash/pwsh/PTC 工具提权、插件管理工具申请、子 agent 继承都拿不到它；SDK 和 `sdk-minimal` 不对外发布，不改（Q36，R74）。状态：已定，待实现

### 2026-11-19 沙箱沿用旧版本打包方案，不随包带 bwrap

安装包不附带 `bwrap`；本机沙箱沿用现有探测顺序：系统 `PATH` 中的 `bwrap`，没有时用 Landlock，都不可用时拒绝执行（`packages/sandbox/sandbox-local/src/index.ts:69-75,161`）。SSH 远端不变（Q28、Q38，R72）。状态：已定
