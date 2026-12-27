/**
 * Minimal, dependency-free WOFF2 header + table-directory reader (W3C WOFF2 §4, §5).
 * Used by tools/build-fonts.mjs and tools/scan-compat.mjs to prove every shipped font is a
 * genuine static WOFF2: signature `wOF2` and no variation tables (fvar, gvar, avar, cvar, HVAR,
 * MVAR, VVAR, STAT).
 */

// Known-table index from the WOFF2 spec (Table 3). Index 63 means "arbitrary tag follows".
const KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT',
  'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH',
  'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar',
  'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
]

export const VARIATION_TABLES = ['fvar', 'gvar', 'avar', 'cvar', 'HVAR', 'MVAR', 'VVAR', 'STAT']

function readBase128(buf, state) {
  let value = 0
  for (let i = 0; i < 5; i++) {
    const byte = buf[state.pos++]
    if (i === 0 && byte === 0x80) throw new Error('UIntBase128 leading zero')
    if (value & 0xfe000000) throw new Error('UIntBase128 overflow')
    value = (value * 128) + (byte & 0x7f)
    if ((byte & 0x80) === 0) return value
  }
  throw new Error('UIntBase128 too long')
}

/**
 * @param {Buffer} buf
 * @returns {{signature: string, flavor: string, numTables: number, tables: string[], variable: string[]}}
 */
export function inspectWoff2(buf) {
  const signature = buf.toString('latin1', 0, 4)
  if (signature !== 'wOF2') return { signature, flavor: '', numTables: 0, tables: [], variable: [] }
  const flavor = buf.toString('latin1', 4, 8)
  const numTables = buf.readUInt16BE(12)
  const state = { pos: 48 }
  const tables = []
  for (let i = 0; i < numTables; i++) {
    const flags = buf[state.pos++]
    const index = flags & 0x3f
    const version = (flags >> 6) & 0x03
    let tag
    if (index === 63) { tag = buf.toString('latin1', state.pos, state.pos + 4); state.pos += 4 } else tag = KNOWN_TAGS[index]
    readBase128(buf, state) // origLength
    const isGlyfLoca = tag === 'glyf' || tag === 'loca'
    if (isGlyfLoca ? version === 0 : version !== 0) readBase128(buf, state) // transformLength
    tables.push(tag)
  }
  return { signature, flavor, numTables, tables, variable: tables.filter(t => VARIATION_TABLES.indexOf(t) !== -1) }
}
