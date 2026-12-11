import { useEffect, useState, type ReactNode } from 'react'
import { App as AntApp, Button, Dropdown } from 'antd'
import {
  AppstoreOutlined, AuditOutlined, ControlOutlined, DashboardOutlined, KeyOutlined, LogoutOutlined, MenuFoldOutlined,
  MenuUnfoldOutlined, SafetyOutlined, TeamOutlined, UserOutlined,
} from '@ant-design/icons'
import logoHorizontal from './assets/logo-horizontal.png'
import logoMark from './assets/logo-mark.png'
import { CONSOLE_NAME } from './brand.ts'
import { Link } from './components.tsx'
import { ApiKeysPage } from './pages/ApiKeys.tsx'
import { AuditPage } from './pages/Audit.tsx'
import { ChangePasswordModal, LoginPage } from './pages/Login.tsx'
import { ModelsPage } from './pages/Models.tsx'
import { QueuePage } from './pages/Queue.tsx'
import { SettingsPage } from './pages/Settings.tsx'
import { UsersPage } from './pages/Users.tsx'
import { navigate, useLocation } from './router.ts'
import { endSession, useSession, type Session } from './session.ts'

const NAV = [
  { group: '运维', items: [
    { path: '/admin/queue', label: '运维总览', icon: <DashboardOutlined />, page: QueuePage },
  ] },
  { group: '资源', items: [
    { path: '/admin/users', label: '用户与组织', icon: <TeamOutlined />, page: UsersPage },
    { path: '/admin/models', label: '模型目录', icon: <AppstoreOutlined />, page: ModelsPage },
    { path: '/admin/api-keys', label: 'API Key 中心', icon: <KeyOutlined />, page: ApiKeysPage },
  ] },
  { group: '系统', items: [
    { path: '/admin/settings', label: '运行参数', icon: <ControlOutlined />, page: SettingsPage },
    { path: '/admin/audit', label: '审计日志', icon: <AuditOutlined />, page: AuditPage },
  ] },
]
const PAGES = NAV.flatMap(section => section.items)
const HOME = '/admin/queue'
const LOGIN = '/admin/login'
// Address used by the first-phase console.
const LEGACY: Record<string, string> = { '/admin/client-keys': '/admin/api-keys?tab=client' }
const COLLAPSE_KEY = 'dsh.enterprise.admin.sidebar'
const EXPIRY_WARNING_MS = 120_000
const NARROW = '(max-width: 960px)'

function storedCollapse(): boolean {
  try {
    return (localStorage.getItem(COLLAPSE_KEY) ?? (matchMedia(NARROW).matches ? '1' : '0')) === '1'
  } catch {
    return false
  }
}

export function Root(): ReactNode {
  const session = useSession()
  const { path, search } = useLocation()
  const signedIn = session !== undefined && !session.mustChangePassword
  const known = PAGES.some(item => item.path === path)

  useEffect(() => {
    if (!signedIn) {
      if (path === LOGIN) return
      // Remember where to return, so an expired session resumes on the same page.
      const next = known && path !== HOME ? `?next=${encodeURIComponent(path + search)}` : ''
      navigate(LOGIN + next, { replace: true })
      return
    }
    if (known) return
    const next = path === LOGIN ? new URLSearchParams(search).get('next') : null
    const target = next !== null && PAGES.some(item => item.path === next.split('?', 1)[0]) ? next : LEGACY[path] ?? HOME
    navigate(target, { replace: true })
  }, [signedIn, known, path, search])

  if (!signedIn) return <LoginPage />
  if (!known) return null
  return <Shell session={session} path={path} search={search} />
}

function useExpiryWarning(session: Session): void {
  const { notification } = AntApp.useApp()
  useEffect(() => {
    const delay = session.accessExpiresAt - Date.now() - EXPIRY_WARNING_MS
    // Very short sessions would warn at once; very long ones overflow the timer.
    if (delay <= 0 || delay > 2_147_483_647) return undefined
    const timer = setTimeout(() => {
      notification.warning({
        key: 'session-expiry', duration: 0, message: '登录即将过期',
        description: '约 2 分钟后需要重新登录，请先保存正在编辑的内容。',
      })
    }, delay)
    return () => {
      clearTimeout(timer)
      notification.destroy('session-expiry')
    }
  }, [session.accessExpiresAt, notification])
}

function Shell({ session, path, search }: { session: Session; path: string; search: string }): ReactNode {
  const [collapsed, setCollapsed] = useState(storedCollapse)
  const [changing, setChanging] = useState(false)
  const item = PAGES.find(entry => entry.path === path)
  const Page = item?.page ?? QueuePage
  const label = item?.label ?? '运维总览'
  useExpiryWarning(session)
  useEffect(() => { document.title = `${label} - ${CONSOLE_NAME}` }, [label])

  const toggle = (): void => {
    const next = !collapsed
    setCollapsed(next)
    try {
      localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0')
    } catch {
      // The preference then lasts until the next reload.
    }
  }

  return (
    <div className={'shell' + (collapsed ? ' is-collapsed' : '')}>
      <a className="skip-link" href="#main">跳至主要内容</a>
      <aside className="side">
        <div className="side-head">
          <Link to={HOME} className="side-brand">
            {collapsed
              ? <img src={logoMark} alt={CONSOLE_NAME} width={36} height={36} />
              : <img src={logoHorizontal} alt="" width={148} height={46} />}
            {!collapsed && <span>{CONSOLE_NAME}</span>}
          </Link>
        </div>
        <nav className="side-nav" aria-label="主导航">
          {NAV.map(section => (
            <div key={section.group}>
              <div className="side-group">{collapsed ? '' : section.group}</div>
              {section.items.map(entry => (
                <Link key={entry.path} to={entry.path} className={'side-item' + (entry.path === path ? ' is-active' : '')}>
                  <span className="side-icon" title={collapsed ? entry.label : undefined}>{entry.icon}</span>
                  <span className={collapsed ? 'visually-hidden' : ''}>{entry.label}</span>
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className="side-foot">
          <Button
            type="text" block icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'} onClick={toggle}
          >
            {collapsed ? null : '收起侧边栏'}
          </Button>
        </div>
      </aside>
      <div className="col">
        <div className="top">
          <span className="top-title">{label}</span>
          <Dropdown
            trigger={['click']}
            menu={{
              items: [
                { key: 'password', icon: <SafetyOutlined />, label: '修改密码', onClick: () => { setChanging(true) } },
                { type: 'divider' },
                { key: 'logout', icon: <LogoutOutlined />, label: '退出登录', onClick: () => { endSession() } },
              ],
            }}
          >
            <Button type="text" icon={<UserOutlined />}>
              {session.displayName === session.username ? session.username : `${session.displayName}（${session.username}）`}
            </Button>
          </Dropdown>
        </div>
        <main id="main" className="main" tabIndex={-1}>
          <Page key={path + search} />
        </main>
      </div>
      <ChangePasswordModal open={changing} onClose={() => { setChanging(false) }} />
    </div>
  )
}
