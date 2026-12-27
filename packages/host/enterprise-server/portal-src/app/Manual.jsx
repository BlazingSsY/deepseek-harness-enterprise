import { ORIGIN } from './catalog.js'
import { CommandBar, SectionTitle, infoFor, usePortal } from './ui.jsx'

const C = ({ children }) => <code className="inline-code">{children}</code>

/** Default V0.2.1 filenames, used until /api/downloads reports the mounted package. */
const DEFAULT_FILES = {
  'windows-x64-setup': 'jizai-harness-windows-0.2.1-setup-x64.exe',
  'kylin-x64-deb': 'jz-harness_0.2.1-kylin_amd64.deb',
  'kylin-x64-portable': 'jz-harness-0.2.1-kylin-x86_64.AppImage.tar.gz',
}

/** Real filename of a mounted package, else the default for that catalog id. */
function fileFor(ctx, id) {
  const info = infoFor(ctx, id)
  return info.available && info.filename ? info.filename : DEFAULT_FILES[id]
}

const tabsFor = files => [
  {
    id: 'windows', name: 'Windows版',
    steps: [
      { title: '安装程序（.exe）', body: <>下载后双击运行安装程序，按向导提示完成安装，通过桌面或开始菜单“机载Harness办公助手”启动。</> },
      { title: '免安装版（.zip）', body: <>将压缩包解压至本地英文路径目录（例如 <C>D:\Apps\JizaiHarness</C>），双击目录内主程序直接启动。</> },
      { title: '文件校验（可选）', body: <>如需核对安装包完整性，可在命令提示符执行：</>, command: 'certutil -hashfile ' + files['windows-x64-setup'] + ' SHA256' },
    ],
  },
  {
    id: 'deb', name: '信创 DEB 安装包',
    steps: [
      { title: '选择对应架构', body: <>根据终端处理器类型下载 <b className="inline-term">信创 x86 架构</b>（amd64）或 <b className="inline-term">信创 arm64 架构</b>（arm64）的 <C>.deb</C> 安装包。</> },
      { title: '执行安装', body: <>双击安装包使用系统软件安装器安装，或在终端执行：</>, command: 'sudo dpkg -i ' + files['kylin-x64-deb'],
        after: <>arm64 终端替换为对应 <C>_arm64.deb</C> 文件名。</> },
      { title: '启动应用', body: <>安装完成后，从系统开始菜单打开“机载Harness办公助手”。</> },
    ],
  },
  {
    id: 'portable', name: '信创 绿色免安装版',
    steps: [
      { title: '解压归档包', body: <>下载对应架构的 <C>.AppImage.tar.gz</C> 归档包，解压到本地文件夹，并保持文件夹内全部文件完整（含隐藏目录）。可在文件管理器中右键解压，或在终端执行：</>, command: 'tar -xzf ' + files['kylin-x64-portable'] },
      { title: '双击快捷方式启动', body: <>打开解压后的文件夹，双击“机载Harness办公助手”（<C>JZ Harness.desktop</C>）即可启动客户端；如文件管理器提示信任或运行该启动器，请选择信任并运行，无需管理员权限。首次通过该快捷方式启动后，应用会自动注册到左下角系统开始菜单，之后可直接从开始菜单启动；如后续移动了文件夹，在新位置再双击一次该快捷方式即可刷新开始菜单入口。</> },
      { title: '文件校验（可选）', body: <>可在终端执行 <C>sha256sum jz-harness-*.AppImage.tar.gz</C> 与上方下载卡片的校验值比对。</> },
    ],
  },
  {
    id: 'login', name: '首次登录说明',
    steps: [
      { title: '自动连接内网', body: <>客户端已预置内网服务地址 <C>{ORIGIN}</C> 与根证书，启动后自动连接，无需手动配置网络或导入证书。</> },
      { title: '账号登录', body: <>使用本单位分配的账号与初始密码登录；首次登录成功后请按界面提示修改个人密码。</> },
      { title: '模型选用', body: <>进入主界面后，在输入框下方模型菜单中选择本单位已授权的模型（支持查看“文本”或“文本、图片”标识）即可开始使用。</> },
    ],
  },
]

export default function Manual() {
  const ctx = usePortal()
  const files = {}
  Object.keys(DEFAULT_FILES).forEach(id => { files[id] = fileFor(ctx, id) })
  const TABS = tabsFor(files)
  const tab = TABS.find(t => t.id === ctx.manualTab) || TABS[0]
  return (
    <section id="manual" className="section is-alt">
      <div className="wrap">
        <SectionTitle lead="按终端系统查看安装、校验与首次登录步骤。">安装说明</SectionTitle>
        <div className="tabs" role="tablist" aria-label="安装说明">
          {TABS.map(t => (
            <button type="button" role="tab" key={t.id} aria-selected={t.id === tab.id ? 'true' : 'false'}
              className={'tab' + (t.id === tab.id ? ' is-on' : '')} onClick={() => ctx.setManualTab(t.id)}>{t.name}</button>
          ))}
        </div>
        <div className="card steps" role="tabpanel">
          <ol className="step-list">
            {tab.steps.map((s, i) => (
              <li className="step" key={tab.id + i}>
                <span className="step-n">{i + 1}</span>
                <div className="step-body">
                  <p><b>{s.title}</b>：{s.body}</p>
                  {s.command ? <CommandBar command={s.command} /> : null}
                  {s.after ? <p className="step-after">{s.after}</p> : null}
                </div>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  )
}
