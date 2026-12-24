import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  Alert, App as AntApp, Button, Checkbox, Drawer, Empty, Form, Input, InputNumber, Modal, Progress, Segmented, Select, Table, Tag,
  Tooltip, Upload,
} from 'antd'
import { CloudUploadOutlined, CopyOutlined, InboxOutlined, PlusOutlined, ReloadOutlined, RollbackOutlined } from '@ant-design/icons'
import {
  ApiError, RELEASE_TARGET_KEYS, createRelease, deleteRelease, deleteReleaseArtifact, deprecateRelease, errorText, listReleases,
  publishRelease, rollbackRelease, updateRelease, uploadReleaseArtifact, type ReleaseArtifactDto, type ReleaseDto,
  type ReleasePointerDto, type ReleaseStatus, type ReleaseTargetKey, type ReleaseUploadProgress,
} from '../api.ts'
import { LoadError, Mono, PageHead, Panel, useLoad } from '../components.tsx'
import { copyText, formatTime } from '../format.ts'

/** Display metadata for each controlled channel. */
export interface ReleaseTargetMeta {
  key: ReleaseTargetKey
  label: string
  extension: '.exe' | '.zip' | '.deb' | '.AppImage'
  hint: string
}

export const RELEASE_TARGETS: readonly ReleaseTargetMeta[] = [
  { key: 'win-x64-nsis', label: 'Windows 安装版', extension: '.exe', hint: 'NSIS 安装程序，扩展名必须为 .exe' },
  { key: 'win-x64-portable-zip', label: 'Windows 绿色免安装版', extension: '.zip', hint: '绿色版压缩包，扩展名必须为 .zip' },
  { key: 'kylin-x64-deb', label: '信创 x86 DEB 安装版', extension: '.deb', hint: 'x86_64 DEB 安装包，扩展名必须为 .deb' },
  {
    key: 'kylin-x64-appimage', label: '信创 x86 绿色免安装 AppImage', extension: '.AppImage',
    hint: '须上传裸 .AppImage 文件，不能上传 .AppImage.tar.gz 压缩包',
  },
  { key: 'kylin-arm64-deb', label: '信创 arm64 DEB 安装版', extension: '.deb', hint: 'ARM64 DEB 安装包，扩展名必须为 .deb' },
  {
    key: 'kylin-arm64-appimage', label: '信创 arm64 绿色免安装 AppImage', extension: '.AppImage',
    hint: '须上传裸 .AppImage 文件，不能上传 .AppImage.tar.gz 压缩包',
  },
]

const TARGET_ORDER = new Map<string, number>(RELEASE_TARGET_KEYS.map((key, index) => [key, index]))

export function targetMeta(key: ReleaseTargetKey): ReleaseTargetMeta {
  return RELEASE_TARGETS.find(meta => meta.key === key) ?? { key, label: key, extension: '.exe', hint: '' }
}

export function targetLabel(key: ReleaseTargetKey): string {
  return targetMeta(key).label
}

/**
 * Check a picked file name against the channel's required extension (case-sensitive, as the server enforces).
 * @returns A Chinese error message, or `undefined` when the name is acceptable.
 */
export function targetFilenameError(key: ReleaseTargetKey, filename: string): string | undefined {
  const meta = targetMeta(key)
  const name = filename.trim()
  if (name === '') return '请选择要上传的安装包文件'
  if (meta.extension === '.AppImage' && /\.AppImage\.tar\.gz$/iu.test(name)) {
    return `“${meta.label}”须上传裸 .AppImage 文件，请先解压 .AppImage.tar.gz 后再上传`
  }
  if (!name.endsWith(meta.extension)) return `“${meta.label}”只接受 ${meta.extension} 文件，当前文件为“${name}”`
  if (name.length === meta.extension.length) return '安装包文件名不能只有扩展名'
  return undefined
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u
const COMPOSITE_KYLIN_VERSION_PATTERN = /^(.+)-kylin\.(\d+)$/u
const MALFORMED_KYLIN_SUFFIX_PATTERN = /-kylin(?:[.-].*)?$/iu

/**
 * Validate the version form: `0.1.2` or `0.1.1-kylin.19`, with an optional non-negative revision.
 * @returns A Chinese error message, or `undefined` when valid.
 */
export function releaseVersionError(version: string, revision?: number | null): string | undefined {
  const value = version.trim()
  if (value === '') return '请输入版本号'
  const composite = COMPOSITE_KYLIN_VERSION_PATTERN.exec(value)
  const baseVersion = composite === null ? value : (composite[1] ?? value)
  const compositeRevision = composite === null ? undefined : Number(composite[2])
  if (MALFORMED_KYLIN_SUFFIX_PATTERN.test(baseVersion)) {
    return '请填写纯净版本号（如 0.1.2），无需带 -kylin 后缀；信创单独修订版请填如 0.1.2-kylin.1'
  }
  if (compositeRevision !== undefined && !Number.isSafeInteger(compositeRevision)) {
    return '版本号格式应为 0.1.2 或 0.1.1-kylin.19'
  }
  if (!VERSION_PATTERN.test(baseVersion)) return '版本号格式应为 0.1.2 或 0.1.1-kylin.19'
  if (revision !== undefined && revision !== null) {
    if (!Number.isSafeInteger(revision) || revision < 0) return '修订号必须是大于或等于 0 的整数'
    if (compositeRevision !== undefined && compositeRevision !== revision) {
      return `版本号中的修订号 ${String(compositeRevision)} 与填写的修订号 ${String(revision)} 不一致`
    }
  }
  return undefined
}

/** Normalize an optional pasted SHA-256: `undefined` when blank, `null` when malformed. */
export function normalizeSha256(input: string | undefined): string | undefined | null {
  const value = (input ?? '').trim().toLowerCase()
  if (value === '') return undefined
  return /^[0-9a-f]{64}$/u.test(value) ? value : null
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${String(bytes)} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit] ?? 'GB'}`
}

export function shortSha(sha256: string): string {
  return sha256.length > 12 ? sha256.slice(0, 12) + '…' : sha256
}

export function uploadPercent(progress: ReleaseUploadProgress | undefined): number {
  if (progress === undefined || progress.totalBytes <= 0) return 0
  return Math.min(100, Math.floor((progress.receivedBytes / progress.totalBytes) * 100))
}

export function sortedArtifacts(artifacts: readonly ReleaseArtifactDto[]): ReleaseArtifactDto[] {
  return [...artifacts].sort((a, b) => (TARGET_ORDER.get(a.targetKey) ?? 99) - (TARGET_ORDER.get(b.targetKey) ?? 99))
}

export function pointerFor(pointers: readonly ReleasePointerDto[], key: ReleaseTargetKey): ReleasePointerDto | undefined {
  return pointers.find(pointer => pointer.targetKey === key)
}

export function isArtifactActive(release: ReleaseDto, artifact: ReleaseArtifactDto): boolean {
  return release.activeTargets.includes(artifact.targetKey)
}

/** Which lifecycle actions a release currently allows. */
export interface ReleaseActions {
  editNotes: boolean
  upload: boolean
  publish: boolean
  rollback: boolean
  deprecate: boolean
  remove: boolean
}

export function releaseActions(release: ReleaseDto): ReleaseActions {
  const live = release.status !== 'deprecated'
  return {
    editNotes: live,
    upload: live,
    publish: live && publishCandidates(release).length > 0,
    rollback: release.status === 'published' && rollbackCandidates(release).length > 0,
    deprecate: live,
    remove: release.status !== 'published' && release.activeTargets.length === 0,
  }
}

function uploadedTargets(release: ReleaseDto): ReleaseTargetKey[] {
  return sortedArtifacts(release.artifacts).map(artifact => artifact.targetKey)
}

/** Channels this release has an artifact for but that currently point elsewhere. */
export function rollbackCandidates(release: ReleaseDto): ReleaseTargetKey[] {
  return uploadedTargets(release).filter(key => !release.activeTargets.includes(key))
}

/** Channels a publish may switch: every uploaded channel for a draft, otherwise the ones not already on it. */
export function publishCandidates(release: ReleaseDto): ReleaseTargetKey[] {
  if (release.status === 'deprecated') return []
  return release.status === 'draft' ? uploadedTargets(release) : rollbackCandidates(release)
}

/**
 * Build the publish/rollback `targetKeys`: omitted only when the selection covers every uploaded channel,
 * since the server then applies the action to all of the release's artifacts.
 * @returns `undefined` for "all uploaded channels", otherwise the selection in display order.
 */
export function selectedTargets(
  release: ReleaseDto, candidates: readonly ReleaseTargetKey[], selected: readonly ReleaseTargetKey[],
): ReleaseTargetKey[] | undefined {
  const chosen = candidates.filter(key => selected.includes(key))
  return chosen.length === release.artifacts.length ? undefined : chosen
}

const STATUS_META: Record<ReleaseStatus, { label: string; color?: string }> = {
  draft: { label: '草稿' },
  published: { label: '已发布', color: 'success' },
  deprecated: { label: '已下线', color: 'orange' },
}

function StatusTag({ status }: { status: ReleaseStatus }): ReactNode {
  const meta = STATUS_META[status]
  return meta.color === undefined ? <Tag>{meta.label}</Tag> : <Tag color={meta.color}>{meta.label}</Tag>
}

function ShaText({ sha256 }: { sha256: string }): ReactNode {
  const { message } = AntApp.useApp()
  const copy = async (): Promise<void> => {
    if (await copyText(sha256)) void message.success('SHA-256 已复制')
    else void message.error('复制失败，请手动选择')
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <Tooltip title={sha256}><span className="mono">{shortSha(sha256)}</span></Tooltip>
      <Button type="text" size="small" icon={<CopyOutlined />} aria-label="复制 SHA-256" onClick={() => { void copy() }} />
    </span>
  )
}

const CHANNEL_GRID: CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 16 }
const CHANNEL_CARD: CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, padding: '16px 20px',
  border: '1px solid var(--border)', borderRadius: 'var(--radius-cards)', background: 'var(--surface-2)',
}

function ChannelCard({ meta, pointer }: { meta: ReleaseTargetMeta; pointer: ReleasePointerDto | undefined }): ReactNode {
  return (
    <div style={CHANNEL_CARD}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <strong style={{ fontWeight: 600 }}>{meta.label}</strong>
        <Mono>{meta.key}</Mono>
      </div>
      {pointer === undefined ? (
        <>
          <div><Tag>未发布</Tag></div>
          <span className="muted">该渠道暂无生效版本，客户端检查更新时不会收到推送。</span>
        </>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 20, fontWeight: 600 }} className="mono">{pointer.displayVersion}</span>
            {pointer.isRollback ? <Tag color="warning" icon={<RollbackOutlined />}>回滚生效</Tag> : <Tag color="success">生效中</Tag>}
          </div>
          <div className="stacked">
            <span title={pointer.filename}>{pointer.filename}</span>
            <small>大小 {formatBytes(pointer.sizeBytes)} · 更新于 <Mono>{formatTime(pointer.updatedAt)}</Mono></small>
          </div>
          <div>SHA-256 <ShaText sha256={pointer.sha256} /></div>
        </>
      )}
    </div>
  )
}

interface CreateValues {
  version: string
  revision?: number | null
  releaseNotes?: string
}

const NOTES_MAX = 10_000

function CreateReleaseModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }): ReactNode {
  const { message } = AntApp.useApp()
  const [form] = Form.useForm<CreateValues>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  useEffect(() => {
    if (!open) return
    form.resetFields()
    setError(undefined)
  }, [open, form])

  const submit = async (): Promise<void> => {
    let values: CreateValues
    try {
      values = await form.validateFields()
    } catch {
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const input: { version: string; revision?: number; releaseNotes?: string } = { version: values.version.trim() }
      if (values.revision !== undefined && values.revision !== null) input.revision = values.revision
      const notes = values.releaseNotes?.trim() ?? ''
      if (notes !== '') input.releaseNotes = notes
      const created = await createRelease(input)
      void message.success(`版本 ${created.displayVersion} 已创建为草稿`)
      onCreated()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="新建客户端版本" open={open} onCancel={onClose} okText="创建草稿" cancelText="取消" confirmLoading={busy}
      onOk={() => { void submit() }}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form form={form} layout="vertical">
        <Form.Item
          name="version" label="版本号"
          extra="统一发版填写如 0.1.2；信创单独修订版可直接填写 0.1.1-kylin.19，服务端会自动拆分修订号。"
          rules={[{
            validator: async (_, value?: string) => {
              const problem = releaseVersionError(value ?? '', form.getFieldValue('revision') as number | null | undefined)
              if (problem !== undefined) throw new Error(problem)
            },
          }]}
        >
          <Input className="mono" placeholder="例如：0.1.2" autoComplete="off" maxLength={64} />
        </Form.Item>
        <Form.Item name="revision" label="修订号（选填）" extra="留空时按版本号推断；Windows 统一发版通常为 0。" dependencies={['version']}>
          <InputNumber min={0} max={Number.MAX_SAFE_INTEGER} precision={0} style={{ width: '100%' }} placeholder="例如：19" />
        </Form.Item>
        <Form.Item
          name="releaseNotes" label="发行说明（选填）"
          rules={[{ max: NOTES_MAX, message: `发行说明不能超过 ${String(NOTES_MAX)} 个字符` }]}
        >
          <Input.TextArea rows={6} maxLength={NOTES_MAX} showCount placeholder="客户端更新提示中将按原样展示，支持分段与换行。" />
        </Form.Item>
      </Form>
    </Modal>
  )
}

function NotesModal({ release, onClose, onSaved }: {
  release: ReleaseDto | undefined
  onClose: () => void
  onSaved: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  useEffect(() => {
    if (release === undefined) return
    setNotes(release.releaseNotes)
    setError(undefined)
  }, [release])

  const save = async (): Promise<void> => {
    if (release === undefined) return
    setBusy(true)
    setError(undefined)
    try {
      await updateRelease(release.id, { releaseNotes: notes.trim() })
      void message.success('发行说明已保存')
      onSaved()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={release === undefined ? '编辑说明' : `编辑说明：${release.displayVersion}`} open={release !== undefined}
      onCancel={onClose} okText="保存" cancelText="取消" confirmLoading={busy} onOk={() => { void save() }}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Input.TextArea
        rows={8} maxLength={NOTES_MAX} showCount value={notes} aria-label="发行说明"
        onChange={(event) => { setNotes(event.target.value) }}
      />
    </Modal>
  )
}

function UploadDrawer({ release, onClose, onUploaded }: {
  release: ReleaseDto | undefined
  onClose: () => void
  onUploaded: () => void
}): ReactNode {
  const { message, modal } = AntApp.useApp()
  const [targetKey, setTargetKey] = useState<ReleaseTargetKey>('win-x64-nsis')
  const [file, setFile] = useState<File>()
  const [sha, setSha] = useState('')
  const [progress, setProgress] = useState<ReleaseUploadProgress>()
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string>()
  const controller = useRef<AbortController>(undefined)

  useEffect(() => {
    if (release === undefined) return
    const missing = RELEASE_TARGET_KEYS.find(key => !release.artifacts.some(artifact => artifact.targetKey === key))
    setTargetKey(missing ?? 'win-x64-nsis')
    setFile(undefined)
    setSha('')
    setProgress(undefined)
    setError(undefined)
  }, [release])

  useEffect(() => () => { controller.current?.abort() }, [])

  const meta = targetMeta(targetKey)
  const existing = release?.artifacts.find(artifact => artifact.targetKey === targetKey)
  const existingActive = release !== undefined && existing !== undefined && isArtifactActive(release, existing)
  const fileProblem = file === undefined ? undefined : targetFilenameError(targetKey, file.name)
  const shaValue = normalizeSha256(sha)

  const start = async (): Promise<void> => {
    if (release === undefined) return
    if (file === undefined) {
      setError('请选择要上传的安装包文件')
      return
    }
    const problem = targetFilenameError(targetKey, file.name)
    if (problem !== undefined) {
      setError(problem)
      return
    }
    if (shaValue === null) {
      setError('期望 SHA-256 须为 64 位十六进制字符，或留空由服务端自动计算')
      return
    }
    const abort = new AbortController()
    controller.current = abort
    setUploading(true)
    setError(undefined)
    setProgress({ receivedBytes: 0, totalBytes: file.size })
    try {
      const options: Parameters<typeof uploadReleaseArtifact>[0] = {
        releaseId: release.id, targetKey, file, signal: abort.signal, onProgress: setProgress,
      }
      if (shaValue !== undefined) options.expectedSha256 = shaValue
      const result = await uploadReleaseArtifact(options)
      void message.success(`${targetLabel(targetKey)} 安装包已上传，SHA-256 ${shortSha(result.artifact.sha256)}`)
      onUploaded()
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'upload_cancelled') {
        setError('上传已取消，服务端临时文件已清理')
        setProgress(undefined)
      } else {
        setError('上传失败：' + errorText(cause))
      }
    } finally {
      controller.current = undefined
      setUploading(false)
    }
  }

  const close = (): void => {
    if (uploading) {
      modal.confirm({
        title: '正在上传安装包，确定中止？', content: '中止后已上传的分片将被丢弃，需要重新上传。', okText: '中止上传',
        okButtonProps: { danger: true }, cancelText: '继续上传',
        onOk: () => { controller.current?.abort(); onClose() },
      })
      return
    }
    onClose()
  }

  return (
    <Drawer
      title={release === undefined ? '上传安装包' : `上传安装包：${release.displayVersion}`} width={600} open={release !== undefined}
      onClose={close} maskClosable={!uploading}
      footer={(
        <div className="drawer-foot">
          {uploading
            ? <Button danger onClick={() => { controller.current?.abort() }}>取消上传</Button>
            : <Button onClick={close}>关闭</Button>}
          <Button
            type="primary" icon={<CloudUploadOutlined />} loading={uploading}
            disabled={file === undefined || fileProblem !== undefined || shaValue === null || existingActive}
            onClick={() => { void start() }}
          >
            开始上传
          </Button>
        </div>
      )}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form layout="vertical">
        <Form.Item label="目标渠道" extra={meta.hint}>
          <Select<ReleaseTargetKey>
            value={targetKey} disabled={uploading} onChange={(value) => { setTargetKey(value); setError(undefined) }}
            options={RELEASE_TARGETS.map(item => ({
              value: item.key,
              label: `${item.label}（${item.extension}）` + (release?.artifacts.some(artifact => artifact.targetKey === item.key) === true ? ' · 已上传' : ''),
            }))}
          />
        </Form.Item>
        {existing !== undefined && (
          <Alert
            style={{ marginBottom: 16 }} showIcon type={existingActive ? 'error' : 'warning'}
            message={existingActive
              ? '该渠道的安装包正在生效，不能替换。请先发布或回滚其他版本接管该渠道。'
              : `该渠道已上传 ${existing.filename}，上传完成后将替换原文件。`}
          />
        )}
        <Form.Item label="安装包文件" validateStatus={fileProblem === undefined ? '' : 'error'} help={fileProblem}>
          <Upload.Dragger
            accept={meta.extension} multiple={false} maxCount={1} disabled={uploading} showUploadList={false}
            beforeUpload={(picked) => { setFile(picked); setError(undefined); return false }}
          >
            <p className="ant-upload-drag-icon"><InboxOutlined /></p>
            <p className="ant-upload-text">{file === undefined ? `点击或拖拽 ${meta.extension} 文件到此处` : file.name}</p>
            <p className="ant-upload-hint">
              {file === undefined
                ? '文件将按 8 MiB 分片顺序上传，浏览器不会一次性读入整个安装包。'
                : `文件大小 ${formatBytes(file.size)}`}
            </p>
          </Upload.Dragger>
        </Form.Item>
        <Form.Item
          label="期望 SHA-256（选填）" validateStatus={shaValue === null ? 'error' : ''}
          help={shaValue === null ? '须为 64 位十六进制字符' : '填写后服务端将强校验完整性；留空则由服务端计算并记录。'}
        >
          <Input
            className="mono" value={sha} disabled={uploading} placeholder="64 位十六进制，可从构建产物 .sha256 文件复制"
            autoComplete="off" onChange={(event) => { setSha(event.target.value) }}
          />
        </Form.Item>
      </Form>
      {progress !== undefined && (
        <div>
          <Progress percent={uploadPercent(progress)} status={uploading ? 'active' : error === undefined ? 'success' : 'exception'} />
          <span className="muted">已上传 {formatBytes(progress.receivedBytes)} / {formatBytes(progress.totalBytes)}</span>
        </div>
      )}
    </Drawer>
  )
}

type TargetAction = { mode: 'publish' | 'rollback'; release: ReleaseDto }

function TargetActionModal({ action, onClose, onDone }: {
  action: TargetAction | undefined
  onClose: () => void
  onDone: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [selected, setSelected] = useState<ReleaseTargetKey[]>([])
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const candidates = action === undefined ? [] : action.mode === 'publish' ? publishCandidates(action.release) : rollbackCandidates(action.release)

  useEffect(() => {
    if (action === undefined) return
    setSelected(action.mode === 'publish' ? publishCandidates(action.release) : rollbackCandidates(action.release))
    setReason('')
    setError(undefined)
  }, [action])

  const submit = async (): Promise<void> => {
    if (action === undefined) return
    if (selected.length === 0) {
      setError('请至少选择一个渠道')
      return
    }
    setBusy(true)
    setError(undefined)
    const targetKeys = selectedTargets(action.release, candidates, selected)
    try {
      if (action.mode === 'publish') {
        await publishRelease(action.release.id, targetKeys === undefined ? {} : { targetKeys })
        void message.success(`版本 ${action.release.displayVersion} 已发布上线`)
      } else {
        const input: { targetKeys?: ReleaseTargetKey[]; reason?: string } = {}
        if (targetKeys !== undefined) input.targetKeys = targetKeys
        if (reason.trim() !== '') input.reason = reason.trim()
        await rollbackRelease(action.release.id, input)
        void message.success(`已回滚至版本 ${action.release.displayVersion}`)
      }
      onDone()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const rollback = action?.mode === 'rollback'
  return (
    <Modal
      title={action === undefined ? '' : `${rollback ? '回滚至此版本' : '发布上线'}：${action.release.displayVersion}`}
      open={action !== undefined} onCancel={onClose} confirmLoading={busy} cancelText="取消"
      okText={rollback ? '确认回滚' : '确认发布'} okButtonProps={rollback ? { danger: true } : {}}
      onOk={() => { void submit() }}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Alert
        style={{ marginBottom: 16 }} showIcon type={rollback ? 'warning' : 'info'}
        message={rollback
          ? '所选渠道的生效指针将立即切回此版本，并标记为“回滚生效”；客户端下次检查更新时将收到该版本。'
          : '所选渠道的生效指针将立即切换到此版本，其他渠道保持不变；客户端下次检查更新时将收到该版本。'}
      />
      <div style={{ marginBottom: 8, fontWeight: 500 }}>生效渠道</div>
      <Checkbox.Group<ReleaseTargetKey>
        value={selected} onChange={(values) => { setSelected(values) }} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
        options={candidates.map(key => ({ value: key, label: targetLabel(key) }))}
      />
      {rollback && (
        <div style={{ marginTop: 16 }}>
          <div style={{ marginBottom: 8, fontWeight: 500 }}>回滚原因（选填，将记录到审计日志）</div>
          <Input.TextArea rows={3} maxLength={500} showCount value={reason} onChange={(event) => { setReason(event.target.value) }} />
        </div>
      )}
    </Modal>
  )
}

type StatusFilter = 'all' | ReleaseStatus

export function ReleasesPage(): ReactNode {
  const { message, modal } = AntApp.useApp()
  const releases = useLoad(signal => listReleases(signal))
  const [filter, setFilter] = useState<StatusFilter>('all')
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<ReleaseDto>()
  const [uploading, setUploading] = useState<ReleaseDto>()
  const [targetAction, setTargetAction] = useState<TargetAction>()

  const pointers = releases.data?.pointers ?? []
  const all = releases.data?.releases ?? []
  const rows = filter === 'all' ? all : all.filter(item => item.status === filter)

  const run = async (task: () => Promise<unknown>, success: string): Promise<void> => {
    try {
      await task()
      void message.success(success)
    } catch (error) {
      void message.error(errorText(error))
    } finally {
      releases.reload()
    }
  }

  const deprecate = (release: ReleaseDto): void => {
    if (release.activeTargets.length === 0) {
      modal.confirm({
        title: `下线作废版本 ${release.displayVersion}？`,
        content: '作废后该版本不可再编辑、上传或发布，客户端也无法再下载其安装包。',
        okText: '下线作废', okButtonProps: { danger: true }, cancelText: '取消',
        onOk: () => run(() => deprecateRelease(release.id, { detachActivePointers: false }), '版本已下线作废'),
      })
      return
    }
    modal.confirm({
      title: `版本 ${release.displayVersion} 仍在生效`,
      content: (
        <div>
          <p>以下渠道当前正指向该版本：{release.activeTargets.map(targetLabel).join('、')}。</p>
          <p style={{ marginTop: 8 }}>建议先发布或回滚其他版本接管这些渠道。若确认强制下线，这些渠道将变为“未发布”，客户端将暂时收不到任何更新。</p>
        </div>
      ),
      okText: '强制解除生效并下线', okButtonProps: { danger: true }, cancelText: '取消',
      onOk: () => run(() => deprecateRelease(release.id, { detachActivePointers: true }), '已解除生效并下线作废'),
    })
  }

  const remove = (release: ReleaseDto): void => {
    modal.confirm({
      title: `删除版本 ${release.displayVersion}？`,
      content: '将同时删除该版本的全部安装包文件，删除后无法恢复。',
      okText: '删除', okButtonProps: { danger: true }, cancelText: '取消',
      onOk: () => run(() => deleteRelease(release.id), '版本已删除'),
    })
  }

  const removeArtifact = (release: ReleaseDto, artifact: ReleaseArtifactDto): void => {
    modal.confirm({
      title: `删除 ${targetLabel(artifact.targetKey)} 安装包？`,
      content: `将删除 ${artifact.filename}，删除后无法恢复。`,
      okText: '删除', okButtonProps: { danger: true }, cancelText: '取消',
      onOk: () => run(() => deleteReleaseArtifact(release.id, artifact.id), '安装包已删除'),
    })
  }

  return (
    <div className="page">
      <PageHead
        title="客户端版本"
        note="上传各平台客户端安装包并按渠道独立发布、回滚；客户端通过 /updates/check 检查更新。"
        actions={(
          <>
            <Button icon={<ReloadOutlined />} aria-label="刷新" onClick={releases.reload} />
            <Button type="primary" icon={<PlusOutlined />} onClick={() => { setCreating(true) }}>新建版本</Button>
          </>
        )}
      />
      <LoadError loaded={releases} />
      <Panel title="渠道生效概览">
        <div style={CHANNEL_GRID}>
          {RELEASE_TARGETS.map(meta => <ChannelCard key={meta.key} meta={meta} pointer={pointerFor(pointers, meta.key)} />)}
        </div>
      </Panel>
      <Panel
        flush title="版本列表"
        filters={(
          <Segmented<StatusFilter>
            value={filter} onChange={setFilter} aria-label="版本状态筛选"
            options={[
              { value: 'all', label: '全部' },
              { value: 'draft', label: '草稿' },
              { value: 'published', label: '已发布' },
              { value: 'deprecated', label: '已下线' },
            ]}
          />
        )}
      >
        {rows.length === 0 ? (
          <div className="panel-pad">
            <Empty description={releases.loading && releases.data === undefined ? '加载中…' : '暂无客户端版本'} />
          </div>
        ) : rows.map((release, index) => (
          <ReleaseBlock
            key={release.id} release={release} first={index === 0}
            onEditNotes={() => { setEditing(release) }}
            onUpload={() => { setUploading(release) }}
            onPublish={() => { setTargetAction({ mode: 'publish', release }) }}
            onRollback={() => { setTargetAction({ mode: 'rollback', release }) }}
            onDeprecate={() => { deprecate(release) }}
            onDelete={() => { remove(release) }}
            onDeleteArtifact={(artifact) => { removeArtifact(release, artifact) }}
          />
        ))}
      </Panel>
      <CreateReleaseModal
        open={creating} onClose={() => { setCreating(false) }}
        onCreated={() => { setCreating(false); releases.reload() }}
      />
      <NotesModal
        release={editing} onClose={() => { setEditing(undefined) }}
        onSaved={() => { setEditing(undefined); releases.reload() }}
      />
      <UploadDrawer
        release={uploading} onClose={() => { setUploading(undefined); releases.reload() }}
        onUploaded={() => { setUploading(undefined); releases.reload() }}
      />
      <TargetActionModal
        action={targetAction} onClose={() => { setTargetAction(undefined) }}
        onDone={() => { setTargetAction(undefined); releases.reload() }}
      />
    </div>
  )
}

function ReleaseBlock({ release, first, onEditNotes, onUpload, onPublish, onRollback, onDeprecate, onDelete, onDeleteArtifact }: {
  release: ReleaseDto
  first: boolean
  onEditNotes: () => void
  onUpload: () => void
  onPublish: () => void
  onRollback: () => void
  onDeprecate: () => void
  onDelete: () => void
  onDeleteArtifact: (artifact: ReleaseArtifactDto) => void
}): ReactNode {
  const actions = releaseActions(release)
  return (
    <section style={{ padding: '20px 24px', borderTop: first ? 0 : '1px solid var(--divider)' }} aria-label={'版本 ' + release.displayVersion}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className="mono" style={{ fontSize: 18, fontWeight: 600 }}>{release.displayVersion}</span>
            <StatusTag status={release.status} />
            {sortedActive(release).map(key => <Tag key={key} color="blue">{targetLabel(key)} 生效中</Tag>)}
          </div>
          <small className="muted">
            创建 <Mono>{formatTime(release.createdAt)}</Mono>
            {' · '}发布 <Mono>{formatTime(release.publishedAt)}</Mono>
            {' · '}更新 <Mono>{formatTime(release.updatedAt)}</Mono>
          </small>
        </div>
        <div className="row-actions" style={{ flexWrap: 'wrap' }}>
          {actions.upload && <Button type="link" size="small" onClick={onUpload}>上传安装包</Button>}
          {actions.editNotes && <Button type="link" size="small" onClick={onEditNotes}>编辑说明</Button>}
          {actions.publish && <Button type="link" size="small" onClick={onPublish}>发布上线</Button>}
          {actions.rollback && <Button type="link" size="small" onClick={onRollback}>回滚至此版本</Button>}
          {actions.deprecate && <Button type="link" size="small" danger onClick={onDeprecate}>下线作废</Button>}
          {actions.remove && <Button type="link" size="small" danger onClick={onDelete}>删除</Button>}
        </div>
      </div>
      <div className="notification-content" style={{ margin: '12px 0', whiteSpace: 'pre-wrap', color: release.releaseNotes === '' ? 'var(--text-3)' : undefined }}>
        {release.releaseNotes === '' ? '暂无发行说明' : release.releaseNotes}
      </div>
      <Table<ReleaseArtifactDto>
        rowKey="id" size="small" pagination={false} dataSource={sortedArtifacts(release.artifacts)} scroll={{ x: 880 }}
        locale={{ emptyText: actions.upload ? '尚未上传安装包，点击“上传安装包”开始' : '无安装包' }}
        columns={[
          { title: '渠道', width: 220, render: (_, artifact) => targetLabel(artifact.targetKey) },
          { title: '文件名', ellipsis: true, render: (_, artifact) => <span title={artifact.filename}>{artifact.filename}</span> },
          { title: '大小', width: 100, render: (_, artifact) => formatBytes(artifact.sizeBytes) },
          { title: 'SHA-256', width: 180, render: (_, artifact) => <ShaText sha256={artifact.sha256} /> },
          { title: '上传时间', width: 150, render: (_, artifact) => <Mono>{formatTime(artifact.uploadedAt)}</Mono> },
          {
            title: '操作', width: 90, render: (_, artifact) => isArtifactActive(release, artifact)
              ? <Tag color="blue">生效中</Tag>
              : <Button type="link" size="small" danger onClick={() => { onDeleteArtifact(artifact) }}>删除</Button>,
          },
        ]}
      />
    </section>
  )
}

function sortedActive(release: ReleaseDto): ReleaseTargetKey[] {
  return [...release.activeTargets].sort((a, b) => (TARGET_ORDER.get(a) ?? 99) - (TARGET_ORDER.get(b) ?? 99))
}
