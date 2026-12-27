/**
 * Repeatable static WOFF2 font build for the portal (SIL OFL 1.1 fonts only).
 *
 *   node tools/build-fonts.mjs
 *
 * Inputs (override with env vars):
 *   PORTAL_FONT_PYTHON  Python with fonttools + brotli   (default $TEMP/portal-font-venv/Scripts/python.exe)
 *   PORTAL_FONT_SRC     folder with the downloaded OFL sources (default $TEMP/portal-font-venv/src):
 *                         Inter-{Regular,Medium,SemiBold,Bold}.ttf  rsms/inter v4.1 release extras/ttf (static)
 *                         JetBrainsMono-Regular.ttf       JetBrains/JetBrainsMono fonts/ttf (static)
 *                         JetBrainsMono-Medium.ttf
 *                         Inter-OFL.txt / JetBrainsMono-OFL.txt / NotoSansCJK-LICENSE.txt
 *   PORTAL_FONT_NOTO_SC Noto Sans SC variable font       (default C:/Windows/Fonts/NotoSansSC-VF.ttf)
 *
 * Outputs: fonts/*.woff2 + fonts/fonts.json + fonts/LICENSES/*, mirrored to ../portal-static/fonts/.
 * Variable sources are pinned to single static `wght` instances (no fvar / gvar / STAT ... left), and every
 * output is checked here again with the pure-Node WOFF2 reader.
 *
 * Glyph coverage:
 *   Latin UI (Inter 400/500/600/700, static): printable ASCII + Latin-1 + typographic punctuation.
 *     Curly quotes and the ellipsis are left out on purpose so Chinese text gets full-width CJK forms.
 *   Chinese UI (Noto Sans SC 400/500/600/700): every non-ASCII character used anywhere in app/** and in the
 *     admin console (packages/host/enterprise-server/admin-ui/src/**) + the 3,755 GB2312 level-1 common hanzi
 *     + CJK / full-width punctuation + ASCII.
 *   Monospace (JetBrains Mono 400/500): printable ASCII + a few symbols used in terminals.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectWoff2 } from './woff2-inspect.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_PKG = resolve(ROOT, '..')
const TEMP = process.env.TEMP || tmpdir()
const VENV = join(TEMP, 'portal-font-venv')
const PYTHON = process.env.PORTAL_FONT_PYTHON || join(VENV, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const SRC = process.env.PORTAL_FONT_SRC || join(VENV, 'src')
const NOTO_SC = process.env.PORTAL_FONT_NOTO_SC || 'C:/Windows/Fonts/NotoSansSC-VF.ttf'

const OUT = join(ROOT, 'fonts')
const STATIC_OUT = join(SERVER_PKG, 'portal-static', 'fonts')

const range = (a, b) => { let s = ''; for (let c = a; c <= b; c++) s += String.fromCodePoint(c); return s }
const ASCII = range(0x20, 0x7e)
const LATIN1 = range(0xa0, 0xff)
const LATIN_PUNCT = '–—•‰′″‹›€™←↑→↓×÷±≤≥≈≠∞°·©®'
const CJK_PUNCT = range(0x3000, 0x303f) + range(0xff01, 0xff5e) + '“”‘’…—–·•※〔〕【】《》〈〉「」『』①②③④⑤⑥⑦⑧⑨⑩→←↑↓√×÷±≤≥°℃'
const MONO_EXTRA = '…→←↑↓─│└├┌┐┘┤┬┴┼✓✗·×'

/** The administration console shares these fonts (served from /portal-assets/fonts/). */
export const ADMIN_SRC = join(SERVER_PKG, 'admin-ui', 'src')

/** Every non-ASCII character used in the portal and admin-ui sources (copy, sample manifest, mockups). */
function collectSourceText() {
  const files = []
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else if (/\.(?:jsx?|tsx?|css|json|txt)$/.test(name)) files.push(full)
    }
  }
  walk(join(ROOT, 'app'))
  if (existsSync(ADMIN_SRC)) walk(ADMIN_SRC)
  const seen = new Set()
  for (const f of files) for (const ch of readFileSync(f, 'utf8')) if (ch.codePointAt(0) > 0x7e) seen.add(ch)
  return Array.from(seen).join('')
}

const FACES = [
  ...[[400, 'Regular'], [500, 'Medium'], [600, 'SemiBold'], [700, 'Bold']].map(([w, style]) => ({
    family: 'Inter', weight: w, file: `inter-${w}.woff2`,
    src: join(SRC, `Inter-${style}.ttf`), wght: null,
    features: ['kern', 'liga', 'calt', 'ccmp', 'locl', 'mark', 'mkmk', 'tnum', 'case', 'cv11'],
    text: ASCII + LATIN1.replace(/[«»]/g, '') + LATIN_PUNCT,
  })),
  ...[400, 500, 600, 700].map(w => ({
    family: 'Portal Sans SC', weight: w, file: `noto-sans-sc-${w}.woff2`,
    src: NOTO_SC, wght: w, features: null, gb2312: true,
    text: null, // filled with the collected source text
  })),
  { family: 'JetBrains Mono', weight: 400, file: 'jetbrains-mono-400.woff2', src: join(SRC, 'JetBrainsMono-Regular.ttf'), wght: null, features: null, text: ASCII + MONO_EXTRA },
  { family: 'JetBrains Mono', weight: 500, file: 'jetbrains-mono-500.woff2', src: join(SRC, 'JetBrainsMono-Medium.ttf'), wght: null, features: null, text: ASCII + MONO_EXTRA },
]

const LICENSES = [
  ['Inter-OFL.txt', 'OFL-Inter.txt'],
  ['JetBrainsMono-OFL.txt', 'OFL-JetBrainsMono.txt'],
  ['NotoSansCJK-LICENSE.txt', 'OFL-NotoSansSC.txt'],
]

function main() {
  if (!existsSync(PYTHON)) throw new Error('font python not found: ' + PYTHON + ' (python -m venv "$TEMP/portal-font-venv"; pip install fonttools brotli)')
  for (const f of FACES) if (!existsSync(f.src)) throw new Error('missing font source: ' + f.src)

  const sourceText = collectSourceText()
  const cjkText = ASCII + CJK_PUNCT + sourceText
  console.log('source text: ' + sourceText.length + ' distinct non-ASCII characters from app/**')

  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(join(OUT, 'LICENSES'), { recursive: true })
  const jobFile = join(TEMP, 'portal-font-jobs.json')
  writeFileSync(jobFile, JSON.stringify({
    jobs: FACES.map(f => ({ src: f.src, out: join(OUT, f.file), wght: f.wght, features: f.features, gb2312: !!f.gb2312, text: f.text === null ? cjkText : f.text })),
  }), 'utf8')
  const run = spawnSync(PYTHON, ['-I', join(ROOT, 'tools', 'build_fonts.py'), jobFile], { stdio: 'inherit' })
  rmSync(jobFile, { force: true })
  if (run.status !== 0) throw new Error('build_fonts.py failed with exit code ' + run.status)

  const manifest = []
  for (const f of FACES) {
    const buf = readFileSync(join(OUT, f.file))
    const info = inspectWoff2(buf)
    if (info.signature !== 'wOF2') throw new Error(f.file + ': bad signature ' + info.signature)
    if (info.variable.length) throw new Error(f.file + ': variation tables ' + info.variable.join(','))
    manifest.push({ family: f.family, weight: f.weight, style: 'normal', file: f.file, bytes: buf.length, tables: info.tables.length })
  }
  for (const [from, to] of LICENSES) {
    if (existsSync(join(SRC, from))) copyFileSync(join(SRC, from), join(OUT, 'LICENSES', to))
    else console.warn('warning: license text not found: ' + from)
  }
  writeFileSync(join(OUT, 'fonts.json'), JSON.stringify({ generatedBy: 'tools/build-fonts.mjs', license: 'SIL OFL 1.1', faces: manifest }, null, 2) + '\n')

  rmSync(STATIC_OUT, { recursive: true, force: true })
  mkdirSync(STATIC_OUT, { recursive: true })
  for (const f of FACES) copyFileSync(join(OUT, f.file), join(STATIC_OUT, f.file))
  if (existsSync(join(OUT, 'LICENSES'))) {
    mkdirSync(join(STATIC_OUT, 'LICENSES'), { recursive: true })
    for (const name of readdirSync(join(OUT, 'LICENSES'))) copyFileSync(join(OUT, 'LICENSES', name), join(STATIC_OUT, 'LICENSES', name))
  }

  let total = 0
  for (const m of manifest) { total += m.bytes; console.log(m.file.padEnd(30), m.family.padEnd(18), String(m.weight).padEnd(4), (m.bytes / 1024).toFixed(1).padStart(8), 'KiB  wOF2 static') }
  console.log('total'.padEnd(54), (total / 1024).toFixed(1).padStart(8), 'KiB')
}

main()
