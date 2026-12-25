import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App as AntApp, ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { Root } from './App.tsx'
import { theme } from './theme.ts'
import './styles.css'

const container = document.getElementById('root')
if (container === null) throw new Error('index.html has no #root element')

createRoot(container).render(
  <StrictMode>
    <ConfigProvider locale={zhCN} theme={theme} button={{ autoInsertSpace: false }}>
      <AntApp notification={{ placement: 'bottomRight' }}>
        <Root />
      </AntApp>
    </ConfigProvider>
  </StrictMode>,
)
