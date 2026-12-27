/**
 * Release gate for the v3 portal deliverables. Exit 1 on any hit.
 *
 *  A. Chromium 83–92 compatibility (奇安信可信浏览器, Chrome 92)
 *     JS : .toSorted( .toReversed( .toSpliced( .at( Object.hasOwn structuredClone Promise.withResolvers
 *          URL.canParse .findLast( Object/Map.groupBy .replaceAll( Promise.any( WeakRef logical assignment
 *          (||= &&= ??=) class static blocks, top-level await, eval / new Function (CSP).
 *     CSS: :has( color-mix( light-dark( @layer @container :is( :where( :focus-visible subgrid dvh/svh/lvh
 *          @import, logical properties (margin/padding/border/inset-inline/-block), `inset:` shorthand,
 *          aspect-ratio, flexbox `gap` (hand-written CSS + bundle), unquoted format(woff2), variable
 *          font-weight ranges, font-variation-settings, size-adjust, ascent/descent/line-gap-override,
 *          font-palette, tech(.
 *  B. Fonts: every fonts/*.woff2 and production/portal-assets/fonts/*.woff2 has magic `wOF2` and no fvar /
 *     gvar / avar / cvar / HVAR / MVAR / VVAR / STAT table; each stylesheet declares exactly one @font-face
 *     per static face with a single integer weight and quoted format('woff2'); portal-preview.html inlines
 *     every face as data:font/woff2;base64 (decoded and re-inspected) and has zero external font URLs;
 *     production/portal-assets/portal.css references /portal-assets/fonts/<file>.woff2 files that exist.
 *  C. Air-gap + CSP: no foreign src/href/url()/fetch; production HTML has no inline <script>/<style>, no
 *     inline handlers or style attributes, and loads a classic deferred same-origin script.
 *  D. Copy red-lines: no Windows version numbers (Windows 7/10/11, Win7, SP1, 10/11), no `win7` token at all,
 *     no `DeepSeek` / `DSH`; and no antd / @ant-design left in sources or bundles.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectWoff2 } from './woff2-inspect.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseScanArgs(argv) {
  const opts = { staticDir: resolve(ROOT, '..', 'portal-static'), previewFile: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--static-dir' && argv[i + 1]) {
      opts.staticDir = resolve(argv[i + 1])
      i += 1
    } else if (arg.startsWith('--static-dir=')) {
      opts.staticDir = resolve(arg.slice('--static-dir='.length))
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

const CLI = parseScanArgs(process.argv.slice(2))
const STATIC_DIR = CLI.staticDir
const OWN_ORIGIN = /^https:\/\/harness.jz(?:[/:"'`]|$)/
const read = f => readFileSync(join(ROOT, f), 'utf8')
const readStatic = f => readFileSync(join(STATIC_DIR, f), 'utf8')
const listDir = (dir, re) => (existsSync(join(ROOT, dir)) ? readdirSync(join(ROOT, dir)).filter(n => re.test(n)).map(n => dir + '/' + n) : [])
const listAbsDir = (dir, re) => (existsSync(dir) ? readdirSync(dir).filter(n => re.test(n)) : [])

let hits = 0
const hit = (file, rule, text) => { hits++; console.log(`HIT  ${file}  ${rule}  ${String(text).replace(/\s+/g, ' ').trim().slice(0, 150)}`) }

const REQUIRED_SRC = ['fonts/fonts.json']
for (const f of REQUIRED_SRC) if (!existsSync(join(ROOT, f))) hit(f, 'missing deliverable', 'run node tools/build-fonts.mjs')
const REQUIRED_STATIC = ['index.html', 'portal.js', 'portal.css', 'logos/avic-logo.png']
for (const f of REQUIRED_STATIC) if (!existsSync(join(STATIC_DIR, f))) hit('portal-static/' + f, 'missing deliverable', 'run node tools/build.mjs')
if (hits) { console.log(`COMPAT + FONT + COPY GATE: FAIL (${hits} hits)`); process.exit(1) }

// ── rules ──────────────────────────────────────────────────────────────────────
const JS_RULES = [
  ['.toSorted(', /\.toSorted\(/], ['.toReversed(', /\.toReversed\(/], ['.toSpliced(', /\.toSpliced\(/], ['.at(', /\.at\(/],
  ['Object.hasOwn', /Object\.hasOwn\b/], ['structuredClone', /\bstructuredClone\b/], ['Promise.withResolvers', /Promise\.withResolvers\b/],
  ['URL.canParse', /URL\.canParse\b/], ['.findLast(', /\.findLast(?:Index)?\(/], ['Object.groupBy', /Object\.groupBy\b/],
  ['Map.groupBy', /Map\.groupBy\b/], ['.replaceAll(', /\.replaceAll\(/], ['Promise.any(', /Promise\.any\(/], ['WeakRef', /\bWeakRef\b/],
  ['logical assignment', /(?:\|\||&&|\?\?)=/], ['class static block', /\bstatic\s*\{/], ['top-level await', /^\s*await\b/m],
  ['eval (CSP)', /\beval\(/], ['new Function (CSP)', /\bnew Function\(/],
  ['external import()', /\bimport\s*\(\s*["'`]https?:/], ['fetch external', /fetch\(\s*["'`]https?:/],
]
const CSS_RULES = [
  [':has(', /:has\(/], ['color-mix(', /color-mix\(/], ['light-dark(', /light-dark\(/], ['@layer', /@layer\b/],
  ['@container', /@container\b/], [':is(', /:is\(/], [':where(', /:where\(/], [':focus-visible', /:focus-visible/],
  ['subgrid', /\bsubgrid\b/], ['dvh/svh/lvh units', /\d(?:dvh|svh|lvh)\b/], ['@import', /@import\b/],
  ['logical property', /(?:^|[\s;{])(?:margin|padding|border|inset)-(?:inline|block)(?:-start|-end)?\s*:/],
  ['inset shorthand', /(?:^|[\s;{])inset\s*:/], ['aspect-ratio', /aspect-ratio\s*:/],
  ['unquoted format(woff2)', /format\(\s*woff2/], ['variable font-weight range', /font-weight\s*:\s*\d+\s+\d+/],
  ['font-variation-settings', /font-variation-settings/], ['size-adjust', /(?:^|[\s;{])size-adjust\s*:/], ['ascent-override', /ascent-override/],
  ['descent-override', /descent-override/], ['line-gap-override', /line-gap-override/], ['font-palette', /font-palette/],
  ['tech()', /\btech\(/], ['external url()', /url\(\s*["']?\s*(?:https?:)?\/\//i],
]
const JS_URL_ALLOW = [/^http:\/\/www\.w3\.org\//, /^https?:\/\/(?:reactjs\.org|react\.dev)\/(?:docs\/error-decoder|errors|link)/]
const FORBIDDEN_COPY = /Windows\s*(?:7|10|11)\b|Win\s*7|\bSP1\b|10\s*\/\s*11/i
const LEGACY_TOKEN = /win7/i
const BRAND_LEAK = /deepseek|\bDSH\b/i
const ANTD_LEAK = /\bantd\b|@ant-design|ant-design/i

function runRules(file, text, rules) {
  for (const [name, re] of rules) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
    let m
    while ((m = g.exec(text))) {
      hit(file, name, text.slice(Math.max(0, m.index - 50), m.index + 70))
      if (m[0] === '') g.lastIndex++
    }
  }
}

/** Chromium < 84 has no flexbox `gap`: flag any rule block that is display:flex and sets gap. */
function flexGap(file, css) {
  const blocks = css.match(/\{[^{}]*\}/g) || []
  for (const b of blocks) {
    if (/display\s*:\s*(?:inline-)?flex\b/.test(b) && /(?:^|[\s;{])(?:row-|column-)?gap\s*:/.test(b)) hit(file, 'flexbox gap (Chromium 84+)', b)
  }
}

function urls(file, text, isJs) {
  for (const u of text.match(/https?:\/\/[^\s"'`<>)\\]+/g) || []) {
    if (OWN_ORIGIN.test(u)) continue
    if (isJs && JS_URL_ALLOW.some(re => re.test(u))) continue
    hit(file, 'foreign URL', u)
  }
}

function copy(file, text) {
  for (const [name, re] of [['forbidden Windows version copy', FORBIDDEN_COPY], ['legacy win7 token', LEGACY_TOKEN], ['upstream brand leak', BRAND_LEAK], ['antd leftover', ANTD_LEAK]]) {
    runRules(file, text, [[name, re]])
  }
}

const stripData = text => text.replace(/data:[a-z0-9/+.-]+;base64,[A-Za-z0-9+/=]+/gi, 'data:<inline>')

// ── B. fonts ───────────────────────────────────────────────────────────────────
const fontManifest = JSON.parse(read('fonts/fonts.json')).faces
const FONT_FILES = fontManifest.map(f => f.file)
if (fontManifest.length !== 10) hit('fonts/fonts.json', 'expected 10 static faces', fontManifest.length)
for (const [label, dir] of [['fonts', join(ROOT, 'fonts')], ['portal-static/fonts', join(STATIC_DIR, 'fonts')]]) {
  const present = listAbsDir(dir, /\.woff2$/)
  for (const f of FONT_FILES) if (present.indexOf(f) === -1) hit(label, 'missing font', f)
  for (const f of present) {
    const info = inspectWoff2(readFileSync(join(dir, f)))
    if (info.signature !== 'wOF2') hit(label + '/' + f, 'bad WOFF2 magic', info.signature)
    if (info.variable.length) hit(label + '/' + f, 'variation tables present', info.variable.join(','))
    if (FONT_FILES.indexOf(f) === -1) hit(label + '/' + f, 'font not in fonts.json', f)
  }
  console.log(`font ${label.padEnd(34)} ${present.length} static wOF2 file(s), 0 fvar/gvar expected`)
}

function checkFontFaces(file, css, mode) {
  const faces = css.match(/@font-face\s*\{[^}]*\}/g) || []
  if (faces.length !== fontManifest.length) hit(file, '@font-face count', faces.length + ' != ' + fontManifest.length)
  const seen = {}
  for (const face of faces) {
    const fam = /font-family\s*:\s*['"]([^'"]+)['"]/.exec(face)
    const w = /font-weight\s*:\s*([^;}]+)/.exec(face)
    if (!fam || !w || !/^(?:400|500|600|700)$/.test(w[1].trim())) { hit(file, '@font-face needs one integer weight', face.slice(0, 120)); continue }
    seen[fam[1] + ' ' + w[1].trim()] = true
    if (!/format\('woff2'\)\s*;?\s*\}?/.test(face) || /format\(\s*woff2|format\("woff2"\)/.test(face)) hit(file, "format must be quoted 'woff2'", face.slice(-80))
    const src = /src\s*:\s*url\(\s*"([^"]+)"\s*\)/.exec(face)
    if (!src) { hit(file, '@font-face src url missing', face.slice(0, 120)); continue }
    if (mode === 'preview') {
      const m = /^data:font\/woff2;base64,([A-Za-z0-9+/=]+)$/.exec(src[1])
      if (!m) { hit(file, 'preview font must be data:font/woff2;base64', src[1].slice(0, 80)); continue }
      const info = inspectWoff2(Buffer.from(m[1], 'base64'))
      if (info.signature !== 'wOF2' || info.variable.length) hit(file, 'inline font not a static WOFF2', fam[1] + ' ' + w[1] + ' ' + info.signature + ' ' + info.variable.join(','))
    } else {
      const m = /^\/portal-assets\/fonts\/([a-z0-9-]+\.woff2)$/.exec(src[1])
      if (!m || !existsSync(join(STATIC_DIR, 'fonts', m[1]))) hit(file, 'production font url must be /portal-assets/fonts/<existing>.woff2', src[1])
    }
  }
  for (const f of fontManifest) if (!seen[f.family + ' ' + f.weight]) hit(file, '@font-face missing', f.family + ' ' + f.weight)
}

// ── production (portal-static) ────────────────────────────────────────────────
const prodHtml = readStatic('index.html')
runRules('portal-static/index.html', prodHtml, [
  ['inline <script> body', /<script(?![^>]*\bsrc=)[^>]*>\s*\S/i], ['inline <style> (CSP style-src)', /<style\b/i],
  ['module script', /<script[^>]*type=["']module["']/i], ['inline event handler', /\son[a-z]+\s*=\s*["']/i],
  ['inline style attribute', /\sstyle\s*=\s*["']/i], ['external src/href', /(?:src|href)\s*=\s*["']\s*(?:https?:)?\/\//i],
])
if (!/<script defer src="\/portal-assets\/portal\.js"><\/script>/.test(prodHtml)) hit('portal-static/index.html', 'needs <script defer src="/portal-assets/portal.js">', '')
copy('portal-static/index.html', prodHtml)
urls('portal-static/index.html', prodHtml, false)

const prodJs = readStatic('portal.js')
runRules('portal-static/portal.js', prodJs, JS_RULES)
if (!/^\s*(?:\(function|!function|var |\(\(\)=>|\(\(\) =>)/.test(prodJs)) hit('portal-static/portal.js', 'bundle must be a classic IIFE', prodJs.slice(0, 40))
urls('portal-static/portal.js', prodJs, true)
copy('portal-static/portal.js', prodJs)

const prodCss = readStatic('portal.css')
runRules('portal-static/portal.css', prodCss, CSS_RULES)
flexGap('portal-static/portal.css', prodCss)
checkFontFaces('portal-static/portal.css', prodCss, 'production')
if (/data:font/.test(prodCss)) hit('portal-static/portal.css', 'production must not inline fonts', '')
urls('portal-static/portal.css', prodCss, false)
copy('portal-static/portal.css', prodCss)

// ── optional preview (single file, only when --preview <file> is passed) ──────
let previewInfo = 'preview skipped'
if (CLI.previewFile) {
  const preview = readFileSync(CLI.previewFile, 'utf8')
  const scripts = []
  const styles = []
  const shell = preview
    .replace(/<script>([\s\S]*?)<\/script>/g, (_, body) => { scripts.push(body); return '<script></script>' })
    .replace(/<style>([\s\S]*?)<\/style>/g, (_, body) => { styles.push(body); return '<style></style>' })
  if (scripts.length !== 1 || styles.length !== 1) hit('preview.html', 'expected one inline <script> and one inline <style>', scripts.length + '/' + styles.length)
  runRules('preview.html', shell, [
    ['module script', /<script[^>]*type=["']module["']/i], ['inline event handler', /\son[a-z]+\s*=\s*["']/i],
    ['inline style attribute', /\sstyle\s*=\s*["']/i], ['external src/href', /(?:src|href)\s*=\s*["']\s*(?!data:)[^"'#]/i],
  ])
  const pvCss = styles.join('\n')
  checkFontFaces('preview.html <style>', pvCss, 'preview')
  const pvCssPlain = stripData(pvCss)
  if (/url\(\s*(?!["']?data:)/.test(pvCssPlain)) hit('preview.html <style>', 'non-inline url() in preview', pvCssPlain.match(/url\(\s*(?!["']?data:)[^)]{0,60}/)[0])
  runRules('preview.html <style>', pvCssPlain, CSS_RULES)
  flexGap('preview.html <style>', pvCssPlain)
  const pvJs = stripData(scripts.join('\n'))
  runRules('preview.html <script>', pvJs, JS_RULES)
  urls('preview.html', stripData(shell) + pvCssPlain, false)
  urls('preview.html <script>', pvJs, true)
  copy('preview.html', stripData(shell) + pvCssPlain + pvJs)
  previewInfo = `preview (${(preview.length / 1048576).toFixed(2)} MiB, ${scripts.length} script, ${styles.length} style)`
}

// ── hand-written sources ───────────────────────────────────────────────────────
for (const file of listDir('app', /\.(?:jsx?|css)$/)) {
  const text = read(file)
  // Feature rules run on code only (the header comments document the forbidden list); copy rules see everything.
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '')
  if (file.endsWith('.css')) { runRules(file, code, CSS_RULES); flexGap(file, code) } else runRules(file, code, JS_RULES)
  copy(file, text)
}
copy('vite.config.mjs', read('vite.config.mjs'))

console.log(`scanned portal-static (html/js/css), ${previewInfo}, ${listDir('app', /\.(?:jsx?|css)$/).length} app sources, ${FONT_FILES.length * 2} font files`)
console.log(hits === 0 ? 'COMPAT + FONT + COPY GATE: PASS (0 hits)' : `COMPAT + FONT + COPY GATE: FAIL (${hits} hits)`)
process.exitCode = hits === 0 ? 0 : 1
