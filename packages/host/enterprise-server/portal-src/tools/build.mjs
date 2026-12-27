/**
 * Build the enterprise portal directly into packages/host/enterprise-server/portal-static/ (fully offline):
 *   <outDir>/index.html
 *   <outDir>/{portal.js, portal.css, logos/avic-logo.png, fonts/*.woff2, fonts/LICENSES/*}
 *
 * Optional flags:
 *   --out-dir <dir>     override output directory (default: ../portal-static)
 *   --preview <file>    also emit a self-contained single-file preview HTML to <file>
 *
 * Fonts come from portal-src/fonts/ (run `node tools/build-fonts.mjs` first when copy or glyph set changes).
 * Usage: node packages/host/enterprise-server/portal-src/tools/build.mjs
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PORTAL_STATIC, ROOT, createConfig, loadToolchain } from '../vite.config.mjs'

function parseBuildArgs(argv) {
  const opts = { outDir: PORTAL_STATIC, previewFile: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = resolve(argv[i + 1])
      i += 1
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = resolve(arg.slice('--out-dir='.length))
    } else if (arg === '--preview' && argv[i + 1]) {
      opts.previewFile = resolve(argv[i + 1])
      i += 1
    } else if (arg.startsWith('--preview=')) {
      opts.previewFile = resolve(arg.slice('--preview='.length))
    } else {
      throw new Error('unknown option: ' + arg)
    }
  }
  return opts
}

const CLI = parseBuildArgs(process.argv.slice(2))
const TITLE = '机载Harness办公助手 · 企业内网门户'
const DESCRIPTION = '机载Harness办公助手 V0.2.1 企业内网版：软件说明、功能介绍、运行环境、Windows版 / 信创 x86 架构 / 信创 arm64 架构客户端下载、技能与插件生态与安装手册。'
const OUT_DIR = CLI.outDir
const FONTS = join(ROOT, 'fonts')
/** Faces worth preloading in production (hero headline + body copy). */
const PRELOAD = ['inter-600.woff2', 'inter-400.woff2', 'noto-sans-sc-400.woff2']

function loadFaces() {
  const file = join(FONTS, 'fonts.json')
  if (!existsSync(file)) throw new Error('fonts/fonts.json missing: run node tools/build-fonts.mjs')
  return JSON.parse(readFileSync(file, 'utf8')).faces
}

/**
 * One @font-face per static weight. Chromium 83–92 rules: single integer font-weight, quoted
 * format('woff2'), no size-adjust / *-override / font-palette / tech() / font-variation-settings.
 */
function fontFaceCss(faces, srcFor, display) {
  return faces.map(f => '@font-face{font-family:\'' + f.family + '\';font-style:normal;font-weight:' + f.weight +
    ';font-display:' + display + ';src:url(' + srcFor(f) + ") format('woff2');}").join('\n') + '\n'
}

function page({ head, body, mode }) {
  return `<!doctype html>
<html lang="zh-CN"${mode === 'preview' ? ' data-portal-mode="preview"' : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${DESCRIPTION}">
<meta name="color-scheme" content="light">
<title>${TITLE}</title>
${head}
</head>
<body>
<div id="root"></div>
<noscript><p>请启用浏览器脚本以使用客户端下载中心；如无法启用，请联系所属单位管理员获取安装包。</p></noscript>
${body}
</body>
</html>
`
}

const { vite, pluginReact } = await loadToolchain()
const started = Date.now()
const faces = loadFaces()

// ── production (portal-static) ────────────────────────────────────────────────
mkdirSync(OUT_DIR, { recursive: true })
for (const name of ['portal.js', 'portal.css', 'index.html']) rmSync(join(OUT_DIR, name), { force: true })
rmSync(join(OUT_DIR, 'logos'), { recursive: true, force: true })
await vite.build(createConfig('production', pluginReact, OUT_DIR))
const prodCss = readFileSync(join(OUT_DIR, 'portal.css'), 'utf8')
writeFileSync(join(OUT_DIR, 'portal.css'), fontFaceCss(faces, f => '"/portal-assets/fonts/' + f.file + '"', 'swap') + prodCss)
rmSync(join(OUT_DIR, 'fonts'), { recursive: true, force: true })
mkdirSync(join(OUT_DIR, 'fonts'), { recursive: true })
for (const f of faces) copyFileSync(join(FONTS, f.file), join(OUT_DIR, 'fonts', f.file))
if (existsSync(join(FONTS, 'LICENSES'))) {
  mkdirSync(join(OUT_DIR, 'fonts', 'LICENSES'), { recursive: true })
  for (const name of readdirSync(join(FONTS, 'LICENSES'))) copyFileSync(join(FONTS, 'LICENSES', name), join(OUT_DIR, 'fonts', 'LICENSES', name))
}
writeFileSync(join(OUT_DIR, 'index.html'), page({
  mode: 'production',
  head: [
    '<link rel="icon" type="image/png" href="/portal-assets/logos/avic-logo.png">',
    ...PRELOAD.map(f => `<link rel="preload" href="/portal-assets/fonts/${f}" as="font" type="font/woff2" crossorigin>`),
    '<link rel="stylesheet" href="/portal-assets/portal.css">',
    '<script defer src="/portal-assets/portal.js"></script>',
  ].join('\n'),
  body: '',
}))

// ── optional single-file preview (only when --preview <file> is passed) ───────
if (CLI.previewFile) {
  const tmp = mkdtempSync(join(tmpdir(), 'portal-preview-'))
  try {
    await vite.build(createConfig('preview', pluginReact, tmp))
    const js = readFileSync(join(tmp, 'portal.js'), 'utf8').replace(/<\/script/gi, '<\\/script')
    const css = readFileSync(join(tmp, 'portal.css'), 'utf8')
    const fontCss = fontFaceCss(faces, f => '"data:font/woff2;base64,' + readFileSync(join(FONTS, f.file)).toString('base64') + '"', 'block')
    const favicon = 'data:image/png;base64,' + readFileSync(join(ROOT, 'assets', 'avic-logo.png')).toString('base64')
    mkdirSync(dirname(CLI.previewFile), { recursive: true })
    writeFileSync(CLI.previewFile, page({
      mode: 'preview',
      head: `<link rel="icon" type="image/png" href="${favicon}">\n<style>\n${fontCss}${css.replace(/<\/style/gi, '<\\/style')}\n</style>`,
      body: `<script>\n${js}\n</script>`,
    }))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const list = (dir, prefix) => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) list(full, prefix + name + '/')
    else console.log((prefix + name).padEnd(56), (st.size / 1024).toFixed(1).padStart(9), 'KiB')
  }
}
list(OUT_DIR, 'portal-static/')
if (CLI.previewFile) {
  console.log(CLI.previewFile.padEnd(56), (statSync(CLI.previewFile).size / 1024).toFixed(1).padStart(9), 'KiB')
}
console.log('built in', Date.now() - started, 'ms')
