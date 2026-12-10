const usersPath = '/admin/api/users'
const labels = {
  username: '用户名', displayName: '账户名', company: '公司', department: '部门',
  password: '密码', role: '角色', mustChangePassword: '下次登录时必须改密',
}

function element(tag, text) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function action(text, title, run) {
  const button = element('button', text)
  button.type = 'button'
  if (title !== '') button.setAttribute('aria-label', title)
  button.addEventListener('click', run)
  return button
}

export function mountUsersView(root, request, signal) {
  root.innerHTML = '<div class="user-toolbar"><form class="user-search"><label for="user-search">查找用户</label>'
    + '<input id="user-search" type="search" placeholder="用户名、账户名、公司或部门"><button>查找</button></form></div>'
    + '<p class="notice" role="alert" hidden></p><p class="user-status" role="status"></p>'
    + '<div class="user-table"><table><caption>用户列表</caption><thead><tr><th>用户名</th><th>账户名</th><th>公司</th>'
    + '<th>部门</th><th>角色</th><th>状态</th><th>管理</th></tr></thead><tbody></tbody></table></div>'
    + '<section class="panel user-editor" aria-labelledby="user-editor-title" hidden></section>'
    + '<details class="panel user-editor"><summary>批量导入用户</summary><form class="user-import">'
    + '<label for="user-csv">CSV 文件</label><input id="user-csv" type="file" accept=".csv,text/csv" required '
    + 'aria-describedby="user-csv-help user-csv-error"><p id="user-csv-help" class="user-csv-help">表头需包含 '
    + 'username、displayName、company、department、password。</p>'
    + '<p id="user-csv-error" class="field-error" role="alert" hidden></p><button type="submit" class="primary">导入</button>'
    + '</form><p class="user-import-status" role="status"></p><ul class="user-import-errors" hidden></ul></details>'
  const toolbar = root.querySelector('.user-toolbar')
  const list = root.querySelector('tbody')
  const search = root.querySelector('input[type="search"]')
  const editor = root.querySelector('.user-editor')
  const error = root.querySelector('[role="alert"]')
  const status = root.querySelector('[role="status"]')
  let revision = 0
  let busy = false

  function report(message = '') {
    error.textContent = message
    error.hidden = message === ''
  }

  async function read(path, options = {}) {
    const response = await request(path, { ...options, signal })
    if (response === null || signal.aborted) return null
    const body = await response.json()
    if (signal.aborted) return null
    if (!response.ok) return { error: body.error ?? { message: '操作未完成，请重试。' } }
    return body
  }

  function rowAction(text, user, run) {
    return action(text, text + ' · ' + user.username, run)
  }

  function isLocked(user) {
    return user.status === 'active' && user.lockedUntil !== null && user.lockedUntil > Date.now()
  }

  function row(user) {
    const result = element('tr')
    for (const value of [
      user.username, user.displayName, user.company, user.department, user.role === 'admin' ? '管理员' : '普通用户',
      user.status === 'disabled' ? '已停用' : isLocked(user) ? '已锁定' : '已启用',
    ]) result.append(element('td', value))
    const actions = element('td')
    actions.className = 'user-row-actions'
    actions.append(
      rowAction('编辑', user, () => { openEditor('edit', user) }),
      rowAction('重置密码', user, () => { openEditor('reset-password', user) }),
      rowAction(user.status === 'active' ? '停用' : '启用', user, () => {
        const next = user.status === 'active' ? 'disabled' : 'active'
        void mutate(usersPath + '/' + encodeURIComponent(user.id) + '/status', 'POST', { status: next })
      }),
    )
    if (isLocked(user)) {
      actions.append(rowAction('解锁', user, () => { void mutate(usersPath + '/' + encodeURIComponent(user.id) + '/unlock', 'POST') }))
    }
    result.append(actions)
    return result
  }

  async function load() {
    const current = ++revision
    report()
    status.textContent = '正在读取用户…'
    try {
      const data = await read(usersPath + '?q=' + encodeURIComponent(search.value))
      if (data === null || current !== revision || signal.aborted) return
      if (!Array.isArray(data)) {
        report(data.error?.message ?? '无法读取用户列表。')
        status.textContent = ''
        return
      }
      list.replaceChildren(...data.map(row))
      status.textContent = data.length === 0 ? '没有匹配的用户。' : String(data.length) + ' 个用户'
    } catch {
      if (current !== revision || signal.aborted) return
      status.textContent = ''
      report('无法读取用户列表，请重试。')
    }
  }

  async function mutate(path, method, data, form) {
    if (busy) return
    busy = true
    report()
    const submit = form?.querySelector('button[type="submit"]')
    if (submit !== null && submit !== undefined) submit.disabled = true
    status.textContent = '正在保存…'
    try {
      const headers = data === undefined ? undefined : { 'content-type': 'application/json' }
      const payload = data === undefined ? undefined : JSON.stringify(data)
      const result = await read(path, { method, headers, body: payload })
      if (result === null || signal.aborted) return
      if (result.error) {
        status.textContent = ''
        report(result.error.message)
        if (form && typeof result.error.field === 'string' && Object.hasOwn(labels, result.error.field)) {
          form.elements.namedItem(result.error.field)?.focus()
        }
        return
      }
      if (form) {
        editor.hidden = true
        editor.replaceChildren()
      }
      await load()
    } catch {
      if (!signal.aborted) {
        status.textContent = ''
        report('无法保存，请重试。')
      }
    } finally {
      busy = false
      if (submit !== null && submit !== undefined) submit.disabled = false
    }
  }

  function field(form, name, value) {
    const box = document.createElement(name === 'role' ? 'select' : 'input')
    box.id = 'user-editor-' + name
    box.name = name
    if (name === 'role') {
      for (const [type, label] of [['user', '普通用户'], ['admin', '管理员']]) {
        const option = element('option', label)
        option.value = type
        box.append(option)
      }
    } else if (name === 'password') {
      box.type = 'password'
      box.autocomplete = 'new-password'
    } else if (name === 'mustChangePassword') {
      box.type = 'checkbox'
      box.checked = true
    }
    if (name !== 'mustChangePassword') {
      box.value = value ?? (name === 'role' ? 'user' : '')
      box.required = true
    }
    const label = element('label', labels[name])
    label.htmlFor = box.id
    form.append(label, box)
  }

  function openEditor(mode, user) {
    if (busy) return
    const title = element('h2', mode === 'create' ? '新增用户' : mode === 'edit' ? '编辑用户' : '重置密码')
    title.id = 'user-editor-title'
    const form = element('form')
    let fields
    if (mode === 'create') fields = ['username', 'displayName', 'company', 'department', 'password', 'role']
    else if (mode === 'edit') fields = ['displayName', 'company', 'department', 'role']
    else fields = ['password', 'mustChangePassword']
    for (const name of fields) field(form, name, user?.[name])
    const actions = element('div')
    actions.className = 'actions'
    const save = element('button', '保存')
    save.type = 'submit'
    save.className = 'primary'
    actions.append(save, action('取消', '', () => {
      if (busy) return
      editor.replaceChildren()
      editor.hidden = true
      search.focus()
    }))
    form.append(actions)
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      const values = Object.fromEntries(new FormData(form))
      if (mode === 'reset-password') values.mustChangePassword = form.elements.namedItem('mustChangePassword').checked
      const path = mode === 'create' ? usersPath : usersPath + '/' + encodeURIComponent(user.id)
      void mutate(mode === 'reset-password' ? path + '/reset-password' : path, mode === 'edit' ? 'PATCH' : 'POST', values, form)
    })
    editor.replaceChildren(title, form)
    editor.hidden = false
    form.querySelector('input, select').focus()
  }

  const importForm = root.querySelector('.user-import')
  const csvInput = importForm.querySelector('input')
  const csvError = importForm.querySelector('#user-csv-error')
  const importStatus = root.querySelector('.user-import-status')
  const importErrors = root.querySelector('.user-import-errors')

  importForm.addEventListener('submit', async (event) => {
    event.preventDefault()
    const file = csvInput.files[0]
    if (busy || file === undefined) return
    busy = true
    const submit = importForm.querySelector('button')
    submit.disabled = true
    csvError.textContent = ''
    csvError.hidden = true
    csvInput.removeAttribute('aria-invalid')
    importErrors.replaceChildren()
    importErrors.hidden = true
    importStatus.textContent = '正在导入…'
    try {
      const result = await read(usersPath + '/import', { method: 'POST', headers: { 'content-type': 'text/csv' }, body: file })
      if (result === null || signal.aborted) return
      if (result.error) {
        importStatus.textContent = ''
        const field = labels[result.error.field]
        csvError.textContent = field === undefined ? result.error.message : 'CSV 表头缺少：' + field
        csvError.hidden = false
        csvInput.setAttribute('aria-invalid', 'true')
        csvInput.focus()
        return
      }
      importStatus.textContent = '已导入 ' + result.created + ' 个用户，失败 ' + result.failed + ' 行。'
      for (const issue of result.errors) {
        const username = issue.username ? '（' + issue.username + '）' : ''
        const fieldLabel = labels[issue.field] ?? issue.field ?? ''
        const reason = issue.code === 'username_taken' ? '用户名已存在' : '缺少' + fieldLabel
        importErrors.append(element('li', '数据第 ' + issue.line + ' 行' + username + '：' + reason))
      }
      importErrors.hidden = result.errors.length === 0
      importForm.reset()
      if (result.created > 0) await load()
    } catch {
      if (!signal.aborted) {
        importStatus.textContent = ''
        csvError.textContent = '无法导入，请重试。'
        csvError.hidden = false
      }
    } finally {
      submit.disabled = false
      busy = false
    }
  })

  const create = action('新增用户', '', () => { openEditor('create') })
  create.className = 'primary'
  toolbar.append(create)
  toolbar.querySelector('form').addEventListener('submit', (event) => {
    event.preventDefault()
    void load()
  })
  void load()
}
