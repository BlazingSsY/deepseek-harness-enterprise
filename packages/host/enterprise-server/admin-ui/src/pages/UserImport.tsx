import { useState, type ReactNode } from 'react'
import { Alert, App as AntApp, Button, Modal, Space, Table, Tag, Upload } from 'antd'
import { DownloadOutlined, FileExcelOutlined, InboxOutlined } from '@ant-design/icons'
import {
  api, ApiError, download, errorText, fieldLabel, IMPORT_ROW_MESSAGES, type ImportPreview, type ImportPreviewRow, type ImportResult,
} from '../api.ts'
import { Mono } from '../components.tsx'

// The server rejects larger upload bodies.
const MAX_BYTES = 10_485_760
const PREVIEW_ROWS = 500
const TEMPLATE_NAME = '用户批量导入模板.xlsx'
const IMPORT_HEADERS = ['账号名', '用户名', '工号', '公司', '部门', '初始密码']

/** The upload as sent to both the preview and the import endpoint. */
type Payload = { xlsx: ArrayBuffer } | { csv: string }

interface Loaded {
  name: string
  payload: Payload
  preview: ImportPreview
}

/** Decode UTF-8, or the GB18030 encoding that Chinese spreadsheet programs save CSV in by default. */
function decode(bytes: ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('gb18030').decode(bytes)
  }
}

/** Reason text for one failed row, naming the field where the server reports one. */
export function rowReason(code: string | undefined, field: string | undefined): string {
  if (code === 'invalid_request') {
    if (field === 'password') return '初始密码为空或少于 8 位'
    return field === undefined ? '字段为空或格式无效' : `${fieldLabel(field)}为空或格式无效`
  }
  return code === undefined ? '数据无效' : IMPORT_ROW_MESSAGES[code] ?? code
}

function uploadError(error: unknown): string {
  if (error instanceof ApiError && error.code === 'invalid_request') {
    if (error.field === 'file') return '无法读取该文件，请使用下载的 Excel 模板（.xlsx）填写后上传'
    if (error.field === 'csv') return 'CSV 格式有误，请检查引号与换行'
    if (error.field !== undefined) return `文件缺少“${fieldLabel(error.field)}”列，请使用标准模板表头：${IMPORT_HEADERS.join('、')}`
  }
  return errorText(error)
}

function lineText(line: number): string {
  return `第 ${String(line)} 行`
}

export function ImportModal({ open, onClose, onImported }: {
  open: boolean
  onClose: () => void
  onImported: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [file, setFile] = useState<Loaded>()
  const [result, setResult] = useState<ImportResult>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState<'template' | 'preview' | 'import'>()

  const read = async (source: File): Promise<void> => {
    setError(undefined)
    setFile(undefined)
    if (source.size > MAX_BYTES) {
      setError('文件超过 10 MB，请拆分后导入')
      return
    }
    setBusy('preview')
    try {
      const bytes = await source.arrayBuffer()
      const payload: Payload = /\.csv$/iu.test(source.name) ? { csv: decode(bytes) } : { xlsx: bytes }
      const preview = await api<ImportPreview>('/users/import/preview', { method: 'POST', ...payload })
      if (preview.total === 0) throw new Error('文件中没有用户数据')
      setFile({ name: source.name, payload, preview })
    } catch (cause) {
      setError(uploadError(cause))
    } finally {
      setBusy(undefined)
    }
  }

  const template = async (): Promise<void> => {
    setBusy('template')
    try {
      await download('/users/import-template', TEMPLATE_NAME)
    } catch (cause) {
      void message.error(errorText(cause))
    } finally {
      setBusy(undefined)
    }
  }

  const submit = async (): Promise<void> => {
    if (file === undefined) return
    setBusy('import')
    setError(undefined)
    try {
      setResult(await api<ImportResult>('/users/import', { method: 'POST', ...file.payload }))
    } catch (cause) {
      setError(uploadError(cause))
    } finally {
      setBusy(undefined)
      // A dropped connection can still have committed rows.
      onImported()
    }
  }

  const reset = (): void => {
    setFile(undefined)
    setResult(undefined)
    setError(undefined)
  }

  const preview = file?.preview
  const footer = result !== undefined
    ? [<Button key="again" onClick={reset}>继续导入</Button>, <Button key="done" type="primary" onClick={onClose}>完成</Button>]
    : [
      <Button key="cancel" disabled={busy === 'import'} onClick={onClose}>取消</Button>,
      <Button
        key="import" type="primary" loading={busy === 'import'}
        disabled={preview === undefined || preview.validCount === 0 || busy === 'preview'} onClick={() => { void submit() }}
      >
        {preview === undefined ? '确认导入' : `确认导入 ${String(preview.validCount)} 名用户`}
      </Button>,
    ]

  // Errors first so they survive the preview limit; then file order.
  const rows = preview === undefined
    ? []
    : [...preview.rows].sort((a, b) => Number(a.status === 'ok') - Number(b.status === 'ok') || a.line - b.line).slice(0, PREVIEW_ROWS)

  return (
    <Modal
      title="批量导入用户" open={open} width={940} footer={footer} onCancel={onClose}
      maskClosable={busy !== 'import'} closable={busy !== 'import'} afterClose={reset}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      {result !== undefined
        ? (
          <>
            <Alert
              type={result.failed === 0 ? 'success' : 'warning'} showIcon style={{ marginBottom: 16 }}
              message={`成功创建 ${String(result.created)} 名用户${result.failed === 0 ? '' : `，${String(result.failed)} 行未导入`}`}
              description={result.failed === 0 ? '新用户首次登录时需修改初始密码。' : '以下行未导入，请按行号修正 Excel 后重新导入这些行。'}
            />
            {result.errors.length > 0 && (
              <Table
                size="small" rowKey="line" dataSource={result.errors} pagination={{ pageSize: 10, hideOnSinglePage: true }}
                columns={[
                  { title: 'Excel 行号', dataIndex: 'line', width: 110, render: (line: number) => lineText(line) },
                  { title: '账号名', dataIndex: 'username', render: (value: string) => <Mono>{value || '—'}</Mono> },
                  { title: '工号', dataIndex: 'employeeNo', render: (value: string) => <Mono>{value || '—'}</Mono> },
                  { title: '原因', render: (_, row) => <Tag color="error">{rowReason(row.code, row.field)}</Tag> },
                ]}
              />
            )}
          </>
        )
        : (
          <>
            <div className="import-help">
              <div>
                <p>请使用标准 Excel 模板填写，首行表头为 <Mono>{IMPORT_HEADERS.join('、')}</Mono>，所有列必填。</p>
                <p className="muted">“公司”填写组织架构中已创建的单位名称；“部门”不存在时将自动在该单位下归档。工号按文本保存，保留前导零。</p>
              </div>
              <Button icon={<DownloadOutlined />} loading={busy === 'template'} onClick={() => { void template() }}>下载 Excel 模板</Button>
            </div>
            <Upload.Dragger
              accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
              showUploadList={false} disabled={busy !== undefined}
              beforeUpload={(source) => { void read(source); return Upload.LIST_IGNORE }}
            >
              <p className="ant-upload-drag-icon">{file === undefined ? <InboxOutlined /> : <FileExcelOutlined />}</p>
              <p>
                {busy === 'preview'
                  ? '正在预检…'
                  : file === undefined
                    ? '将 Excel（.xlsx）文件拖到此处，或点击选择；也兼容 .csv，最大 10 MB'
                    : `${file.name}：共 ${String(file.preview.total)} 行，点击可更换`}
              </p>
            </Upload.Dragger>
            {preview !== undefined && (
              <>
                <Alert
                  type={preview.errorCount === 0 ? 'success' : 'warning'} showIcon style={{ marginTop: 16 }}
                  message={(
                    <Space size={16} wrap>
                      <span>共 {preview.total} 行</span>
                      <span>可导入 {preview.validCount} 行</span>
                      <span>异常 {preview.errorCount} 行{preview.errorCount > 0 ? '（导入时将跳过）' : ''}</span>
                    </Space>
                  )}
                />
                <Table<ImportPreviewRow>
                  size="small" rowKey="line" style={{ marginTop: 12 }} scroll={{ x: 860, y: 300 }} pagination={false}
                  rowClassName={row => row.status === 'error' ? 'is-error-row' : ''}
                  dataSource={rows}
                  columns={[
                    { title: 'Excel 行号', dataIndex: 'line', width: 100, render: (line: number) => lineText(line) },
                    { title: '账号名', dataIndex: 'username', width: 120, ellipsis: true, render: (value: string) => <Mono>{value}</Mono> },
                    { title: '用户名', dataIndex: 'displayName', width: 100, ellipsis: true },
                    { title: '工号', dataIndex: 'employeeNo', width: 100, render: (value: string) => <Mono>{value}</Mono> },
                    { title: '公司', dataIndex: 'company', ellipsis: true },
                    { title: '部门', dataIndex: 'department', width: 110, ellipsis: true },
                    {
                      title: '预检结果', width: 200, render: (_, row) => row.status === 'error'
                        ? <Tag color="error">{rowReason(row.code, row.field)}</Tag>
                        : (
                          <Space size={4} wrap>
                            <Tag color="success">通过</Tag>
                            {row.willCreateDepartment === true && <Tag color="processing">将自动归档新部门</Tag>}
                          </Space>
                        ),
                    },
                  ]}
                />
                {preview.rows.length > PREVIEW_ROWS && <p className="muted">仅预览 {PREVIEW_ROWS} 行，导入时处理全部数据。</p>}
              </>
            )}
          </>
        )}
    </Modal>
  )
}
