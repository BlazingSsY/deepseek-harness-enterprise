const pad = (value: number): string => String(value).padStart(2, '0')

/** Local time as `YYYY-MM-DD HH:mm`, or a dash when absent. */
export function formatTime(ms: number | null, seconds = false): string {
  if (ms === null) return '—'
  const d = new Date(ms)
  const base = `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return seconds ? `${base}:${pad(d.getSeconds())}` : base
}

export function formatRelative(ms: number): string {
  const seconds = Math.round((Date.now() - ms) / 1000)
  if (seconds < 60) return '刚刚'
  if (seconds < 3600) return `${String(Math.floor(seconds / 60))} 分钟前`
  if (seconds < 86_400) return `${String(Math.floor(seconds / 3600))} 小时前`
  return `${String(Math.floor(seconds / 86_400))} 天前`
}

/** Seconds in the largest units that express them, such as `1 小时 30 分钟`. */
export function formatDuration(total: number): string {
  const units: [string, number][] = [['天', 86_400], ['小时', 3600], ['分钟', 60], ['秒', 1]]
  const parts: string[] = []
  let rest = Math.max(0, Math.round(total))
  for (const [label, size] of units) {
    const count = Math.floor(rest / size)
    if (count > 0) parts.push(`${String(count)} ${label}`)
    rest %= size
  }
  return parts.slice(0, 2).join(' ') || '0 秒'
}

export function formatCountdown(seconds: number): string {
  return `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`
}

/** Token counts such as `128K`; values that are not whole thousands stay exact. */
export function formatTokens(value: number): string {
  // 128000 is a multiple of both units; decimal thousands are how such limits are written.
  if (value >= 1000 && value % 1000 === 0) return `${String(value / 1000)}K`
  if (value >= 1024 && value % 1024 === 0) return `${String(value / 1024)}K`
  return value.toLocaleString('zh-CN')
}

/** Gateway identity used by the server when it rotates keys by address. */
export function gatewayOf(url: string): string {
  return url.replace(/\/+$/u, '')
}

const GROUPS = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!@#$%^*-_=+'] as const

function randomIndex(size: number): number {
  const limit = 256 - (256 % size)
  const byte = new Uint8Array(1)
  do crypto.getRandomValues(byte)
  while ((byte[0] ?? 0) >= limit)
  return (byte[0] ?? 0) % size
}

/** Random 16-character password with every character class and no look-alike characters. */
export function generatePassword(): string {
  const all = GROUPS.join('')
  const chars = GROUPS.map(group => group.charAt(randomIndex(group.length)))
  while (chars.length < 16) chars.push(all.charAt(randomIndex(all.length)))
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1)
    const a = chars[i] ?? ''
    chars[i] = chars[j] ?? ''
    chars[j] = a
  }
  return chars.join('')
}

/** Copy text, falling back to the legacy command on plain-HTTP intranet origins. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.style.cssText = 'position:fixed;opacity:0'
    const host = document.querySelector('.ant-modal-content, .ant-drawer-body') ?? document.body
    host.append(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    return copied
  }
}

function csvCell(value: string): string {
  // A leading formula character would execute when a spreadsheet opens the export.
  const safe = /^[=+\-@\t\r]/u.test(value) ? "'" + value : value
  return /[",\r\n]/u.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe
}

/** Save rows as a UTF-8 CSV that spreadsheet programs open without mojibake. */
export function downloadCsv(fileName: string, rows: readonly (readonly string[])[], escapeFormulas = true): void {
  const text = rows.map(row => row.map(cell => escapeFormulas ? csvCell(cell)
    : /[",\r\n]/u.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell).join(',')).join('\r\n')
  const url = URL.createObjectURL(new Blob(['﻿' + text + '\r\n'], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.click()
  setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
}
