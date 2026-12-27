import { useRef, useState } from 'react'
import avicLogo from '../assets/avic-logo.png'
import { CATALOG, PLATFORMS, VERSION, formatSize } from './catalog.js'
import Icon from './icons.jsx'
import { DeliveryGlyph, PlatformMark } from './marks.jsx'
import { CopyButton, DownloadLink, SectionTitle, infoFor, recommendedPlatform, usePortal } from './ui.jsx'

/** Short visual metadata per platform: rail arch tag, banner arch badge and terminal chips. */
const PLATFORM_META = {
  'windows-x64': { tone: 'blue', rail: 'x64', arch: 'x64', chips: ['64 位桌面终端', '向导式安装'] },
  'kylin-x64': { tone: 'indigo', rail: 'x86_64', arch: 'x86_64 · amd64', chips: ['银河麒麟 V10', '海光', '兆芯', 'Intel'] },
  'kylin-arm64': { tone: 'teal', rail: 'aarch64', arch: 'ARM64 · aarch64', chips: ['银河麒麟 V10', '飞腾', '鲲鹏'] },
}

/** Concise card copy per catalog entry (one short subtitle line). */
const CARD = {
  'windows-x64-setup': { title: '安装版', sub: '向导安装 · 自动创建快捷方式', ext: '.exe', cta: '下载安装版' },
  'windows-x64-portable': { title: '绿色免安装版', sub: '解压即用 · 不写注册表', ext: '.zip', cta: '下载免安装版' },
  'kylin-x64-deb': { title: '安装版', sub: '集成系统菜单 · 可完整卸载', ext: '.deb', cta: '下载安装版' },
  'kylin-x64-portable': { title: '绿色免安装版', sub: '解压即用 · 无需管理员权限', ext: '.AppImage.tar.gz', cta: '下载免安装版' },
  'kylin-arm64-deb': { title: '安装版', sub: '集成系统菜单 · 可完整卸载', ext: '.deb', cta: '下载安装版' },
  'kylin-arm64-portable': { title: '绿色免安装版', sub: '解压即用 · 无需管理员权限', ext: '.AppImage.tar.gz', cta: '下载免安装版' },
}

function readiness(ctx, platformId) {
  if (!ctx.packages) return ctx.loading ? { tone: 'neutral', text: '查询中' } : { tone: 'danger', text: '服务暂不可用' }
  const count = CATALOG.filter(e => e.platform === platformId && ctx.packages[e.id].available).length
  return count ? { tone: 'success', text: count + ' 个可用' } : { tone: 'neutral', text: '待上架' }
}

function PackageCard({ entry }) {
  const ctx = usePortal()
  const info = infoFor(ctx, entry.id)
  const card = CARD[entry.id]
  const install = entry.mode === 'install'
  return (
    <article className={'pkg' + (install ? ' is-install' : ' is-portable') + (info.available ? '' : ' is-missing')}>
      <div className="pkg-head">
        <DeliveryGlyph mode={entry.mode} size={48} />
        <div className="pkg-heading">
          <h4 className="pkg-title">{card.title}</h4>
          <p className="pkg-sub">{card.sub}</p>
        </div>
        {install ? <span className="pkg-flag">推荐</span> : null}
      </div>
      {info.available ? (
        <>
          <div className="pkg-pills">
            <span className="pill pill-ext">{card.ext}</span>
            <span className="pill num">{formatSize(info.size)}</span>
            <span className="pill">V{VERSION}</span>
          </div>
          <div className="pkg-file-box">
            <code className="pkg-file">{info.filename}</code>
          </div>
          <div className="pkg-sha">
            <span className="pkg-sha-label"><Icon name="shield" size={14} />SHA-256</span>
            {info.sha256 ? (
              <>
                <code className="pkg-sha-value" title={info.sha256}>{info.sha256}</code>
                <CopyButton text={info.sha256} toast="已复制 SHA-256 校验值" />
              </>
            ) : <span className="pkg-sha-pending"><span className="sha-spin" aria-hidden="true" />计算中…</span>}
          </div>
          <DownloadLink info={info} className={'btn pkg-cta ' + (install ? 'btn-primary' : 'btn-line')}>
            <Icon name="download" size={16} strokeWidth={1.9} /><span>{card.cta}</span>
          </DownloadLink>
        </>
      ) : (
        <>
          <div className="pkg-pills">
            <span className="pill pill-ext">{card.ext}</span>
            <span className={'pill pill-state' + (info.unknown ? ' is-danger' : '')}><span className="bp-dot" aria-hidden="true" />{info.unknown ? '服务暂不可用' : '等待上架'}</span>
          </div>
          <div className="pkg-empty">
            <code className="pkg-file is-expect">{entry.expect}</code>
            <p className="pkg-missing">{info.unknown ? '请稍后刷新页面重试' : '管理员上架后即可在此下载'}</p>
          </div>
          <button type="button" className="btn pkg-cta btn-off" disabled>{info.unknown ? '服务暂不可用' : '暂未上架'}</button>
        </>
      )}
    </article>
  )
}

function Notice() {
  const ctx = usePortal()
  let notice = null
  if (ctx.serviceError) notice = { title: '下载服务暂时无法连接', text: '请稍后刷新页面重试', tone: 'danger' }
  else if (ctx.packages && CATALOG.every(e => !ctx.packages[e.id].available)) notice = { title: '安装包暂未上传', text: '管理员上架后即可在此直接下载', tone: 'info' }
  if (!notice) return null
  return (
    <div className={'notice is-' + notice.tone} role="status">
      <span className="notice-icon"><Icon name="alert" size={18} /></span>
      <span className="notice-text"><b>{notice.title}</b><span>{notice.text}</span></span>
    </div>
  )
}

/** Atmospheric banner for the selected platform: large emblem, arch badge, terminal chips, AVIC watermark. */
function StageBanner({ platform, state }) {
  const meta = PLATFORM_META[platform.id]
  return (
    <div className={'stage-banner is-' + meta.tone}>
      <svg className="banner-motif" viewBox="0 0 320 160" aria-hidden="true" focusable="false">
        <circle cx="250" cy="80" r="46" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.35" />
        <circle cx="250" cy="80" r="76" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.22" />
        <circle cx="250" cy="80" r="108" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.14" />
        <path d="M0 120h120l20-20h60M40 140h110l16-16h44M90 30h70l18 18h40" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.28" />
        <circle cx="200" cy="100" r="2.5" fill="currentColor" opacity="0.5" />
        <circle cx="210" cy="124" r="2.5" fill="currentColor" opacity="0.5" />
        <circle cx="218" cy="48" r="2.5" fill="currentColor" opacity="0.5" />
      </svg>
      <img className="banner-watermark" src={avicLogo} alt="" width="120" height="120" />
      <span className="banner-mark"><PlatformMark id={platform.id} size={64} /></span>
      <div className="banner-body">
        <div className="banner-top">
          <h3 className="stage-title">{platform.name}</h3>
          <span className="stage-arch">{meta.arch}</span>
        </div>
        <div className="banner-chips">
          {meta.chips.map(c => <span className="banner-chip" key={c}>{c}</span>)}
          <span className={'banner-chip is-state is-' + state.tone}><span className="bp-dot" aria-hidden="true" />{state.text}</span>
        </div>
      </div>
    </div>
  )
}

export default function Downloads() {
  const ctx = usePortal()
  const rec = recommendedPlatform(ctx.detection)
  // Follow the detected platform until the visitor picks one (client hints may refine detection later).
  const [picked, setPicked] = useState(null)
  const selected = picked || rec
  const platform = PLATFORMS.find(p => p.id === selected) || PLATFORMS[0]
  const railRef = useRef(null)

  const onRailKey = event => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key]
    if (!step) return
    event.preventDefault()
    const index = PLATFORMS.findIndex(p => p.id === selected)
    const next = PLATFORMS[(index + step + PLATFORMS.length) % PLATFORMS.length]
    setPicked(next.id)
    const btn = railRef.current && railRef.current.querySelector('[data-platform="' + next.id + '"]')
    if (btn) btn.focus()
  }

  return (
    <section id="downloads" className="section is-glow">
      <div className="wrap">
        <SectionTitle lead="选择终端平台，获取对应的安装版或绿色免安装版。">客户端下载</SectionTitle>
        <Notice />
        <div id="download-grid" className="bento">
          <div className="bento-side">
          <div className="bento-rail" role="tablist" aria-label="选择终端平台" aria-orientation="vertical" ref={railRef} onKeyDown={onRailKey}>
            {PLATFORMS.map(p => {
              const on = p.id === selected
              const state = readiness(ctx, p.id)
              return (
                <button type="button" role="tab" key={p.id} data-platform={p.id} id={'bento-tab-' + p.id}
                  aria-selected={on ? 'true' : 'false'} aria-controls="bento-stage" tabIndex={on ? 0 : -1}
                  className={'bento-platform-btn' + (on ? ' is-on' : '')} onClick={() => setPicked(p.id)}>
                  <PlatformMark id={p.id} size={40} />
                  <span className="bp-body">
                    <span className="bp-name">{p.name}</span>
                    <span className="bp-line">
                      <span className="bp-arch">{PLATFORM_META[p.id].rail}</span>
                      <span className={'bp-state is-' + state.tone} title={state.text}><span className="bp-dot" aria-hidden="true" />{state.text}</span>
                    </span>
                  </span>
                  {p.id === rec && ctx.detection.platform ? <span className="bp-rec">推荐</span> : null}
                </button>
              )
            })}
          </div>
          <div className="bento-tip">
            <span className="tip-icon"><Icon name="shield" size={18} /></span>
            <p className="tip-title">下载后核对校验值</p>
            <p className="tip-text">复制卡片中的 SHA-256，与本地计算结果比对即可确认文件完整。</p>
          </div>
          </div>
          <div className="bento-stage" id="bento-stage" role="tabpanel" aria-labelledby={'bento-tab-' + platform.id}>
            <StageBanner key={platform.id} platform={platform} state={readiness(ctx, platform.id)} />
            <div className="stage-grid" key={platform.id + '-grid'}>
              {CATALOG.filter(e => e.platform === platform.id).map(e => <PackageCard key={e.id} entry={e} />)}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
