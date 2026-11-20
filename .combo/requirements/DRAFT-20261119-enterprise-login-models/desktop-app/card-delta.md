# 卡片改动 —— desktop-app

## ADDED: 决定

### 2026-11-19 只改用户看得到的品牌

改窗口标题、菜单与对话框文案、托盘、"关于"、`.desktop` 显示名、Web 标题；安装路径 `/opt/DeepSeek Harness`、`StartupWMClass`、`dsh://` 协议、数据目录、内部标识和命令行帮助都不改，已装用户无需迁移（Q30、Q39，R90、R109）。状态：已定，待实现

### 2026-11-19 许可声明随包附带，原生"关于"面板指向它

安装包内附带 `THIRD_PARTY_NOTICES.md`；原生"关于"面板显示上游版权、MIT 许可和许可文件位置，不新做关于页（Q29，R75、R93）。状态：已定，待实现

### 2026-11-19 内嵌配置在打包时注入，来源可以是本地文件或 CI 变量

Linux 打包新增注入步骤，写进 `extraResources`；本地配置文件不提交仓库；两者都有时以 CI 变量为准（Q11、Q27，R106）。内置 key 能从安装包中解出，靠多把 key 并存来更换（Q5）。状态：已定，待实现

### 2026-11-19 品牌名为"JZ_Harness_Assistant"，图标不改

用户看得到的品牌名改为需求方给定的名称，图标沿用现有图标；不随包附带 `bwrap`，沿用旧版本打包方案（Q24、Q28，R90、R109）。状态：已定

### 2026-11-19 `productName` 保持不变，品牌只改显示名

`apps/desktop/electron-builder.yml` 的 `productName` 仍为 `DeepSeek Harness`，因为 Electron 按它决定用户数据目录，改了会让已装用户丢失数据（R109）；窗口、菜单、托盘、关于、`.desktop` 显示名和 Web 标题显示 JZ_Harness_Assistant（Q42，R90）。状态：已定，第二批实现
