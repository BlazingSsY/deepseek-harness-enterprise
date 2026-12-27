# Enterprise Portal Source (`portal-src`)

English | [中文](README.zh.md)

Source files and offline build tooling for the enterprise intranet portal served by `@deepseek-ai/dsh-enterprise-server` at `/` and `/ecosystem`. Static assets are built directly into `../portal-static/` and served under `/portal-assets/*`.

The portal is written in React 18 without UI component libraries (`antd` or `@ant-design/*`), targets Chromium 83–92 (`chrome83`, including QiAnXin Trusted Browser), and runs fully offline with static WOFF2 font subsets.

## Views & Modules

| View / Section | File | Description |
| --- | --- | --- |
| Home (`/`) | `Header.jsx` | Sticky top bar with AVIC logo, section links, and admin console entry |
| Home (`/`) | `Hero.jsx` | Product overview, OS-matched primary download action, and detection summary |
| Home (`/`) | `Features.jsx` | Core capability overview cards |
| Home (`/`) | `Environment.jsx` | Supported runtime environment matrix with active terminal highlight |
| Home (`/`) | `Downloads.jsx` | Client installer catalog for Windows and Xinchuang (`x86` / `arm64`) with SHA-256 copy |
| Home (`/`) | `Manual.jsx` | Installation manual tabs with copyable command strips |
| Ecosystem (`/ecosystem`) | `Ecosystem.jsx` | Standalone skills and plugin ecosystem view |

## Fonts

All shipped fonts are static WOFF2 subsets under `SIL OFL 1.1` (licenses in `fonts/LICENSES/`). Each weight emits a single `@font-face` rule with an integer `font-weight` and quoted `format('woff2')` without variable-font syntax or Chromium 92-unsupported descriptors.

| CSS Family | Source (`SIL OFL 1.1`) | Weights | Files |
| --- | --- | --- | --- |
| `Inter` | `rsms/inter` v4.1 static TTF | 400 / 500 / 600 / 700 | `fonts/inter-{400,500,600,700}.woff2` |
| `Portal Sans SC` | `Noto Sans SC` (`NotoSansSC-VF.ttf`, pinned to static instances) | 400 / 500 / 600 / 700 | `fonts/noto-sans-sc-{400,500,600,700}.woff2` |
| `JetBrains Mono` | `JetBrains/JetBrainsMono` static TTF | 400 / 500 | `fonts/jetbrains-mono-{400,500}.woff2` |

`fonts/fonts.json` records the manifest of generated WOFF2 faces, sizes, and table counts, and `fonts/LICENSES/` contains `OFL-Inter.txt`, `OFL-JetBrainsMono.txt`, and `OFL-NotoSansSC.txt`.

## Directory Layout

| Path | Purpose |
| --- | --- |
| `app/` | React 18 source (`Portal.jsx`, `Header.jsx`, `Hero.jsx`, `Features.jsx`, `Environment.jsx`, `Downloads.jsx`, `Ecosystem.jsx`, `Manual.jsx`, `catalog.js`, `clipboard.js`, `icons.jsx`, `main.jsx`, `marks.jsx`, `preview.jsx`, `ui.jsx`, and `portal.css`) |
| `assets/avic-logo.png` | AVIC graphic logo embedded into the portal assets |
| `fonts/` | Static WOFF2 files, `fonts.json` manifest, and `LICENSES/` |
| `vite.config.mjs` | Offline Vite configuration resolving dependencies from `packages/host/enterprise-server/node_modules` targeting `chrome83` |
| `../portal-static/` | Build output directory (`index.html`, `portal.js`, `portal.css`, `logos/avic-logo.png`, `fonts/*.woff2`, `fonts/LICENSES/*`) |
| `tools/build.mjs` | Builds `../portal-static/` (supports `--out-dir <dir>` and optional `--preview <file>`) |
| `tools/build-fonts.mjs` | Repeatable static WOFF2 font builder invoking `tools/build_fonts.py` |
| `tools/build_fonts.py` | `fonttools` + `brotli` subsetting and static instancing script called by `build-fonts.mjs` |
| `tools/check-detect.mjs` | Unit checks for UA detection (including QiAnXin Trusted Browser), manifest normalization, and naming rules |
| `tools/check-glyphs.mjs` | Gate parsing actual WOFF2 `cmap` tables to ensure all characters in `app/**` and `admin-ui/src/**` are covered |
| `tools/scan-compat.mjs` | Release gate for Chromium 83–92 compatibility, static WOFF2 tables, air-gap/CSP rules, and copy constraints |
| `tools/woff2-inspect.mjs` | Pure Node WOFF2 table directory parser used by the font and compatibility gates |

## Build & Verify

Run from the `enterprise` workspace root (rebuild fonts with `build-fonts.mjs` only when copy or glyph coverage changes; requires Python with `fonttools` + `brotli` and source TTF/license files documented in `tools/build-fonts.mjs`):

```powershell
node packages/host/enterprise-server/portal-src/tools/build.mjs
node packages/host/enterprise-server/portal-src/tools/build-fonts.mjs
node packages/host/enterprise-server/portal-src/tools/scan-compat.mjs
node packages/host/enterprise-server/portal-src/tools/check-detect.mjs
node packages/host/enterprise-server/portal-src/tools/check-glyphs.mjs
```

Pass `--preview <file>` to `tools/build.mjs` only when you need a temporary single-file HTML preview outside the repository.
