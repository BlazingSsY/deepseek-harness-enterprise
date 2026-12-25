/** Unit tests for the dependency-free OOXML reader and writer. */
import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  buildUserXlsx, decodeXmlEntities, escapeXmlText, parseUserXlsx, UserXlsxError,
  XLSX_MAX_DATA_ROWS, XLSX_MAX_RAW_BYTES, XLSX_MAX_UNCOMPRESSED_BYTES,
} from '../src/xlsx/user-xlsx.ts'

const HEADERS = ['账号名', '用户名', '工号', '公司', '部门', '初始密码']

function buildTable(rows: string[][]): Buffer {
  return buildUserXlsx({ headers: HEADERS, rows, textColumns: [2] })
}

// Minimal ZIP construction for archives the writer never produces itself.
function zipEntry(name: string, data: Buffer, method: number): { name: string; data: Buffer; method: number; uncompressedSize: number } {
  return { name, data: method === 8 ? deflateRawSync(data) : data, method, uncompressedSize: data.length }
}

type TestEntry = { name: string; data: Buffer; method: number; uncompressedSize: number }

function crc32Of(buffer: Buffer): number {
  let crc = -1
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  for (const byte of buffer) crc = (crc >>> 8) ^ (table[(crc ^ byte) & 0xff] ?? 0)
  return (crc ^ -1) >>> 0
}

function buildZip(entries: TestEntry[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBuffer = Buffer.from(entry.name, 'utf8')
    const crc = crc32Of(entry.data)
    const local = Buffer.alloc(30 + nameBuffer.length + entry.data.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(entry.method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(entry.data.length, 18)
    local.writeUInt32LE(entry.uncompressedSize, 22)
    local.writeUInt16LE(nameBuffer.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuffer.copy(local, 30)
    entry.data.copy(local, 30 + nameBuffer.length)
    const central = Buffer.alloc(46 + nameBuffer.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x031e, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(entry.method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(entry.data.length, 20)
    central.writeUInt32LE(entry.uncompressedSize, 24)
    central.writeUInt16LE(nameBuffer.length, 28)
    central.writeUInt32LE(offset, 42)
    nameBuffer.copy(central, 46)
    locals.push(local)
    centrals.push(central)
    offset += local.length
  }
  const centralSize = centrals.reduce((sum, buffer) => sum + buffer.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, end])
}

const CONTENT_TYPES = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'
const ROOT_RELS = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
const WORKBOOK = '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>'
const WORKBOOK_RELS = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>'

function sheetXml(rows: string): string {
  return '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + rows + '</sheetData></worksheet>'
}

describe('xlsx writer and reader round-trip', () => {
  it('round-trips inline strings with exact Excel row numbers and skips blank rows', () => {
    const bytes = buildTable([
      ['zhang.san', '张三', '00101', '华宇集团', '综合部', '{{SECRET_lewzppya}}'],
      ['', '', '', '', '', ''],
      ['li.ming', '李明', '003821', '华宇集团', '研发部', '{{SECRET_q5upwxuv}}'],
    ])
    const sheet = parseUserXlsx(bytes)
    expect(sheet.headers).toEqual(HEADERS)
    expect(sheet.rows).toMatchObject([
      { line: 2, cells: ['zhang.san', '张三', '00101', '华宇集团', '综合部', '{{SECRET_lewzppya}}'] },
      { line: 4, cells: ['li.ming', '李明', '003821', '华宇集团', '研发部', '{{SECRET_q5upwxuv}}'] },
    ])
    expect(sheet.rows[0]?.sparseCells.get(0)).toBe('zhang.san')
    // The employee number column keeps its leading zeros as plain text.
    expect(sheet.rows[0]?.['cells'][2]).toBe('00101')
  })

  it('marks the employee number column with the text format style', () => {
    const bytes = buildTable([['zhang.san', '张三', '00101', 'C', 'D', '{{SECRET_v3ayky9p}}']])
    const xml = bytes.toString('utf8')
    expect(xml).toContain('<c r="C2" t="inlineStr" s="1"><is><t xml:space="preserve">00101</t></is></c>')
    expect(xml).toContain('numFmtId="49"')
  })

  it('emits a column-level text style so empty rows of the employee number column stay text', () => {
    const bytes = buildTable([['zhang.san', '张三', '00101', 'C', 'D', '{{SECRET_l8ogfl8n}}']])
    const xml = bytes.toString('utf8')
    // The <cols> block precedes <sheetData> and covers the whole column, so
    // values an administrator types into later empty rows keep leading zeros.
    expect(xml).toContain('<cols><col min="3" max="3" width="18" style="1" customWidth="1"/></cols><sheetData>')
    // Without text columns nothing is emitted.
    const plain = buildUserXlsx({ headers: HEADERS, rows: [['a', 'b', 'c', 'd', 'e', 'f']] })
    expect(plain.toString('utf8')).not.toContain('<cols>')
    // Several text columns are emitted in ascending, unique order.
    const several = buildUserXlsx({
      headers: HEADERS, rows: [['a', 'b', 'c', 'd', 'e', 'f']],
      textColumns: [4, 2, 2, 0],
    })
    expect(several.toString('utf8')).toContain(
      '<cols><col min="1" max="1" width="18" style="1" customWidth="1"/>'
      + '<col min="3" max="3" width="18" style="1" customWidth="1"/>'
      + '<col min="5" max="5" width="18" style="1" customWidth="1"/></cols><sheetData>',
    )
  })

  it('reads shared strings, inline strings, str results, booleans, and numeric cells', () => {
    const sharedStrings = '<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<si><t>账号名</t></si>'
      + '<si><r><t>张</t></r><r><t>三</t></r></si>'
      + '<si><t xml:space="preserve">保留 空格 </t></si>'
      + '</sst>'
    const sheet = sheetXml(
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>'
      + '<row r="2"><c r="A2" t="str"><v>plain-str</v></c><c r="B2"><v>128</v></c><c r="C2" t="b"><v>1</v></c>'
      + '<c r="D2" t="inlineStr"><is><t>inline</t></is></c><c r="E2"><v>0.5</v></c></row>',
    )
    const bytes = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/workbook.xml', Buffer.from(WORKBOOK, 'utf8'), 0),
      zipEntry('xl/_rels/workbook.xml.rels', Buffer.from(WORKBOOK_RELS, 'utf8'), 0),
      zipEntry('xl/sharedStrings.xml', Buffer.from(sharedStrings, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet2.xml', Buffer.from(sheet, 'utf8'), 8),
    ])
    const parsed = parseUserXlsx(bytes)
    expect(parsed.headers).toEqual(['账号名', '张三', '保留 空格'])
    expect(parsed.rows).toMatchObject([{
      line: 2,
      cells: ['plain-str', '128', 'TRUE'],
    }])
    expect(parsed.rows[0]?.sparseCells.get(3)).toBe('inline')
    expect(parsed.rows[0]?.sparseCells.get(4)).toBe('0.5')
  })

  it('resolves the worksheet through workbook relationships and falls back to sheet1', () => {
    const sheetBytes = Buffer.from(sheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>账号名</t></is></c></row>'), 'utf8')
    // Target points at worksheets/sheet2.xml through the relationship map.
    const viaRels = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/workbook.xml', Buffer.from(WORKBOOK, 'utf8'), 0),
      zipEntry('xl/_rels/workbook.xml.rels', Buffer.from(WORKBOOK_RELS, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet2.xml', sheetBytes, 0),
    ])
    expect(parseUserXlsx(viaRels).headers).toEqual(['账号名'])
    // Without workbook metadata the fallback entry is read instead.
    const fallback = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', sheetBytes, 0),
    ])
    expect(parseUserXlsx(fallback).headers).toEqual(['账号名'])
  })

  it('formats numeric cells without scientific notation or float noise', () => {
    const sheet = sheetXml(
      '<row r="1"><c r="A1" t="inlineStr"><is><t>h</t></is></c></row>'
      + '<row r="2"><c r="A2"><v>1e+15</v></c><c r="B2"><v>2.50</v></c><c r="C2"><v>123456789012</v></c></row>',
    )
    const bytes = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', Buffer.from(sheet, 'utf8'), 0),
    ])
    const parsed = parseUserXlsx(bytes)
    expect(parsed.rows[0]?.['cells']).toEqual(['1000000000000000'])
    expect(parsed.rows[0]?.sparseCells.get(1)).toBe('2.5')
    expect(parsed.rows[0]?.sparseCells.get(2)).toBe('123456789012')
  })

  it('decodes XML entities and escapes text symmetrically', () => {
    expect(decodeXmlEntities('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;')).toBe('a & b <c> "d" \'e\'')
    expect(decodeXmlEntities('&#65;&#x42;&#x4e2d;')).toBe('AB中')
    expect(escapeXmlText('a & b <c> "d" \'e\'')).toBe('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;')
    expect(decodeXmlEntities(escapeXmlText('张三 & <A-B>'))).toBe('张三 & <A-B>')
  })
})

describe('xlsx safety limits', () => {
  it('rejects empty and oversized raw uploads', () => {
    expect(() => parseUserXlsx(Buffer.alloc(0))).toThrow(UserXlsxError)
    expect(() => parseUserXlsx(Buffer.alloc(10))).toThrow(/not a valid/iu)
    const oversized = Buffer.alloc(XLSX_MAX_RAW_BYTES + 1)
    expect(() => parseUserXlsx(oversized)).toThrow(UserXlsxError)
    try {
      parseUserXlsx(oversized)
    } catch (error) {
      expect((error as UserXlsxError).code).toBe('too_large')
    }
  })

  it('rejects zip bombs whose uncompressed XML exceeds the 32 MB limit', () => {
    // A 200x amplification stored entry with a declared size above the cap.
    const big = Buffer.alloc(XLSX_MAX_UNCOMPRESSED_BYTES + 1, 0x41)
    const bomb = buildZip([
      zipEntry('xl/worksheets/sheet1.xml', big, 8),
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
    ])
    try {
      parseUserXlsx(bomb)
      expect.unreachable('zip bomb accepted')
    } catch (error) {
      expect((error as UserXlsxError).code).toBe('too_large')
    }
  })

  it('rejects multi-entry deflate bombs that spoof a zero uncompressedSize', () => {
    // Each entry inflates to 20 MB but declares uncompressedSize = 0 in the
    // central directory and local header. The declared-size pre-check sees
    // nothing, so the cumulative actual-byte budget must fail the second entry.
    const entryCount = 4
    const entries = [
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
    ]
    for (let index = 0; index < entryCount; index += 1) {
      const spoofed = zipEntry('xl/worksheets/sheet' + String(index + 1) + '.xml', Buffer.alloc(20 * 1024 * 1024, 0x41), 8)
      spoofed.uncompressedSize = 0
      entries.push(spoofed)
    }
    try {
      parseUserXlsx(buildZip(entries))
      expect.unreachable('spoofed-size bomb accepted')
    } catch (error) {
      expect((error as UserXlsxError).code).toBe('too_large')
    }
  })

  it('resolves worksheet relationships whose r:id contains regex metacharacters', () => {
    const sheetBytes = Buffer.from(sheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>账号名</t></is></c></row>'), 'utf8')
    const metacharWorkbook = '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId[1](*)"/></sheets></workbook>'
    const metacharRels = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId[1](*)" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>'
    // The attribute is compared for plain equality, so the metacharacters are
    // data, never a RegExp, and the relationship still resolves.
    const bytes = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/workbook.xml', Buffer.from(metacharWorkbook, 'utf8'), 0),
      zipEntry('xl/_rels/workbook.xml.rels', Buffer.from(metacharRels, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet2.xml', sheetBytes, 0),
    ])
    expect(() => parseUserXlsx(bytes)).not.toThrow()
    expect(parseUserXlsx(bytes).headers).toEqual(['账号名'])
    // An unresolvable metacharacter id falls back to sheet1 instead of throwing.
    const unmatchedRels = metacharRels.replaceAll('rId[1](*)', 'rId-other')
    const fallback = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/workbook.xml', Buffer.from(metacharWorkbook, 'utf8'), 0),
      zipEntry('xl/_rels/workbook.xml.rels', Buffer.from(unmatchedRels, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', sheetBytes, 0),
    ])
    expect(parseUserXlsx(fallback).headers).toEqual(['账号名'])
  })

  it('rejects worksheets with more than 5,000 data rows', () => {
    const rows: string[][] = []
    for (let index = 0; index <= XLSX_MAX_DATA_ROWS; index += 1) {
      rows.push(['u' + String(index), '名', '00' + String(index), 'C', 'D', '{{SECRET_2wyz6752}}'])
    }
    try {
      parseUserXlsx(buildTable(rows))
      expect.unreachable('oversized worksheet accepted')
    } catch (error) {
      expect((error as UserXlsxError).code).toBe('too_many_rows')
    }
    expect(parseUserXlsx(buildTable(rows.slice(0, XLSX_MAX_DATA_ROWS))).rows).toHaveLength(XLSX_MAX_DATA_ROWS)
  })

  it('rejects malformed archives and worksheets without a header row', () => {
    expect(() => parseUserXlsx(Buffer.from('not a zip at all..............'))).toThrow(/not a valid/iu)
    const noHeader = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', Buffer.from(sheetXml(''), 'utf8'), 0),
    ])
    try {
      parseUserXlsx(noHeader)
      expect.unreachable('headerless sheet accepted')
    } catch (error) {
      expect((error as UserXlsxError).code).toBe('invalid_sheet')
    }
  })

  it('rejects worksheet columns beyond Excel XFD and sequential column overflow', () => {
    const workbook = (row: string): Buffer => buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', Buffer.from(sheetXml(
        '<row r="1"><c r="A1" t="inlineStr"><is><t>账号名</t></is></c></row>' + row,
      ), 'utf8'), 0),
    ])
    for (const reference of ['AAAA2', 'XFE2', 'ZZZ2']) {
      try {
        parseUserXlsx(workbook('<row r="2"><c r="' + reference + '" t="inlineStr"><is><t>x</t></is></c></row>'))
        expect.unreachable('column overflow accepted')
      } catch (error) {
        expect(error).toBeInstanceOf(UserXlsxError)
        expect((error as UserXlsxError).code).toBe('invalid_sheet')
      }
    }
    const boundary = parseUserXlsx(workbook(
      '<row r="2"><c r="XFD2" t="inlineStr"><is><t>last</t></is></c></row>',
    ))
    expect(boundary.rows[0]?.sparseCells.get(16_383)).toBe('last')
    expect(boundary.rows[0]?.cells).toEqual([''])
    expect(boundary.rows[0]?.cells.length).toBe(1)
    for (const header of ['DY1', 'XFD1']) {
      try {
        parseUserXlsx(buildZip([
          zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
          zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
          zipEntry('xl/worksheets/sheet1.xml', Buffer.from(sheetXml(
            '<row r="1"><c r="' + header + '" t="inlineStr"><is><t>h</t></is></c></row>',
          ), 'utf8'), 0),
        ]))
        expect.unreachable('wide header accepted')
      } catch (error) {
        expect(error).toBeInstanceOf(UserXlsxError)
        expect((error as UserXlsxError).code).toBe('invalid_sheet')
      }
    }
    const sequential = '<c t="inlineStr"><is><t>x</t></is></c>'.repeat(16_385)
    try {
      parseUserXlsx(workbook('<row r="2">' + sequential + '</row>'))
      expect.unreachable('sequential column overflow accepted')
    } catch (error) {
      expect((error as UserXlsxError).code).toBe('invalid_sheet')
    }
  })

  it('accepts a DX1 128-column header and rejects DY1/XFD1 at the same boundary', () => {
    const workbookWithHeaderRow = (row: string): Buffer => buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', Buffer.from(sheetXml(row), 'utf8'), 0),
    ])
    const parsed = parseUserXlsx(workbookWithHeaderRow(
      '<row r="1"><c r="DX1" t="inlineStr"><is><t>last-header</t></is></c></row>',
    ))
    expect(parsed.headers).toHaveLength(128)
    expect(parsed.headers[127]).toBe('last-header')
    for (const header of ['DY1', 'XFD1']) {
      try {
        parseUserXlsx(workbookWithHeaderRow(
          '<row r="1"><c r="' + header + '" t="inlineStr"><is><t>h</t></is></c></row>',
        ))
        expect.unreachable('header beyond 128 columns accepted')
      } catch (error) {
        expect(error).toBeInstanceOf(UserXlsxError)
        expect((error as UserXlsxError).code).toBe('invalid_sheet')
      }
    }
    const sequentialHeader = (count: number): Buffer => workbookWithHeaderRow(
      '<row r="1">' + '<c t="inlineStr"><is><t>h</t></is></c>'.repeat(count) + '</row>',
    )
    expect(parseUserXlsx(sequentialHeader(128)).headers).toHaveLength(128)
    try {
      parseUserXlsx(sequentialHeader(129))
      expect.unreachable('sequential 129-column header accepted')
    } catch (error) {
      expect(error).toBeInstanceOf(UserXlsxError)
      expect((error as UserXlsxError).code).toBe('invalid_sheet')
    }
  })

  it('T13 parses 5,000 sparse XFD rows without allocating dense row arrays', () => {
    const rows: string[] = ['<row r="1"><c r="A1" t="inlineStr"><is><t>h</t></is></c></row>']
    for (let line = 2; line <= XLSX_MAX_DATA_ROWS + 1; line++) {
      rows.push('<row r="' + String(line) + '"><c r="XFD' + String(line) + '" t="inlineStr"><is><t>v</t></is></c></row>')
    }
    const parsed = parseUserXlsx(buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', Buffer.from(sheetXml(rows.join('')), 'utf8'), 8),
    ]))
    expect(parsed.rows).toHaveLength(XLSX_MAX_DATA_ROWS)
    expect(parsed.rows[0]?.cells.length).toBe(1)
    expect(parsed.rows[0]?.sparseCells.get(16_383)).toBe('v')
    expect(parsed.rows.at(-1)?.cells.length).toBe(1)
  })

  it('rejects worksheets exceeding the total populated cell budget', () => {
    const row = '<row>' + '<c><v>1</v></c>'.repeat(41) + '</row>'
    const rows = '<row r="1"><c r="A1" t="inlineStr"><is><t>h</t></is></c></row>' + row.repeat(XLSX_MAX_DATA_ROWS)
    const bytes = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', Buffer.from(sheetXml(rows), 'utf8'), 8),
    ])
    try {
      parseUserXlsx(bytes)
      expect.unreachable('over-populated worksheet accepted')
    } catch (error) {
      expect(error).toBeInstanceOf(UserXlsxError)
      expect((error as UserXlsxError).code).toBe('invalid_sheet')
    }
  }, 10_000)

  it('rejects malformed ZIP structures, unsupported methods, and oversized extracted payloads', () => {
    const sheet = Buffer.from(sheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>h</t></is></c></row>'), 'utf8')
    const valid = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', sheet, 0),
    ])
    expect(() => parseUserXlsx(Buffer.alloc(100))).toThrow(/not a valid/iu)
    const badCentral = Buffer.alloc(22 + 46)
    badCentral.writeUInt32LE(0x06054b50, 46)
    badCentral.writeUInt16LE(1, 56)
    badCentral.writeUInt32LE(0, 62)
    expect(() => parseUserXlsx(badCentral)).toThrow(/not a valid/iu)

    const centralOverrun = Buffer.from(valid)
    const eocd = centralOverrun.length - 22
    const centralOffset = centralOverrun.readUInt32LE(eocd + 16)
    centralOverrun.writeUInt16LE(0xffff, centralOffset + 28)
    expect(() => parseUserXlsx(centralOverrun)).toThrow(/not a valid/iu)

    const localBad = Buffer.from(valid)
    const localOffset = localBad.readUInt32LE(centralOffset + 42)
    localBad.writeUInt32LE(0, localOffset)
    expect(() => parseUserXlsx(localBad)).toThrow(/not a valid/iu)

    const dataOverrun = Buffer.from(valid)
    dataOverrun.writeUInt32LE(0x7fffffff, centralOffset + 20)
    expect(() => parseUserXlsx(dataOverrun)).toThrow(/not a valid/iu)

    const unsupported = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 99),
    ])
    expect(() => parseUserXlsx(unsupported)).toThrow(/not a valid/iu)
    const badDeflate = buildZip([
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.from('not-deflate'), method: 8, uncompressedSize: 11 },
    ])
    expect(() => parseUserXlsx(badDeflate)).toThrow(/not a valid/iu)
    expect(() => parseUserXlsx(buildZip([]))).toThrow(/not a valid/iu)
    const emptyZip = Buffer.alloc(100)
    emptyZip.writeUInt32LE(0x06054b50, 78)
    expect(() => parseUserXlsx(emptyZip)).toThrow(/not a valid/iu)
    const noSheet = buildZip([zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0)])
    expect(() => parseUserXlsx(noSheet)).toThrow(/no worksheet/iu)
  }, 10_000)

  it('rejects deflate budget exhaustion and spoofed oversized stored entries', () => {
    const exhausted = zipEntry('big.bin', Buffer.alloc(XLSX_MAX_UNCOMPRESSED_BYTES, 0x41), 8)
    exhausted.uncompressedSize = 0
    const second = zipEntry('second.bin', Buffer.from('AA'), 8)
    second.uncompressedSize = 0
    try {
      parseUserXlsx(buildZip([exhausted, second]))
      expect.unreachable('deflate budget accepted')
    } catch (error) {
      expect((error as UserXlsxError).code).toBe('too_large')
    }
    const oversized = zipEntry('huge.bin', Buffer.alloc(XLSX_MAX_UNCOMPRESSED_BYTES + 1, 0x41), 0)
    oversized.uncompressedSize = 0
    try {
      parseUserXlsx(buildZip([oversized]), XLSX_MAX_UNCOMPRESSED_BYTES + 1024)
      expect.unreachable('oversized stored entry accepted')
    } catch (error) {
      expect((error as UserXlsxError).code).toBe('too_large')
    }
  }, 15_000)

  it('covers shared strings, typed cells, blank rows, duplicate cells, and sheet relationship fallbacks', () => {
    const shared = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/sharedStrings.xml', Buffer.from('<sst><si><t>甲</t></si><si/></sst>', 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', Buffer.from(sheetXml(
        '<row><c r="A1" t="inlineStr"><is><t>h</t></is></c></row>'
        + '<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>5</v></c><c r="C2" t="s"><v>-1</v></c><c r="D2" t="s"><v>bad</v></c></row>'
        + '<row r="3"><c r="A3" t="str"><v>文本</v></c><c r="B3" t="e"><v>#N/A</v></c><c r="C3" t="b"><v>1</v></c><c r="D3" t="b"><v>0</v></c><c r="E3"><v></v></c><c r="F3"><v>1e999</v></c><c r="G3"><is><t>内置</t></is></c><c r="H3"/><c r="I3" t="str"/></row>'
        + '<row r="4"><c r="A4" t="inlineStr"><is><t> </t></is></c></row>'
        + '<row r="5"><c r="A5" t="inlineStr"><is><t>old</t></is></c><c r="A5" t="inlineStr"><is><t>new</t></is></c><c r="A5"/></row>'
        + '<row r="6"/>'
        + '<row r="7"><c/></row>',
      ), 'utf8'), 0),
    ])
    const parsed = parseUserXlsx(shared)
    expect(parsed.headers).toEqual(['h'])
    expect(parsed.rows).toMatchObject([
      { line: 2, cells: ['甲'] },
      { line: 3, cells: ['文本'] },
      { line: 5, cells: ['new'] },
    ])
    expect(parsed.rows[1]?.sparseCells.get(6)).toBe('内置')
    expect(parsed.rows[1]?.cells).toHaveLength(1)
    expect(decodeXmlEntities('&unknown; &#x110000;')).toBe('&unknown; &#x110000;')

    const directory = buildZip([
      zipEntry('xl/dir/', Buffer.alloc(0), 0),
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', Buffer.from(sheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>h</t></is></c></row>'), 'utf8'), 0),
    ])
    expect(parseUserXlsx(directory).headers).toEqual(['h'])

    const fallbackSheet = Buffer.from(sheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>h</t></is></c></row>'), 'utf8')
    const noSheetTag = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/workbook.xml', Buffer.from('<workbook/>', 'utf8'), 0),
      zipEntry('xl/_rels/workbook.xml.rels', Buffer.from('<Relationships/>', 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', fallbackSheet, 0),
    ])
    expect(parseUserXlsx(noSheetTag).headers).toEqual(['h'])
    const noRid = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/workbook.xml', Buffer.from('<workbook><sheets><sheet name="S"/></sheets></workbook>', 'utf8'), 0),
      zipEntry('xl/_rels/workbook.xml.rels', Buffer.from('<Relationships/>', 'utf8'), 0),
      zipEntry('xl/worksheets/sheet1.xml', fallbackSheet, 0),
    ])
    expect(parseUserXlsx(noRid).headers).toEqual(['h'])
    const absoluteTarget = buildZip([
      zipEntry('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'), 0),
      zipEntry('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'), 0),
      zipEntry('xl/workbook.xml', Buffer.from(WORKBOOK, 'utf8'), 0),
      zipEntry('xl/_rels/workbook.xml.rels', Buffer.from('<Relationships><Relationship Id="rId1" Target="/xl/worksheets/sheet2.xml"/></Relationships>', 'utf8'), 0),
      zipEntry('xl/worksheets/sheet2.xml', fallbackSheet, 0),
    ])
    expect(parseUserXlsx(absoluteTarget).headers).toEqual(['h'])
  })
})
