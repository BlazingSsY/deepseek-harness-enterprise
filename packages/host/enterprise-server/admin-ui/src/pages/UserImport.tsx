import { useState, type ReactNode } from 'react'
import { Alert, Button, Modal, Table, Tag, Upload } from 'antd'
import { DownloadOutlined, InboxOutlined } from '@ant-design/icons'
import { api, errorText, fieldLabel, type ImportResult, type User } from '../api.ts'
import { Mono } from '../components.tsx'
import { downloadCsv, generatePassword } from '../format.ts'
// The server's own parser, so the preview accepts exactly what the import accepts.
import { parseUserCsv } from '../../../src/csv/user-csv.ts'

const FIELDS = ['username', 'displayName', 'company', 'department', 'password'] as const
type Field = typeof FIELDS[number]

/** The shared labels name a generic display name; here it is a person's. */
function label(field: string): string {
  return field === 'displayName' ? '姓名' : fieldLabel(field)
}

// The server rejects larger CSV bodies.
const MAX_BYTES = 10_485_760
const PREVIEW_ROWS = 200

interface PreviewRow {
  line: number
  values: Record<Field, string>
  problem: string | undefined
}

interface Preview {
  name: string
  csv: string
  rows: PreviewRow[]
}

/** Decode UTF-8, or the GB18030 encoding that Chinese spreadsheet programs save by default. */
function decode(bytes: ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('gb18030').decode(bytes)
  }
}

function preview(name: string, csv: string, users: User[]): Preview {
  const records = parseUserCsv(csv)
  if (records === undefined) throw new Error('CSV 格式有误，请检查引号与换行')
  const headers = (records[0] ?? []).map(header => header.trim())
  const missing = FIELDS.filter(field => !headers.includes(field))
  if (missing.length > 0) throw new Error('缺少表头：' + missing.join('、'))
  const taken = new Set(users.map(user => user.username))
  const rows: PreviewRow[] = []
  records.forEach((record, line) => {
    if (line === 0 || record.length === 0) return
    const values = Object.fromEntries(FIELDS.map(field => [field, record[headers.indexOf(field)] ?? ''])) as Record<Field, string>
    const empty = FIELDS.find(field => values[field] === '')
    let problem: string | undefined
    if (empty !== undefined) problem = label(empty) + '为空'
    else if (taken.has(values.username)) problem = '工号已存在或重复'
    taken.add(values.username)
    rows.push({ line, values, problem })
  })
  if (rows.length === 0) throw new Error('文件中没有用户数据')
  return { name, csv, rows }
}

function downloadTemplate(): void {
  downloadCsv('用户导入模板.csv', [
    [...FIELDS],
    ['zhangsan', '张三', '示例公司', '示例部门', generatePassword()],
  ], false)
}

export function ImportModal({ open, users, onClose, onImported }: {
  open: boolean
  users: User[]
  onClose: () => void
  onImported: () => void
}): ReactNode {
  const [file, setFile] = useState<Preview>()
  const [result, setResult] = useState<ImportResult>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)

  const read = async (source: File): Promise<void> => {
    setError(undefined)
    setFile(undefined)
    try {
      if (source.size > MAX_BYTES) throw new Error('文件超过 10 MB，请拆分后导入')
      const csv = decode(await source.arrayBuffer())
      setFile(preview(source.name, csv, users))
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  const submit = async (): Promise<void> => {
    if (file === undefined) return
    setBusy(true)
    setError(undefined)
    try {
      setResult(await api<ImportResult>('/users/import', { method: 'POST', csv: file.csv }))
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
      // A dropped connection can still have committed rows.
      onImported()
    }
  }

  const reset = (): void => {
    setFile(undefined)
    setResult(undefined)
    setError(undefined)
  }

  const problems = file?.rows.filter(row => row.problem !== undefined).length ?? 0
  const footer = result !== undefined
    ? [<Button key="again" onClick={reset}>继续导入</Button>, <Button key="done" type="primary" onClick={onClose}>完成</Button>]
    : [
      <Button key="cancel" disabled={busy} onClick={onClose}>取消</Button>,
      <Button key="import" type="primary" loading={busy} disabled={file === undefined || problems === file.rows.length} onClick={() => { void submit() }}>
        {file === undefined ? '开始导入' : `导入 ${String(file.rows.length - problems)} 名用户`}
      </Button>,
    ]

  return (
    <Modal title="批量导入用户" open={open} width={760} footer={footer} onCancel={onClose} maskClosable={!busy} closable={!busy} afterClose={reset}>
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      {result !== undefined
        ? (
          <>
            <Alert
              type={result.failed === 0 ? 'success' : 'warning'} showIcon style={{ marginBottom: 16 }}
              message={`成功创建 ${String(result.created)} 名用户${result.failed === 0 ? '' : `，${String(result.failed)} 行未导入`}`}
            />
            {result.errors.length > 0 && (
              <Table
                size="small" rowKey="line" dataSource={result.errors} pagination={{ pageSize: 10, hideOnSinglePage: true }}
                columns={[
                  { title: '数据行', dataIndex: 'line', width: 90, render: (line: number) => `第 ${String(line)} 行` },
                  { title: '工号', dataIndex: 'username', render: (value: string) => <Mono>{value || '—'}</Mono> },
                  {
                    title: '原因', render: (_, row) => row.code === 'username_taken'
                      ? '工号已存在'
                      : row.field === undefined ? '数据无效' : `${label(row.field)}为空或无效`,
                  },
                ]}
              />
            )}
          </>
        )
        : (
          <>
            <div className="import-help">
              <span>首行表头为 <Mono>{FIELDS.join(', ')}</Mono>，所有列必填。导入的用户均为普通用户，首次登录需修改密码。</span>
              <Button icon={<DownloadOutlined />} onClick={downloadTemplate}>下载模板</Button>
            </div>
            <Upload.Dragger
              accept=".csv,text/csv" showUploadList={false} disabled={busy}
              beforeUpload={(source) => { void read(source); return Upload.LIST_IGNORE }}
            >
              <p className="ant-upload-drag-icon"><InboxOutlined /></p>
              <p>{file === undefined ? '将 CSV 文件拖到此处，或点击选择' : `${file.name}：共 ${String(file.rows.length)} 行，点击可更换`}</p>
            </Upload.Dragger>
            {file !== undefined && (
              <>
                {problems > 0 && <Alert type="warning" showIcon style={{ marginTop: 16 }} message={`${String(problems)} 行存在问题，导入时将跳过`} />}
                <Table
                  size="small" rowKey="line" style={{ marginTop: 16 }} scroll={{ y: 260 }} pagination={false}
                  // Rows with problems come first so they survive the preview limit.
                  dataSource={[...file.rows]
                    .sort((a, b) => Number(a.problem === undefined) - Number(b.problem === undefined))
                    .slice(0, PREVIEW_ROWS)}
                  columns={[
                    { title: '行', dataIndex: 'line', width: 54 },
                    { title: '工号', render: (_, row) => <Mono>{row.values.username}</Mono> },
                    { title: '姓名', render: (_, row) => row.values.displayName },
                    { title: '公司', render: (_, row) => row.values.company },
                    { title: '部门', render: (_, row) => row.values.department },
                    { title: '预检', width: 150, render: (_, row) => row.problem === undefined ? <Tag color="success">通过</Tag> : <Tag color="error">{row.problem}</Tag> },
                  ]}
                />
                {file.rows.length > PREVIEW_ROWS && <p className="muted">仅预览 {PREVIEW_ROWS} 行，导入时处理全部数据。</p>}
              </>
            )}
          </>
        )}
    </Modal>
  )
}
