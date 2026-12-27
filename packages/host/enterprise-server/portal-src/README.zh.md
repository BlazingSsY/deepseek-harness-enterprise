# 企业内网门户源码（`portal-src`）

[English](README.md) | 中文

`@deepseek-ai/dsh-enterprise-server` 在 `/` 与 `/ecosystem` 提供的企业内网门户源码与离线构建工具。构建产物直接输出到 `../portal-static/`，并由服务端挂载到 `/portal-assets/*`。

门户基于 React 18 编写，不依赖 `antd` 或 `@ant-design/*` 等 UI 组件库，构建目标为 Chromium 83–92（`chrome83`，含奇安信可信浏览器），使用静态 WOFF2 字体子集，全链路离线运行。

## 页面与模块

| 页面 / 区域 | 文件 | 说明 |
| --- | --- | --- |
| 首页（`/`） | `Header.jsx` | 吸顶顶栏，含 AVIC 图形标、页面锚点与管理后台入口 |
| 首页（`/`） | `Hero.jsx` | 产品简介、按终端匹配的主下载操作与识别提示 |
| 首页（`/`） | `Features.jsx` | 核心功能卡片区 |
| 首页（`/`） | `Environment.jsx` | 运行环境规格表，高亮当前终端列 |
| 首页（`/`） | `Downloads.jsx` | Windows 与信创（`x86` / `arm64`）客户端下载及 SHA-256 复制 |
| 首页（`/`） | `Manual.jsx` | 安装说明页签与可复制命令条 |
| 生态页（`/ecosystem`） | `Ecosystem.jsx` | 独立的技能与插件生态页面 |

## 字体

随产物分发的字体均为 `SIL OFL 1.1` 许可的静态 WOFF2 子集（许可证见 `fonts/LICENSES/`）。每个字重单独生成一条 `@font-face` 规则，使用单一整数 `font-weight` 与带引号的 `format('woff2')`，不使用可变字体语法及 Chromium 92 不支持的描述符。

| CSS 族名 | 来源（`SIL OFL 1.1`） | 字重 | 文件 |
| --- | --- | --- | --- |
| `Inter` | `rsms/inter` v4.1 静态 TTF | 400 / 500 / 600 / 700 | `fonts/inter-{400,500,600,700}.woff2` |
| `Portal Sans SC` | `Noto Sans SC`（`NotoSansSC-VF.ttf`，固定为静态实例） | 400 / 500 / 600 / 700 | `fonts/noto-sans-sc-{400,500,600,700}.woff2` |
| `JetBrains Mono` | `JetBrains/JetBrainsMono` 静态 TTF | 400 / 500 | `fonts/jetbrains-mono-{400,500}.woff2` |

`fonts/fonts.json` 记录已生成 WOFF2 字体的清单、体积与表数量，`fonts/LICENSES/` 包含 `OFL-Inter.txt`、`OFL-JetBrainsMono.txt` 与 `OFL-NotoSansSC.txt`。

## 目录结构

| 路径 | 用途 |
| --- | --- |
| `app/` | React 18 源码（`Portal.jsx`、`Header.jsx`、`Hero.jsx`、`Features.jsx`、`Environment.jsx`、`Downloads.jsx`、`Ecosystem.jsx`、`Manual.jsx`、`catalog.js`、`clipboard.js`、`icons.jsx`、`main.jsx`、`marks.jsx`、`preview.jsx`、`ui.jsx` 与 `portal.css`） |
| `assets/avic-logo.png` | 门户使用的 AVIC 图形标 |
| `fonts/` | 静态 WOFF2 字体、`fonts.json` 清单与 `LICENSES/` |
| `vite.config.mjs` | 离线 Vite 配置，从 `packages/host/enterprise-server/node_modules` 解析依赖并面向 `chrome83` 构建 |
| `../portal-static/` | 构建输出目录（`index.html`、`portal.js`、`portal.css`、`logos/avic-logo.png`、`fonts/*.woff2`、`fonts/LICENSES/*`） |
| `tools/build.mjs` | 构建产物到 `../portal-static/`（支持 `--out-dir <dir>` 与可选 `--preview <file>`） |
| `tools/build-fonts.mjs` | 可重复执行的静态 WOFF2 字体构建入口，内部调用 `tools/build_fonts.py` |
| `tools/build_fonts.py` | 由 `build-fonts.mjs` 调用的 `fonttools` + `brotli` 子集化与静态实例化脚本 |
| `tools/check-detect.mjs` | UA 识别（含奇安信可信浏览器）、清单规范化与命名规则检查 |
| `tools/check-glyphs.mjs` | 解析 WOFF2 实际 `cmap` 表，确认 `app/**` 与 `admin-ui/src/**` 字符均已覆盖 |
| `tools/scan-compat.mjs` | Chromium 83–92 兼容性、静态 WOFF2 表结构、离线/CSP 与文案规范门禁 |
| `tools/woff2-inspect.mjs` | 供字体与兼容门禁使用的纯 Node WOFF2 表目录解析器 |

## 构建与校验

在 `enterprise` 仓库根目录执行（仅在文案或字形范围变化时执行 `build-fonts.mjs` 重建字体；需要安装 `fonttools` + `brotli` 的 Python 环境及 `tools/build-fonts.mjs` 头部说明的源 TTF/许可证文件）：

```powershell
node packages/host/enterprise-server/portal-src/tools/build.mjs
node packages/host/enterprise-server/portal-src/tools/build-fonts.mjs
node packages/host/enterprise-server/portal-src/tools/scan-compat.mjs
node packages/host/enterprise-server/portal-src/tools/check-detect.mjs
node packages/host/enterprise-server/portal-src/tools/check-glyphs.mjs
```

仅当需要在仓库外生成临时单文件 HTML 预览页时，再向 `tools/build.mjs` 传入 `--preview <file>`。
