/**
 * Enterprise Skills & Plugins Ecosystem section (#ecosystem).
 * Same-origin fetches only:
 *   - GET /plugin-market/skills.json (standalone skills catalog)
 *   - GET /plugin-market/index.json  (optional plugin market count; silent degrade on error)
 * Written strictly for Chromium 83–92 (奇安信可信浏览器): no ES2021+ methods or logical assignment.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatSkillSize } from './catalog.js'
import Icon from './icons.jsx'
import { CommandBar, CopyButton, SectionTitle, usePortal } from './ui.jsx'

const SKILLS_URL = '/plugin-market/skills.json'
const MARKET_INDEX_URL = '/plugin-market/index.json'
const FETCH_TIMEOUT_MS = 10000
const PAGE_SIZE = 12
const SHA256_RE = /^[0-9a-f]{64}$/
const INSTALL_CMD = 'mkdir -p .agents/skills && tar -xzf <skill>.tar.gz -C .agents/skills'

const CATEGORY_LABELS = {
  development: '开发与运行时',
  documents: '文档与渲染',
  spreadsheets: 'Excel 与表格',
  databases: '数据库',
  security: '安全与权限',
  office: '文档与表格',
  images: '图片处理',
  knowledge: '知识库与笔记',
  tools: '工具与能力',
  workflow: '工作流与自动化',
  data: '数据整理',
  sessions: '会话与消息',
  memory: '记忆',
  skills: '技能包',
  ui: 'UI 增强',
  market: '插件与技能管理',
  theme: '主题与外观',
  fun: '娱乐',
  files: '文件与工作区',
  collaboration: '协作辅助',
}

function categoryLabel(id) {
  if (!id) return '其他'
  return CATEGORY_LABELS[id] || id
}

function fetchSameOriginJson(url) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = setTimeout(() => { if (controller) controller.abort() }, FETCH_TIMEOUT_MS)
  return fetch(url, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-cache',
    headers: { accept: 'application/json' },
    signal: controller ? controller.signal : undefined,
  }).then(res => {
    clearTimeout(timer)
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return res.json()
  }, err => {
    clearTimeout(timer)
    throw err
  })
}

/** Resolve a strict same-origin relative download path for a standalone skill archive. */
function skillDownloadPath(skill) {
  if (skill.sha256 && SHA256_RE.test(skill.sha256)) {
    return '/plugin-market/skills/' + skill.sha256 + '.tar.gz'
  }
  if (typeof skill.downloadUrl === 'string' && skill.downloadUrl) {
    const raw = skill.downloadUrl
    if (raw.indexOf('//') === 0 || raw.indexOf('..') !== -1 || raw.indexOf('\\') !== -1) {
      return ''
    }
    try {
      const parsed = new URL(raw, window.location.origin)
      if (parsed.origin !== window.location.origin) return ''
      const normalized = parsed.pathname
      if (!normalized || normalized.indexOf('//') === 0 || normalized.indexOf('..') !== -1) {
        return ''
      }
      if (normalized.indexOf('/plugin-market/skills/') !== 0) return ''
      let decoded = ''
      try {
        decoded = decodeURIComponent(normalized)
      } catch (e) {
        return ''
      }
      if (decoded.indexOf('//') === 0 || decoded.indexOf('..') !== -1 || decoded.indexOf('\\') !== -1) {
        return ''
      }
      if (decoded.indexOf('/plugin-market/skills/') !== 0) return ''
      return normalized
    } catch (e) {
      return ''
    }
  }
  return ''
}

function skillFilename(skill) {
  const safeName = String(skill.name || 'skill').replace(/[^a-zA-Z0-9._-]+/g, '-')
  const safeVer = skill.version ? '-' + String(skill.version).replace(/[^a-zA-Z0-9._-]+/g, '-') : ''
  return safeName + safeVer + '.tar.gz'
}

function normalizeSkills(raw) {
  const list = raw && Array.isArray(raw.skills) ? raw.skills : []
  const out = []
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (!item || typeof item !== 'object') continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (!name) continue
    const sha256 = typeof item.sha256 === 'string' && SHA256_RE.test(item.sha256) ? item.sha256 : ''
    const tags = Array.isArray(item.tags) ? item.tags.filter(t => typeof t === 'string' && t.trim() !== '') : []
    const category = typeof item.category === 'string' && item.category.trim() !== '' ? item.category.trim() : 'other'
    out.push({
      name,
      version: typeof item.version === 'string' ? item.version.trim() : '',
      title: typeof item.title === 'string' && item.title.trim() !== '' ? item.title.trim() : name,
      description: typeof item.description === 'string' ? item.description.trim() : '',
      category,
      tags,
      sizeBytes: typeof item.sizeBytes === 'number' && isFinite(item.sizeBytes) ? item.sizeBytes : 0,
      sha256,
      downloadUrl: typeof item.downloadUrl === 'string' ? item.downloadUrl : '',
      recommended: item.recommended === true,
    })
  }
  return out
}

function buildPageButtons(current, total) {
  if (total <= 7) {
    const arr = []
    for (let i = 1; i <= total; i++) arr.push(i)
    return arr
  }
  const pages = [1]
  let start = Math.max(2, current - 1)
  let end = Math.min(total - 1, current + 1)
  if (current <= 3) { start = 2; end = 4 }
  if (current >= total - 2) { start = total - 3; end = total - 1 }
  if (start > 2) pages.push('ellipsis-l')
  for (let i = start; i <= end; i++) pages.push(i)
  if (end < total - 1) pages.push('ellipsis-r')
  pages.push(total)
  return pages
}

function SkillCard({ skill }) {
  const ctx = usePortal()
  const path = skillDownloadPath(skill)
  const href = path ? (ctx.downloadBase || '') + path : ''
  const filename = skillFilename(skill)
  const shownTags = skill.tags.slice(0, 3)

  const onDownloadClick = event => {
    if (!ctx.preview) return
    event.preventDefault()
    ctx.notify('设计预览：正式环境将直接下载 ' + filename, 'info')
  }

  return (
    <article className={'card skill-card' + (skill.recommended ? ' is-recommended' : '')}>
      <div className="skill-top">
        <div className="skill-badges">
          <span className="skill-cat">{categoryLabel(skill.category)}</span>
          {skill.recommended ? (
            <span className="skill-rec">
              <Icon name="star" size={12} strokeWidth={2} />
              <span>精选推荐</span>
            </span>
          ) : null}
        </div>
        {skill.version ? <span className="skill-ver num">v{skill.version}</span> : null}
      </div>

      <h4 className="skill-title" title={skill.title}>{skill.title}</h4>
      <code className="skill-slug" title={skill.name}>{skill.name}</code>

      <p className="skill-desc" title={skill.description || '暂无简介'}>
        {skill.description || '内网独立技能包，解压至项目工作区后可直接在会话中调用。'}
      </p>

      <div className="skill-meta">
        <span className="skill-size num">
          <Icon name="box" size={13} strokeWidth={1.8} />
          <span>{formatSkillSize(skill.sizeBytes)}</span>
        </span>
        {shownTags.map(tag => (
          <span className="skill-tag" key={tag} title={tag}>{tag}</span>
        ))}
      </div>

      {skill.sha256 ? (
        <div className="pkg-sha skill-sha">
          <span className="pkg-sha-label"><Icon name="shield" size={13} />SHA-256</span>
          <code className="pkg-sha-value" title={skill.sha256}>{skill.sha256}</code>
          <CopyButton text={skill.sha256} toast="已复制技能包 SHA-256 校验值" />
        </div>
      ) : null}

      {href ? (
        <a className="btn btn-primary btn-sm skill-dl" href={href} download={filename} title={filename} onClick={onDownloadClick}>
          <Icon name="download" size={15} strokeWidth={1.9} />
          <span>下载技能包 (.tar.gz)</span>
        </a>
      ) : (
        <button type="button" className="btn btn-off btn-sm skill-dl" disabled>暂不可下载</button>
      )}
    </article>
  )
}

export default function Ecosystem({ previewSkills = null, previewPluginCount = null }) {
  const ctx = usePortal()
  const [skills, setSkills] = useState(() => (ctx.preview && Array.isArray(previewSkills) ? normalizeSkills({ skills: previewSkills }) : []))
  const [loading, setLoading] = useState(() => !ctx.preview)
  const [error, setError] = useState(false)
  const [pluginCount, setPluginCount] = useState(() => (ctx.preview && typeof previewPluginCount === 'number' ? previewPluginCount : null))
  const [query, setQuery] = useState('')
  const [activeCategory, setActiveCategory] = useState('all')
  const [page, setPage] = useState(1)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const loadSkills = useCallback(() => {
    if (ctx.preview) return
    setLoading(true)
    setError(false)
    fetchSameOriginJson(SKILLS_URL).then(raw => {
      if (!mountedRef.current) return
      setSkills(normalizeSkills(raw))
      setLoading(false)
    }, () => {
      if (!mountedRef.current) return
      setSkills([])
      setError(true)
      setLoading(false)
    })
    fetchSameOriginJson(MARKET_INDEX_URL).then(raw => {
      if (!mountedRef.current) return
      if (raw && Array.isArray(raw.plugins)) setPluginCount(raw.plugins.length)
    }, () => {
      // Optional plugin overview fails silently.
    })
  }, [ctx.preview])

  useEffect(() => {
    if (ctx.preview) return undefined
    loadSkills()
    return undefined
  }, [ctx.preview, loadSkills])

  const categoryStats = useMemo(() => {
    const counts = {}
    let recommendedCount = 0
    for (let i = 0; i < skills.length; i++) {
      const s = skills[i]
      if (s.recommended) recommendedCount++
      counts[s.category] = (counts[s.category] || 0) + 1
    }
    const items = Object.keys(counts).map(id => ({
      id,
      label: categoryLabel(id),
      count: counts[id],
    }))
    items.sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count
      return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)
    })
    return { recommendedCount, items }
  }, [skills])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return skills.filter(s => {
      if (activeCategory === 'recommended' && !s.recommended) return false
      if (activeCategory !== 'all' && activeCategory !== 'recommended' && s.category !== activeCategory) return false
      if (!q) return true
      if (s.name.toLowerCase().indexOf(q) !== -1) return true
      if (s.title.toLowerCase().indexOf(q) !== -1) return true
      if (s.description.toLowerCase().indexOf(q) !== -1) return true
      if (categoryLabel(s.category).toLowerCase().indexOf(q) !== -1) return true
      for (let i = 0; i < s.tags.length; i++) {
        if (s.tags[i].toLowerCase().indexOf(q) !== -1) return true
      }
      return false
    })
  }, [skills, query, activeCategory])

  useEffect(() => { setPage(1) }, [query, activeCategory])

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const safePage = Math.min(page, totalPages)
  const startIndex = (safePage - 1) * PAGE_SIZE
  const visibleSkills = filtered.slice(startIndex, startIndex + PAGE_SIZE)
  const pageButtons = buildPageButtons(safePage, totalPages)
  const isFiltered = query.trim() !== '' || activeCategory !== 'all'

  const resetFilters = () => {
    setQuery('')
    setActiveCategory('all')
    setPage(1)
  }

  return (
    <section id="ecosystem" className="section eco-section is-standalone">
      <div className="wrap">
        <SectionTitle as="h1" lead="企业内网插件市场开箱即用，支持在桌面客户端一键安装插件，也可按需下载独立技能包扩展工作区能力。">
          技能与插件生态
        </SectionTitle>

        <div className="eco-banner">
          <div className="eco-banner-icon" aria-hidden="true">
            <Icon name="layers" size={24} strokeWidth={1.7} />
          </div>
          <div className="eco-banner-body">
            <div className="eco-banner-head">
              <h3 className="eco-banner-title">桌面客户端内置企业插件市场</h3>
              {typeof pluginCount === 'number' && pluginCount > 0 ? (
                <span className="eco-plugin-count num">
                  <span className="eco-count-dot" aria-hidden="true" />
                  <span>已上架 {pluginCount} 款企业插件</span>
                </span>
              ) : null}
            </div>
            <p className="eco-banner-desc">
              在桌面客户端中打开 <b className="eco-path">设置 → 插件 → 发现</b>，即可直接检索并一键安装企业内网已上架的 Harness 插件。客户端开箱即连本企业服务端，无需手工配置仓库地址或密码。
            </p>
          </div>
        </div>

        <div className="eco-panel">
          <div className="eco-bar">
            <div className="eco-bar-heading">
              <h3 className="eco-sub-title">独立技能包（Skills）目录</h3>
              <span className="eco-summary num">
                {loading
                  ? '正在同步技能目录…'
                  : error
                    ? '目录加载异常'
                    : isFiltered
                      ? '匹配 ' + filtered.length + ' / 共 ' + skills.length + ' 项'
                      : '共 ' + skills.length + ' 项'}
              </span>
            </div>
            <div className="eco-search">
              <span className="eco-search-ico" aria-hidden="true"><Icon name="search" size={16} strokeWidth={1.8} /></span>
              <input
                type="text"
                className="eco-search-input"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="搜索技能名称、标题、描述或标签…"
                aria-label="搜索独立技能包"
              />
              {query ? (
                <button type="button" className="eco-search-clear" onClick={() => setQuery('')} aria-label="清空搜索关键词">
                  <Icon name="close" size={14} strokeWidth={2} />
                </button>
              ) : null}
            </div>
          </div>

          {!loading && !error && skills.length > 0 ? (
            <div className="eco-cats" role="tablist" aria-label="技能分类筛选">
              <button
                type="button"
                role="tab"
                aria-selected={activeCategory === 'all' ? 'true' : 'false'}
                className={'eco-cat-btn' + (activeCategory === 'all' ? ' is-on' : '')}
                onClick={() => setActiveCategory('all')}
              >
                <span>全部</span>
                <span className="eco-cat-num num">{skills.length}</span>
              </button>
              {categoryStats.recommendedCount > 0 ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeCategory === 'recommended' ? 'true' : 'false'}
                  className={'eco-cat-btn is-rec' + (activeCategory === 'recommended' ? ' is-on' : '')}
                  onClick={() => setActiveCategory('recommended')}
                >
                  <Icon name="star" size={12} strokeWidth={2} />
                  <span>精选推荐</span>
                  <span className="eco-cat-num num">{categoryStats.recommendedCount}</span>
                </button>
              ) : null}
              {categoryStats.items.map(cat => (
                <button
                  type="button"
                  role="tab"
                  key={cat.id}
                  aria-selected={activeCategory === cat.id ? 'true' : 'false'}
                  className={'eco-cat-btn' + (activeCategory === cat.id ? ' is-on' : '')}
                  onClick={() => setActiveCategory(cat.id)}
                >
                  <span>{cat.label}</span>
                  <span className="eco-cat-num num">{cat.count}</span>
                </button>
              ))}
            </div>
          ) : null}

          {loading ? (
            <div className="eco-state" role="status">
              <span className="eco-spin" aria-hidden="true" />
              <p className="eco-state-title">正在加载独立技能包目录…</p>
              <p className="eco-state-desc">正在从企业内网服务端获取最新已上架的技能包清单</p>
            </div>
          ) : error ? (
            <div className="eco-state is-error" role="status">
              <span className="eco-state-ico"><Icon name="alert" size={22} /></span>
              <p className="eco-state-title">独立技能包目录暂时无法获取</p>
              <p className="eco-state-desc">请确认当前网络可正常访问本企业服务，或稍后点击重试。</p>
              <button type="button" className="btn btn-line btn-sm eco-retry" onClick={loadSkills}>
                <Icon name="refresh" size={14} strokeWidth={2} />
                <span>重新加载</span>
              </button>
            </div>
          ) : skills.length === 0 ? (
            <div className="eco-state" role="status">
              <span className="eco-state-ico"><Icon name="box" size={22} /></span>
              <p className="eco-state-title">当前尚未上架独立技能包</p>
              <p className="eco-state-desc">管理员可在管理后台上传技能包，上架后即可在此按分类检索并一键下载。</p>
            </div>
          ) : filtered.length === 0 ? (
            <div className="eco-state" role="status">
              <span className="eco-state-ico"><Icon name="search" size={22} /></span>
              <p className="eco-state-title">未找到匹配的技能包</p>
              <p className="eco-state-desc">请尝试更换搜索关键词或切换其他技能分类。</p>
              <button type="button" className="btn btn-line btn-sm eco-retry" onClick={resetFilters}>
                <span>查看全部技能</span>
              </button>
            </div>
          ) : (
            <>
              <div className="skill-grid">
                {visibleSkills.map(skill => (
                  <SkillCard key={skill.name + '@' + skill.version + '@' + skill.sha256} skill={skill} />
                ))}
              </div>

              <div className="eco-pager">
                <span className="eco-pager-info num">
                  第 {startIndex + 1}–{Math.min(startIndex + PAGE_SIZE, filtered.length)} 项 · 共 {filtered.length}
                  {isFiltered ? ' / ' + skills.length : ''} 项
                </span>
                {totalPages > 1 ? (
                  <div className="eco-pager-nav" role="navigation" aria-label="技能目录分页">
                    <button
                      type="button"
                      className="eco-page-btn"
                      disabled={safePage <= 1}
                      onClick={() => setPage(safePage - 1)}
                    >
                      上一页
                    </button>
                    {pageButtons.map(p => (
                      typeof p === 'number' ? (
                        <button
                          type="button"
                          key={p}
                          className={'eco-page-btn num' + (p === safePage ? ' is-on' : '')}
                          aria-current={p === safePage ? 'page' : undefined}
                          onClick={() => setPage(p)}
                        >
                          {p}
                        </button>
                      ) : (
                        <span className="eco-page-ellipsis" key={p} aria-hidden="true">…</span>
                      )
                    ))}
                    <button
                      type="button"
                      className="eco-page-btn"
                      disabled={safePage >= totalPages}
                      onClick={() => setPage(safePage + 1)}
                    >
                      下一页
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          )}
        </div>

        <div className="card eco-guide">
          <div className="eco-guide-head">
            <span className="eco-guide-ico" aria-hidden="true"><Icon name="terminal" size={18} strokeWidth={1.8} /></span>
            <div>
              <h3 className="eco-guide-title">独立技能包解压安装说明</h3>
              <p className="eco-guide-desc">
                将下载的 <code className="inline-code">.tar.gz</code> 压缩包解压至项目工作区的 <code className="inline-code">.agents/skills/</code> 目录（确保解压后包含 <code className="inline-code">&lt;skill-name&gt;/SKILL.md</code>），重新打开或刷新会话即可自动生效。
              </p>
            </div>
          </div>
          <CommandBar command={INSTALL_CMD} />
        </div>
      </div>
    </section>
  )
}
