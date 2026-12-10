/** Read RFC 4180 records while retaining blank records for import diagnostics. */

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
