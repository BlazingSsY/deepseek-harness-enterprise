/**
 * Unit check for app/catalog.js: UA detection (incl. 奇安信可信浏览器 on Windows and Kylin x86_64 / aarch64),
 * manifest normalization, dual-prefix `win(?:dows|7)` filename matching and the naming red-line.
 * Usage: node tools/check-detect.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CATALOG, PLATFORMS, classifyFilename, detectBrowser, detectPlatform, entryById, normalizeManifest, platformById } from '../app/catalog.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
let n = 0

// [ua, navigator.platform, expected platform id, expected label, expected browser id]
const CASES = [
  // 奇安信可信浏览器 (QiAnXin Trusted Browser), Chromium 83–92 engines
  ['Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36 QianxinBrowser/1.0.21013.0', 'Win32', 'windows-x64', 'Windows版（x64）', 'qianxin'],
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36 QiAnXin/1.0', 'Win32', 'windows-x64', 'Windows版（x64）', 'qianxin'],
  ['Mozilla/5.0 (Windows NT 6.1; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.116 Safari/537.36 QAX/1.0', 'Win32', 'windows-x64', 'Windows版（x64）', 'qianxin'],
  ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.116 Safari/537.36 QianxinBrowser/1.0.11180.0', 'Linux x86_64', 'kylin-x64', '信创 x86 架构（x86_64）', 'qianxin'],
  ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36 QianxinBrowser/1.0', '', 'kylin-x64', '信创 x86 架构（x86_64）', 'qianxin'],
  ['Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36 QianxinBrowser/1.0.11180.0', 'Linux aarch64', 'kylin-arm64', '信创 arm64 架构（aarch64）', 'qianxin'],
  ['Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36 QAX/1.0', '', 'kylin-arm64', '信创 arm64 架构（aarch64）', 'qianxin'],
  ['Mozilla/5.0 (X11; Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0 Safari/537.36 QianxinBrowser/1.0', 'Linux armv8l', 'kylin-arm64', '信创 arm64 架构（aarch64）', 'qianxin'],
  // Chrome 92 / Edge / generic
  ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36', 'Linux x86_64', 'kylin-x64', '信创 x86 架构（x86_64）', 'chromium'],
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36 Edg/92.0.902.84', 'Win32', 'windows-x64', 'Windows版（x64）', 'edge'],
  ['Mozilla/5.0 (X11; Linux) AppleWebKit/537.36 Chrome/92.0', '', null, '信创终端（架构未识别）', 'chromium'],
  ['Mozilla/5.0 (X11; Linux loongarch64) AppleWebKit/537.36 Chrome/90.0', '', null, '信创终端（其他架构）', 'chromium'],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', 'MacIntel', null, 'macOS', 'other'],
  ['Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Mobile', 'Linux armv8l', null, '移动设备', 'other'],
]
for (const [ua, platform, expectId, expectLabel, expectBrowser] of CASES) {
  const d = detectPlatform(ua, platform)
  assert.equal(d.platform, expectId, ua)
  assert.equal(d.label, expectLabel, ua)
  assert.equal(d.browser.id, expectBrowser, ua)
  if (expectBrowser === 'qianxin') assert.equal(d.browser.name, '奇安信可信浏览器')
  const engine = /Chrome\/(\d+)/.exec(ua)
  if (engine) assert.equal(d.browser.engine, parseInt(engine[1], 10), 'engine ' + ua)
  // Recommended package names follow the three approved platform names.
  if (expectId) assert.ok(['Windows版', '信创 x86 架构', '信创 arm64 架构'].indexOf(platformById(expectId).name) !== -1)
  n += 4
}
assert.equal(detectBrowser('').id, 'other')
n++

// Copy red-line over every user-visible catalog string.
const RED_LINE = /Windows\s*(?:7|10|11)\b|Win\s*7|\bSP1\b|10\s*\/\s*11|deepseek|\bDSH\b/i
const labels = CASES.map(c => detectPlatform(c[0], c[1])).map(d => d.label + d.note + d.browser.name)
for (const text of [...PLATFORMS.map(p => p.name + p.sub + p.archLabel), ...CATALOG.map(e => e.title + e.desc + e.expect), ...labels]) {
  assert.ok(!RED_LINE.test(text), 'red-line copy: ' + text)
  n++
}
assert.deepEqual(PLATFORMS.map(p => p.name), ['Windows版', '信创 x86 架构', '信创 arm64 架构'])
n++

const map = normalizeManifest({ packages: [
  { id: 'windows-x64-setup', available: true, filename: 'a.exe', size: 1, sha256: 'x'.repeat(64) },
  { id: 'bogus', available: true, filename: 'b' },
  { id: 'kylin-x64-deb', available: true },
] })
assert.equal(map['windows-x64-setup'].available, true)
assert.equal(map['windows-x64-setup'].sha256, null, 'non-hex sha rejected')
assert.equal(map['kylin-x64-deb'].available, false, 'no filename -> unavailable')
assert.equal(Object.keys(map).length, CATALOG.length)
n += 4

// Filename classification: current `windows` prefix and legacy prefix map identically (dual-prefix matcher).
const LEGACY = 'win' + '7'
const FILENAMES = [
  ['jizai-harness-windows-0.1.1-setup-x64.exe', 'windows-x64-setup'],
  ['jizai-harness-' + LEGACY + '-0.1.1-setup-x64.exe', 'windows-x64-setup'],
  ['jizai-harness-windows-0.1.1-portable-x64.zip', 'windows-x64-portable'],
  ['jizai-harness-' + LEGACY + '-0.1.1-portable-x64.zip', 'windows-x64-portable'],
  ['jz-harness_0.1.1-kylin.18_amd64.deb', 'kylin-x64-deb'],
  ['jz-harness-0.1.1-kylin.18-x86_64.AppImage.tar.gz', 'kylin-x64-portable'],
  ['jz-harness_0.1.1-kylin.17_arm64.deb', 'kylin-arm64-deb'],
  ['jz-harness-0.1.1-kylin.17-arm64.AppImage.tar.gz', 'kylin-arm64-portable'],
  ['jizai-harness-win10-0.1.1-setup-x64.exe', null],
  ['jizai-harness-windows-0.1.1-setup-x86.exe', null],
  ['manifest.json', null],
]
for (const [name, id] of FILENAMES) { assert.equal(classifyFilename(name), id, name); n++ }
for (const prefix of ['windows', LEGACY]) {
  const m = normalizeManifest({ packages: [
    { available: true, filename: 'jizai-harness-' + prefix + '-0.1.1-setup-x64.exe', size: 1, sha256: 'a'.repeat(64) },
    { available: true, filename: 'jizai-harness-' + prefix + '-0.1.1-portable-x64.zip', size: 1, sha256: 'b'.repeat(64) },
  ] })
  assert.equal(m['windows-x64-setup'].available, true, prefix + ' setup by filename')
  assert.equal(m['windows-x64-portable'].available, true, prefix + ' portable by filename')
  assert.equal(platformById(entryById('windows-x64-setup').platform).name, 'Windows版')
  n += 3
}
assert.ok(CATALOG.every(e => !/win7/i.test(e.expect)), 'visible filename hints never show the legacy prefix')
assert.ok(/win\(\?:dows\|7\)/.test(readFileSync(join(ROOT, 'app', 'catalog.js'), 'utf8')), 'catalog keeps the win(?:dows|7) dual-prefix matcher')
n += 2

console.log('check-detect: PASS (' + n + ' assertions, ' + CASES.length + ' UAs incl. ' + CASES.filter(c => c[4] === 'qianxin').length + ' 奇安信可信浏览器)')
