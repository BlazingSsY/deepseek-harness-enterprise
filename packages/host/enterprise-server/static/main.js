import { mountClientKeysView } from './client-keys-view.js'
import { mountModelsView } from './models-view.js'
import { mountSettingsView } from './settings-view.js'
import { mountUsersView } from './users-view.js'

const element = id => document.getElementById(id)
const sessionKey = 'dsh.enterprise.admin'
const nav = element('management-nav')
const loginForm = element('login-form')
const changeForm = element('change-form')
const status = element('workspace-status')
const viewRoot = element('management-view')

const messages = {
  account_disabled: '账号已停用，请联系管理员。',
  admin_required: '请使用管理员账号登录。',
  account_locked: '账号已锁定，请稍后再试。',
  password_unchanged: '新密码不能与旧密码相同。',
  invalid_request: '请检查所填内容。',
  conflict: '密码已由其他会话更改，请重新登录。',
  service_unavailable: '服务暂时不可用，请稍后重试。',
}

const sections = new Map([
  ['/admin/users', { key: 'users', title: '用户管理', mount: mountUsersView }],
  ['/admin/models', { key: 'models', title: '模型管理', mount: mountModelsView }],
  ['/admin/client-keys', { key: 'client-keys', title: '内置 key 管理', mount: mountClientKeysView }],
  ['/admin/settings', { key: 'settings', title: '安全设置', mount: mountSettingsView }],
])

function validSession(value) {
  return value !== null && typeof value === 'object'
    && typeof value.accessToken === 'string' && value.accessToken !== ''
    && Number.isFinite(value.accessExpiresAt) && value.accessExpiresAt > Date.now()
    && typeof value.username === 'string' && typeof value.mustChangePassword === 'boolean'
}

function loadSession() {
  try {
    const stored = JSON.parse(sessionStorage.getItem(sessionKey) ?? 'null')
    if (validSession(stored)) return stored
    sessionStorage.removeItem(sessionKey)
  } catch {
    return null
  }
  return null
}

let session = loadSession()
let changing = false
let pending = null
let mountedView = null

function saveSession(value) {
  session = value === null ? null : {
    accessToken: value.accessToken,
    accessExpiresAt: value.accessExpiresAt,
    username: value.username,
    displayName: typeof value.displayName === 'string' ? value.displayName : value.username,
    mustChangePassword: value.mustChangePassword,
  }
  try {
    if (session === null) sessionStorage.removeItem(sessionKey)
    else sessionStorage.setItem(sessionKey, JSON.stringify(session))
  } catch {
    // The active tab can use its in-memory session if session storage is unavailable.
  }
}

function render(focus = false) {
  const signedIn = session !== null
  const first = session?.mustChangePassword === true
  const showChange = signedIn && (first || changing)
  element('login-view').hidden = signedIn
  element('change-view').hidden = !showChange
  element('workspace').hidden = !signedIn || showChange
  nav.hidden = !signedIn || first
  element('account').hidden = !signedIn
  element('account-name').textContent = session?.displayName || session?.username || ''
  element('first-change').hidden = !first
  element('cancel-change').hidden = first

  const section = signedIn && !showChange ? sections.get(location.pathname) : undefined
  let heading = element('login-heading')
  if (showChange) {
    heading = element('change-heading')
  } else if (signedIn) {
    heading = element('workspace-heading')
    heading.textContent = section?.title ?? '管理主页'
    const detail = element('workspace-detail')
    detail.hidden = section?.mount !== undefined
    detail.textContent = section?.detail ?? '从导航进入管理功能。'
    for (const link of nav.querySelectorAll('a')) {
      if (link.dataset.section === section?.key) link.setAttribute('aria-current', 'page')
      else link.removeAttribute('aria-current')
    }
  }
  if (focus) heading.focus()
  const mount = section?.mount
  if (mountedView?.mount !== mount) {
    mountedView?.controller.abort()
    mountedView = null
    viewRoot.replaceChildren()
    if (mount !== undefined) {
      const controller = new AbortController()
      mountedView = { mount, controller }
      mount(viewRoot, managementRequest, controller.signal)
    }
  }
}

function clearErrors(form) {
  for (const input of form.querySelectorAll('[aria-invalid]')) input.removeAttribute('aria-invalid')
  for (const error of form.querySelectorAll('.field-error, [data-form-error]')) {
    error.hidden = true
    error.textContent = ''
  }
}

function formError(form, message, field) {
  const input = field === undefined ? null : form.elements.namedItem(field)
  if (input instanceof HTMLInputElement) {
    const error = element(input.getAttribute('aria-describedby'))
    input.setAttribute('aria-invalid', 'true')
    error.textContent = message
    error.hidden = false
    input.focus()
  } else {
    const error = form.querySelector('[data-form-error]')
    error.textContent = message
    error.hidden = false
  }
}

function leave(message) {
  pending?.abort()
  pending = null
  changing = false
  saveSession(null)
  changeForm.reset()
  loginForm.reset()
  status.textContent = ''
  clearErrors(loginForm)
  clearErrors(changeForm)
  render(true)
  if (message) formError(loginForm, message)
}

async function managementRequest(path, options = {}) {
  const active = session
  if (!validSession(active)) {
    leave('会话已失效，请重新登录。')
    return null
  }
  const headers = new Headers(options.headers)
  headers.set('authorization', 'Bearer ' + active.accessToken)
  const response = await fetch(path, { ...options, headers })
  if (session !== active) {
    await response.body?.cancel()
    return null
  }
  if (response.status === 401) {
    await response.body?.cancel()
    leave('会话已失效，请重新登录。')
    return null
  }
  return response
}

function validate(form, labels) {
  const data = new FormData(form)
  const payload = {}
  for (const [name, label] of Object.entries(labels)) {
    const value = data.get(name)
    if (typeof value !== 'string' || value.length === 0) {
      formError(form, '请输入' + label + '。', name)
      return null
    }
    payload[name] = value
  }
  return payload
}

async function submit(form, payload, change) {
  const controller = new AbortController()
  pending = controller
  const button = form.querySelector('button[type="submit"]')
  const label = button.textContent
  button.disabled = true
  button.textContent = change ? '正在保存…' : '正在登录…'
  form.setAttribute('aria-busy', 'true')
  try {
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' })
    if (change && session !== null) headers.set('authorization', 'Bearer ' + session.accessToken)
    const response = await fetch(form.getAttribute('action'), {
      method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal,
    })
    const body = await response.json().catch(() => null)
    if (pending !== controller) return
    if (response.ok && validSession(body)) {
      form.reset()
      changing = false
      saveSession(body)
      status.textContent = change ? '密码已更新。' : ''
      render(true)
      return
    }
    const info = body?.error
    const code = info?.code
    if (change && response.status === 401) {
      leave(code === 'invalid_credentials' ? '旧密码错误，请重新登录后再修改。' : '会话已失效，请重新登录。')
    } else if (code === 'invalid_credentials') {
      formError(form, '用户名或密码错误。', 'password')
    } else if (code === 'password_unchanged') {
      formError(form, messages.password_unchanged, 'newPassword')
    } else if (code === 'account_locked' && Number.isSafeInteger(info.retryAfterSeconds)) {
      formError(form, '账号已锁定，请在 ' + String(info.retryAfterSeconds) + ' 秒后重试。')
    } else {
      formError(form, Object.hasOwn(messages, code) ? messages[code] : '操作未完成，请稍后重试。', info?.field)
    }
  } catch {
    if (pending === controller) formError(form, '无法连接管理服务，请重试。')
  } finally {
    button.disabled = false
    button.textContent = label
    form.removeAttribute('aria-busy')
    if (pending === controller) pending = null
  }
}

loginForm.addEventListener('submit', (event) => {
  event.preventDefault()
  if (pending !== null) return
  clearErrors(loginForm)
  const payload = validate(loginForm, { username: '用户名', password: '密码' })
  if (payload !== null) void submit(loginForm, payload, false)
})
changeForm.addEventListener('submit', (event) => {
  event.preventDefault()
  if (pending !== null) return
  if (!validSession(session)) {
    leave('会话已失效，请重新登录。')
    return
  }
  clearErrors(changeForm)
  const payload = validate(changeForm, { oldPassword: '旧密码', newPassword: '新密码' })
  if (payload === null) return
  if (payload.oldPassword === payload.newPassword) {
    formError(changeForm, messages.password_unchanged, 'newPassword')
    return
  }
  void submit(changeForm, payload, true)
})
element('open-change').addEventListener('click', () => {
  if (!validSession(session)) {
    leave('会话已失效，请重新登录。')
    return
  }
  status.textContent = ''
  changing = true
  render(true)
})
element('cancel-change').addEventListener('click', () => {
  if (pending !== null) return
  clearErrors(changeForm)
  changeForm.reset()
  changing = false
  render(true)
})
element('sign-out').addEventListener('click', () => { leave() })
render()
