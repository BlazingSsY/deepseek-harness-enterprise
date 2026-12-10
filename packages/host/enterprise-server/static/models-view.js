const modelsPath = '/admin/api/models'
const scopes = { all: '全部用户', departments: '指定部门', users: '指定用户' }

function element(tag, text) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function action(text, run) {
  const button = element('button', text)
  button.type = 'button'
  button.addEventListener('click', run)
  return button
}

export function mountModelsView(root, request, signal = new AbortController().signal) {
  root.innerHTML = '<div class="user-toolbar"><button type="button" class="primary" data-create>新增模型</button></div>'
    + '<p class="notice" role="alert" hidden></p><p role="status"></p>'
    + '<div class="user-table"><table><caption>模型列表</caption><thead><tr>'
    + '<th>模型 ID</th><th>显示名</th><th>上下文长度</th><th>状态</th><th>可见范围</th><th>管理</th>'
    + '</tr></thead><tbody></tbody></table></div>'
    + '<section class="panel user-editor" aria-labelledby="model-editor-title" hidden>'
    + '<h2 id="model-editor-title"></h2><form>'
    + '<label for="model-id">模型 ID</label><input id="model-id" name="id" required>'
    + '<label for="model-display">显示名</label><input id="model-display" name="displayName">'
    + '<label for="model-base">上游地址</label><input id="model-base" name="upstreamBaseUrl" type="url" required>'
    + '<label for="model-key">上游密钥</label>'
    + '<input id="model-key" name="upstreamApiKey" type="password" autocomplete="new-password" aria-describedby="model-key-note">'
    + '<p id="model-key-note">留空保持原密钥。</p>'
    + '<label for="model-upstream">上游模型名</label><input id="model-upstream" name="upstreamModel">'
    + '<label for="model-context">上下文长度</label><input id="model-context" name="contextLength" type="number" min="1" required>'
    + '<label for="model-output">最大输出 token 数</label><input id="model-output" name="maxOutputTokens" type="number" min="1">'
    + '<fieldset tabindex="-1" data-capabilities><legend>模型能力</legend>'
    + '<label><input name="tools" type="checkbox">工具调用</label>'
    + '<label><input name="image" type="checkbox">图片</label>'
    + '<label><input name="reasoning" type="checkbox">推理</label></fieldset>'
    + '<label for="model-status">状态</label><select id="model-status" name="status">'
    + '<option value="online">在线</option><option value="offline">下线</option></select>'
    + '<label for="model-scope">可见范围</label><select id="model-scope" name="visibility">'
    + '<option value="all">全部用户</option><option value="departments">指定部门</option><option value="users">指定用户</option></select>'
    + '<div data-grants hidden><label for="model-grants"></label>'
    + '<textarea id="model-grants" name="grants" rows="4" aria-describedby="model-grants-note"></textarea>'
    + '<p id="model-grants-note">每行填写一项。</p></div>'
    + '<p id="model-form-error" class="notice" role="alert" hidden></p>'
    + '<div class="actions"><button type="submit" class="primary">保存</button>'
    + '<button type="button" data-cancel>取消</button></div></form></section>'

  const list = root.querySelector('tbody')
  const notice = root.querySelector('[role="alert"]')
  const status = root.querySelector('[role="status"]')
  const create = root.querySelector('[data-create]')
  const editor = root.querySelector('section')
  const form = editor.querySelector('form')
  const formError = form.querySelector('[role="alert"]')
  const submit = form.querySelector('button[type="submit"]')
  const control = name => form.elements.namedItem(name)
  let editing = null
  let invalid = null
  let busy = false

  function report(target, text = '') {
    target.textContent = text
    target.hidden = text === ''
  }

  function showGrants() {
    const scope = control('visibility').value
    const group = form.querySelector('[data-grants]')
    group.hidden = scope === 'all'
    group.querySelector('label').textContent = scope === 'users' ? '用户 ID' : '部门名称'
    control('grants').disabled = group.hidden
    control('grants').required = !group.hidden
  }

  function clearFormError() {
    invalid?.removeAttribute('aria-invalid')
    if (invalid?.dataset.priorDescription) invalid.setAttribute('aria-describedby', invalid.dataset.priorDescription)
    else invalid?.removeAttribute('aria-describedby')
    if (invalid) delete invalid.dataset.priorDescription
    invalid = null
    report(formError)
  }

  function reportFormError(error) {
    report(formError, error.message)
    const field = error.field === 'capabilities' ? form.querySelector('[data-capabilities]') : control(error.field ?? '')
    if (!field || field.disabled) return
    invalid = field
    invalid.setAttribute('aria-invalid', 'true')
    const previous = invalid.getAttribute('aria-describedby') ?? ''
    invalid.dataset.priorDescription = previous
    invalid.setAttribute('aria-describedby', previous ? previous + ' ' + formError.id : formError.id)
    invalid.focus()
  }

  function openEditor(model) {
    if (busy) return
    editing = model
    form.reset()
    clearFormError()
    report(notice)
    editor.querySelector('h2').textContent = model === null ? '新增模型' : '编辑模型'
    control('id').readOnly = model !== null
    control('upstreamApiKey').required = model === null
    form.querySelector('#model-key-note').hidden = model === null
    if (model !== null) {
      for (const name of ['id', 'displayName', 'upstreamBaseUrl', 'upstreamModel', 'contextLength', 'maxOutputTokens', 'status', 'visibility']) {
        control(name).value = model[name] ?? ''
      }
      for (const name of ['tools', 'image', 'reasoning']) control(name).checked = model.capabilities[name]
      control('grants').value = model.grants.join('\n')
    }
    showGrants()
    editor.hidden = false
    control(model === null ? 'id' : 'displayName').focus()
  }

  function closeEditor() {
    form.reset()
    clearFormError()
    editor.hidden = true
    editing = null
    create.focus()
  }

  function row(model) {
    const result = element('tr')
    for (const value of [model.id, model.displayName ?? '—', model.contextLength, model.status === 'online' ? '在线' : '下线',
      scopes[model.visibility]]) result.append(element('td', value))
    const controls = element('td')
    controls.className = 'user-row-actions'
    const edit = action('编辑', () => { openEditor(model) })
    edit.setAttribute('aria-label', '编辑模型 ' + model.id)
    const remove = action('删除', () => {
      if (!busy && window.confirm('删除模型 ' + model.id + '？')) void save(modelPath(model.id), 'DELETE')
    })
    remove.setAttribute('aria-label', '删除模型 ' + model.id)
    controls.append(edit, remove)
    result.append(controls)
    return result
  }

  function modelPath(id) {
    return modelsPath + '/' + encodeURIComponent(id)
  }

  async function load() {
    status.textContent = '正在读取模型…'
    try {
      const response = await request(modelsPath, { signal })
      if (response === null || signal.aborted) return
      const models = await response.json()
      if (signal.aborted) return
      if (!response.ok) {
        report(notice, models.error?.message ?? '无法读取模型列表。')
        status.textContent = ''
        return
      }
      list.replaceChildren(...models.map(row))
      status.textContent = models.length === 0 ? '暂无模型。' : models.length + ' 个模型'
    } catch {
      if (signal.aborted) return
      report(notice, '无法读取模型列表，请重试。')
      status.textContent = ''
    }
  }

  async function save(path, method, data) {
    if (busy) return
    busy = true
    submit.disabled = true
    report(notice)
    clearFormError()
    try {
      const headers = data === undefined ? undefined : { 'content-type': 'application/json' }
      const body = data === undefined ? undefined : JSON.stringify(data)
      const response = await request(path, { method, headers, body, signal })
      if (response === null || signal.aborted) return
      if (!response.ok) {
        const failure = (await response.json().catch(() => null))?.error ?? { message: '无法保存模型。' }
        if (signal.aborted) return
        if (data === undefined) report(notice, failure.message)
        else reportFormError(failure)
        return
      }
      await response.body?.cancel()
      if (signal.aborted) return
      if (data !== undefined) closeEditor()
      await load()
    } catch {
      if (signal.aborted) return
      const failure = { message: '无法保存模型，请重试。' }
      if (data === undefined) report(notice, failure.message)
      else reportFormError(failure)
    } finally {
      if (!signal.aborted) {
        submit.disabled = false
        busy = false
      }
    }
  }

  create.addEventListener('click', () => { openEditor(null) })
  form.querySelector('[data-cancel]').addEventListener('click', () => { if (!busy) closeEditor() })
  control('visibility').addEventListener('change', showGrants)
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const data = {
      displayName: control('displayName').value,
      upstreamBaseUrl: control('upstreamBaseUrl').value.trim(),
      contextLength: control('contextLength').valueAsNumber,
      capabilities: {
        tools: control('tools').checked, image: control('image').checked, reasoning: control('reasoning').checked,
      },
      status: control('status').value,
      visibility: control('visibility').value,
    }
    if (data.visibility !== 'all') data.grants = control('grants').value.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
    for (const name of ['upstreamModel', 'upstreamApiKey']) {
      if (control(name).value !== '') data[name] = control(name).value
    }
    if (control('maxOutputTokens').value !== '') data.maxOutputTokens = control('maxOutputTokens').valueAsNumber
    if (editing === null) {
      data.id = control('id').value.trim()
      void save(modelsPath, 'POST', data)
    } else {
      void save(modelPath(editing.id), 'PATCH', data)
    }
  })
  void load()
}
