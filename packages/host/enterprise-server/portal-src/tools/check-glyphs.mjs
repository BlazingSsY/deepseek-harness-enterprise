/**
 * Glyph coverage gate: every character used in the portal (app/**) and in the admin console
 * (packages/host/enterprise-server/admin-ui/src/**) must be mapped by the shipped static WOFF2 subsets.
 *   - non-ASCII characters -> every Portal Sans SC face (noto-sans-sc-*.woff2)
 *   - printable ASCII      -> every Inter and JetBrains Mono face
 * Reads the real `cmap` table: Brotli-decompresses the WOFF2 table stream (cmap is never transformed)
 * and parses cmap subtables format 4 / 12. Exit 1 when any character is missing.
 * Usage: node tools/check-glyphs.mjs
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const KNOWN = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT',
  'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH',
  'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar',
  'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill']

function base128(buf, s) {
  let v = 0
  for (let i = 0; i < 5; i++) { const b = buf[s.pos++]; v = v * 128 + (b & 0x7f); if (!(b & 0x80)) return v }
  throw new Error('bad UIntBase128')
}

function cmapOf(file) {
  const buf = readFileSync(file)
  const numTables = buf.readUInt16BE(12)
  const s = { pos: 48 }
  const dir = []
  for (let i = 0; i < numTables; i++) {
    const flags = buf[s.pos++]
    let tag
    if ((flags & 0x3f) === 63) { tag = buf.toString('latin1', s.pos, s.pos + 4); s.pos += 4 } else tag = KNOWN[flags & 0x3f]
    const orig = base128(buf, s)
    const version = (flags >> 6) & 3
    const transformed = tag === 'glyf' || tag === 'loca' ? version === 0 : version !== 0
    const len = transformed ? base128(buf, s) : orig
    dir.push({ tag, len })
  }
  const data = brotliDecompressSync(buf.subarray(s.pos, s.pos + buf.readUInt32BE(20)))
  let off = 0
  let cmap = null
  for (const t of dir) { if (t.tag === 'cmap') cmap = data.subarray(off, off + t.len); off += t.len }
  if (!cmap) throw new Error(file + ': no cmap')
  const set = new Set()
  const n = cmap.readUInt16BE(2)
  for (let i = 0; i < n; i++) {
    const sub = cmap.subarray(cmap.readUInt32BE(4 + i * 8 + 4))
    const format = sub.readUInt16BE(0)
    if (format === 4) {
      const segX2 = sub.readUInt16BE(6)
      const ends = 14, starts = 16 + segX2, deltas = starts + segX2, ranges = deltas + segX2
      for (let k = 0; k < segX2 / 2; k++) {
        const end = sub.readUInt16BE(ends + k * 2), start = sub.readUInt16BE(starts + k * 2)
        const delta = sub.readInt16BE(deltas + k * 2), ro = sub.readUInt16BE(ranges + k * 2)
        for (let c = start; c <= end && c !== 0xffff; c++) {
          let g
          if (ro === 0) g = (c + delta) & 0xffff
          else { g = sub.readUInt16BE(ranges + k * 2 + ro + (c - start) * 2); if (g) g = (g + delta) & 0xffff }
          if (g) set.add(c)
        }
      }
    } else if (format === 12) {
      const groups = sub.readUInt32BE(12)
      for (let k = 0; k < groups; k++) {
        const a = sub.readUInt32BE(16 + k * 12), b = sub.readUInt32BE(20 + k * 12)
        for (let c = a; c <= b; c++) set.add(c)
      }
    }
  }
  return set
}

const ADMIN_SRC = join(ROOT, '..', 'admin-ui', 'src')
const collect = dir => {
  const files = []
  const walk = d => { for (const n of readdirSync(d)) { const f = join(d, n); if (statSync(f).isDirectory()) walk(f); else if (/\.(?:jsx?|tsx?|css)$/.test(n) && !/\.spec\.ts$/.test(n)) files.push(f) } }
  if (existsSync(dir)) walk(dir)
  const used = new Set()
  for (const f of files) {
    // Code comments are not rendered; strip them so only shipped strings count.
    const text = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    // U+FEFF / U+200B-U+200F are invisible format characters (e.g. the CSV export BOM), never drawn.
    for (const ch of text) { const c = ch.codePointAt(0); if (c >= 0x20 && c !== 0x7f && c !== 0xfeff && !(c >= 0x200b && c <= 0x200f)) used.add(c) }
  }
  return used
}
const portalUsed = collect(join(ROOT, 'app'))
const adminUsed = collect(ADMIN_SRC)
const used = new Set([...portalUsed, ...adminUsed])
const cjk = [...used].filter(c => c > 0x7e)
const ascii = [...used].filter(c => c <= 0x7e)

let missing = 0
const manifest = JSON.parse(readFileSync(join(ROOT, 'fonts', 'fonts.json'), 'utf8')).faces
for (const face of manifest) {
  const set = cmapOf(join(ROOT, 'fonts', face.file))
  const need = face.family === 'Portal Sans SC' ? cjk.concat(ascii) : ascii
  const lack = need.filter(c => !set.has(c))
  missing += lack.length
  console.log(face.file.padEnd(30), String(set.size).padStart(6), 'mapped', lack.length ? 'MISSING ' + lack.map(c => String.fromCodePoint(c) + '(U+' + c.toString(16).toUpperCase() + ')').join(' ') : 'ok')
}
console.log(`portal app/** uses ${[...portalUsed].filter(c => c > 0x7e).length} distinct non-ASCII characters; admin-ui src/** uses ${[...adminUsed].filter(c => c > 0x7e).length}`)
console.log(`combined: ${cjk.length} distinct non-ASCII + ${ascii.length} ASCII characters`)
console.log(missing ? `GLYPH GATE: FAIL (${missing} missing)` : 'GLYPH GATE: PASS (0 missing)')
process.exitCode = missing ? 1 : 0
