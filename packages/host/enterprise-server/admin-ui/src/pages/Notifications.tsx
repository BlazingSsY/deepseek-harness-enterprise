import { useEffect, useState, type ReactNode } from 'react'
import { Alert, App as AntApp, Button, Drawer, Form, Input, Segmented, Space, Table, Tag } from 'antd'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import {
  createNotification, deleteNotification, errorText, listNotifications, publishNotification, unpublishNotification,
  updateNotification, type NotificationInput, type NotificationRecord, type NotificationStatus,
} from '../api.ts'
import { LoadError, Mono, PageHead, Panel, useLoad } from '../components.tsx'
import { formatTime } from '../format.ts'

type StatusFilter = 'all' | NotificationStatus

const STATUS_META: Record<NotificationStatus, { label: string; color?: string }> = {
  published: { label: '已发布', color: 'success' },
  draft: { label: '草稿' },
  unpublished: { label: '已下线', color: 'orange' },
}

const TITLE_MAX = 120
const VERSION_TAG_MAX = 40
const CONTENT_MAX = 10_000

function StatusTag({ status }: { status: NotificationStatus }): ReactNode {
  const meta = STATUS_META[status]
  return meta.color === undefined ? <Tag>{meta.label}</Tag> : <Tag color={meta.color}>{meta.label}</Tag>
}

function summaryOf(content: string): string {
  const flat = content.replace(/\s+/gu, ' ').trim()
  return flat.length > 90 ? flat.slice(0, 90) + '…' : flat
}

interface NotificationValues {
  title: string
  versionTag?: string
  content: string
}

function initialValues(target: NotificationRecord | 'new'): NotificationValues {
  if (target === 'new') return { title: '', versionTag: '', content: '' }
  return { title: target.title, versionTag: target.versionTag, content: target.content }
}

function NotificationDrawer({ target, onClose, onSaved }: {
  target: NotificationRecord | 'new' | undefined
  onClose: () => void
  onSaved: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [form] = Form.useForm<NotificationValues>()
  const [busy, setBusy] = useState<'save' | 'publish'>()
  const [error, setError] = useState<string>()
  const record = target === 'new' || target === undefined ? undefined : target
  const open = target !== undefined
  const preview = Form.useWatch('content', form) ?? ''

  useEffect(() => {
    if (target === undefined) return
    setError(undefined)
    setBusy(undefined)
    form.resetFields()
    form.setFieldsValue(initialValues(target))
  }, [target, form])

  const submit = async (values: NotificationValues, intent: 'save' | 'publish'): Promise<void> => {
    setBusy(intent)
    setError(undefined)
    const input: NotificationInput = {
      title: values.title.trim(),
      versionTag: values.versionTag?.trim() ?? '',
      content: values.content.trim(),
    }
    try {
      if (record === undefined) {
        await createNotification(input, intent === 'publish' ? 'published' : 'draft')
        void message.success(intent === 'publish' ? '通知已发布推送' : '草稿已保存')
      } else {
        await updateNotification(record.id, input)
        if (intent === 'publish' && record.status !== 'published') await publishNotification(record.id)
        void message.success(intent === 'publish' ? '通知已发布推送' : '通知已保存')
      }
      onSaved()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(undefined)
    }
  }

  const submitWithValidation = async (intent: 'save' | 'publish'): Promise<void> => {
    try {
      const values = await form.validateFields()
      await submit(values, intent)
    } catch {
      // Field-level validation messages are shown inline by the form.
    }
  }

  return (
    <Drawer
      title={record === undefined ? '发布新通知' : '查看 / 编辑通知'} width={600} open={open} onClose={onClose}
      footer={(
        <div className="drawer-foot">
          <Button onClick={onClose}>取消</Button>
          {record === undefined ? (
            <>
              <Button loading={busy === 'save'} onClick={() => { void submitWithValidation('save') }}>保存为草稿</Button>
              <Button type="primary" loading={busy === 'publish'} onClick={() => { void submitWithValidation('publish') }}>立即发布推送</Button>
            </>
          ) : (
            <>
              {record.status !== 'published' && (
                <Button type="primary" loading={busy === 'publish'} onClick={() => { void submitWithValidation('publish') }}>立即发布推送</Button>
              )}
              <Button type={record.status === 'published' ? 'primary' : 'default'} loading={busy === 'save'} onClick={() => { void submitWithValidation('save') }}>保存修改</Button>
            </>
          )}
        </div>
      )}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form form={form} layout="vertical" scrollToFirstError onFinish={(values) => { void submit(values, 'save') }}>
        <Form.Item
          name="title" label="通知标题"
          rules={[
            { required: true, whitespace: true, message: '请输入通知标题' },
            { max: TITLE_MAX, message: `通知标题不能超过 ${String(TITLE_MAX)} 个字符` },
          ]}
        >
          <Input showCount maxLength={TITLE_MAX} placeholder="例如：客户端功能更新说明" autoComplete="off" />
        </Form.Item>
        <Form.Item
          name="versionTag" label="版本号 / 标签（选填）"
          rules={[{ max: VERSION_TAG_MAX, message: `版本标签不能超过 ${String(VERSION_TAG_MAX)} 个字符` }]}
        >
          <Input className="mono" maxLength={VERSION_TAG_MAX} placeholder="例如：V0.1.1" autoComplete="off" />
        </Form.Item>
        <Form.Item
          name="content" label="更新说明内容"
          rules={[
            { required: true, whitespace: true, message: '请输入更新说明内容' },
            { max: CONTENT_MAX, message: `更新说明内容不能超过 ${String(CONTENT_MAX)} 个字符` },
          ]}
        >
          <Input.TextArea
            rows={9} maxLength={CONTENT_MAX} showCount
            placeholder="支持分段与换行，客户端通知栏将按原样纯文本展示。"
          />
        </Form.Item>
        <div className="notification-preview">
          <div className="notification-preview-title">客户端展示预览</div>
          {preview.trim() === ''
            ? <span className="muted">输入正文后在此预览分段与换行效果。</span>
            : <div className="notification-content">{preview}</div>}
        </div>
      </Form>
    </Drawer>
  )
}

export function NotificationsPage(): ReactNode {
  const { message, modal } = AntApp.useApp()
  const notifications = useLoad(signal => listNotifications(signal))
  const [filter, setFilter] = useState<StatusFilter>('all')
  const [editing, setEditing] = useState<NotificationRecord | 'new'>()
  const [busy, setBusy] = useState<string>()

  const all = notifications.data ?? []
  const rows = filter === 'all' ? all : all.filter(item => item.status === filter)

  const publish = async (item: NotificationRecord): Promise<void> => {
    setBusy('publish:' + item.id)
    try {
      await publishNotification(item.id)
      void message.success('通知已发布推送')
    } catch (error) {
      void message.error(errorText(error))
    } finally {
      setBusy(undefined)
      notifications.reload()
    }
  }

  const unpublish = (item: NotificationRecord): void => {
    modal.confirm({
      title: `下线通知“${item.title}”？`,
      content: '下线后，客户端将在下次拉取时立即不再收到该通知。',
      okText: '下线',
      okButtonProps: { danger: true },
      onOk: async () => {
        setBusy('unpublish:' + item.id)
        try {
          await unpublishNotification(item.id)
          void message.success('通知已下线')
        } catch (error) {
          void message.error(errorText(error))
        } finally {
          setBusy(undefined)
          notifications.reload()
        }
      },
    })
  }

  const remove = (item: NotificationRecord): void => {
    modal.confirm({
      title: `删除通知“${item.title}”？`,
      content: '删除后无法恢复，客户端也将不再收到该通知。',
      okText: '删除',
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await deleteNotification(item.id)
          void message.success('通知已删除')
        } catch (error) {
          void message.error(errorText(error))
        }
        notifications.reload()
      },
    })
  }

  return (
    <div className="page">
      <PageHead
        title="通知推送"
        note="发布功能更新通知，已登录客户端可通过 /auth/notifications 或 /v1/notifications 拉取。"
        actions={<Button type="primary" icon={<PlusOutlined />} onClick={() => { setEditing('new') }}>发布新通知</Button>}
      />
      <LoadError loaded={notifications} />
      <Panel
        flush title="通知列表"
        extra={<Button icon={<ReloadOutlined />} aria-label="刷新" onClick={notifications.reload} />}
        filters={(
          <Segmented<StatusFilter>
            value={filter} onChange={setFilter} aria-label="通知状态筛选"
            options={[
              { value: 'all', label: '全部' },
              { value: 'published', label: '已发布' },
              { value: 'draft', label: '草稿' },
              { value: 'unpublished', label: '已下线' },
            ]}
          />
        )}
      >
        <Table<NotificationRecord>
          rowKey="id" dataSource={rows} loading={notifications.loading && notifications.data === undefined}
          scroll={{ x: 1080 }}
          pagination={{ defaultPageSize: 20, hideOnSinglePage: true, showTotal: total => `共 ${String(total)} 条通知` }}
          columns={[
            {
              title: '通知标题', width: 280, render: (_, item) => (
                <div className="notification-cell">
                  <button type="button" className="cell-link notification-title" onClick={() => { setEditing(item) }}>{item.title}</button>
                  {item.versionTag !== '' && <Space size={4}><Tag color="blue">{item.versionTag}</Tag></Space>}
                </div>
              ),
            },
            { title: '状态', width: 96, render: (_, item) => <StatusTag status={item.status} /> },
            {
              title: '内容摘要', ellipsis: true, render: (_, item) => (
                <span className="notification-summary" title={item.content}>{summaryOf(item.content)}</span>
              ),
            },
            {
              title: '发布时间 / 更新时间', width: 178, render: (_, item) => (
                <div className="stacked">
                  <small>发布 <Mono>{formatTime(item.publishedAt)}</Mono></small>
                  <small>更新 <Mono>{formatTime(item.updatedAt)}</Mono></small>
                </div>
              ),
            },
            {
              title: '操作', width: 200, fixed: 'right', render: (_, item) => (
                <div className="row-actions">
                  <Button type="link" size="small" onClick={() => { setEditing(item) }}>查看/编辑</Button>
                  {item.status === 'published'
                    ? (
                      <Button
                        type="link" size="small" loading={busy === 'unpublish:' + item.id}
                        onClick={() => { unpublish(item) }}
                      >
                        下线
                      </Button>
                    )
                    : (
                      <Button
                        type="link" size="small" loading={busy === 'publish:' + item.id}
                        onClick={() => { void publish(item) }}
                      >
                        发布
                      </Button>
                    )}
                  <Button type="link" size="small" danger onClick={() => { remove(item) }}>删除</Button>
                </div>
              ),
            },
          ]}
        />
      </Panel>
      <NotificationDrawer
        target={editing}
        onClose={() => { setEditing(undefined) }}
        onSaved={() => { setEditing(undefined); notifications.reload() }}
      />
    </div>
  )
}
