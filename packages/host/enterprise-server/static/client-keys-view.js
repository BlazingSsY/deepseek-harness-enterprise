const endpoint = '/admin/api/client-keys'
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

export function mountClientKeysView(root, request, signal) {
  root.innerHTML = `
    <div class="client-keys">
      <form class="panel" id="client-key-create">
        <p class="client-keys-guide" id="client-key-rotation">轮换时，先生成并部署新 key，确认客户端可用后再停用旧 key。</p>
        <label for="client-key-name">新 key 名称</label>
        <div class="client-key-create-actions">
          <input id="client-key-name" name="name" aria-describedby="client-key-rotation" required>
          <button class="primary" type="submit">生成 key</button>
        </div>
      </form>
      <p class="notice" id="client-keys-error" role="alert" hidden></p>
      <p class="success" id="client-keys-status" role="status">正在读取内置 key…</p>
      <button id="client-keys-retry" type="button" hidden>重新读取</button>
      <div class="client-keys-table" id="client-keys-list" role="region" aria-label="内置 key 列表" tabindex="0" hidden>
        <table>
          <thead>
            <tr>
              <th scope="col">名称</th>
              <th scope="col">末 4 位</th>
              <th scope="col">状态</th>
              <th scope="col">最近使用</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody></tbody>
        </table>
      </div>
      <dialog class="panel client-key-reveal" aria-labelledby="client-key-heading">
        <h2 id="client-key-heading">保存新 key</h2>
        <p>此 key 仅在这里显示一次，请复制并妥善保管。</p>
        <label for="client-key-secret">新 key</label>
        <input id="client-key-secret" readonly spellcheck="false" autocomplete="off">
        <div class="actions">
          <button class="primary" type="button" id="client-key-copy">复制 key</button>
          <form method="dialog">
            <button type="submit">关闭</button>
          </form>
        </div>
        <p class="success" id="client-key-copy-status" role="status"></p>
      </dialog>
    </div>
  `
  const form = root.querySelector('#client-key-create')
  const name = form.elements.namedItem('name')
  const generate = form.querySelector('button')
  const list = root.querySelector('#client-keys-list')
  const rows = list.querySelector('tbody')
  const error = root.querySelector('#client-keys-error')
  const status = root.querySelector('#client-keys-status')
  const retry = root.querySelector('#client-keys-retry')
  const dialog = root.querySelector('dialog')
  const secret = root.querySelector('#client-key-secret')
  const copy = root.querySelector('#client-key-copy')
  const copyStatus = root.querySelector('#client-key-copy-status')

  function showError(message) {
    error.textContent = message
    error.hidden = message === ''
  }

  function setBusy(busy) {
    generate.disabled = busy
    retry.disabled = busy
    for (const button of rows.querySelectorAll('button')) button.disabled = busy
  }

  function renderRow(key) {
    const row = document.createElement('tr')
    const label = document.createElement('th')
    label.scope = 'row'
    label.textContent = key.name
    row.append(label)
    for (const value of [key.last4, key.status === 'active' ? '有效' : '已停用',
      key.lastUsedAt === null ? '未使用' : date.format(key.lastUsedAt)]) {
      row.insertCell().textContent = value
    }
    const action = row.insertCell()
    if (key.status === 'active') {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = '停用'
      button.setAttribute('aria-label', '停用 ' + key.name)
      button.addEventListener('click', () => {
        if (window.confirm('确定停用「' + key.name + '」？使用此 key 的客户端将无法连接。')) void disable(key.id)
      })
      action.append(button)
    }
    return row
  }

  async function load(success = '') {
    retry.hidden = true
    try {
      const response = await request(endpoint, { signal })
      if (response === null || signal.aborted) return
      if (!response.ok) throw new Error()
      const keys = await response.json()
      if (signal.aborted) return
      rows.replaceChildren(...keys.map(renderRow))
      list.hidden = keys.length === 0
      status.textContent = success || (keys.length === 0 ? '暂无内置 key。请先生成一把。' : '')
    } catch {
      if (signal.aborted) return
      status.textContent = success
      showError('无法读取内置 key，请重试。')
      retry.hidden = false
    }
  }

  async function disable(id) {
    showError('')
    status.textContent = ''
    setBusy(true)
    try {
      const response = await request(endpoint + '/' + encodeURIComponent(id) + '/disable', { method: 'POST', signal })
      if (response === null || signal.aborted) return
      if (!response.ok) {
        const result = await response.json().catch(() => null)
        if (signal.aborted) return
        showError(result?.error?.code === 'last_client_key'
          ? '请先新增并部署一把 key，再停用最后一把有效 key。'
          : '无法停用此 key，请重试。')
        return
      }
      await load('已停用 key。')
    } catch {
      if (!signal.aborted) showError('无法停用此 key，请重试。')
    } finally {
      setBusy(false)
    }
  }

  async function create() {
    showError('')
    status.textContent = ''
    const value = name.value.trim()
    if (value === '') {
      name.setAttribute('aria-invalid', 'true')
      name.focus()
      showError('请输入新 key 的名称。')
      return
    }
    setBusy(true)
    try {
      const response = await request(endpoint, {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: value }),
      })
      if (response === null || signal.aborted) return
      if (!response.ok) {
        const result = await response.json().catch(() => null)
        if (signal.aborted) return
        if (result?.error?.code === 'invalid_request' && result.error.field === 'name') {
          name.setAttribute('aria-invalid', 'true')
          name.focus()
          showError('请输入新 key 的名称。')
          return
        }
        throw new Error()
      }
      const { key } = await response.json()
      if (signal.aborted) return
      form.reset()
      secret.value = key
      dialog.showModal()
      await load('已生成新 key。')
    } catch {
      if (!signal.aborted) showError('无法完成生成请求，请重新读取列表确认结果。')
    } finally {
      setBusy(false)
    }
  }

  function clearSecret() {
    secret.value = ''
    copyStatus.textContent = ''
  }

  function dismissSecret() {
    clearSecret()
    if (dialog.open) dialog.close()
  }

  dialog.addEventListener('close', clearSecret)
  signal.addEventListener('abort', dismissSecret, { once: true })
  window.addEventListener('pagehide', dismissSecret, { signal })
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(secret.value)
      if (dialog.open) copyStatus.textContent = '已复制。'
    } catch {
      if (!dialog.open) return
      secret.focus()
      secret.select()
      copyStatus.textContent = '请手动复制已选中的 key。'
    }
  })
  name.addEventListener('input', () => { name.removeAttribute('aria-invalid') })
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (!generate.disabled) void create()
  })
  retry.addEventListener('click', async () => {
    showError('')
    status.textContent = '正在读取内置 key…'
    setBusy(true)
    try {
      await load()
    } finally {
      setBusy(false)
    }
  })
  setBusy(true)
  void load().finally(() => { setBusy(false) })
}
