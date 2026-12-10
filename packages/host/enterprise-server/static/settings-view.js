const endpoint = '/admin/api/settings'

export function mountSettingsView(root, request, signal) {
  root.innerHTML = `
    <div class="security-settings">
      <p class="notice" id="security-settings-error" role="alert" hidden></p>
      <p class="success" id="security-settings-status" role="status">正在读取安全设置…</p>
      <button type="button" id="security-settings-retry" hidden>重新读取</button>
      <form class="panel" hidden>
        <fieldset>
          <legend>登录锁定</legend>
          <label for="lock-threshold">连续失败次数</label>
          <input id="lock-threshold" name="lockThreshold" type="number" min="1" max="9007199254740991" step="1" required>
          <label for="lock-seconds">锁定时长（秒）</label>
          <input id="lock-seconds" name="lockSeconds" type="number" min="1" max="9007199254740991" step="1" required>
        </fieldset>
        <fieldset>
          <legend>令牌有效期</legend>
          <label for="access-ttl">访问令牌有效期（秒）</label>
          <input id="access-ttl" name="accessTtlSeconds" type="number" min="1" max="9007199254740991" step="1" required>
          <label for="refresh-ttl">刷新令牌有效期（秒）</label>
          <input id="refresh-ttl" name="refreshTtlSeconds" type="number" min="1" max="9007199254740991" step="1" required>
        </fieldset>
        <button class="primary" type="submit">保存设置</button>
      </form>
    </div>
  `
  const form = root.querySelector('form')
  const fields = [...form.querySelectorAll('input')]
  const save = form.querySelector('button')
  const status = root.querySelector('#security-settings-status')
  const error = root.querySelector('#security-settings-error')
  const retry = root.querySelector('#security-settings-retry')
  let current

  function showError(message, field) {
    error.textContent = message
    error.hidden = message === ''
    for (const input of fields) {
      input.removeAttribute('aria-invalid')
      input.removeAttribute('aria-describedby')
    }
    if (field !== undefined) {
      field.setAttribute('aria-invalid', 'true')
      field.setAttribute('aria-describedby', error.id)
      field.focus()
    }
  }

  function display(settings) {
    current = settings
    for (const input of fields) input.value = String(settings[input.name])
  }

  async function load() {
    showError('')
    retry.hidden = true
    status.textContent = '正在读取安全设置…'
    try {
      const response = await request(endpoint, { signal })
      if (response === null || signal.aborted) return
      if (!response.ok) throw new Error()
      const settings = await response.json()
      if (signal.aborted) return
      display(settings)
      form.hidden = false
      status.textContent = ''
    } catch {
      if (signal.aborted) return
      status.textContent = ''
      showError('无法读取安全设置，请重试。')
      retry.hidden = false
    }
  }

  async function update() {
    showError('')
    const patch = {}
    for (const input of fields) {
      const value = input.valueAsNumber
      if (value !== current[input.name]) patch[input.name] = value
      input.disabled = true
    }
    save.disabled = true
    status.textContent = '正在保存…'
    let invalidField
    let message = ''
    try {
      const response = await request(endpoint, {
        method: 'PATCH', signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      if (response === null || signal.aborted) return
      const body = await response.json()
      if (signal.aborted) return
      if (response.ok) {
        display(body)
        status.textContent = '已保存安全设置。'
        return
      }
      invalidField = fields.find(input => input.name === body.error?.field)
      message = invalidField === undefined ? '无法保存安全设置，请重试。'
        : invalidField.labels[0].textContent + '必须填写大于或等于 1 的整数。'
    } catch {
      message = '无法保存安全设置，请重试。'
    } finally {
      for (const input of fields) input.disabled = false
      save.disabled = false
      if (!signal.aborted && message !== '') {
        status.textContent = ''
        showError(message, invalidField)
      }
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault()
    if (!save.disabled) void update()
  })
  retry.addEventListener('click', () => { void load() })
  void load()
}
