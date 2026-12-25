#!/usr/bin/env python3
"""Create an immutable, offline seed and Chinese catalogs from verified bytes."""
import copy, hashlib, json, pathlib, shutil, tarfile
ROOT=pathlib.Path(__file__).resolve().parents[2]
if (ROOT/'airgap-policy.json').exists():
 raise SystemExit('Legacy v6 staging is frozen: it restores Internet-dependent skills. Use the current filtered seed and run scripts/verify-airgap.mjs.')
E=ROOT/'evidence/portal-v6'; W=ROOT/'work/portal-v6'
read=lambda p:json.loads(p.read_text())
def write(p,v):p.write_text(json.dumps(v,ensure_ascii=False,indent=2)+'\n')
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
excluded={
 'dsh-checkpoint-memory':'声明的宿主范围不支持0.2.1-rc.5，排除。',
 '@kevinsales/dsh-insurance-ops-analyst':'补丁不是 rc.5 支持的操作数组，未注册插件。',
 '@cowwo/dsh-session-info':'补丁引用未安装的 dsh-session-info，插件未激活。',
 '@codefisher798/dsh-file-link-menu':'补丁引用未安装的 dsh-file-link-menu，插件未激活。',
}
storage=W/'storage';storage.mkdir(exist_ok=True)
if not (storage/'.verdaccio-db.json').exists():
 with tarfile.open(E/'baseline-before/registry-storage.tar.gz') as t:
  assert all((m.isfile() or m.isdir()) and not m.name.startswith('/') and '..' not in pathlib.PurePosixPath(m.name).parts for m in t.getmembers())
  t.extractall(storage)
for name in excluded:
 if (storage/name).exists():
  for p in (storage/name).iterdir():
   if p.is_file():p.unlink(missing_ok=True)
  (storage/name).rmdir()
write(E/'legacy-exclusions.json',[{'name':n,'reason':r,'baseline':'0.2.1-rc.5','status':'excluded'} for n,r in excluded.items()])
selected=read(W/'selected.json');deps=read(W/'dependencies-archives.json')
for row in selected+deps:
 archive=ROOT/row.get('archive',str(pathlib.Path('work/portal-v6')/('dependency-archives' if row in deps else 'archives')/row['file']))
 assert sha(archive)==row['sha256'],row['name']
 folder=storage/row['name'];folder.mkdir(parents=True,exist_ok=True);dest=folder/row['file']
 if dest.exists():assert sha(dest)==row['sha256'],'Immutable version conflict'
 else:shutil.copyfile(archive,dest)
 metadata=folder/'package.json';m=read(metadata) if metadata.exists() else {'name':row['name'],'_id':row['name'],'versions':{},'time':{},'users':{},'_uplinks':{},'_distfiles':{},'_attachments':{},'readme':''}
 v=copy.deepcopy(row['manifest']);v['_id']=row['name']+'@'+row['version'];v['dist']={'shasum':hashlib.sha1(dest.read_bytes()).hexdigest(),'integrity':row['integrity'],'tarball':'http://registry:4873/'+row['name']+'/-/'+row['file']}
 if row['version'] in m['versions']:assert m['versions'][row['version']]['dist']['integrity']==row['integrity']
 else:m['versions'][row['version']]=v
 m['dist-tags']={'latest':sorted(m['versions'],key=lambda x:('-' not in x,tuple(int(n) for n in x.split('-')[0].split('.')),x))[-1]}
 m['_attachments'][row['file']]={'shasum':v['dist']['shasum'],'version':row['version']};m['time'][row['version']]='2026-11-11T00:00:00.000Z';m['time']['modified']='2026-11-11T00:00:00.000Z';m['time'].setdefault('created',m['time']['modified']);write(metadata,m)
write(storage/'.verdaccio-db.json',{'list':sorted(read(p)['name'] for p in storage.rglob('package.json')),'secret':''})
records=[]
for p in sorted(storage.rglob('package.json')):
 m=read(p)
 for version,manifest in m['versions'].items():
  file=manifest['dist']['tarball'].split('/')[-1];archive=p.parent/file
  records.append({'name':m['name'],'version':version,'sha256':sha(archive),'bytes':archive.stat().st_size,'archive':str(archive.relative_to(ROOT)),'manifest':manifest})
write(E/'npm-artifacts.json',records)
with tarfile.open(ROOT/'seed/registry-storage.tar.gz','w:gz',compresslevel=1) as t:
 for p in sorted(storage.rglob('*')):
  if p.is_file() and not p.name.startswith('._'):t.add(p,arcname=str(p.relative_to(storage)),recursive=False)
catalog=read(E/'baseline-chinese.json');catalog['plugins']=[p for p in catalog['plugins'] if p['name'] not in excluded and p['name'] not in {r['name'] for r in selected}]
summary='已通过 rc.5 双架构真实 Loader 激活和浏览器模块交付检查；不代表每个界面、工具调用或 LLM 工作流均已验收。'
for p in catalog['plugins']:
 for v in p['versions']:
  v['engines']={'dsh':'0.2.1-rc.5'};v['warehouse'].update({'clientBaseline':'0.2.1-rc.5-kylin.1','architectures':['amd64','arm64'],'requirements':'按插件功能配置本地工具或内网服务；启用前检查所需权限。','verification':{'source':'warehouse-tested','summary':summary}})
for r in selected:
 req='需要 rc.5 客户端；文件操作限用户授权目录。终端和 Git 功能需要目标机提供对应工具。'
 if r['name']=='dsh-sensevoice-intranet':req='随插件携带模型，无需联网下载；启用后点击准备或录音时按需加载。若已启用旧版“语音输入”，请先禁用旧版。'
 catalog['plugins'].append({'name':r['name'],'title':{'zh':r['titleZh'],'en':r['titleZh']},'description':{'zh':r['descriptionZh'],'en':r['descriptionZh']},'license':r['manifest'].get('license','SEE LICENSE IN PACKAGE'),'metadata':{'category':r['category'],'labels':['local-use'],'keywords':[],'sortKeys':{}},'versions':[{'version':r['version'],'publishTimestamp':1794355200,'source':{'type':'npm'},'engines':{'dsh':'0.2.1-rc.5'},'warehouse':{'sha256':r['sha256'],'archiveName':r['file'],'architectures':['amd64','arm64'],'runtimeCondition':'local','clientBaseline':'0.2.1-rc.5-kylin.1','requirements':req,'verification':{'source':'warehouse-tested','summary':summary}}}]})
for key,title in [('office','办公与文件'),('files','文件编辑与预览'),('workflow','工作流程')]:catalog['metadata']['categories'][key]={'title':{'zh':title,'en':title}}
catalog['title']={'zh':'Harness 内网能力市场 v6','en':'Harness 内网能力市场 v6'}
catalog['description']={'zh':'面向 0.2.1-rc.5 的236个插件，全部提供中文说明；双架构验证范围见验收报告。','en':'面向 0.2.1-rc.5 的236个插件，全部提供中文说明；双架构验证范围见验收报告。'}
assert len(catalog['plugins'])==236
write(ROOT/'market/index.template.json',catalog)
skills=[]
for r in read(E/'skills-artifacts.json'):
 source=ROOT/r['source'];m=read(source/'skill.json');assert sha(ROOT/r['archive'])==r['sha256']
 skills.append({k:m[k] for k in ['name','title','description','category','license']})
 skills[-1]['versions']=[{'version':r['version'],'publishTimestamp':1794355200,'sha256':r['sha256'],'bytes':r['bytes'],'warehouse':{'architectures':['amd64','arm64'],'requirements':m['prerequisites'],'runtimeCondition':m['runtimeCondition'],'clientBaseline':'0.2.1-rc.5-kylin.1','preview':(source/'SKILL.md').read_text(),'verification':{'source':'warehouse-tested','summary':'真实 rc.5 Skills 提供器在双架构断网环境发现、加载并读取样例通过；未执行所有 LLM 工作流或外部文档引擎。'}}}]
write(ROOT/'market/skills.json',{'schema':1,'skills':skills})
legacy=[r for r in read(pathlib.Path('/tmp/warehouse-v6/legacy-candidates.json')) if r['name'] not in excluded]
write(pathlib.Path('/tmp/warehouse-v6/legacy-admitted.json'),legacy)
write(pathlib.Path('/tmp/warehouse-v6/admitted.json'),legacy+selected)
print(json.dumps({'plugins':236,'skills':len(skills),'npmVersions':len(records),'seedBytes':(ROOT/'seed/registry-storage.tar.gz').stat().st_size}))
