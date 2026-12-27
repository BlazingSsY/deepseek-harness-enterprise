import avicLogo from '../assets/avic-logo.png'
import { formatSize, platformById } from './catalog.js'
import Icon from './icons.jsx'
import { DownloadLink, infoFor, recommendedPlatform, usePortal } from './ui.jsx'

const CTA_LABEL = {
  'windows-x64': '下载 Windows版',
  'kylin-x64': '下载 信创 x86 架构',
  'kylin-arm64': '下载 信创 arm64 架构',
}

const EXT_LABEL = { 'windows-x64-setup': '.exe', 'kylin-x64-deb': '.deb', 'kylin-arm64-deb': '.deb' }

function PrimaryAction() {
  const ctx = usePortal()
  const platform = platformById(recommendedPlatform(ctx.detection))
  const info = infoFor(ctx, platform.primary)
  const label = CTA_LABEL[platform.id]
  if (!info.available) {
    return (
      <span className="btn btn-lg btn-primary is-disabled" aria-disabled="true">
        <Icon name="download" size={18} strokeWidth={1.8} />
        <span>{label}</span>
        <small className="btn-note">{info.unknown ? '服务暂不可用' : '暂未上架'}</small>
      </span>
    )
  }
  return (
    <DownloadLink info={info} className="btn btn-lg btn-primary">
      <Icon name="download" size={18} strokeWidth={1.8} />
      <span>{label}</span>
      <small className="btn-note">{EXT_LABEL[platform.primary]} · {formatSize(info.size)}</small>
    </DownloadLink>
  )
}

const CHECKS = [
  { text: '高低温循环试验条件', tag: '已核对', tone: 'ok' },
  { text: '振动试验量级与时长', tag: '已核对', tone: 'ok' },
  { text: '湿热试验判定准则', tag: '待确认', tone: 'wait' },
]

const WORKSPACES = [
  '环境试验规范核查',
  '机载软件代码审查',
  '接口协议与联调文档',
  '部门周报与会议纪要',
  '技术方案评审材料',
]

const HERO_POINTS = [
  { icon: 'shield', text: '数据本机闭环' },
  { icon: 'layers', text: '多模型协同' },
  { icon: 'monitor', text: 'Windows 与信创双架构' },
]

/**
 * Product showcase: the full desktop client (title bar, session sidebar, conversation workspace and
 * composer) analysing an engineering specification, with floating capability accents. Purely illustrative (aria-hidden content).
 */
function Showcase() {
  return (
    <div className="show" role="img" aria-label="机载Harness办公助手界面示意：分析工程文档并生成核查清单">
      <div className="show-orbit" aria-hidden="true" />
      <div className="show-stage" aria-hidden="true">
        <div className="win">
          <div className="win-bar">
            <img className="win-logo" src={avicLogo} alt="" width="18" height="18" />
            <span className="win-name">机载Harness办公助手</span>
            <span className="win-model"><span className="win-pulse" />内网大模型 · 协同模式</span>
          </div>
          <div className="win-body">
            <div className="win-side">
              <span className="ws-new"><Icon name="plus" size={13} strokeWidth={2} />新建对话</span>
              <span className="ws-label">工作区</span>
              <ul className="ws-list">
                {WORKSPACES.map((name, i) => (
                  <li className={'ws-item' + (i === 0 ? ' is-on' : '')} key={name}>
                    <Icon name="folder" size={12} /><span className="ws-text">{name}</span>
                  </li>
                ))}
              </ul>
              <div className="ws-foot">
                <span className="ws-foot-item"><Icon name="settings" size={13} />设置</span>
                <span className="ws-account"><span className="ws-avatar"><Icon name="login" size={11} strokeWidth={2} /></span>内网账号</span>
              </div>
            </div>
            <div className="win-main">
              <div className="wm-head">
                <span className="wm-title">环境试验规范核查</span>
                <span className="wm-badge"><Icon name="lock" size={11} strokeWidth={2} />内网</span>
              </div>
              <div className="msg-user">
                <p>请梳理这份试验规范的关键要求，并生成核查清单。</p>
                <span className="msg-file"><Icon name="doc" size={14} />机载设备环境试验规范.docx<em>48 页</em></span>
              </div>
              <div className="msg-ai">
                <div className="msg-ai-head">
                  <span className="msg-ai-mark"><img src={avicLogo} alt="" width="14" height="14" /></span>
                  <span className="msg-ai-title">已完成文档分析 · 提取 3 项核查要点</span>
                </div>
                <ul className="check-list">
                  {CHECKS.map((c, i) => (
                    <li className={'check-row r' + (i + 1)} key={c.text}>
                      <span className={'check-box is-' + c.tone}>{c.tone === 'ok' ? <Icon name="check" size={12} strokeWidth={2.4} /> : null}</span>
                      <span className="check-text">{c.text}</span>
                      <span className={'check-tag is-' + c.tone}>{c.tag}</span>
                    </li>
                  ))}
                </ul>
                <div className="msg-progress"><span className="msg-progress-bar" /></div>
              </div>
              <div className="win-composer">
                <span className="wc-text">继续提问，例如：导出为表格…</span>
                <div className="wc-tools">
                  <span className="wc-chip is-model"><Icon name="layers" size={12} strokeWidth={1.9} />机载大模型<Icon name="chevron" className="wc-caret" size={11} strokeWidth={2} /></span>
                  <span className="wc-chip"><Icon name="folder" size={12} strokeWidth={1.9} />工作区读写</span>
                  <span className="wc-attach"><Icon name="clip" size={14} strokeWidth={1.8} /></span>
                  <span className="win-send"><Icon name="send" size={13} strokeWidth={2} /></span>
                </div>
              </div>
            </div>
          </div>
          <span className="win-sheen" />
        </div>
        <div className="float-chip fc-a">
          <span className="fc-icon is-blue"><Icon name="doc" size={16} /></span>
          <span className="fc-text"><b>文档解析</b><small>48 页 · 已完成</small></span>
        </div>
        <div className="float-chip fc-b">
          <span className="fc-icon is-green"><Icon name="shield" size={16} /></span>
          <span className="fc-text"><b>数据不出本机</b><small>全程本地闭环</small></span>
        </div>
        <div className="float-chip fc-c">
          <span className="fc-icon is-violet"><Icon name="code" size={16} /></span>
          <span className="fc-text"><b>代码分析</b><small>单元测试已生成</small></span>
        </div>
      </div>
    </div>
  )
}

export default function Hero() {
  const ctx = usePortal()
  const d = ctx.detection
  const toManual = () => ctx.setManualTab(d.os === 'linux' ? 'deb' : 'windows')
  return (
    <section id="overview" className="hero">
      <div className="hero-bg" aria-hidden="true">
        <span className="halo halo-a" />
        <span className="halo halo-b" />
        <span className="halo halo-c" />
        <span className="hero-dots" />
        <svg className="hero-waves" viewBox="0 0 1440 220" preserveAspectRatio="none" focusable="false">
          <path d="M0 150C240 96 420 196 720 140S1180 70 1440 120" fill="none" stroke="#93c5fd" strokeWidth="1.2" opacity="0.55" />
          <path d="M0 178C260 130 480 214 760 168S1200 104 1440 152" fill="none" stroke="#a5b4fc" strokeWidth="1" opacity="0.45" />
          <path d="M0 204C300 170 520 226 800 194S1220 140 1440 182" fill="none" stroke="#bae6fd" strokeWidth="1" opacity="0.5" />
        </svg>
      </div>
      <div className="wrap hero-grid">
        <div className="hero-copy">
          <h1 className="hero-title">机载Harness办公助手</h1>
          <p className="hero-sub">面向各单位日常办公与工程研发的智能办公助手，支持智能问答、文档辅助处理与代码分析，业务数据不出本机、全程本地闭环运行。</p>
          <div className="hero-actions">
            <PrimaryAction />
            <a className="btn btn-lg btn-line" href="#downloads">查看全部版本</a>
            <a className="btn btn-lg btn-line" href="#manual" onClick={toManual}>安装说明</a>
          </div>
          <ul className="hero-points">
            {HERO_POINTS.map(p => (
              <li className="hero-point" key={p.text}><span className="hero-point-icon"><Icon name={p.icon} size={14} strokeWidth={1.9} /></span>{p.text}</li>
            ))}
          </ul>
        </div>
        <Showcase />
      </div>
    </section>
  )
}
