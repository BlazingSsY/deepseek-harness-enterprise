import { useEffect, useState } from 'react'
import avicLogo from '../assets/avic-logo.png'
import { usePortal } from './ui.jsx'

export const NAV = [
  { id: 'overview', label: '产品简介' },
  { id: 'features', label: '核心功能' },
  { id: 'environment', label: '运行环境' },
  { id: 'downloads', label: '客户端下载' },
  { id: 'manual', label: '安装说明' },
]

/** Highlights the section currently under the sticky bar on the home page. */
function useActiveSection(enabled) {
  const [active, setActive] = useState('overview')
  useEffect(() => {
    if (!enabled) return undefined
    let frame = 0
    const update = () => {
      frame = 0
      const line = window.scrollY + 120
      const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4
      let current = NAV[0].id
      NAV.forEach(item => {
        const el = document.getElementById(item.id)
        if (el && el.getBoundingClientRect().top + window.scrollY <= line) current = item.id
      })
      if (atBottom && window.scrollY > 0) current = NAV[NAV.length - 1].id
      setActive(current)
    }
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update) }
    update()
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    return () => {
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [enabled])
  return active
}

export default function Header() {
  const ctx = usePortal()
  const isEcosystem = ctx.view === 'ecosystem'
  const active = useActiveSection(!isEcosystem)

  const onRouteClick = (targetView, hash) => event => {
    if (ctx.navigateView(targetView, hash)) event.preventDefault()
  }

  return (
    <header className="topbar">
      <div className="wrap topbar-inner">
        {isEcosystem ? (
          <a className="brand" href="/" onClick={onRouteClick('home')}>
            <img className="brand-logo" src={avicLogo} alt="" width="32" height="32" />
            <span className="brand-name">机载Harness办公助手</span>
          </a>
        ) : (
          <a className="brand" href="#overview">
            <img className="brand-logo" src={avicLogo} alt="" width="32" height="32" />
            <span className="brand-name">机载Harness办公助手</span>
          </a>
        )}
        {isEcosystem ? (
          <nav className="nav" aria-label="页面导航">
            <a href="/" className="nav-link nav-back" onClick={onRouteClick('home')}>← 返回门户首页</a>
            <a href="/#downloads" className="nav-link" onClick={onRouteClick('home', 'downloads')}>客户端下载</a>
            <a href="/ecosystem" className="nav-link is-active" aria-current="page" onClick={onRouteClick('ecosystem')}>技能与插件生态</a>
          </nav>
        ) : (
          <nav className="nav" aria-label="页面导航">
            {NAV.map(item => (
              <a key={item.id} href={'#' + item.id} className={'nav-link' + (active === item.id ? ' is-active' : '')}
                aria-current={active === item.id ? 'true' : undefined}>{item.label}</a>
            ))}
            <span className="nav-divider" aria-hidden="true" />
            <a href="/ecosystem" className="nav-link nav-eco" onClick={onRouteClick('ecosystem')}>技能与插件生态</a>
          </nav>
        )}
      </div>
    </header>
  )
}
