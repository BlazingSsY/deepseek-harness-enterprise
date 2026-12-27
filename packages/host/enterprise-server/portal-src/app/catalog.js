/**
 * Package catalog, platform detection and /api/downloads normalization.
 * Pure ES2019 module (no DOM, no React) so tools/check-detect.mjs can unit-check it in Node.
 * Runtime floor: Chromium 83 (奇安信可信浏览器 83–92, Chrome 92).
 *
 * Naming red-line: user-visible platform names are only `Windows版`, `信创 x86 架构`,
 * `信创 arm64 架构`. Never derive a label from the Windows NT version.
 */

export const VERSION = '0.2.1'
export const ORIGIN = 'https://harness.jz'

/** Three platform categories, fixed order. */
export const PLATFORMS = [
  {
    id: 'windows-x64', name: 'Windows版', arch: 'x64', archLabel: 'x64 · 64 位',
    sub: '64 位 Windows 桌面办公终端',
    primary: 'windows-x64-setup', alt: 'windows-x64-portable',
  },
  {
    id: 'kylin-x64', name: '信创 x86 架构', arch: 'x86_64', archLabel: 'x86_64 / amd64',
    sub: '银河麒麟 V10 · 海光 / 兆芯 / Intel 处理器终端',
    primary: 'kylin-x64-deb', alt: 'kylin-x64-portable',
  },
  {
    id: 'kylin-arm64', name: '信创 arm64 架构', arch: 'aarch64', archLabel: 'ARM64 / aarch64',
    sub: '银河麒麟 V10 · 飞腾 / 鲲鹏 处理器终端',
    primary: 'kylin-arm64-deb', alt: 'kylin-arm64-portable',
  },
]

/** The six V0.2.1 delivery packages. `expect` is the generic filename hint shown when unmounted. */
export const CATALOG = [
  {
    id: 'windows-x64-setup', platform: 'windows-x64', mode: 'install', ext: '.exe',
    title: 'Windows版 — 安装程序',
    desc: '系统安装版，推荐办公终端使用；向导式安装，自动创建桌面与开始菜单快捷方式。',
    expect: 'jizai-harness-windows-*-setup-x64.exe',
    pattern: /^jizai-harness-win(?:dows|7)-\d+\.\d+\.\d+-setup-x64\.exe$/i,
  },
  {
    id: 'windows-x64-portable', platform: 'windows-x64', mode: 'portable', ext: '.zip',
    title: 'Windows版 — 免安装绿色版',
    desc: '绿色免安装，解压即用；不写系统注册表，适合受限权限终端或便携使用。',
    expect: 'jizai-harness-windows-*-portable-x64.zip',
    pattern: /^jizai-harness-win(?:dows|7)-\d+\.\d+\.\d+-portable-x64\.zip$/i,
  },
  {
    id: 'kylin-x64-deb', platform: 'kylin-x64', mode: 'install', ext: '.deb',
    title: '信创 x86 架构 — DEB 系统安装包',
    desc: '系统安装版，集成系统应用菜单，可通过包管理器完整卸载清理。',
    expect: 'jz-harness_*_amd64.deb',
    pattern: /^jz-harness_\d+\.\d+\.\d+[\w.+~-]*_amd64\.deb$/,
  },
  {
    id: 'kylin-x64-portable', platform: 'kylin-x64', mode: 'portable', ext: '.AppImage.tar.gz',
    title: '信创 x86 架构 — 绿色免安装版',
    desc: '绿色免安装，免 root 权限，解压后双击启动器即可运行。',
    expect: 'jz-harness-*-x86_64.AppImage.tar.gz',
    pattern: /^jz-harness-\d+\.\d+\.\d+[\w.+~-]*-x86_64\.AppImage\.tar\.gz$/,
  },
  {
    id: 'kylin-arm64-deb', platform: 'kylin-arm64', mode: 'install', ext: '.deb',
    title: '信创 arm64 架构 — DEB 系统安装包',
    desc: '系统安装版，适配飞腾 / 鲲鹏 ARM64 终端，集成系统应用菜单。',
    expect: 'jz-harness_*_arm64.deb',
    pattern: /^jz-harness_\d+\.\d+\.\d+[\w.+~-]*_arm64\.deb$/,
  },
  {
    id: 'kylin-arm64-portable', platform: 'kylin-arm64', mode: 'portable', ext: '.AppImage.tar.gz',
    title: '信创 arm64 架构 — 绿色免安装版',
    desc: '绿色免安装，免 root 权限，解压后双击启动器即可运行。',
    expect: 'jz-harness-*-arm64.AppImage.tar.gz',
    pattern: /^jz-harness-\d+\.\d+\.\d+[\w.+~-]*-arm64\.AppImage\.tar\.gz$/,
  },
]

export const MODE_LABEL = { install: '系统安装版', portable: '绿色免安装' }

export function platformById(id) { return PLATFORMS.find(p => p.id === id) }
export function entryById(id) { return CATALOG.find(e => e.id === id) }

/**
 * Identify the browser shell. 奇安信可信浏览器 (QiAnXin Trusted Browser) ships Chromium 83–92 builds on
 * Windows and on Kylin x86_64 / aarch64 and marks its UA with `QianxinBrowser/x`, `QiAnXin` or `QAX`.
 * @param {string} ua navigator.userAgent
 * @returns {{id: string, name: string, engine: (number|null)}}
 */
export function detectBrowser(ua) {
  const u = String(ua || '')
  const m = /\bChrom(?:e|ium)\/(\d+)/.exec(u)
  const engine = m ? parseInt(m[1], 10) : null
  if (/qianxin|qaxbrowser|\bqax\b/i.test(u)) return { id: 'qianxin', name: '奇安信可信浏览器', engine }
  if (/\bEdg(?:e|A|iOS)?\//.test(u)) return { id: 'edge', name: 'Edge', engine }
  if (engine !== null) return { id: 'chromium', name: 'Chromium 内核浏览器', engine }
  return { id: 'other', name: '浏览器', engine }
}

/**
 * Detect the visitor's client platform.
 * @param {string} ua navigator.userAgent
 * @param {string} platform navigator.platform
 * @returns {{platform: (string|null), os: string, label: string, note: string, browser: {id: string, name: string, engine: (number|null)}}}
 */
export function detectPlatform(ua, platform) {
  const browser = detectBrowser(ua)
  const r = (platformId, os, label, note) => ({ platform: platformId, os, label, note, browser })
  const u = String(ua || '').toLowerCase()
  const p = String(platform || '').toLowerCase()
  const both = u + ' ' + p
  if (/windows nt|win64|wow64/.test(u) || p.indexOf('win') === 0) {
    const is64 = /win64|wow64|x64|amd64/.test(both)
    return r('windows-x64', 'windows', 'Windows版（x64）', is64 ? '' : '未能确认系统为 64 位；客户端仅提供 x64 版本。')
  }
  if (/android|iphone|ipad|ipod/.test(u)) {
    return r(null, 'mobile', '移动设备', '客户端仅支持桌面办公终端，请在办公电脑上下载安装。')
  }
  if (/linux|x11|cros/.test(u) || p.indexOf('linux') === 0) {
    if (/aarch64|arm64|armv8/.test(both)) return r('kylin-arm64', 'linux', '信创 arm64 架构（aarch64）', '')
    if (/x86_64|amd64|x64/.test(both)) return r('kylin-x64', 'linux', '信创 x86 架构（x86_64）', '')
    if (/loongarch|mips/.test(both)) return r(null, 'linux', '信创终端（其他架构）', '当前仅提供 x86_64 与 aarch64 两种信创架构客户端，请联系所属单位管理员。')
    return r(null, 'linux', '信创终端（架构未识别）', '请在终端执行 uname -m：输出 x86_64 选择信创 x86 架构，输出 aarch64 选择信创 arm64 架构。')
  }
  if (/mac os x|macintosh/.test(u)) {
    return r(null, 'mac', 'macOS', '暂未提供 macOS 客户端，下方安装包可供其他终端下载使用。')
  }
  return r(null, 'unknown', '未识别的系统', '请根据目标终端的操作系统与处理器架构选择安装包。')
}

/** Refine an undetermined Linux architecture with UA Client Hints (Chromium 90+). Never rejects. */
export function refineWithClientHints(detection) {
  const uad = typeof navigator !== 'undefined' ? navigator.userAgentData : undefined
  if (detection.platform !== null || detection.os !== 'linux' || !uad || typeof uad.getHighEntropyValues !== 'function') {
    return Promise.resolve(detection)
  }
  return uad.getHighEntropyValues(['architecture', 'bitness']).then(hints => {
    const arch = String(hints.architecture || '').toLowerCase()
    const keepBrowser = d => Object.assign({}, d, { browser: detection.browser })
    if (arch === 'arm' && hints.bitness === '64') return keepBrowser(detectPlatform('linux aarch64', ''))
    if (arch === 'x86' && hints.bitness === '64') return keepBrowser(detectPlatform('linux x86_64', ''))
    return detection
  }, () => detection)
}

/**
 * Classify a delivered package filename into a catalog id.
 * Windows packages accept both the current `jizai-harness-windows-*` prefix and the legacy
 * pre-rename prefix (matched by `win(?:dows|7)` in each entry's pattern).
 * @param {string} filename
 * @returns {string|null}
 */
export function classifyFilename(filename) {
  if (typeof filename !== 'string') return null
  const entry = CATALOG.find(e => e.pattern.test(filename))
  return entry ? entry.id : null
}

/**
 * Normalize the /api/downloads payload into a map keyed by catalog id.
 * Items are keyed by `id`; items without a known `id` are classified by `filename`.
 * Unknown items are ignored; missing ids become `{ available: false }`.
 */
export function normalizeManifest(raw) {
  const map = {}
  const list = raw && Array.isArray(raw.packages) ? raw.packages : []
  for (const item of list) {
    if (!item) continue
    const id = typeof item.id === 'string' && entryById(item.id) ? item.id : classifyFilename(item.filename)
    if (!id || map[id]) continue
    map[id] = {
      available: item.available === true,
      filename: typeof item.filename === 'string' ? item.filename : null,
      size: typeof item.size === 'number' ? item.size : null,
      sha256: typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/.test(item.sha256) ? item.sha256 : null,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
      url: typeof item.url === 'string' ? item.url : null,
    }
    if (!map[id].filename) map[id].available = false
  }
  for (const entry of CATALOG) if (!map[entry.id]) map[entry.id] = { available: false }
  return map
}

export function formatSize(bytes) {
  if (typeof bytes !== 'number' || !isFinite(bytes) || bytes <= 0) return '—'
  const mb = bytes / 1048576
  return mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(1) + ' MB'
}

export function formatSkillSize(bytes) {
  if (typeof bytes !== 'number' || !isFinite(bytes) || bytes <= 0) return '—'
  if (bytes < 1024) return bytes + ' B'
  const kb = bytes / 1024
  if (kb < 1024) return kb >= 100 ? Math.round(kb) + ' KB' : kb.toFixed(1) + ' KB'
  const mb = kb / 1024
  return mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(1) + ' MB'
}

export function formatDate(iso) {
  if (typeof iso !== 'string') return '—'
  const d = new Date(iso)
  if (isNaN(d.getTime())) return '—'
  const p = n => (n < 10 ? '0' + n : String(n))
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}

export function shortSha(sha) { return sha.slice(0, 20) + '…' + sha.slice(-12) }

/** Absolute or same-origin download URL for a mounted package. */
export function packageUrl(info, base) {
  return (base || '') + (info.url || '/downloads/' + encodeURIComponent(info.filename))
}
