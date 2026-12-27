import { PLATFORMS } from './catalog.js'
import { PlatformMark } from './marks.jsx'
import { SectionTitle, StatusBadge, usePortal } from './ui.jsx'

const ROWS = [
  { label: '适用终端', cells: ['64 位 Windows 桌面办公终端', 'x86_64 架构信创桌面办公终端', 'ARM64 架构信创桌面办公终端'] },
  { label: '交付形态', cells: ['安装程序 (.exe) / 免安装版 (.zip)', '系统安装包 (.deb) / 绿色版 (.AppImage.tar.gz)', '系统安装包 (.deb) / 绿色版 (.AppImage.tar.gz)'] },
]

export default function Environment() {
  const { detection } = usePortal()
  return (
    <section id="environment" className="section is-alt">
      <div className="wrap">
        <SectionTitle lead="三类终端平台的适配范围与交付形态。">运行环境</SectionTitle>
        <div className="table-box">
          <table className="spec">
            <colgroup><col className="spec-col-label" /><col /><col /><col /></colgroup>
            <thead>
              <tr>
                <th scope="col">项目</th>
                {PLATFORMS.map(p => (
                  <th scope="col" key={p.id} className={detection.platform === p.id ? 'is-current' : ''}>
                    <span className="spec-head">
                      <PlatformMark id={p.id} size={24} />
                      <span className="spec-name">{p.name}</span>
                      {detection.platform === p.id ? <StatusBadge>当前终端</StatusBadge> : null}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {ROWS.map(r => (
                <tr key={r.label}>
                  <th scope="row">{r.label}</th>
                  {r.cells.map((c, i) => <td key={i} className={detection.platform === PLATFORMS[i].id ? 'is-current' : ''}>{c}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  )
}
