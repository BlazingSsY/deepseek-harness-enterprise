/** RFC 4180 record reading and header mapping for user bulk imports. */

/** The six importable user fields, in canonical template column order. */
export const USER_IMPORT_FIELDS = ['username', 'displayName', 'employeeNo', 'company', 'department', 'password'] as const

/** One canonical importable user field. */
export type UserImportField = typeof USER_IMPORT_FIELDS[number]

const HEADER_ALIASES: Record<UserImportField, readonly string[]> = {
  username: ['username', '账号名'],
  displayName: ['displayname', '姓名', '用户名'],
  employeeNo: ['employeeno', '工号'],
  company: ['company', '公司'],
  department: ['department', '部门'],
  password: ['password', '初始密码', '密码'],
}

function normalizeHeader(header: string): string {
  return header.replace(/^\uFEFF/u, '').trim().toLowerCase()
}

/**
 * Map a header row onto the six canonical import fields using their English and
 * Chinese aliases.
 * @param headers - The header row cells in column order.
 * @returns Each field's zero-based column index, or the first missing field.
 */
export function mapUserImportHeaders(headers: readonly string[]): Record<UserImportField, number> | { missing: UserImportField } {
  const normalized = headers.map(normalizeHeader)
  const mapped = {} as Record<UserImportField, number>
  for (const field of USER_IMPORT_FIELDS) {
    const index = normalized.findIndex(header => HEADER_ALIASES[field].includes(header))
    if (index === -1) return { missing: field }
    mapped[field] = index
  }
  return mapped
}

function closingQuote(text: string, start: number): number {
  let quote = text.indexOf('"', start + 1)
  while (quote !== -1 && text[quote + 1] === '"') quote = text.indexOf('"', quote + 2)
  return quote
}

/**
 * Decode comma-separated records with optional BOM, LF or CRLF terminators, and escaped quotes.
 * @param csv - UTF-8 request content decoded as text.
 * @returns CSV records, with blank records represented as empty arrays, or undefined for malformed CSV.
 */
export function parseUserCsv(csv: string): string[][] | undefined {
  const text = csv.replace(/^\uFEFF/u, '')
  const delimiter = /[",\r\n]/gu
  const records: string[][] = []
  let record: string[] = []
  let start = 0
  let offset = 0
  while (offset <= text.length) {
    let end: number
    if (text[offset] === '"') {
      const quote = closingQuote(text, offset)
      if (quote === -1) return undefined
      record.push(text.slice(offset + 1, quote).replaceAll('""', '"'))
      end = quote + 1
    } else {
      delimiter.lastIndex = offset
      end = delimiter.exec(text)?.index ?? text.length
      record.push(text.slice(offset, end))
    }

    const next = text[end]
    if (next === ',') {
      offset = end + 1
      continue
    }
    const crlf = next === '\r' && text[end + 1] === '\n'
    if (next !== undefined && next !== '\n' && !crlf) return undefined
    records.push(text.slice(start, end).trim() === '' ? [] : record)
    offset = end + (crlf ? 2 : 1)
    if (offset >= text.length) break
    start = offset
    record = []
  }
  return records
}
