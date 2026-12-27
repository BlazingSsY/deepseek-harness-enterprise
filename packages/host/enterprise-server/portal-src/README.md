# 门户首页设计稿 V4（需求 7 · Phase 1 · 简洁稳重的企业门户风格 · 离线静态 WebFont）

V4 按业主意见重做：去掉蓝图网格、角标、英文眉标、伪编号、示意窗口与深色终端块，页面文案全部按任务锁定稿逐字呈现（约为 V3 字数的三分之一）。

用任意本地浏览器双击打开 `portal-preview.html` 即可（`file:///`，无需联网）。这是一个单文件：样式、脚本、AVIC 图形标和 10 个静态 WOFF2 字体全部以 Base64 内嵌，因此在 `file://` 下也能显示正确字体，不会回退到系统雅黑。

右下角是「设计预览调试栏」，可在以下状态之间切换；点 × 可关闭，之后通过右下角圆形按钮重新打开：

- 终端系统：自动识别 / Windows版 / 信创 x86 架构 / 信创 arm64 架构 / 其他系统（三种终端均模拟奇安信可信浏览器的 UA）
- `./downloads/` 状态：6 包已就位 / 部分就位（含「校验值计算中」示例）/ 尚未上传 / 服务异常

也可以通过链接直接打开指定状态，例如 `portal-preview.html#os=kylin-arm64&mount=none`；追加 `&bar=0` 可隐藏调试栏。

## 页面模块

| 锚点 | 模块 | 版式 |
| --- | --- | --- |
| `#overview` | ① 产品简介 | 64px 白色吸顶顶栏（AVIC 图形标 + 名称、五个锚点、描边 `管理后台`）；居中 Hero：版本徽标、标题、一句话简介、按终端匹配的主下载按钮 + `查看全部版本` / `安装说明`、一行识别提示 |
| `#features` | ② 核心功能 | 3×2 等高白卡：蓝色描边图标 + 标题 + 一句说明 |
| `#environment` | ③ 运行环境 | 一张 4 列规格表，当前终端列带 `当前终端` 标记 |
| `#downloads` | ④ 客户端下载 | 平台筛选分段控件，3 组共 6 张紧凑卡片（标题、类型标签、下载按钮、文件名 · 大小 · 版本、单行 SHA-256 + 复制）；推荐安装包为 1.5px 蓝框 + `当前系统推荐`；未上传 / 服务异常时显示一条提示 |
| `#manual` | ⑤ 安装说明 | 4 个下划线页签，每页 3 步，命令为浅灰单行命令条 + `复制命令` |

## 字体

| 族名（CSS） | 来源（SIL OFL 1.1） | 字重 | 用途 |
| --- | --- | --- | --- |
| `Plus Jakarta Sans` | google/fonts 可变字体，固定为静态实例 | 400 / 500 / 600 / 700 | 拉丁字母、数字、版本号与指标，位于 `font-family` 首位 |
| `Portal Sans SC` | Windows 自带 `NotoSansSC-VF.ttf`，固定为静态实例 | 400 / 500 / 600 / 700 | 中文：门户全部用字 + 3,755 个 GB2312 一级常用汉字 + 标点 |
| `JetBrains Mono` | JetBrains 官方静态 TTF | 400 / 500 | 文件名、SHA-256、命令 |

每个字重各一条 `@font-face`，`font-weight` 为单一整数，`format('woff2')` 带引号；不使用可变字体语法，也不使用 Chromium 92 不支持的描述符。

## 文件

| 路径 | 用途 |
| --- | --- |
| `app/` | React 源码（`Portal.jsx` 组合页面；`catalog.js` 维护平台、安装包、UA 与奇安信可信浏览器识别；`icons.jsx` 为自绘图标；`portal.css` 为全部样式）。不依赖 antd 或 `@ant-design/*` |
| `assets/avic-logo.png` | 纯 AVIC 图形标（192×192） |
| `fonts/` | 静态 WOFF2 字体、`fonts.json` 清单与 `LICENSES/` |
| `vite.config.mjs` | 离线 Vite 配置：依赖从 `packages/host/enterprise-server/node_modules` 解析，目标为 `chrome83` |
| `tools/build-fonts.mjs` + `tools/build_fonts.py` | 可重复执行的字体子集化与静态实例化（需要临时 venv：`fonttools` + `brotli`） |
| `tools/build.mjs` | 一次构建生产产物与单文件预览页（约 2 秒） |
| `production/` | Phase 2 直接使用的产物：`portal-index.html` 和 `portal-assets/`（`portal.js`、`portal.css`、`logos/`、`fonts/`） |
| `tools/scan-compat.mjs` | 门禁：Chromium 83–92 兼容、静态 WOFF2 校验、离线无外链、CSP、文案红线 |
| `tools/woff2-inspect.mjs` | 纯 Node 的 WOFF2 表目录解析器（供门禁使用） |
| `tools/check-detect.mjs` | UA 识别（含奇安信可信浏览器）、清单规范化、`win(?:dows|7)` 双前缀与命名红线单元检查 |
| `tools/shot.ps1`、`tools/crop.ps1` | 无头 Edge 截图；截图前校验 10 个字体均已加载 |
| `screens/` | `desktop.png`、`c-hero.png`、`c-features-env.png`、`c-cards.png`、`c-manual.png`、`c-none.png` |
| `SERVER_INTEGRATION_PLAN.md` | Phase 2 服务端集成蓝图 |
| `tools/check-glyphs.mjs` | 门禁：解析 WOFF2 实际 `cmap`，确认 `app/**` 用到的每个字符都在字体子集中 |
| `_archive-v3-blueprint/`、`_archive-v2-antd/`、`_archive-v1-html/` | 已被否决的 V3（蓝图风格）、V2（Ant Design）与 V1（纯 HTML）留档，不参与构建与门禁 |

## 重新构建与验证

```powershell
# 仅在文案新增字符时需要重建字体（先准备临时 venv，用完删除）
python -m venv "$env:TEMP\portal-font-venv"
& "$env:TEMP\portal-font-venv\Scripts\python.exe" -m pip install fonttools brotli
#   并把 PlusJakartaSans-VF.ttf、JetBrainsMono-Regular/Medium.ttf 及许可证放入 $env:TEMP\portal-font-venv\src
node tools/build-fonts.mjs
Remove-Item -Recurse -Force "$env:TEMP\portal-font-venv"

node tools/build.mjs
node tools/scan-compat.mjs     # 须输出 COMPAT + FONT + COPY GATE: PASS (0 hits)
node tools/check-detect.mjs    # 须输出 check-detect: PASS
node tools/check-glyphs.mjs    # 须输出 GLYPH GATE: PASS (0 missing)
powershell -File tools/shot.ps1 -Name desktop -Query "os=windows-x64&mount=all"
```
