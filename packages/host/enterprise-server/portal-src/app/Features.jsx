import Icon from './icons.jsx'
import { SectionTitle } from './ui.jsx'

const FEATURES = [
  { icon: 'login', title: '统一账号登录', text: '接入企业统一账号与组织架构，按单位授权分配可用模型。' },
  { icon: 'chat', title: '日常问答写作', text: '支持多轮对话问答、资料归纳、纪要整理与公文通知起草。' },
  { icon: 'doc', title: '办公文档处理', text: '支持常用文档、表格与演示材料的读取解析及结构化生成。' },
  { icon: 'code', title: '代码工程辅助', text: '提供代码阅读、缺陷排查、单元测试编写与技术方案分析。' },
  { icon: 'lock', title: '目录权限分级', text: '提供只读、工作区读写与完全权限三档本地目录访问控制。' },
  { icon: 'layers', title: '多模型按需切换', text: '统一接入文本与图文多模态模型，支持按办公或研发场景随时切换及扩展自定义模型。' },
]

export default function Features() {
  return (
    <section id="features" className="section">
      <div className="wrap">
        <SectionTitle lead="覆盖账号接入、日常办公、工程研发与安全管控的核心能力。">核心功能</SectionTitle>
        <div className="feature-grid">
          {FEATURES.map(f => (
            <div className="card feature" key={f.title}>
              <span className="feature-icon"><Icon name={f.icon} size={20} /></span>
              <h3 className="feature-title">{f.title}</h3>
              <p className="feature-text">{f.text}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
