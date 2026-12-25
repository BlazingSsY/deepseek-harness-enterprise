/**
 * Minimal, dependency-free `.xlsx` (OOXML) reader and writer built on Node.js
 * built-ins only. The reader parses standard ZIP archives through their central
 * directory, supports stored and deflate entries, and enforces strict upload
 * safety limits. The writer emits a valid single-sheet workbook with inline
 * strings and a text (`@`) cell style used to preserve leading zeros in
 * employee numbers.
 */
import { inflateRawSync } from 'node:zlib'

/** Hard limit on the raw uploaded `.xlsx` byte count. */
export const XLSX_MAX_RAW_BYTES = 10 * 1024 * 1024

/** Hard limit on the total uncompressed XML payload of an uploaded archive. */
export const XLSX_MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024

/** Hard limit on the number of data rows accepted from one upload. */
export const XLSX_MAX_DATA_ROWS = 5_000

/** Hard limit on the width of the effective worksheet header row. */
export const XLSX_MAX_HEADER_COLUMNS = 128

/** Hard limit on the total number of populated cells across the whole worksheet. */
export const XLSX_MAX_POPULATED_CELLS = 200_000

/** Reason an `.xlsx` upload was refused before parsing rows. */
export type UserXlsxErrorCode =
  | 'too_large'
  | 'too_many_rows'
  | 'invalid_archive'
  | 'invalid_sheet'

/** Error thrown by the reader with a stable public reason code. */
export class UserXlsxError extends Error {
  /**
   * @param code - Stable refusal reason.
   * @param message - Safe diagnostic without archive internals.
   */
  constructor(readonly code: UserXlsxErrorCode, message: string) {
    super(message)
    this.name = 'UserXlsxError'
  }
}

/** One parsed worksheet row with its exact 1-based Excel row number. */
export interface XlsxRow {
  /** 1-based row number as shown in Excel. */
  line: number
  /** Cell values by zero-based column index within the effective header width. */
  cells: string[]
  /** Non-empty cell values by zero-based column index, including columns beyond the header. */
  sparseCells: ReadonlyMap<number, string>
}

/** Parse result of a user import worksheet. */
export interface XlsxSheet {
  /** Header row cells, in column order. */
  headers: string[]
  /** Data rows after the header, with exact Excel row numbers, blanks skipped. */
  rows: XlsxRow[]
}

// ---------------------------------------------------------------------------
// ZIP reading
// ---------------------------------------------------------------------------

const EOCD_SIGNATURE = 0x06054b50
const CDFH_SIGNATURE = 0x02014b50
const LFH_SIGNATURE = 0x04034b50

type ZipEntry = { name: string; method: number; compressedSize: number; uncompressedSize: number; localOffset: number }

function readUInt16LE(buffer: Buffer, offset: number): number {
  return buffer.readUInt16LE(offset)
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  // The EOCD record ends with a variable-length comment, so scan backwards for
  // its signature. A comment of at most 64 KiB is possible; anything beyond is
  // malformed for our purposes.
  const limit = Math.min(buffer.length - 22 + 1, 66_000)
  for (let offset = buffer.length - 22; offset >= buffer.length - limit; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  throw new UserXlsxError('invalid_archive', 'The uploaded file is not a valid .xlsx archive.')
}

function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  const eocd = findEndOfCentralDirectory(buffer)
  const entryCount = readUInt16LE(buffer, eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)

  const entries: ZipEntry[] = []
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CDFH_SIGNATURE) {
      throw new UserXlsxError('invalid_archive', 'The uploaded file is not a valid .xlsx archive.')
    }
    const method = readUInt16LE(buffer, offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const uncompressedSize = buffer.readUInt32LE(offset + 24)
    const nameLength = readUInt16LE(buffer, offset + 28)
    const extraLength = readUInt16LE(buffer, offset + 30)
    const commentLength = readUInt16LE(buffer, offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    if (offset + 46 + nameLength + extraLength + commentLength > buffer.length) {
      throw new UserXlsxError('invalid_archive', 'The uploaded file is not a valid .xlsx archive.')
    }
    entries.push({
      name: buffer.toString('utf8', offset + 46, offset + 46 + nameLength),
      method,
      compressedSize,
      uncompressedSize,
      localOffset,
    })
    offset += 46 + nameLength + extraLength + commentLength
  }

  let totalUncompressed = 0
  // Cumulative ACTUAL extracted bytes. A spoofed zero "uncompressedSize" in the
  // central directory or local header must never bypass the safety budget, so
  // every stored and inflated entry is counted after extraction.
  let totalActualBytes = 0
  const files = new Map<string, Buffer>()
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue
    totalUncompressed += entry.uncompressedSize
    if (totalUncompressed > XLSX_MAX_UNCOMPRESSED_BYTES) {
      throw new UserXlsxError('too_large', 'The .xlsx archive expands beyond the 32 MB safety limit.')
    }
    const local = entry.localOffset
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== LFH_SIGNATURE) {
      throw new UserXlsxError('invalid_archive', 'The uploaded file is not a valid .xlsx archive.')
    }
    const localNameLength = readUInt16LE(buffer, local + 26)
    const localExtraLength = readUInt16LE(buffer, local + 28)
    const dataStart = local + 30 + localNameLength + localExtraLength
    if (dataStart + entry.compressedSize > buffer.length) {
      throw new UserXlsxError('invalid_archive', 'The uploaded file is not a valid .xlsx archive.')
    }
    const raw = buffer.subarray(dataStart, dataStart + entry.compressedSize)
    let data: Buffer
    if (entry.method === 0) {
      data = raw
    } else if (entry.method === 8) {
      // The deflate budget is whatever remains of the global cap after every
      // earlier entry, so a multi-entry bomb fails closed instead of relying
      // on the (spoofable) declared sizes.
      const remaining = Math.max(0, XLSX_MAX_UNCOMPRESSED_BYTES - totalActualBytes)
      if (entry.compressedSize > 0 && remaining === 0) {
        throw new UserXlsxError('too_large', 'The .xlsx archive expands beyond the 32 MB safety limit.')
      }
      try {
        data = inflateRawSync(raw, { maxOutputLength: remaining })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'ERR_OUT_OF_RANGE') {
          throw new UserXlsxError('too_large', 'The .xlsx archive expands beyond the 32 MB safety limit.')
        }
        throw new UserXlsxError('invalid_archive', 'The uploaded file is not a valid .xlsx archive.')
      }
    } else {
      throw new UserXlsxError('invalid_archive', 'The uploaded file is not a valid .xlsx archive.')
    }
    totalActualBytes += data.length
    if (totalActualBytes > XLSX_MAX_UNCOMPRESSED_BYTES) {
      throw new UserXlsxError('too_large', 'The .xlsx archive expands beyond the 32 MB safety limit.')
    }
    files.set(entry.name, data)
  }
  return files
}

// ---------------------------------------------------------------------------
// XML helpers
// ---------------------------------------------------------------------------

/**
 * Decode XML entities including numeric character references.
 * @param text - Raw XML text that may contain entity references.
 * @returns The decoded text with known entities and numeric references resolved.
 */
export function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/gu, (whole, entity: string) => {
    if (entity === 'lt') return '<'
    if (entity === 'gt') return '>'
    if (entity === 'quot') return '"'
    if (entity === 'apos') return "'"
    if (entity === 'amp') return '&'
    const numeric = entity[0] === '#' ? (entity[1] === 'x' || entity[1] === 'X' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10)) : NaN
    if (Number.isSafeInteger(numeric) && numeric >= 0 && numeric <= 0x10ffff) {
      return String.fromCodePoint(numeric)
    }
    return whole
  })
}

/**
 * Escape text for XML element content and attribute values.
 * @param text - Plain text to escape.
 * @returns The text with XML metacharacters replaced by entity references.
 */
export function escapeXmlText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

/** Format a worksheet numeric cell without scientific notation or float noise. */
function formatNumericCell(text: string): string {
  if (text === '') return ''
  const value = Number(text)
  if (!Number.isFinite(value)) return text
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value)
  // Excel serializes most decimals without exponents; if it emits one anyway,
  // render up to ten fractional digits and trim the trailing zeros.
  const fixed = value.toFixed(10).replace(/0+$/u, '')
  return fixed.endsWith('.') ? fixed.slice(0, -1) : fixed
}

const XLSX_MAX_COLUMN_LETTERS = 3
const XLSX_MAX_COLUMN_INDEX = 16_383

function columnLettersToIndex(letters: string): number {
  if (letters.length > XLSX_MAX_COLUMN_LETTERS) {
    throw new UserXlsxError('invalid_sheet', 'The worksheet exceeds the 16,384 column limit (XFD).')
  }
  let index = 0
  for (const char of letters) {
    index = index * 26 + (char.charCodeAt(0) - 64)
  }
  if (index - 1 > XLSX_MAX_COLUMN_INDEX) {
    throw new UserXlsxError('invalid_sheet', 'The worksheet exceeds the 16,384 column limit (XFD).')
  }
  return index - 1
}

const ROW_PATTERN = /<row(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/row>)/gu
const CELL_PATTERN = /<c((?:\s[^>]*)?)(?:\/>|>([\s\S]*?)<\/c>)/gu

function cellValue(match: RegExpExecArray, sharedStrings: string[]): string {
  const rawType = /\st="([^"]*)"/u.exec(match[1] as string)?.[1]
  const content = match[2] ?? ''
  const valueText = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/u.exec(content)?.[1]
  if (rawType === 's') {
    const index = Number(valueText)
    return Number.isSafeInteger(index) && index >= 0 ? sharedStrings[index] ?? '' : ''
  }
  if (rawType === 'inlineStr' || (rawType === undefined && /<is(?:\s[^>]*)?>/u.test(content))) {
    let inline = ''
    const textPattern = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gu
    for (let textMatch = textPattern.exec(content); textMatch !== null; textMatch = textPattern.exec(content)) {
      inline += decodeXmlEntities(textMatch[1] as string)
    }
    return inline
  }
  if (rawType === 'str' || rawType === 'e') {
    return decodeXmlEntities(valueText ?? '')
  }
  if (rawType === 'b') {
    return valueText === '1' ? 'TRUE' : 'FALSE'
  }
  return valueText === undefined ? '' : formatNumericCell(decodeXmlEntities(valueText))
}

function parseSharedStrings(xml: string | undefined): string[] {
  if (xml === undefined) return []
  const strings: string[] = []
  const siPattern = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>|<si(?:\s[^>]*)?\/>/gu
  for (let match = siPattern.exec(xml); match !== null; match = siPattern.exec(xml)) {
    let combined = ''
    const textPattern = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gu
    const siContent = match[1] ?? ''
    for (let textMatch = textPattern.exec(siContent); textMatch !== null; textMatch = textPattern.exec(siContent)) {
      combined += decodeXmlEntities(textMatch[1] as string)
    }
    strings.push(combined)
  }
  return strings
}

function parseWorksheet(xml: string, sharedStrings: string[], maxDataRows: number): { headers: string[]; rows: XlsxRow[] } {
  const rows: XlsxRow[] = []
  let headerCells: string[] = []
  let headerWidth = 0
  let sawHeader = false
  let rowCounter = 0
  let populatedCells = 0

  ROW_PATTERN.lastIndex = 0
  for (let rowMatch = ROW_PATTERN.exec(xml); rowMatch !== null; rowMatch = ROW_PATTERN.exec(xml)) {
    rowCounter += 1
    const line = Number(/\sr="(\d+)"/u.exec(rowMatch[0])?.[1] ?? rowCounter)
    const sparseCells = new Map<number, string>()
    let sequentialColumn = 0
    CELL_PATTERN.lastIndex = 0
    const rowContent = rowMatch[1] as string
    for (let cellMatch = CELL_PATTERN.exec(rowContent); cellMatch !== null; cellMatch = CELL_PATTERN.exec(rowContent)) {
      const attrs = cellMatch[1] as string
      const reference = /\sr="([A-Z]+)(?:\d+)?"/u.exec(attrs)?.[1]
      if (reference === undefined && sequentialColumn > XLSX_MAX_COLUMN_INDEX) {
        throw new UserXlsxError('invalid_sheet', 'The worksheet exceeds the 16,384 column limit (XFD).')
      }
      const columnIndex = reference === undefined ? sequentialColumn : columnLettersToIndex(reference)
      sequentialColumn += 1
      const value = cellValue(cellMatch, sharedStrings)
      if (value === '') continue
      populatedCells += 1
      if (populatedCells > XLSX_MAX_POPULATED_CELLS) {
        throw new UserXlsxError('invalid_sheet', 'The worksheet exceeds the 200,000 populated cell limit.')
      }
      sparseCells.set(columnIndex, value)
    }
    // Blank rows are skipped everywhere. Header labels are trimmed, while data
    // row cells are preserved verbatim so credential characters (including
    // leading and trailing spaces) survive the round trip.
    if (sparseCells.size === 0) continue
    if ([...sparseCells.values()].every(value => value.trim() === '')) continue
    if (!sawHeader) {
      let maxColumn = 0
      for (const columnIndex of sparseCells.keys()) {
        if (columnIndex >= XLSX_MAX_HEADER_COLUMNS) {
          throw new UserXlsxError('invalid_sheet', `The worksheet header exceeds the ${String(XLSX_MAX_HEADER_COLUMNS)} column limit.`)
        }
        maxColumn = Math.max(maxColumn, columnIndex)
      }
      headerWidth = maxColumn + 1
      headerCells = new Array<string>(headerWidth).fill('')
      for (const [columnIndex, value] of sparseCells) {
        headerCells[columnIndex] = value.trim()
      }
      sawHeader = true
      continue
    }
    const cells = new Array<string>(headerWidth).fill('')
    for (const [columnIndex, value] of sparseCells) {
      if (columnIndex < headerWidth) cells[columnIndex] = value
    }
    rows.push({ line, cells, sparseCells })
    if (rows.length > maxDataRows) {
      throw new UserXlsxError('too_many_rows', 'The worksheet exceeds the 5,000 data row limit.')
    }
  }
  if (!sawHeader) throw new UserXlsxError('invalid_sheet', 'The worksheet has no header row.')
  return { headers: headerCells, rows }
}

function firstSheetPath(workbook: string | undefined, rels: string | undefined): string {
  if (workbook !== undefined && rels !== undefined) {
    // The sheet tag must be followed by whitespace or a self-closing slash so the
    // enclosing <sheets> container is never mistaken for the first sheet.
    const sheetMatch = /<sheet[\s/][^>]*>/u.exec(workbook)
    const relationshipId = sheetMatch === null ? undefined : /\br:id="([^"]*)"/u.exec(sheetMatch[0])?.[1]
    if (relationshipId !== undefined) {
      // Match relationships by plain attribute comparison only: an untrusted
      // r:id value must never reach a dynamic RegExp where metacharacters
      // could raise SyntaxError or steer the pattern.
      let target: string | undefined
      for (const element of rels.matchAll(/<Relationship\b[^>]*>/gu)) {
        const attributes = element[0]
        const id = /\bId="([^"]*)"/u.exec(attributes)?.[1]
        if (id !== relationshipId) continue
        const candidate = /\bTarget="([^"]*)"/u.exec(attributes)?.[1]
        if (candidate !== undefined) {
          target = candidate
          break
        }
      }
      if (target !== undefined) {
        const normalized = target.replace(/^\//u, '')
        return normalized.startsWith('xl/') ? normalized : 'xl/' + normalized
      }
    }
  }
  return 'xl/worksheets/sheet1.xml'
}

/**
 * Parse a user import `.xlsx` workbook from its raw bytes.
 * @param bytes - The complete uploaded archive.
 * @param maxRawBytes - Optional override of the raw size limit.
 * @returns The header cells and data rows with exact Excel row numbers.
 * @throws {@link UserXlsxError} when a safety limit or format rule is violated.
 */
export function parseUserXlsx(bytes: Buffer, maxRawBytes: number = XLSX_MAX_RAW_BYTES): XlsxSheet {
  if (bytes.length === 0 || bytes.length > maxRawBytes) {
    throw new UserXlsxError('too_large', 'The uploaded .xlsx file exceeds the 10 MB size limit.')
  }
  const files = readZipEntries(bytes)
  if (files.size === 0) throw new UserXlsxError('invalid_archive', 'The uploaded file is not a valid .xlsx archive.')

  const sharedStrings = parseSharedStrings(files.get('xl/sharedStrings.xml')?.toString('utf8'))
  const workbook = files.get('xl/workbook.xml')?.toString('utf8')
  const rels = files.get('xl/_rels/workbook.xml.rels')?.toString('utf8')
  const sheetPath = firstSheetPath(workbook, rels)
  const sheet = files.get(sheetPath) ?? files.get('xl/worksheets/sheet1.xml')
  if (sheet === undefined) throw new UserXlsxError('invalid_sheet', 'The uploaded .xlsx file has no worksheet.')

  return parseWorksheet(sheet.toString('utf8'), sharedStrings, XLSX_MAX_DATA_ROWS)
}

// ---------------------------------------------------------------------------
// ZIP writing (stored entries only, CRC-32 integrity)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buffer: Buffer): number {
  let crc = -1
  for (const byte of buffer) {
    crc = (crc >>> 8) ^ (CRC_TABLE[(crc ^ byte) & 0xff] as number)
  }
  return (crc ^ -1) >>> 0
}

function writeZipEntry(name: string, data: Buffer, localOffset: number): { local: Buffer; central: Buffer } {
  const nameBuffer = Buffer.from(name, 'utf8')
  const crc = crc32(data)
  const local = Buffer.alloc(30 + nameBuffer.length + data.length)
  local.writeUInt32LE(LFH_SIGNATURE, 0)
  local.writeUInt16LE(20, 4) // Version needed to extract
  local.writeUInt16LE(0, 6) // Flags
  local.writeUInt16LE(0, 8) // Stored
  local.writeUInt16LE(0, 10) // Time
  local.writeUInt16LE(0x21, 12) // Date (1980-01-01)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(nameBuffer.length, 26)
  local.writeUInt16LE(0, 28)
  nameBuffer.copy(local, 30)
  data.copy(local, 30 + nameBuffer.length)

  const central = Buffer.alloc(46 + nameBuffer.length)
  central.writeUInt32LE(CDFH_SIGNATURE, 0)
  central.writeUInt16LE(0x031e, 4) // Made by: UNIX, ZIP 3.0
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0, 8)
  central.writeUInt16LE(0, 10)
  central.writeUInt16LE(0, 12)
  central.writeUInt16LE(0x21, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(nameBuffer.length, 28)
  central.writeUInt16LE(0, 30)
  central.writeUInt16LE(0, 32)
  central.writeUInt16LE(0, 34)
  central.writeUInt16LE(0, 36)
  central.writeUInt32LE(0, 38)
  central.writeUInt32LE(localOffset, 42)
  nameBuffer.copy(central, 46)
  return { local, central }
}

function buildZip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const entry = writeZipEntry(file.name, file.data, offset)
    locals.push(entry.local)
    centrals.push(entry.central)
    offset += entry.local.length
  }
  const centralSize = centrals.reduce((sum, buffer) => sum + buffer.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(EOCD_SIGNATURE, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, ...centrals, end])
}

function columnSpreadsheetName(index: number): string {
  let name = ''
  let value = index + 1
  while (value > 0) {
    const remainder = (value - 1) % 26
    name = String.fromCharCode(65 + remainder) + name
    value = Math.floor((value - 1) / 26)
  }
  return name
}

/** One worksheet table to serialize as an `.xlsx` workbook. */
export interface XlsxTable {
  /** Header row cells, in column order. */
  headers: string[]
  /** Data rows, in row order. */
  rows: string[][]
  /** Zero-based column indices rendered with the text (`@`) style. */
  textColumns?: number[]
}

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`

const WORKBOOK_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>`

const WORKBOOK_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="1"><fill><patternFill patternType="none"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`

function sheetXml(table: XlsxTable): string {
  const textColumns = new Set(table.textColumns ?? [])
  const parts: string[] = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>']
  parts.push('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">')
  // Column-level `@` text style: values admins type into empty rows of the text
  // columns (employee numbers with leading zeros) keep their format too, not
  // just the populated cells written below.
  if (textColumns.size > 0) {
    const columnDefinitions = [...textColumns].sort((one, two) => one - two)
      .map(index => `<col min="${index + 1}" max="${index + 1}" width="18" style="1" customWidth="1"/>`)
      .join('')
    parts.push(`<cols>${columnDefinitions}</cols>`)
  }
  parts.push('<sheetData>')
  const writeRow = (cells: string[], line: number): void => {
    const cellXml: string[] = []
    for (let index = 0; index < cells.length; index += 1) {
      const value = cells[index]
      if (value === undefined || value === '') continue
      const reference = columnSpreadsheetName(index) + String(line)
      const style = textColumns.has(index) ? ' s="1"' : ''
      cellXml.push(`<c r="${reference}" t="inlineStr"${style}><is><t xml:space="preserve">${escapeXmlText(value)}</t></is></c>`)
    }
    if (cellXml.length > 0) parts.push(`<row r="${String(line)}">${cellXml.join('')}</row>`)
  }
  writeRow(table.headers, 1)
  table.rows.forEach((cells, index) => { writeRow(cells, index + 2) })
  parts.push('</sheetData></worksheet>')
  return parts.join('')
}

/**
 * Build a standard single-sheet `.xlsx` workbook holding one table.
 * @param table - Headers, rows, and the columns rendered as text.
 * @returns The complete archive bytes.
 */
export function buildUserXlsx(table: XlsxTable): Buffer {
  return buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES_XML, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(ROOT_RELS_XML, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(WORKBOOK_XML, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(WORKBOOK_RELS_XML, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(STYLES_XML, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml(table), 'utf8') },
  ])
}
