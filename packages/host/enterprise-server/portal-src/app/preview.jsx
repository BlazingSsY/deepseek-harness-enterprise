/**
 * DESIGN PREVIEW ONLY - never shipped to production.
 * Renders the same <Portal> with sample /api/downloads payloads and simulated 奇安信可信浏览器 User-Agents,
 * plus a dismissible switcher bar. Deep link: portal-preview.html#os=kylin-arm64&mount=none&bar=0
 * Sample sizes and SHA-256 values were read from the real V0.2.1 baseline packages.
 *
 * For tools/shot.ps1 the preview publishes, on <body>:
 *   data-pv-offsets  section offsets (px) used to crop screenshots
 *   data-pv-fonts    status of every embedded @font-face after document.fonts.ready
 */
import { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ORIGIN, detectPlatform, normalizeManifest } from './catalog.js'
import Icon from './icons.jsx'
import Portal from './Portal.jsx'
import './portal.css'

const SAMPLE_PACKAGES = [
  { id: 'windows-x64-setup', filename: 'jizai-harness-windows-0.2.1-setup-x64.exe', size: 68863339,
    sha256: 'eb9a455b6f8e3a6bb38080093f356e981035f3827e88d8d6893373bb0b68330c', updatedAt: '2026-12-26T10:00:00Z' },
  { id: 'windows-x64-portable', filename: 'jizai-harness-windows-0.2.1-portable-x64.zip', size: 93973736,
    sha256: '3234fdf92f37c800bdee4d7af80dd3fc09d25be8e199dfeec9d06b2c4b2a8863', updatedAt: '2026-12-26T10:00:00Z' },
  { id: 'kylin-x64-deb', filename: 'jz-harness_0.2.1-kylin_amd64.deb', size: 312647952,
    sha256: '2cea89bc6358db954364ec19421763e221d51fa6c4d7d417699f6d3b42918cb2', updatedAt: '2026-12-26T10:00:00Z' },
  { id: 'kylin-x64-portable', filename: 'jz-harness-0.2.1-kylin-x86_64.AppImage.tar.gz', size: 384062441,
    sha256: '9039c2f2de55ffa7e01b128cb4d15d408d5288eac36dfc55c2e0e48ee02d199c', updatedAt: '2026-12-26T10:00:00Z' },
  { id: 'kylin-arm64-deb', filename: 'jz-harness_0.2.1-kylin_arm64.deb', size: 296552136,
    sha256: '21240bc0342ccfc419fc5777958662ff51681060601208cb97328c0268967c2b', updatedAt: '2026-12-26T10:00:00Z' },
  { id: 'kylin-arm64-portable', filename: 'jz-harness-0.2.1-kylin-arm64.AppImage.tar.gz', size: 379015521,
    sha256: 'edcea342e97304549feaec470f979675c041310a12d8b8464b7af16cc84a0d52', updatedAt: '2026-12-26T10:00:00Z' },
]

const SAMPLE_SKILLS = [
  { name: 'docx-format-check', version: '1.2.0', title: '公文与技术文档规范校验', description: '自动核查 Word 文档版式、章节编号与密级标识，输出修正建议清单。', category: 'documents', tags: ['Word', '文档校验'], sizeBytes: 42800, sha256: '1111111111111111111111111111111111111111111111111111111111111111', recommended: true },
  { name: 'excel-formula-audit', version: '1.1.0', title: 'Excel 报表公式审计', description: '扫描工作簿中的循环引用、断链公式与异常汇总单元格，辅助数据复核。', category: 'spreadsheets', tags: ['Excel', '报表'], sizeBytes: 38912, sha256: '2222222222222222222222222222222222222222222222222222222222222222', recommended: true },
  { name: 'code-review-assistant', version: '2.0.1', title: '工程代码规范与缺陷审查', description: '结合项目基线规则扫描常见空指针、边界条件与并发隐患并生成审查摘要。', category: 'development', tags: ['代码审查', '研发'], sizeBytes: 56320, sha256: '3333333333333333333333333333333333333333333333333333333333333333', recommended: true },
  { name: 'security-baseline-scan', version: '1.0.4', title: '内网安全配置基线核查', description: '检查工程配置文件中的明文密钥、不安全协议与权限过宽问题。', category: 'security', tags: ['安全', '基线'], sizeBytes: 31200, sha256: '4444444444444444444444444444444444444444444444444444444444444444', recommended: true },
  { name: 'sql-query-optimizer', version: '1.3.0', title: 'SQL 查询与索引诊断', description: '分析复杂查询执行计划，给出索引优化与全表扫描消除建议。', category: 'databases', tags: ['SQL', '性能'], sizeBytes: 29696, sha256: '5555555555555555555555555555555555555555555555555555555555555555', recommended: false },
  { name: 'meeting-minutes-kit', version: '1.0.2', title: '会议纪要结构化整理', description: '将原始会议记录整理为议题结论、待办事项、责任人与截止时间表。', category: 'office', tags: ['纪要', '办公'], sizeBytes: 24576, sha256: '6666666666666666666666666666666666666666666666666666666666666666', recommended: false },
  { name: 'workflow-checklist', version: '1.1.2', title: '研发交付检查单自动化', description: '按阶段生成集成验证、静态门禁与上线前核查清单并汇总执行状态。', category: 'workflow', tags: ['交付', '自动化'], sizeBytes: 27400, sha256: '7777777777777777777777777777777777777777777777777777777777777777', recommended: false },
  { name: 'knowledge-glossary', version: '1.0.0', title: '领域术语库维护助手', description: '从技术规范与设计文档中抽取核心术语，维护团队统一词汇表。', category: 'knowledge', tags: ['知识库', '术语'], sizeBytes: 21504, sha256: '8888888888888888888888888888888888888888888888888888888888888888', recommended: false },
]

/** "partial": these are mounted, and windows-x64-portable shows the hash-pending state. */
const PARTIAL_READY = ['windows-x64-setup', 'windows-x64-portable', 'kylin-x64-deb', 'kylin-x64-portable']
const PARTIAL_PENDING_SHA = ['windows-x64-portable']

function manifestFor(mount) {
  return {
    version: '0.2.1',
    packages: SAMPLE_PACKAGES.map(p => {
      const ready = mount === 'all' || (mount === 'partial' && PARTIAL_READY.indexOf(p.id) !== -1)
      if (!ready) return { id: p.id, available: false }
      const pending = mount === 'partial' && PARTIAL_PENDING_SHA.indexOf(p.id) !== -1
      return Object.assign({}, p, { available: true, sha256: pending ? null : p.sha256, url: '/downloads/' + encodeURIComponent(p.filename) })
    }),
  }
}

/** Simulated 奇安信可信浏览器 (Chromium 83–92) User-Agents for the three terminal families. */
const OS_SIM = {
  auto: null,
  'windows-x64': { ua: 'Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36 QianxinBrowser/1.0.21013.0', platform: 'Win32' },
  'kylin-x64': { ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.116 Safari/537.36 QianxinBrowser/1.0.11180.0', platform: 'Linux x86_64' },
  'kylin-arm64': { ua: 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36 QianxinBrowser/1.0.11180.0', platform: 'Linux aarch64' },
  other: { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36', platform: 'MacIntel' },
}

const OS_OPTIONS = [
  { value: 'auto', label: '自动识别' },
  { value: 'windows-x64', label: 'Windows版' },
  { value: 'kylin-x64', label: '信创 x86 架构' },
  { value: 'kylin-arm64', label: '信创 arm64 架构' },
  { value: 'other', label: '其他系统' },
]
const MOUNT_OPTIONS = [
  { value: 'all', label: '6 包已就位' },
  { value: 'partial', label: '部分就位' },
  { value: 'none', label: '尚未上传' },
  { value: 'error', label: '服务异常' },
]
const VIEW_OPTIONS = [
  { value: 'home', label: '门户首页' },
  { value: 'ecosystem', label: '技能与插件生态' },
]

function readHash() {
  const out = { os: 'auto', mount: 'all', view: 'home', bar: true }
  String(location.hash || '').replace(/^#/, '').split('&').forEach(pair => {
    const kv = pair.split('=')
    if (kv[0] === 'os' && Object.prototype.hasOwnProperty.call(OS_SIM, kv[1])) out.os = kv[1]
    if (kv[0] === 'mount' && /^(all|partial|none|error)$/.test(kv[1])) out.mount = kv[1]
    if (kv[0] === 'view' && /^(home|ecosystem)$/.test(kv[1])) out.view = kv[1]
    if (kv[0] === 'bar' && kv[1] === '0') out.bar = false
    if (kv[0] === 'sim' && /^(manual-click|manual-kb|manual-portable)$/.test(kv[1])) out.sim = kv[1]
  })
  return out
}

/**
 * Screenshot-only interaction simulation (#sim=manual-click | manual-kb): focuses and clicks the
 * second #manual tab after a real-looking mouse press or a Tab key press, to verify focus-ring gating.
 * #sim=manual-portable only opens the third tab (信创 绿色免安装版) to capture its copy.
 */
function useInteractionSim(sim) {
  useEffect(() => {
    if (!sim) return undefined
    const t = setTimeout(() => {
      const tabs = document.querySelectorAll('#manual .tab')
      // Headless capture does not tick CSS transitions after a scripted click; settle tab styles instantly.
      document.documentElement.classList.add('pv-still')
      if (sim === 'manual-portable') {
        // Open the 信创 绿色免安装版 tab without focusing it (shows the copy, not a focus ring).
        if (tabs[2]) tabs[2].click()
        return
      }
      const tab = tabs[1]
      if (!tab) return
      // Start from keyboard modality so the mouse press must clear it.
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
      if (sim === 'manual-click') tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      tab.focus()
      tab.click()
    }, 300)
    return () => clearTimeout(t)
  }, [sim])
}

/** Publish section offsets on <body data-pv-offsets> so tools/shot.ps1 can crop screenshots. */
function useOffsetsProbe(deps) {
  useEffect(() => {
    const t = setTimeout(() => {
      const offsets = { height: document.documentElement.scrollHeight }
      ;['overview', 'features', 'environment', 'downloads', 'download-grid', 'ecosystem', 'manual'].forEach(id => {
        const el = document.getElementById(id)
        if (el) offsets[id] = Math.round(el.getBoundingClientRect().top + window.scrollY)
      })
      document.body.setAttribute('data-pv-offsets', JSON.stringify(offsets))
      // Hero geometry for screenshot reports (window ratio, title fit, chip clearance, overflow).
      const box2 = el => {
        const r = el.getBoundingClientRect()
        return [Math.round(r.left), Math.round(r.top + window.scrollY), Math.round(r.width), Math.round(r.height)]
      }
      const box = sel => {
        const el = document.querySelector(sel)
        return el ? box2(el) : null
      }
      const title = document.querySelector('.hero-title')
      let titleText = 0
      if (title) {
        const range = document.createRange()
        range.selectNodeContents(title)
        titleText = Math.round(range.getBoundingClientRect().width)
      }
      document.body.setAttribute('data-pv-metrics', JSON.stringify({
        viewport: window.innerWidth, scrollWidth: document.documentElement.scrollWidth,
        win: box('.win'), copy: box('.hero-copy'), title: box('.hero-title'),
        titleText, btns: Array.prototype.map.call(document.querySelectorAll('.hero-actions .btn'), b => Math.round(b.getBoundingClientRect().width)),
        actions: box('.hero-actions'),
        send: box('.win-send'), input: box('.win-composer'), fcA: box('.fc-a'), fcB: box('.fc-b'), fcC: box('.fc-c'),
        logo: box('.win-logo'), name: box('.win-name'), model: box('.win-model'), side: box('.win-side'), sideFoot: box('.ws-foot'),
        main: box('.win-main'), chips: Array.prototype.map.call(document.querySelectorAll('.wc-chip, .wc-attach'), c => box2(c)),
      }))
    }, 600)
    return () => clearTimeout(t)
  }, deps)
}

/** Force-load every embedded face, then publish their status for tools/shot.ps1. */
function probeFonts() {
  if (!document.fonts || typeof document.fonts.load !== 'function') {
    document.body.setAttribute('data-pv-fonts', JSON.stringify({ supported: false }))
    return
  }
  const probes = []
  ;[400, 500, 600, 700].forEach(w => {
    probes.push(document.fonts.load(w + ' 16px "Inter"', 'Ag'))
    probes.push(document.fonts.load(w + ' 16px "Portal Sans SC"', '中航'))
  })
  ;[400, 500].forEach(w => probes.push(document.fonts.load(w + ' 16px "JetBrains Mono"', '0x')))
  Promise.all(probes).then(() => document.fonts.ready).then(() => {
    const faces = []
    document.fonts.forEach(f => faces.push({ family: f.family.replace(/["']/g, ''), weight: String(f.weight), status: f.status }))
    const loaded = faces.filter(f => f.status === 'loaded').length
    const probe = document.createElement('span')
    probe.textContent = '中'
    document.body.appendChild(probe)
    const computed = getComputedStyle(document.body).fontFamily
    document.body.removeChild(probe)
    document.body.setAttribute('data-pv-fonts', JSON.stringify({
      supported: true, total: faces.length, loaded, faces,
      checks: {
        inter600: document.fonts.check('600 16px "Inter"', 'Ag'),
        sc700: document.fonts.check('700 16px "Portal Sans SC"', '中'),
        mono400: document.fonts.check('400 16px "JetBrains Mono"', '0'),
      },
      bodyFamily: computed,
    }))
  }, err => document.body.setAttribute('data-pv-fonts', JSON.stringify({ supported: true, error: String(err) })))
}

function Seg({ value, options, onChange, label }) {
  return (
    <div className="pv-seg" role="radiogroup" aria-label={label}>
      {options.map(o => (
        <button type="button" role="radio" key={o.value} aria-checked={value === o.value ? 'true' : 'false'}
          className={value === o.value ? 'is-on' : ''} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  )
}

function PreviewApp() {
  const initial = useMemo(readHash, [])
  const [os, setOs] = useState(initial.os)
  const [mount, setMount] = useState(initial.mount)
  const [view, setView] = useState(initial.view)
  const [open, setOpen] = useState(initial.bar)

  const detection = useMemo(() => {
    const sim = OS_SIM[os]
    return detectPlatform(sim ? sim.ua : navigator.userAgent, sim ? sim.platform : navigator.platform)
  }, [os])
  const packages = useMemo(() => (mount === 'error' ? null : normalizeManifest(manifestFor(mount))), [mount])
  useOffsetsProbe([os, mount, view])
  useEffect(probeFonts, [])
  useInteractionSim(initial.sim)

  return (
    <>
      <Portal key={os} packages={packages} serviceError={mount === 'error'} loading={false}
        detection={detection} downloadBase={ORIGIN} preview previewSkills={SAMPLE_SKILLS} previewPluginCount={24}
        view={view} onViewChange={setView} />
      {/* Keeps the bottom content fully clear of the fixed switcher when scrolled to the bottom. */}
      <div className={'pv-spacer' + (open ? '' : ' is-fab')} aria-hidden="true" />
      {open ? (
        <div className="pv-bar" role="region" aria-label="设计预览调试栏">
          <div className="pv-head">
            <span className="pv-title"><Icon name="sliders" size={15} /> 设计预览调试栏</span>
            <span className="pv-tag">仅预览 · 不进入生产</span>
            <button type="button" className="pv-close" aria-label="关闭调试栏" onClick={() => setOpen(false)}><Icon name="close" size={14} strokeWidth={2} /></button>
          </div>
          <div className="pv-row"><span className="pv-label">页面视图</span><Seg label="页面视图" value={view} onChange={setView} options={VIEW_OPTIONS} /></div>
          <div className="pv-row"><span className="pv-label">终端系统</span><Seg label="终端系统" value={os} onChange={setOs} options={OS_OPTIONS} /></div>
          <div className="pv-row"><span className="pv-label">./downloads/</span><Seg label="下载目录状态" value={mount} onChange={setMount} options={MOUNT_OPTIONS} /></div>
        </div>
      ) : (
        <button type="button" className="pv-fab" aria-label="打开设计预览调试栏" title="打开设计预览调试栏" onClick={() => setOpen(true)}>
          <Icon name="sliders" size={18} />
        </button>
      )}
    </>
  )
}

createRoot(document.getElementById('root')).render(<PreviewApp />)
