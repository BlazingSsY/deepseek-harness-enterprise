import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Alert, App as AntApp, Button, Checkbox, Drawer, Empty, Form, Input, Modal, Progress, Radio, Segmented, Select,
  Skeleton, Space, Switch, Table, Tabs, Tag, Tooltip, Upload,
} from 'antd'
import {
  CheckCircleOutlined, CloudUploadOutlined, CopyOutlined, DeleteOutlined, EditOutlined, ExclamationCircleOutlined,
  HistoryOutlined, InboxOutlined, ReloadOutlined, StarFilled, StarOutlined, SyncOutlined,
} from '@ant-design/icons'
import {
  ApiError, cancelPluginMarketUpload, commitPluginMarketUpload, completePluginMarketUpload, errorText,
  getPluginMarketOverview, listAdminDependencies, listAdminPlugins, listAdminSkills, updateAdminPlugin,
  updateAdminPluginVersion, updateAdminSkill, uploadPluginMarketArchive,
  type AdminDependencyDto, type AdminPluginDto, type AdminPluginVersionDto, type AdminSkillDto,
  type MissingDependencyDetail, type PluginMarketOverviewDto, type PluginMarketUploadKind,
  type PluginMarketUploadProgress, type UploadPreviewDto,
} from '../api.ts'
import { LoadError, Mono, PageHead, Panel, StatStrip, useLoad, type Stat } from '../components.tsx'
import { copyText, formatTime } from '../format.ts'
import {
  SKILL_ARCHITECTURES, buildCategoryOptions, buildPluginEditPayload, buildSkillEditPayload,
  buildUploadCommitFormDefaults, buildUploadCommitPayload, categoryLabel, extractLifecycleScripts,
  extractMissingDependencies, filterAdminDependencies, filterAdminPlugins, filterAdminSkills,
  formatMarketBytes, formatMissingDependency, marketUploadPercent, normalizeOptionalSha256,
  parsePluginMarketTab, pluginMarketFilenameError, shortHash, sourceOriginLabel,
  type MarketRecommendedFilter, type MarketStatusFilter, type PluginEditFormValues, type PluginMarketTab,
  type SkillEditFormValues, type UploadCommitFormValues,
} from './plugin-market-helpers.ts'

export * from './plugin-market-helpers.ts'

let nextQueueItemSeq = 1

function nextQueueId(): string {
  const id = 'dep_q_' + String(nextQueueItemSeq)
  nextQueueItemSeq += 1
  return id
}

function HashText({ hash, label = 'SHA-256' }: { hash: string; label?: string }): ReactNode {
  const { message } = AntApp.useApp()
  const copy = async (): Promise<void> => {
    if (await copyText(hash)) void message.success(`${label} 已复制`)
    else void message.error('复制失败，请手动选择')
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <Tooltip title={hash}><span className="mono">{shortHash(hash)}</span></Tooltip>
      <Button type="text" size="small" icon={<CopyOutlined />} aria-label={`复制 ${label}`} onClick={() => { void copy() }} />
    </span>
  )
}

function OriginTag({ origin }: { origin: 'seed' | 'upload' }): ReactNode {
  return <Tag color={origin === 'upload' ? 'blue' : 'default'}>{sourceOriginLabel(origin)}</Tag>
}

interface DependencyQueueItem {
  id: string
  file: File
  status: 'pending' | 'uploading' | 'done' | 'error' | 'cancelled'
  progress?: PluginMarketUploadProgress
  committedName?: string
  committedVersion?: string
  sha256?: string
  errorMessage?: string
}

function DependencyQueueStatusTag({ status }: { status: DependencyQueueItem['status'] }): ReactNode {
  if (status === 'done') return <Tag color="success">已入库</Tag>
  if (status === 'uploading') return <Tag color="processing">上传中</Tag>
  if (status === 'error') return <Tag color="error">失败</Tag>
  if (status === 'cancelled') return <Tag color="warning">已取消</Tag>
  return <Tag>等待中</Tag>
}

interface UploadDrawerProps {
  open: boolean
  initialKind: PluginMarketUploadKind
  hintPackageName?: string
  extraCategories: readonly string[]
  onClose: () => void
  onCommitted: (kind: PluginMarketUploadKind) => void
}

function UploadMarketDrawer({
  open, initialKind, hintPackageName, extraCategories, onClose, onCommitted,
}: UploadDrawerProps): ReactNode {
  const { message, modal } = AntApp.useApp()
  const [commitForm] = Form.useForm<UploadCommitFormValues>()
  const [kind, setKind] = useState<PluginMarketUploadKind>(initialKind)

  // Single-file (plugin / skill) upload + preview state
  const [file, setFile] = useState<File>()
  const [sha, setSha] = useState('')
  const [progress, setProgress] = useState<PluginMarketUploadProgress>()
  const [uploading, setUploading] = useState(false)
  const [preview, setPreview] = useState<UploadPreviewDto>()
  const [committing, setCommitting] = useState(false)
  const [rechecking, setRechecking] = useState(false)
  const [error, setError] = useState<string>()
  const [errorMissingDeps, setErrorMissingDeps] = useState<readonly MissingDependencyDetail[]>([])
  const [errorLifecycleScripts, setErrorLifecycleScripts] = useState<readonly string[]>([])

  // Inline dependency backfill queue inside plugin preview when dependencies are missing
  const [inlineDepFiles, setInlineDepFiles] = useState<DependencyQueueItem[]>([])
  const [inlineDepRunning, setInlineDepRunning] = useState(false)

  // Standalone multi-file dependency batch queue
  const [depQueue, setDepQueue] = useState<DependencyQueueItem[]>([])
  const [depQueueRunning, setDepQueueRunning] = useState(false)

  const controllerRef = useRef<AbortController>(undefined)
  const pendingPreviewIdRef = useRef<string>(undefined)

  const categoryOptions = useMemo(() => buildCategoryOptions(extraCategories), [extraCategories])

  const cleanupPendingPreview = (uploadId: string | undefined): void => {
    if (uploadId === undefined) return
    if (pendingPreviewIdRef.current === uploadId) pendingPreviewIdRef.current = undefined
    void cancelPluginMarketUpload(uploadId).catch(() => undefined)
  }

  const resetSingleState = (discardServerSession: boolean): void => {
    if (discardServerSession) cleanupPendingPreview(pendingPreviewIdRef.current)
    setFile(undefined)
    setSha('')
    setProgress(undefined)
    setPreview(undefined)
    setError(undefined)
    setErrorMissingDeps([])
    setErrorLifecycleScripts([])
    setInlineDepFiles([])
    commitForm.resetFields()
  }

  useEffect(() => {
    if (!open) return
    setKind(initialKind)
    resetSingleState(false)
    setDepQueue([])
    setDepQueueRunning(false)
    setInlineDepRunning(false)
  }, [open, initialKind])

  useEffect(() => () => {
    controllerRef.current?.abort()
    cleanupPendingPreview(pendingPreviewIdRef.current)
  }, [])

  const busy = uploading || committing || rechecking || inlineDepRunning || depQueueRunning
  const shaValue = normalizeOptionalSha256(sha)
  const fileProblem = file === undefined ? undefined : pluginMarketFilenameError(kind, file.name)

  const applyError = (cause: unknown, prefix = ''): void => {
    setError(prefix + errorText(cause))
    setErrorMissingDeps(extractMissingDependencies(cause))
    setErrorLifecycleScripts(extractLifecycleScripts(cause))
  }

  const handleKindChange = (nextKind: PluginMarketUploadKind): void => {
    if (busy || nextKind === kind) return
    resetSingleState(true)
    setKind(nextKind)
  }

  const startSingleUpload = async (): Promise<void> => {
    if (file === undefined) {
      setError('请选择要上传的资源包文件')
      return
    }
    const problem = pluginMarketFilenameError(kind, file.name)
    if (problem !== undefined) {
      setError(problem)
      return
    }
    if (shaValue === null) {
      setError('期望 SHA-256 须为 64 位十六进制字符，或留空由服务端自动计算')
      return
    }
    cleanupPendingPreview(pendingPreviewIdRef.current)
    const abort = new AbortController()
    controllerRef.current = abort
    setUploading(true)
    setError(undefined)
    setErrorMissingDeps([])
    setErrorLifecycleScripts([])
    setProgress({ receivedBytes: 0, totalBytes: file.size })
    try {
      const options: Parameters<typeof uploadPluginMarketArchive>[0] = {
        kind,
        file,
        signal: abort.signal,
        onProgress: setProgress,
      }
      if (shaValue !== undefined) options.expectedSha256 = shaValue
      const inspected = await uploadPluginMarketArchive(options)
      pendingPreviewIdRef.current = inspected.uploadId
      setPreview(inspected)
      setInlineDepFiles([])
      commitForm.setFieldsValue(buildUploadCommitFormDefaults(inspected))
      void message.success(`已完成解析：${inspected.name}@${inspected.version}，请核对信息后确认入库`)
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'upload_cancelled') {
        setError('上传已取消，服务端临时文件已清理')
        setProgress(undefined)
      } else {
        applyError(cause, '上传或解析失败：')
      }
    } finally {
      controllerRef.current = undefined
      setUploading(false)
    }
  }

  const recheckPreviewDependencies = async (targetPreview: UploadPreviewDto): Promise<void> => {
    setRechecking(true)
    setError(undefined)
    setErrorMissingDeps([])
    setErrorLifecycleScripts([])
    try {
      const refreshed = await completePluginMarketUpload(targetPreview.uploadId, { mode: 'preview' })
      setPreview(refreshed)
      if (refreshed.missingDependencies.length === 0) {
        void message.success('所有必需运行依赖已齐备，可以确认入库')
      } else {
        void message.warning(`仍有 ${String(refreshed.missingDependencies.length)} 项运行依赖未入库`)
      }
    } catch (cause) {
      applyError(cause, '重新校验依赖失败：')
    } finally {
      setRechecking(false)
    }
  }

  const runDependencyQueue = async (
    items: readonly DependencyQueueItem[],
    setItems: (updater: (prev: DependencyQueueItem[]) => DependencyQueueItem[]) => void,
    setRunning: (running: boolean) => void,
    onlyFailedOrPending: boolean,
  ): Promise<{ succeeded: number; failed: number; cancelled: boolean }> => {
    const targets = items.filter(item => onlyFailedOrPending
      ? (item.status === 'pending' || item.status === 'error' || item.status === 'cancelled')
      : item.status === 'pending')
    if (targets.length === 0) return { succeeded: 0, failed: 0, cancelled: false }

    const abort = new AbortController()
    controllerRef.current = abort
    setRunning(true)
    let succeeded = 0
    let failed = 0
    let cancelled = false

    const updateOne = (id: string, patch: Partial<DependencyQueueItem>): void => {
      setItems(prev => prev.map(entry => entry.id === id ? { ...entry, ...patch } : entry))
    }

    try {
      for (const item of targets) {
        if (abort.signal.aborted) {
          cancelled = true
          updateOne(item.id, { status: 'cancelled', errorMessage: '队列已中止' })
          continue
        }
        const fileError = pluginMarketFilenameError('dependency', item.file.name)
        if (fileError !== undefined) {
          failed += 1
          updateOne(item.id, { status: 'error', errorMessage: fileError })
          continue
        }
        updateOne(item.id, {
          status: 'uploading',
          progress: { receivedBytes: 0, totalBytes: item.file.size },
          errorMessage: undefined,
        })
        try {
          const previewed = await uploadPluginMarketArchive({
            kind: 'dependency',
            file: item.file,
            signal: abort.signal,
            onProgress: (p) => { updateOne(item.id, { progress: p }) },
          })
          const committed = await commitPluginMarketUpload(previewed.uploadId, { publishNow: true })
          succeeded += 1
          updateOne(item.id, {
            status: 'done',
            progress: { receivedBytes: item.file.size, totalBytes: item.file.size },
            committedName: committed.name,
            committedVersion: committed.version,
            sha256: committed.sha256,
          })
        } catch (cause) {
          if (cause instanceof ApiError && cause.code === 'upload_cancelled') {
            cancelled = true
            updateOne(item.id, { status: 'cancelled', errorMessage: '已取消并清理服务端临时文件' })
          } else {
            failed += 1
            updateOne(item.id, { status: 'error', errorMessage: errorText(cause) })
          }
        }
      }
    } finally {
      controllerRef.current = undefined
      setRunning(false)
    }

    return { succeeded, failed, cancelled }
  }

  const runInlineDependencyBackfill = async (): Promise<void> => {
    if (preview === undefined) return
    const result = await runDependencyQueue(inlineDepFiles, setInlineDepFiles, setInlineDepRunning, true)
    if (result.succeeded > 0) {
      void message.success(`已补充入库 ${String(result.succeeded)} 个运行依赖，正在重新校验插件依赖…`)
      await recheckPreviewDependencies(preview)
    } else if (result.failed > 0) {
      void message.error('补充依赖上传存在失败项，请检查后重试')
    }
  }

  const runStandaloneDependencyQueue = async (retryFailed: boolean): Promise<void> => {
    const result = await runDependencyQueue(depQueue, setDepQueue, setDepQueueRunning, retryFailed)
    if (result.succeeded > 0) {
      onCommitted('dependency')
      if (result.failed === 0 && !result.cancelled) {
        void message.success(`全部 ${String(result.succeeded)} 个 npm 运行依赖已顺序入库`)
      } else {
        void message.warning(`已入库 ${String(result.succeeded)} 个依赖，${String(result.failed)} 个失败`)
      }
    } else if (result.cancelled) {
      void message.info('依赖队列上传已中止')
    }
  }

  const submitCommit = async (): Promise<void> => {
    if (preview === undefined) return
    if (preview.kind === 'plugin' && preview.missingDependencies.length > 0) {
      setError('该插件仍有缺失的运行依赖未入库，请先补充上传缺失依赖并重新校验后再确认入库')
      return
    }
    let values: UploadCommitFormValues
    try {
      values = await commitForm.validateFields()
    } catch {
      return
    }
    setCommitting(true)
    setError(undefined)
    setErrorMissingDeps([])
    setErrorLifecycleScripts([])
    try {
      const payload = buildUploadCommitPayload(preview.kind, values)
      const committed = await commitPluginMarketUpload(preview.uploadId, payload)
      pendingPreviewIdRef.current = undefined
      const statusText = committed.status === 'published' ? '并已上架' : '（暂未上架）'
      void message.success(`${committed.name}@${committed.version} 已入库${statusText}`)
      setPreview(undefined)
      onCommitted(committed.kind)
      onClose()
    } catch (cause) {
      applyError(cause, '确认入库失败：')
      const missing = extractMissingDependencies(cause)
      if (missing.length > 0) {
        setPreview(prev => prev === undefined ? undefined : { ...prev, missingDependencies: [...missing] })
      }
    } finally {
      setCommitting(false)
    }
  }

  const requestClose = (): void => {
    if (uploading || depQueueRunning || inlineDepRunning) {
      modal.confirm({
        title: '正在分片上传资源包，确定中止？',
        content: '中止后当前未完成的上传分片将自动通知服务端清理。',
        okText: '中止上传并关闭',
        okButtonProps: { danger: true },
        cancelText: '继续上传',
        onOk: () => {
          controllerRef.current?.abort()
          cleanupPendingPreview(pendingPreviewIdRef.current)
          onClose()
        },
      })
      return
    }
    if (preview !== undefined) {
      cleanupPendingPreview(preview.uploadId)
      setPreview(undefined)
    }
    onClose()
  }

  const appendDepFiles = (
    picked: File,
    setList: (updater: (prev: DependencyQueueItem[]) => DependencyQueueItem[]) => void,
  ): false => {
    setList(prev => [...prev, { id: nextQueueId(), file: picked, status: 'pending' }])
    return false
  }

  const depDoneCount = depQueue.filter(item => item.status === 'done').length
  const depFailedCount = depQueue.filter(item => item.status === 'error' || item.status === 'cancelled').length
  const depPendingCount = depQueue.filter(item => item.status === 'pending').length

  const drawerFooter = (): ReactNode => {
    if (kind === 'dependency') {
      return (
        <div className="drawer-foot">
          {depQueueRunning ? (
            <Button danger onClick={() => { controllerRef.current?.abort() }}>中止队列</Button>
          ) : (
            <Button onClick={requestClose}>关闭</Button>
          )}
          {!depQueueRunning && depFailedCount > 0 && (
            <Button onClick={() => { void runStandaloneDependencyQueue(true) }}>重试失败项</Button>
          )}
          <Button
            type="primary"
            icon={<CloudUploadOutlined />}
            loading={depQueueRunning}
            disabled={depPendingCount === 0}
            onClick={() => { void runStandaloneDependencyQueue(false) }}
          >
            开始顺序上传（{String(depPendingCount)}）
          </Button>
        </div>
      )
    }

    if (preview !== undefined) {
      const blockedByDeps = preview.kind === 'plugin' && preview.missingDependencies.length > 0
      return (
        <div className="drawer-foot">
          <Button
            disabled={committing || inlineDepRunning || rechecking}
            onClick={() => { resetSingleState(true) }}
          >
            取消并重新选择文件
          </Button>
          <Button
            type="primary"
            icon={<CheckCircleOutlined />}
            loading={committing}
            disabled={blockedByDeps || inlineDepRunning || rechecking}
            onClick={() => { void submitCommit() }}
          >
            确认入库
          </Button>
        </div>
      )
    }

    return (
      <div className="drawer-foot">
        {uploading ? (
          <Button danger onClick={() => { controllerRef.current?.abort() }}>取消上传</Button>
        ) : (
          <Button onClick={requestClose}>关闭</Button>
        )}
        <Button
          type="primary"
          icon={<CloudUploadOutlined />}
          loading={uploading}
          disabled={file === undefined || fileProblem !== undefined || shaValue === null}
          onClick={() => { void startSingleUpload() }}
        >
          开始上传并解析
        </Button>
      </div>
    )
  }

  return (
    <Drawer
      title={hintPackageName !== undefined ? `上传新版本：${hintPackageName}` : '上传插件 / 依赖 / Skill'}
      width={680}
      open={open}
      onClose={requestClose}
      maskClosable={!busy}
      footer={drawerFooter()}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <Segmented<PluginMarketUploadKind>
          block
          disabled={busy}
          value={kind}
          onChange={handleKindChange}
          options={[
            { value: 'plugin', label: 'Harness 插件 (.tgz)' },
            { value: 'skill', label: '独立 Skill (.tar.gz / .tgz)' },
            { value: 'dependency', label: 'npm 运行依赖 (多文件队列)' },
          ]}
        />

        {error !== undefined && (
          <Alert
            type="error"
            showIcon
            message={error}
            description={(errorMissingDeps.length > 0 || errorLifecycleScripts.length > 0) ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                {errorMissingDeps.length > 0 && (
                  <div className="market-dep-list">
                    {errorMissingDeps.map(dep => (
                      <Tag key={dep.name + '@' + dep.range} color="error">
                        <Mono>{formatMissingDependency(dep)}</Mono>
                      </Tag>
                    ))}
                  </div>
                )}
                {errorLifecycleScripts.length > 0 && (
                  <div>
                    被拦截的生命周期脚本：{errorLifecycleScripts.map(script => <Tag key={script} color="error">{script}</Tag>)}
                  </div>
                )}
              </div>
            ) : undefined}
          />
        )}

        {kind === 'dependency' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <Alert
              type="info"
              showIcon
              message="批量顺序上传 npm 运行依赖"
              description="支持一次选择多个 .tgz 依赖包，系统将按队列逐个执行 8 MiB 分片流式上传并自动入库（单包最大 512 MiB）。建议先入库运行依赖，再上传依赖它们的 Harness 插件。"
            />
            <Upload.Dragger
              accept=".tgz,.tar.gz"
              multiple
              disabled={depQueueRunning}
              showUploadList={false}
              beforeUpload={picked => appendDepFiles(picked, setDepQueue)}
            >
              <p className="ant-upload-drag-icon"><InboxOutlined /></p>
              <p className="ant-upload-text">点击或拖拽多个 npm 依赖 .tgz 文件到此处</p>
              <p className="ant-upload-hint">按 8 MiB 分片顺序上传，每片自动续期管理员会话，不将整包读入浏览器内存。</p>
            </Upload.Dragger>

            {depQueue.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <span className="muted">
                    队列共 {String(depQueue.length)} 个文件 · 已入库 {String(depDoneCount)} · 失败/取消 {String(depFailedCount)}
                  </span>
                  {!depQueueRunning && (
                    <Button size="small" onClick={() => { setDepQueue([]) }}>清空队列</Button>
                  )}
                </div>
                <div className="market-queue-list">
                  {depQueue.map(item => (
                    <div key={item.id} className="market-queue-item">
                      <div className="market-queue-row">
                        <span className="market-queue-name" title={item.file.name}>
                          {item.committedName !== undefined
                            ? <Mono>{`${item.committedName}@${item.committedVersion ?? ''}`}</Mono>
                            : item.file.name}
                        </span>
                        <Space size={6}>
                          <span className="muted">{formatMarketBytes(item.file.size)}</span>
                          <DependencyQueueStatusTag status={item.status} />
                          {!depQueueRunning && item.status !== 'done' && (
                            <Button
                              type="text"
                              size="small"
                              icon={<DeleteOutlined />}
                              aria-label="移除文件"
                              onClick={() => { setDepQueue(prev => prev.filter(entry => entry.id !== item.id)) }}
                            />
                          )}
                        </Space>
                      </div>
                      {item.status === 'uploading' && item.progress !== undefined && (
                        <Progress
                          size="small"
                          percent={marketUploadPercent(item.progress.receivedBytes, item.progress.totalBytes)}
                          status="active"
                        />
                      )}
                      {item.status === 'done' && item.sha256 !== undefined && (
                        <small className="muted">SHA-256：<Mono>{shortHash(item.sha256, 16)}</Mono></small>
                      )}
                      {item.errorMessage !== undefined && (
                        <small className="field-error">{item.errorMessage}</small>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : preview === undefined ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Alert
              type="info"
              showIcon
              message={kind === 'plugin' ? '8 MiB 分片流式上传 + 免 JSON 表单确认' : '独立 Skill 归档上传 + 自动提取元信息'}
              description={kind === 'plugin'
                ? '上传 .tgz 后，服务端将自动解压检验 package.json、安全路径、内核兼容性与运行依赖，并自动回填展示信息表单（支持最大 512 MiB，含 154 MiB+ 语音插件）。'
                : '上传包含 SKILL.md 的 .tar.gz / .tgz 归档后，服务端将自动提取标题、分类、标签与适用架构并回填表单。'}
            />
            <Form layout="vertical">
              <Form.Item
                label={kind === 'plugin' ? 'Harness 插件包文件 (.tgz)' : '独立 Skill 归档文件 (.tar.gz / .tgz)'}
                validateStatus={fileProblem === undefined ? '' : 'error'}
                help={fileProblem}
              >
                <Upload.Dragger
                  accept=".tgz,.tar.gz"
                  multiple={false}
                  maxCount={1}
                  disabled={uploading}
                  showUploadList={false}
                  beforeUpload={(picked) => {
                    setFile(picked)
                    setError(undefined)
                    setErrorMissingDeps([])
                    setErrorLifecycleScripts([])
                    return false
                  }}
                >
                  <p className="ant-upload-drag-icon"><InboxOutlined /></p>
                  <p className="ant-upload-text">
                    {file === undefined
                      ? (kind === 'plugin' ? '点击或拖拽插件 .tgz 文件到此处' : '点击或拖拽 Skill .tar.gz / .tgz 文件到此处')
                      : file.name}
                  </p>
                  <p className="ant-upload-hint">
                    {file === undefined
                      ? '文件将按 8 MiB 分片顺序流式上传，每片自动刷新管理员会话，禁止整包读入内存。'
                      : `文件大小 ${formatMarketBytes(file.size)}`}
                  </p>
                </Upload.Dragger>
              </Form.Item>
              <Form.Item
                label="期望 SHA-256（选填）"
                validateStatus={shaValue === null ? 'error' : ''}
                help={shaValue === null ? '须为 64 位十六进制字符' : '填写后服务端将强校验完整性；留空则由服务端自动计算。'}
              >
                <Input
                  className="mono"
                  value={sha}
                  disabled={uploading}
                  placeholder="64 位十六进制字符，选填"
                  autoComplete="off"
                  onChange={(event) => { setSha(event.target.value) }}
                />
              </Form.Item>
            </Form>
            {progress !== undefined && (
              <div>
                <Progress
                  percent={marketUploadPercent(progress.receivedBytes, progress.totalBytes)}
                  status={uploading ? 'active' : error === undefined ? 'success' : 'exception'}
                />
                <span className="muted">
                  已上传 {formatMarketBytes(progress.receivedBytes)} / {formatMarketBytes(progress.totalBytes)}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div className="market-meta-card">
              <div className="market-meta-head">
                <Space size={8} wrap>
                  <strong className="mono" style={{ fontSize: 16 }}>{preview.name}</strong>
                  <Tag color="blue"><Mono>v{preview.version}</Mono></Tag>
                  <Tag>{preview.kind === 'plugin' ? 'Harness 插件' : '独立 Skill'}</Tag>
                </Space>
                <span className="muted">{formatMarketBytes(preview.sizeBytes)}</span>
              </div>
              <div className="market-meta-grid">
                <div className="market-meta-item">
                  <span>SHA-256 校验和</span>
                  <HashText hash={preview.sha256} label="SHA-256" />
                </div>
                <div className="market-meta-item">
                  <span>SHA-1 (shasum)</span>
                  <HashText hash={preview.shasum} label="SHA-1" />
                </div>
              </div>
            </div>

            {preview.isUpdate === true && (
              <Alert
                type="info"
                showIcon
                message="检测到已存在条目，已自动沿用当前展示信息与推荐状态"
              />
            )}

            {preview.kind === 'plugin' && (
              <Alert
                type={preview.compatibility.compatible ? 'success' : 'warning'}
                showIcon
                message={preview.compatibility.compatible ? '内核版本兼容校验通过' : '内核版本兼容提醒'}
                description={(
                  <div>
                    <div>{preview.compatibility.message}</div>
                    {preview.compatibility.enginesDsh !== null && (
                      <small className="muted">
                        声明 engines.dsh：<Mono>{preview.compatibility.enginesDsh}</Mono>
                        {preview.compatibility.supportedKernels.length > 0
                          ? ` · 当前企业内核：${preview.compatibility.supportedKernels.join('、')}`
                          : ''}
                      </small>
                    )}
                  </div>
                )}
              />
            )}

            {preview.kind === 'plugin' && preview.missingDependencies.length > 0 && (
              <div className="market-dep-guide">
                <div className="market-dep-guide-title">
                  <Space size={6}>
                    <ExclamationCircleOutlined />
                    <span>检测到 {String(preview.missingDependencies.length)} 项运行依赖尚未入库，请先补齐后再提交</span>
                  </Space>
                  <Space size={6}>
                    <Button
                      size="small"
                      icon={<SyncOutlined spin={rechecking} />}
                      disabled={inlineDepRunning}
                      onClick={() => { void recheckPreviewDependencies(preview) }}
                    >
                      重新校验依赖
                    </Button>
                    <Button
                      size="small"
                      disabled={inlineDepRunning || rechecking}
                      onClick={() => { handleKindChange('dependency') }}
                    >
                      切至依赖队列页
                    </Button>
                  </Space>
                </div>
                <div className="market-dep-list">
                  {preview.missingDependencies.map(dep => (
                    <Tag key={dep.name + '@' + dep.range} color="warning">
                      <Mono>{formatMissingDependency(dep)}</Mono>
                    </Tag>
                  ))}
                </div>
                <small className="muted">
                  无需重新上传当前插件包：直接在下方选择缺失的依赖 .tgz 文件批量上传入库，完成后将自动原地重新校验依赖。
                </small>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <Upload
                    accept=".tgz,.tar.gz"
                    multiple
                    disabled={inlineDepRunning || rechecking}
                    showUploadList={false}
                    beforeUpload={picked => appendDepFiles(picked, setInlineDepFiles)}
                  >
                    <Button icon={<CloudUploadOutlined />} disabled={inlineDepRunning || rechecking}>
                      选择缺失的依赖 .tgz（可多选）
                    </Button>
                  </Upload>
                  {inlineDepFiles.length > 0 && (
                    <>
                      <div className="market-queue-list">
                        {inlineDepFiles.map(item => (
                          <div key={item.id} className="market-queue-item">
                            <div className="market-queue-row">
                              <span className="market-queue-name" title={item.file.name}>
                                {item.committedName !== undefined
                                  ? <Mono>{`${item.committedName}@${item.committedVersion ?? ''}`}</Mono>
                                  : item.file.name}
                              </span>
                              <Space size={6}>
                                <span className="muted">{formatMarketBytes(item.file.size)}</span>
                                <DependencyQueueStatusTag status={item.status} />
                                {!inlineDepRunning && item.status !== 'done' && (
                                  <Button
                                    type="text"
                                    size="small"
                                    icon={<DeleteOutlined />}
                                    aria-label="移除依赖文件"
                                    onClick={() => { setInlineDepFiles(prev => prev.filter(entry => entry.id !== item.id)) }}
                                  />
                                )}
                              </Space>
                            </div>
                            {item.status === 'uploading' && item.progress !== undefined && (
                              <Progress
                                size="small"
                                percent={marketUploadPercent(item.progress.receivedBytes, item.progress.totalBytes)}
                                status="active"
                              />
                            )}
                            {item.errorMessage !== undefined && <small className="field-error">{item.errorMessage}</small>}
                          </div>
                        ))}
                      </div>
                      <div>
                        <Button
                          type="primary"
                          size="small"
                          loading={inlineDepRunning || rechecking}
                          disabled={inlineDepFiles.every(item => item.status === 'done')}
                          onClick={() => { void runInlineDependencyBackfill() }}
                        >
                          上传补充依赖并自动重新校验
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}

            <Form form={commitForm} layout="vertical">
              <div className="market-form-row">
                <Form.Item name="titleZh" label="中文标题" rules={[{ required: true, message: '请输入中文标题' }]}>
                  <Input maxLength={120} placeholder="例如：语音输入增强插件" />
                </Form.Item>
                <Form.Item name="titleEn" label="英文标题">
                  <Input maxLength={120} placeholder="例如：Voice Input Plugin" />
                </Form.Item>
              </div>
              <Form.Item name="descriptionZh" label="中文描述">
                <Input.TextArea rows={3} maxLength={1000} showCount placeholder="面向内网用户展示的功能简介" />
              </Form.Item>
              <Form.Item name="descriptionEn" label="英文描述（选填）">
                <Input.TextArea rows={2} maxLength={1000} placeholder="English description (optional)" />
              </Form.Item>
              <div className="market-form-row">
                <Form.Item name="category" label="分类" rules={[{ required: true, message: '请选择分类' }]}>
                  <Select showSearch optionFilterProp="label" options={categoryOptions} />
                </Form.Item>
                {preview.kind === 'plugin' ? (
                  <Form.Item name="labels" label="标签（回车添加）">
                    <Select mode="tags" tokenSeparators={[',', '，']} placeholder="例如：admin-uploaded, 常用" />
                  </Form.Item>
                ) : (
                  <Form.Item name="tags" label="标签（回车添加）">
                    <Select mode="tags" tokenSeparators={[',', '，']} placeholder="例如：office, pdf" />
                  </Form.Item>
                )}
              </div>

              {preview.kind === 'skill' && (
                <>
                  <Form.Item
                    name="architectures"
                    label="适用架构"
                    rules={[{
                      validator: async (_, value?: string[]) => {
                        if (!Array.isArray(value) || value.length === 0) throw new Error('请至少选择一个适用架构')
                      },
                    }]}
                  >
                    <Checkbox.Group options={[...SKILL_ARCHITECTURES]} />
                  </Form.Item>
                  <div className="market-form-row">
                    <Form.Item name="runtimeCondition" label="运行环境要求（选填）">
                      <Input maxLength={240} placeholder="例如：python3 >= 3.10" />
                    </Form.Item>
                    <Form.Item name="prerequisites" label="前置条件说明（选填）">
                      <Input maxLength={240} placeholder="例如：需安装 libreoffice" />
                    </Form.Item>
                  </div>
                </>
              )}

              <div className="market-form-row">
                <Form.Item name="publishNow" label="上架策略">
                  <Radio.Group>
                    <Radio value={true}>上传并立即上架</Radio>
                    <Radio value={false}>仅入库暂不上架</Radio>
                  </Radio.Group>
                </Form.Item>
                <Form.Item name="recommended" label="精选推荐" valuePropName="checked">
                  <Switch checkedChildren="设为精选推荐" unCheckedChildren="普通展示" />
                </Form.Item>
              </div>
            </Form>
          </div>
        )}
      </div>
    </Drawer>
  )
}

function EditPluginModal({
  plugin, extraCategories, onClose, onSaved,
}: {
  plugin: AdminPluginDto | undefined
  extraCategories: readonly string[]
  onClose: () => void
  onSaved: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [form] = Form.useForm<PluginEditFormValues>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const categoryOptions = useMemo(() => buildCategoryOptions(extraCategories), [extraCategories])

  useEffect(() => {
    if (plugin === undefined) return
    setError(undefined)
    form.setFieldsValue({
      titleZh: plugin.titleZh ?? '',
      titleEn: plugin.titleEn ?? '',
      descriptionZh: plugin.descriptionZh ?? '',
      descriptionEn: plugin.descriptionEn ?? '',
      category: plugin.category,
      labels: [...plugin.labels],
      keywords: [...plugin.keywords],
    })
  }, [plugin, form])

  const submit = async (): Promise<void> => {
    if (plugin === undefined) return
    let values: PluginEditFormValues
    try {
      values = await form.validateFields()
    } catch {
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      await updateAdminPlugin(plugin.packageName, buildPluginEditPayload(values))
      void message.success(`插件 ${plugin.packageName} 展示信息已更新`)
      onSaved()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={plugin === undefined ? '编辑插件信息' : `编辑插件信息：${plugin.packageName}`}
      width={620}
      open={plugin !== undefined}
      onCancel={onClose}
      okText="保存"
      cancelText="取消"
      confirmLoading={busy}
      onOk={() => { void submit() }}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form form={form} layout="vertical">
        <div className="market-form-row">
          <Form.Item name="titleZh" label="中文标题">
            <Input maxLength={120} placeholder="插件中文标题" />
          </Form.Item>
          <Form.Item name="titleEn" label="英文标题">
            <Input maxLength={120} placeholder="Plugin English title" />
          </Form.Item>
        </div>
        <Form.Item name="descriptionZh" label="中文简介">
          <Input.TextArea rows={3} maxLength={1000} showCount placeholder="插件中文描述" />
        </Form.Item>
        <Form.Item name="descriptionEn" label="英文简介">
          <Input.TextArea rows={2} maxLength={1000} placeholder="Plugin English description" />
        </Form.Item>
        <Form.Item name="category" label="分类" rules={[{ required: true, message: '请选择分类' }]}>
          <Select showSearch optionFilterProp="label" options={categoryOptions} />
        </Form.Item>
        <div className="market-form-row">
          <Form.Item name="labels" label="展示标签">
            <Select mode="tags" tokenSeparators={[',', '，']} placeholder="回车输入标签" />
          </Form.Item>
          <Form.Item name="keywords" label="搜索关键词">
            <Select mode="tags" tokenSeparators={[',', '，']} placeholder="回车输入关键词" />
          </Form.Item>
        </div>
      </Form>
    </Modal>
  )
}

function EditSkillModal({
  skill, extraCategories, onClose, onSaved,
}: {
  skill: AdminSkillDto | undefined
  extraCategories: readonly string[]
  onClose: () => void
  onSaved: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [form] = Form.useForm<SkillEditFormValues>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const categoryOptions = useMemo(() => buildCategoryOptions(extraCategories), [extraCategories])

  useEffect(() => {
    if (skill === undefined) return
    setError(undefined)
    form.setFieldsValue({
      titleZh: skill.titleZh ?? '',
      titleEn: skill.titleEn ?? '',
      descriptionZh: skill.descriptionZh ?? '',
      descriptionEn: skill.descriptionEn ?? '',
      category: skill.category,
      tags: [...skill.tags],
      architectures: skill.architectures.length > 0 ? [...skill.architectures] : ['amd64'],
      runtimeCondition: skill.runtimeCondition ?? '',
      prerequisites: skill.prerequisites ?? '',
    })
  }, [skill, form])

  const submit = async (): Promise<void> => {
    if (skill === undefined) return
    let values: SkillEditFormValues
    try {
      values = await form.validateFields()
    } catch {
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      await updateAdminSkill(skill.skillName, buildSkillEditPayload(values))
      void message.success(`独立 Skill ${skill.skillName} 信息已更新`)
      onSaved()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={skill === undefined ? '编辑独立 Skill 信息' : `编辑独立 Skill：${skill.skillName}`}
      width={620}
      open={skill !== undefined}
      onCancel={onClose}
      okText="保存"
      cancelText="取消"
      confirmLoading={busy}
      onOk={() => { void submit() }}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form form={form} layout="vertical">
        <div className="market-form-row">
          <Form.Item name="titleZh" label="中文标题">
            <Input maxLength={120} placeholder="Skill 中文标题" />
          </Form.Item>
          <Form.Item name="titleEn" label="英文标题">
            <Input maxLength={120} placeholder="Skill English title" />
          </Form.Item>
        </div>
        <Form.Item name="descriptionZh" label="中文简介">
          <Input.TextArea rows={3} maxLength={1000} showCount placeholder="Skill 中文描述" />
        </Form.Item>
        <Form.Item name="descriptionEn" label="英文简介">
          <Input.TextArea rows={2} maxLength={1000} placeholder="Skill English description" />
        </Form.Item>
        <div className="market-form-row">
          <Form.Item name="category" label="分类" rules={[{ required: true, message: '请选择分类' }]}>
            <Select showSearch optionFilterProp="label" options={categoryOptions} />
          </Form.Item>
          <Form.Item name="tags" label="标签">
            <Select mode="tags" tokenSeparators={[',', '，']} placeholder="回车输入标签" />
          </Form.Item>
        </div>
        <Form.Item
          name="architectures"
          label="适用架构"
          rules={[{
            validator: async (_, value?: string[]) => {
              if (!Array.isArray(value) || value.length === 0) throw new Error('请至少选择一个适用架构')
            },
          }]}
        >
          <Checkbox.Group options={[...SKILL_ARCHITECTURES]} />
        </Form.Item>
        <div className="market-form-row">
          <Form.Item name="runtimeCondition" label="运行条件（选填）">
            <Input maxLength={240} placeholder="例如：python3 >= 3.10" />
          </Form.Item>
          <Form.Item name="prerequisites" label="前置条件（选填）">
            <Input maxLength={240} placeholder="例如：需预装字体包" />
          </Form.Item>
        </div>
      </Form>
    </Modal>
  )
}

function PluginVersionsDrawer({
  plugin, onClose, onToggleVersion, onUploadNewVersion, togglingVersionKey,
}: {
  plugin: AdminPluginDto | undefined
  onClose: () => void
  onToggleVersion: (plugin: AdminPluginDto, version: AdminPluginVersionDto, nextPublished: boolean) => Promise<void>
  onUploadNewVersion: (plugin: AdminPluginDto) => void
  togglingVersionKey: string | undefined
}): ReactNode {
  return (
    <Drawer
      title={plugin === undefined ? '历史版本' : `版本历史：${plugin.titleZh ?? plugin.packageName}`}
      width={780}
      open={plugin !== undefined}
      onClose={onClose}
      extra={plugin !== undefined && (
        <Button type="primary" icon={<CloudUploadOutlined />} onClick={() => { onUploadNewVersion(plugin) }}>
          上传新版本
        </Button>
      )}
    >
      {plugin !== undefined && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="market-meta-card">
            <div className="market-meta-head">
              <Space size={8} wrap>
                <Mono>{plugin.packageName}</Mono>
                <Tag color={plugin.status === 'published' ? 'success' : 'default'}>
                  {plugin.status === 'published' ? '插件已上架' : '插件已下架'}
                </Tag>
                {plugin.recommended && <Tag color="gold">精选推荐</Tag>}
              </Space>
              <span className="muted">共 {String(plugin.versions.length)} 个版本</span>
            </div>
            {plugin.descriptionZh !== null && plugin.descriptionZh !== '' && (
              <div className="muted">{plugin.descriptionZh}</div>
            )}
          </div>

          <Table<AdminPluginVersionDto>
            rowKey="version"
            size="small"
            pagination={false}
            dataSource={plugin.versions}
            scroll={{ x: 700 }}
            locale={{ emptyText: '暂无历史版本' }}
            columns={[
              {
                title: '版本号',
                width: 140,
                render: (_, ver) => (
                  <Space size={6}>
                    <Mono>{ver.version}</Mono>
                    {plugin.latestVersion === ver.version && <Tag color="blue">最新</Tag>}
                  </Space>
                ),
              },
              {
                title: '体积',
                width: 90,
                render: (_, ver) => formatMarketBytes(ver.sizeBytes),
              },
              {
                title: 'SHA-256',
                width: 170,
                render: (_, ver) => <HashText hash={ver.sha256} label="SHA-256" />,
              },
              {
                title: 'engines.dsh',
                width: 120,
                render: (_, ver) => ver.enginesDsh === null ? <span className="muted">—</span> : <Mono>{ver.enginesDsh}</Mono>,
              },
              {
                title: '来源',
                width: 92,
                render: (_, ver) => <OriginTag origin={ver.sourceOrigin} />,
              },
              {
                title: '发布时间',
                width: 140,
                render: (_, ver) => <Mono>{formatTime(ver.publishTimestamp)}</Mono>,
              },
              {
                title: '版本上架',
                width: 100,
                render: (_, ver) => {
                  const key = plugin.packageName + '@' + ver.version
                  return (
                    <Switch
                      size="small"
                      checked={ver.status === 'published'}
                      loading={togglingVersionKey === key}
                      checkedChildren="上架"
                      unCheckedChildren="下架"
                      aria-label={`切换版本 ${ver.version} 上架状态`}
                      onChange={(checked) => { void onToggleVersion(plugin, ver, checked) }}
                    />
                  )
                },
              },
            ]}
          />
        </div>
      )}
    </Drawer>
  )
}

export function PluginMarketPage(): ReactNode {
  const { message } = AntApp.useApp()
  const [activeTab, setActiveTab] = useState<PluginMarketTab>(() => parsePluginMarketTab(location.search))

  // Filters per tab
  const [pluginQuery, setPluginQuery] = useState('')
  const [pluginCategory, setPluginCategory] = useState<string>('')
  const [pluginStatus, setPluginStatus] = useState<MarketStatusFilter>('all')
  const [pluginRecommended, setPluginRecommended] = useState<MarketRecommendedFilter>('all')

  const [skillQuery, setSkillQuery] = useState('')
  const [skillCategory, setSkillCategory] = useState<string>('')
  const [skillStatus, setSkillStatus] = useState<MarketStatusFilter>('all')
  const [skillRecommended, setSkillRecommended] = useState<MarketRecommendedFilter>('all')

  const [depQuery, setDepQuery] = useState('')

  // Drawers & modals
  const [uploadDrawer, setUploadDrawer] = useState<{ open: boolean; kind: PluginMarketUploadKind; hintPackageName?: string }>({
    open: false,
    kind: 'plugin',
  })
  const [editingPlugin, setEditingPlugin] = useState<AdminPluginDto>()
  const [editingSkill, setEditingSkill] = useState<AdminSkillDto>()
  const [versionDrawerPackage, setVersionDrawerPackage] = useState<string>()

  // Row mutation loading flags
  const [busyPluginKey, setBusyPluginKey] = useState<string>()
  const [busySkillKey, setBusySkillKey] = useState<string>()
  const [togglingVersionKey, setTogglingVersionKey] = useState<string>()

  const overview = useLoad<PluginMarketOverviewDto>(signal => getPluginMarketOverview(signal))
  const plugins = useLoad<AdminPluginDto[]>(signal => listAdminPlugins(undefined, signal))
  const skills = useLoad<AdminSkillDto[]>(signal => listAdminSkills(undefined, signal))
  const dependencies = useLoad<AdminDependencyDto[]>(signal => listAdminDependencies(undefined, signal))

  const reloadAll = (): void => {
    overview.reload()
    plugins.reload()
    skills.reload()
    dependencies.reload()
  }

  const switchTab = (next: PluginMarketTab): void => {
    setActiveTab(next)
    const params = new URLSearchParams(location.search)
    if (next === 'plugins') params.delete('tab')
    else params.set('tab', next)
    const suffix = params.toString()
    const nextUrl = '/admin/plugin-market' + (suffix === '' ? '' : '?' + suffix)
    try {
      history.replaceState(null, '', nextUrl)
    } catch {
      // Non-fatal if history API is restricted in an embedded host.
    }
  }

  const allPlugins = plugins.data ?? []
  const allSkills = skills.data ?? []
  const allDependencies = dependencies.data ?? []

  const extraCategories = useMemo(() => {
    const categories: string[] = []
    for (const item of allPlugins) categories.push(item.category)
    for (const item of allSkills) categories.push(item.category)
    return categories
  }, [allPlugins, allSkills])

  const categoryFilterOptions = useMemo(
    () => [{ value: '', label: '全部分类' }, ...buildCategoryOptions(extraCategories)],
    [extraCategories],
  )

  const filteredPlugins = useMemo(
    () => filterAdminPlugins(allPlugins, {
      q: pluginQuery,
      category: pluginCategory,
      status: pluginStatus,
      recommended: pluginRecommended,
    }),
    [allPlugins, pluginQuery, pluginCategory, pluginStatus, pluginRecommended],
  )

  const filteredSkills = useMemo(
    () => filterAdminSkills(allSkills, {
      q: skillQuery,
      category: skillCategory,
      status: skillStatus,
      recommended: skillRecommended,
    }),
    [allSkills, skillQuery, skillCategory, skillStatus, skillRecommended],
  )

  const filteredDependencies = useMemo(
    () => filterAdminDependencies(allDependencies, depQuery),
    [allDependencies, depQuery],
  )

  const activeVersionPlugin = useMemo(
    () => versionDrawerPackage === undefined ? undefined : allPlugins.find(item => item.packageName === versionDrawerPackage),
    [allPlugins, versionDrawerPackage],
  )

  const togglePluginStatus = async (plugin: AdminPluginDto, published: boolean): Promise<void> => {
    const key = 'status:' + plugin.packageName
    setBusyPluginKey(key)
    try {
      await updateAdminPlugin(plugin.packageName, { status: published ? 'published' : 'unpublished' })
      void message.success(`${plugin.titleZh ?? plugin.packageName} 已${published ? '上架' : '下架'}`)
      overview.reload()
      plugins.reload()
    } catch (cause) {
      void message.error(errorText(cause))
    } finally {
      setBusyPluginKey(undefined)
    }
  }

  const togglePluginRecommended = async (plugin: AdminPluginDto): Promise<void> => {
    const key = 'rec:' + plugin.packageName
    const next = !plugin.recommended
    setBusyPluginKey(key)
    try {
      await updateAdminPlugin(plugin.packageName, { recommended: next })
      void message.success(next ? `已将 ${plugin.titleZh ?? plugin.packageName} 设为精选推荐` : '已取消精选推荐')
      plugins.reload()
    } catch (cause) {
      void message.error(errorText(cause))
    } finally {
      setBusyPluginKey(undefined)
    }
  }

  const togglePluginVersionStatus = async (
    plugin: AdminPluginDto, version: AdminPluginVersionDto, published: boolean,
  ): Promise<void> => {
    const key = plugin.packageName + '@' + version.version
    setTogglingVersionKey(key)
    try {
      await updateAdminPluginVersion(plugin.packageName, version.version, { status: published ? 'published' : 'unpublished' })
      void message.success(`版本 ${version.version} 已${published ? '上架' : '下架'}`)
      overview.reload()
      plugins.reload()
    } catch (cause) {
      void message.error(errorText(cause))
    } finally {
      setTogglingVersionKey(undefined)
    }
  }

  const toggleSkillStatus = async (skill: AdminSkillDto, published: boolean): Promise<void> => {
    const key = 'status:' + skill.skillName
    setBusySkillKey(key)
    try {
      await updateAdminSkill(skill.skillName, { status: published ? 'published' : 'unpublished' })
      void message.success(`Skill ${skill.titleZh ?? skill.skillName} 已${published ? '上架' : '下架'}`)
      overview.reload()
      skills.reload()
    } catch (cause) {
      void message.error(errorText(cause))
    } finally {
      setBusySkillKey(undefined)
    }
  }

  const toggleSkillRecommended = async (skill: AdminSkillDto): Promise<void> => {
    const key = 'rec:' + skill.skillName
    const next = !skill.recommended
    setBusySkillKey(key)
    try {
      await updateAdminSkill(skill.skillName, { recommended: next })
      void message.success(next ? `已将 ${skill.titleZh ?? skill.skillName} 设为精选推荐` : '已取消精选推荐')
      skills.reload()
    } catch (cause) {
      void message.error(errorText(cause))
    } finally {
      setBusySkillKey(undefined)
    }
  }

  const stats: Stat[] = [
    {
      label: '已上架插件',
      value: overview.data?.pluginsPublished ?? '—',
      total: overview.data?.pluginsTotal,
      badge: overview.data === undefined ? '读取中…' : `共 ${String(overview.data.pluginsTotal)} 个插件`,
      tone: (overview.data?.pluginsPublished ?? 0) > 0 ? 'success' : 'neutral',
      active: activeTab === 'plugins' && pluginStatus === 'published',
      onClick: () => { switchTab('plugins'); setPluginStatus('published') },
    },
    {
      label: '已上架 Skills',
      value: overview.data?.skillsPublished ?? '—',
      total: overview.data?.skillsTotal,
      badge: overview.data === undefined ? '读取中…' : `共 ${String(overview.data.skillsTotal)} 个独立 Skill`,
      tone: (overview.data?.skillsPublished ?? 0) > 0 ? 'success' : 'neutral',
      active: activeTab === 'skills' && skillStatus === 'published',
      onClick: () => { switchTab('skills'); setSkillStatus('published') },
    },
    {
      label: 'npm 依赖包',
      value: overview.data?.dependenciesTotal ?? '—',
      badge: '内网只读 npm 源共享依赖',
      tone: 'neutral',
      active: activeTab === 'dependencies',
      onClick: () => { switchTab('dependencies') },
    },
    {
      label: '插件版本总数',
      value: overview.data?.versionsTotal ?? '—',
      badge: overview.data?.updatedAt != null ? `更新于 ${formatTime(overview.data.updatedAt)}` : '包含历史版本归档',
      tone: 'neutral',
      active: activeTab === 'plugins' && pluginStatus === 'all',
      onClick: () => { switchTab('plugins'); setPluginStatus('all') },
    },
  ]

  const openUpload = (kind: PluginMarketUploadKind, hintPackageName?: string): void => {
    setUploadDrawer(hintPackageName === undefined ? { open: true, kind } : { open: true, kind, hintPackageName })
  }

  const hasPluginFilters = pluginQuery !== '' || pluginCategory !== '' || pluginStatus !== 'all' || pluginRecommended !== 'all'
  const hasSkillFilters = skillQuery !== '' || skillCategory !== '' || skillStatus !== 'all' || skillRecommended !== 'all'

  return (
    <div className="page">
      <PageHead
        title="插件市场"
        note="单端口融合内网插件源与独立 Skills 统一管理，支持 8 MiB 分片流式上传、运行依赖校验与版本上下架治理。"
        actions={(
          <>
            <Button icon={<ReloadOutlined />} aria-label="刷新" onClick={reloadAll} />
            <Button type="primary" icon={<CloudUploadOutlined />} onClick={() => { openUpload('plugin') }}>
              上传插件 / 依赖 / Skill
            </Button>
          </>
        )}
      />

      <LoadError loaded={overview} />
      <StatStrip stats={stats} />

      <Tabs
        className="page-tabs"
        activeKey={activeTab}
        onChange={(key) => { switchTab(key as PluginMarketTab) }}
        items={[
          {
            key: 'plugins',
            label: `Harness 插件 (${String(allPlugins.length)})`,
            children: (
              <>
                <LoadError loaded={plugins} />
                <Panel
                  flush
                  title={`Harness 插件列表（${String(filteredPlugins.length)}）`}
                  extra={(
                    <Button size="small" icon={<CloudUploadOutlined />} onClick={() => { openUpload('plugin') }}>
                      上传插件
                    </Button>
                  )}
                  filters={(
                    <>
                      <div className="filter-fields">
                        <Input.Search
                          allowClear
                          style={{ width: 260 }}
                          placeholder="搜索包名、标题或关键词"
                          value={pluginQuery}
                          onChange={(event) => { setPluginQuery(event.target.value) }}
                        />
                        <Select
                          style={{ width: 168 }}
                          value={pluginCategory}
                          showSearch
                          optionFilterProp="label"
                          options={categoryFilterOptions}
                          aria-label="插件分类筛选"
                          onChange={setPluginCategory}
                        />
                        <Segmented<MarketStatusFilter>
                          value={pluginStatus}
                          onChange={setPluginStatus}
                          aria-label="插件状态筛选"
                          options={[
                            { value: 'all', label: '全部' },
                            { value: 'published', label: '已上架' },
                            { value: 'unpublished', label: '已下架' },
                          ]}
                        />
                        <Segmented<MarketRecommendedFilter>
                          value={pluginRecommended}
                          onChange={setPluginRecommended}
                          aria-label="插件推荐筛选"
                          options={[
                            { value: 'all', label: '全部推荐' },
                            { value: 'recommended', label: '仅精选推荐' },
                          ]}
                        />
                      </div>
                      {hasPluginFilters && (
                        <Button
                          size="small"
                          type="link"
                          onClick={() => {
                            setPluginQuery('')
                            setPluginCategory('')
                            setPluginStatus('all')
                            setPluginRecommended('all')
                          }}
                        >
                          重置筛选
                        </Button>
                      )}
                    </>
                  )}
                >
                  {plugins.loading && plugins.data === undefined ? (
                    <div className="panel-pad"><Skeleton active /></div>
                  ) : filteredPlugins.length === 0 ? (
                    <div className="panel-pad"><Empty description="暂无符合条件的 Harness 插件" /></div>
                  ) : (
                    <Table<AdminPluginDto>
                      rowKey="packageName"
                      dataSource={filteredPlugins}
                      pagination={{ pageSize: 15, showSizeChanger: false, showTotal: total => `共 ${String(total)} 个插件` }}
                      scroll={{ x: 1120 }}
                      columns={[
                        {
                          title: '插件名称 / 包名',
                          width: 340,
                          render: (_, plugin) => (
                            <div className="stacked">
                              <Space size={6}>
                                <strong style={{ fontWeight: 600 }}>{plugin.titleZh ?? plugin.titleEn ?? plugin.packageName}</strong>
                                {plugin.recommended && <Tag color="gold">精选</Tag>}
                              </Space>
                              <Mono>{plugin.packageName}</Mono>
                              {plugin.descriptionZh !== null && plugin.descriptionZh !== '' && (
                                <Tooltip title={plugin.descriptionZh}>
                                  <small>{plugin.descriptionZh}</small>
                                </Tooltip>
                              )}
                            </div>
                          ),
                        },
                        {
                          title: '分类',
                          width: 130,
                          render: (_, plugin) => <Tag>{categoryLabel(plugin.category)}</Tag>,
                        },
                        {
                          title: '最新版本 / 版本数',
                          width: 150,
                          render: (_, plugin) => (
                            <div className="stacked">
                              <Mono>{plugin.latestVersion ?? '—'}</Mono>
                              <small>共 {String(plugin.versions.length)} 个版本</small>
                            </div>
                          ),
                        },
                        {
                          title: '来源',
                          width: 100,
                          render: (_, plugin) => <OriginTag origin={plugin.sourceOrigin} />,
                        },
                        {
                          title: '精选推荐',
                          width: 120,
                          render: (_, plugin) => (
                            <Button
                              size="small"
                              type={plugin.recommended ? 'default' : 'text'}
                              loading={busyPluginKey === 'rec:' + plugin.packageName}
                              icon={plugin.recommended ? <StarFilled style={{ color: '#d97706' }} /> : <StarOutlined />}
                              onClick={() => { void togglePluginRecommended(plugin) }}
                            >
                              {plugin.recommended ? '取消推荐' : '设为推荐'}
                            </Button>
                          ),
                        },
                        {
                          title: '上架状态',
                          width: 100,
                          render: (_, plugin) => (
                            <Switch
                              size="small"
                              checked={plugin.status === 'published'}
                              loading={busyPluginKey === 'status:' + plugin.packageName}
                              checkedChildren="已上架"
                              unCheckedChildren="已下架"
                              aria-label={`切换插件 ${plugin.packageName} 上架状态`}
                              onChange={(checked) => { void togglePluginStatus(plugin, checked) }}
                            />
                          ),
                        },
                        {
                          title: '操作',
                          width: 190,
                          render: (_, plugin) => (
                            <div className="row-actions">
                              <Button
                                type="link"
                                size="small"
                                icon={<EditOutlined />}
                                onClick={() => { setEditingPlugin(plugin) }}
                              >
                                编辑信息
                              </Button>
                              <Button
                                type="link"
                                size="small"
                                icon={<HistoryOutlined />}
                                onClick={() => { setVersionDrawerPackage(plugin.packageName) }}
                              >
                                版本历史
                              </Button>
                            </div>
                          ),
                        },
                      ]}
                    />
                  )}
                </Panel>
              </>
            ),
          },
          {
            key: 'skills',
            label: `独立 Skills (${String(allSkills.length)})`,
            children: (
              <>
                <LoadError loaded={skills} />
                <Panel
                  flush
                  title={`独立 Skills 列表（${String(filteredSkills.length)}）`}
                  extra={(
                    <Button size="small" icon={<CloudUploadOutlined />} onClick={() => { openUpload('skill') }}>
                      上传 Skill
                    </Button>
                  )}
                  filters={(
                    <>
                      <div className="filter-fields">
                        <Input.Search
                          allowClear
                          style={{ width: 260 }}
                          placeholder="搜索 Skill 名称、标题或标签"
                          value={skillQuery}
                          onChange={(event) => { setSkillQuery(event.target.value) }}
                        />
                        <Select
                          style={{ width: 168 }}
                          value={skillCategory}
                          showSearch
                          optionFilterProp="label"
                          options={categoryFilterOptions}
                          aria-label="Skill 分类筛选"
                          onChange={setSkillCategory}
                        />
                        <Segmented<MarketStatusFilter>
                          value={skillStatus}
                          onChange={setSkillStatus}
                          aria-label="Skill 状态筛选"
                          options={[
                            { value: 'all', label: '全部' },
                            { value: 'published', label: '已上架' },
                            { value: 'unpublished', label: '已下架' },
                          ]}
                        />
                        <Segmented<MarketRecommendedFilter>
                          value={skillRecommended}
                          onChange={setSkillRecommended}
                          aria-label="Skill 推荐筛选"
                          options={[
                            { value: 'all', label: '全部推荐' },
                            { value: 'recommended', label: '仅精选推荐' },
                          ]}
                        />
                      </div>
                      {hasSkillFilters && (
                        <Button
                          size="small"
                          type="link"
                          onClick={() => {
                            setSkillQuery('')
                            setSkillCategory('')
                            setSkillStatus('all')
                            setSkillRecommended('all')
                          }}
                        >
                          重置筛选
                        </Button>
                      )}
                    </>
                  )}
                >
                  {skills.loading && skills.data === undefined ? (
                    <div className="panel-pad"><Skeleton active /></div>
                  ) : filteredSkills.length === 0 ? (
                    <div className="panel-pad"><Empty description="暂无符合条件的独立 Skill" /></div>
                  ) : (
                    <Table<AdminSkillDto>
                      rowKey="skillName"
                      dataSource={filteredSkills}
                      pagination={{ pageSize: 15, showSizeChanger: false, showTotal: total => `共 ${String(total)} 个 Skill` }}
                      scroll={{ x: 1080 }}
                      columns={[
                        {
                          title: 'Skill 名称 / 标题',
                          width: 320,
                          render: (_, skill) => (
                            <div className="stacked">
                              <Space size={6}>
                                <strong style={{ fontWeight: 600 }}>{skill.titleZh ?? skill.titleEn ?? skill.skillName}</strong>
                                {skill.recommended && <Tag color="gold">精选</Tag>}
                              </Space>
                              <Mono>{skill.skillName}</Mono>
                              {skill.descriptionZh !== null && skill.descriptionZh !== '' && (
                                <Tooltip title={skill.descriptionZh}>
                                  <small>{skill.descriptionZh}</small>
                                </Tooltip>
                              )}
                            </div>
                          ),
                        },
                        {
                          title: '分类',
                          width: 130,
                          render: (_, skill) => <Tag>{categoryLabel(skill.category)}</Tag>,
                        },
                        {
                          title: '版本',
                          width: 100,
                          render: (_, skill) => <Mono>{skill.version}</Mono>,
                        },
                        {
                          title: '包体积 / 架构',
                          width: 150,
                          render: (_, skill) => (
                            <div className="stacked">
                              <span>{formatMarketBytes(skill.sizeBytes)}</span>
                              <small>{skill.architectures.join(' / ') || 'amd64'}</small>
                            </div>
                          ),
                        },
                        {
                          title: '来源',
                          width: 100,
                          render: (_, skill) => <OriginTag origin={skill.sourceOrigin} />,
                        },
                        {
                          title: '精选推荐',
                          width: 110,
                          render: (_, skill) => (
                            <Switch
                              size="small"
                              checked={skill.recommended}
                              loading={busySkillKey === 'rec:' + skill.skillName}
                              checkedChildren="推荐"
                              unCheckedChildren="普通"
                              aria-label={`切换 Skill ${skill.skillName} 推荐状态`}
                              onChange={() => { void toggleSkillRecommended(skill) }}
                            />
                          ),
                        },
                        {
                          title: '上架状态',
                          width: 100,
                          render: (_, skill) => (
                            <Switch
                              size="small"
                              checked={skill.status === 'published'}
                              loading={busySkillKey === 'status:' + skill.skillName}
                              checkedChildren="已上架"
                              unCheckedChildren="已下架"
                              aria-label={`切换 Skill ${skill.skillName} 上架状态`}
                              onChange={(checked) => { void toggleSkillStatus(skill, checked) }}
                            />
                          ),
                        },
                        {
                          title: '操作',
                          width: 110,
                          render: (_, skill) => (
                            <div className="row-actions">
                              <Button
                                type="link"
                                size="small"
                                icon={<EditOutlined />}
                                onClick={() => { setEditingSkill(skill) }}
                              >
                                编辑信息
                              </Button>
                            </div>
                          ),
                        },
                      ]}
                    />
                  )}
                </Panel>
              </>
            ),
          },
          {
            key: 'dependencies',
            label: `npm 依赖包 (${String(allDependencies.length)})`,
            children: (
              <>
                <LoadError loaded={dependencies} />
                <Panel
                  flush
                  title={`npm 运行依赖包（${String(filteredDependencies.length)}）`}
                  extra={(
                    <Button type="primary" size="small" icon={<CloudUploadOutlined />} onClick={() => { openUpload('dependency') }}>
                      上传 npm 依赖包
                    </Button>
                  )}
                  filters={(
                    <div className="filter-fields">
                      <Input.Search
                        allowClear
                        style={{ width: 280 }}
                        placeholder="搜索依赖包名、版本、文件名或引用插件"
                        value={depQuery}
                        onChange={(event) => { setDepQuery(event.target.value) }}
                      />
                    </div>
                  )}
                >
                  {dependencies.loading && dependencies.data === undefined ? (
                    <div className="panel-pad"><Skeleton active /></div>
                  ) : filteredDependencies.length === 0 ? (
                    <div className="panel-pad"><Empty description="暂无已入库的 npm 依赖包" /></div>
                  ) : (
                    <Table<AdminDependencyDto>
                      rowKey={dep => dep.packageName + '@' + dep.version}
                      dataSource={filteredDependencies}
                      pagination={{ pageSize: 20, showSizeChanger: false, showTotal: total => `共 ${String(total)} 个依赖包` }}
                      scroll={{ x: 1080 }}
                      columns={[
                        {
                          title: '依赖包名',
                          width: 240,
                          render: (_, dep) => <Mono>{dep.packageName}</Mono>,
                        },
                        {
                          title: '版本',
                          width: 110,
                          render: (_, dep) => <Mono>{dep.version}</Mono>,
                        },
                        {
                          title: '文件名',
                          width: 220,
                          ellipsis: true,
                          render: (_, dep) => <Tooltip title={dep.tarballFilename}><Mono>{dep.tarballFilename}</Mono></Tooltip>,
                        },
                        {
                          title: '体积',
                          width: 96,
                          render: (_, dep) => formatMarketBytes(dep.sizeBytes),
                        },
                        {
                          title: 'SHA-1 / 来源',
                          width: 220,
                          render: (_, dep) => (
                            <Space size={6} wrap>
                              <HashText hash={dep.shasum} label="SHA-1" />
                              <OriginTag origin={dep.sourceOrigin} />
                            </Space>
                          ),
                        },
                        {
                          title: '被以下插件引用',
                          render: (_, dep) => dep.referencedBy.length === 0 ? (
                            <span className="muted">暂无插件引用</span>
                          ) : (
                            <div className="market-tags">
                              {dep.referencedBy.slice(0, 4).map(ref => (
                                <Tag key={ref} color="blue"><Mono>{ref}</Mono></Tag>
                              ))}
                              {dep.referencedBy.length > 4 && (
                                <Tooltip title={dep.referencedBy.join('、')}>
                                  <Tag>+{String(dep.referencedBy.length - 4)}</Tag>
                                </Tooltip>
                              )}
                            </div>
                          ),
                        },
                      ]}
                    />
                  )}
                </Panel>
              </>
            ),
          },
        ]}
      />

      <UploadMarketDrawer
        open={uploadDrawer.open}
        initialKind={uploadDrawer.kind}
        {...(uploadDrawer.hintPackageName === undefined ? {} : { hintPackageName: uploadDrawer.hintPackageName })}
        extraCategories={extraCategories}
        onClose={() => { setUploadDrawer(prev => ({ ...prev, open: false })) }}
        onCommitted={(committedKind) => {
          reloadAll()
          if (committedKind === 'skill') switchTab('skills')
          else if (committedKind === 'dependency') switchTab('dependencies')
          else switchTab('plugins')
        }}
      />

      <EditPluginModal
        plugin={editingPlugin}
        extraCategories={extraCategories}
        onClose={() => { setEditingPlugin(undefined) }}
        onSaved={() => { setEditingPlugin(undefined); plugins.reload(); overview.reload() }}
      />

      <EditSkillModal
        skill={editingSkill}
        extraCategories={extraCategories}
        onClose={() => { setEditingSkill(undefined) }}
        onSaved={() => { setEditingSkill(undefined); skills.reload(); overview.reload() }}
      />

      <PluginVersionsDrawer
        plugin={activeVersionPlugin}
        onClose={() => { setVersionDrawerPackage(undefined) }}
        onToggleVersion={togglePluginVersionStatus}
        togglingVersionKey={togglingVersionKey}
        onUploadNewVersion={(plugin) => {
          setVersionDrawerPackage(undefined)
          openUpload('plugin', plugin.packageName)
        }}
      />
    </div>
  )
}
