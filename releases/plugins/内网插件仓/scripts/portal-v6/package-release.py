#!/usr/bin/env python3
"""Bind actual installation evidence and reread every delivered byte."""
import argparse,hashlib,io,json,re,tarfile
from pathlib import Path
root=Path(__file__).resolve().parents[2];e=root/'evidence/portal-v6'
if (root/'airgap-policy.json').exists():
 raise SystemExit('Legacy v6 evidence does not certify the filtered packages. Validate a new release before packaging; run scripts/verify-airgap.mjs for current content checks.')
read=lambda p:json.loads(p.read_text())
def sha(p):
 h=hashlib.sha256()
 with p.open('rb') as f:
  for b in iter(lambda:f.read(4*1024*1024),b''):h.update(b)
 return h.hexdigest()
p=argparse.ArgumentParser();p.add_argument('arch',choices=['amd64','arm64']);arch=p.parse_args().arch
plugins=read(root/'market/index.template.json')['plugins'];skills=read(e/'skills-artifacts.json');npm=read(e/'npm-artifacts.json')
assert len(plugins)==236 and len(skills)==220 and len(npm)==244
assert len({x['name'] for x in plugins})==236
assert all(all(re.search('[\u3400-\u9fff]',s) for s in x['description'].values()) for x in plugins)
images=read(e/'image-builds.json')['images']
for a in ['amd64','arm64']:
 integration=read(e/f'integration-{a}.json');assert integration['status']=='passed'
 assert integration['npmInstalledPlugins']==236 and integration['downloadsVerified']==456
 assert integration['imageId']==images[a]['id']
 assert integration['seedSha256']==sha(root/'seed/registry-storage.tar.gz')
 assert integration['catalogSha256']==sha(root/'market/index.template.json')
 assert integration['skillsCatalogSha256']==sha(root/'market/skills.json')
 for n,h in integration['sourceSha256'].items():assert sha(root/n)==h,n
 for n,h in images[a]['sourceSha256'].items():assert sha(root/n)==h,n
 results=read(e/f'installed-{a}.json');by={x['name']:x for x in results}
 assert len(results)==len(by)==236
 for item in plugins:
  r=by[item['name']];v=item['versions'][0]
  assert r['status']=='passed' and r['disposed'] and r['version']==v['version'] and r['sha256']==v['warehouse']['sha256'],item['name']
 voice=by['dsh-sensevoice-intranet'];assert all(voice[k] for k in ['noAutomaticWorker','explicitPreparationReady','repeatedTranscription','workerStarted','workerExited'])
 provider=read(e/f'skills-{a}.json');assert provider['status']=='passed' and len(provider['skills'])==220
 for r in provider['skills']:
  assert all(r[k] for k in ['archiveInstalled','discovered','loaded','resourceRead','archiveAccepted'])
  assert any(s['name']==r['name'] and s['sha256']==r['sha256'] for s in skills)
constraints=read(e/'runtime-constraints.json');assert constraints['plugins']==236 and not constraints['mismatches']
upgrade=read(e/'upgrade-v5.json');assert upgrade['status']=='passed' and upgrade['seedSha256']==sha(root/'seed/registry-storage.tar.gz') and upgrade['imageId']==images['arm64']['id']
browser=read(e/'browser-check.json');assert browser['status']=='passed' and browser['plugins']==236 and browser['skills']==220
assert not read(e/'npm-advisories.json')['advisories']
assert not read(e/'secret-pattern-scan.json')['unresolvedHits']
assert 'Infected files: 0' in (e/'clamav-final.log').read_text()
tests=(e/'warehouse-tests.tap').read_text();assert re.search(r'pass 39',tests) and re.search(r'fail 0',tests)
for r in npm+skills:assert sha(root/r['archive'])==r['sha256'],r['archive']
files={n:n for n in ['README.md','内容清单.md','验收报告.md','THIRD_PARTY_NOTICES.md','CONTEXT.md','start.sh','stop.sh','.env.example','compose.yaml','scripts/load-env.sh','scripts/docker-services.sh','scripts/serve-market.mjs','scripts/create-admin.cjs','scripts/init-data.mjs','seed/registry-storage.tar.gz']}
for folder in ['admin','market','config','models','scripts/portal-v6']:
 for item in (root/folder).rglob('*'):
  if item.is_file() and not item.is_symlink() and not any(n.startswith('._') or n in ['node_modules','__pycache__','.DS_Store'] for n in item.parts):files[str(item.relative_to(root))]=str(item.relative_to(root))
for r in skills:
 files[r['archive']]=r['archive']
 for item in (root/r['source']).rglob('*'):
  if item.is_file() and not item.name.startswith('._'):files[str(item.relative_to(root))]=str(item.relative_to(root))
evidence=['npm-artifacts.json','skills-artifacts.json','installed-amd64.json','installed-arm64.json','skills-amd64.json','skills-arm64.json','integration-amd64.json','integration-arm64.json','npm-install-amd64.log','npm-install-arm64.log','legacy-exclusions.json','advisory-exclusions.json','engine-exclusions.json','npm-advisories.json','secret-pattern-scan.json','clamav-final.log','warehouse-tests.tap','image-builds.json','build-amd64.log','build-arm64.log','upgrade-v5.json','runtime-constraints.json','browser-check.json','market-voice.png','market-skills.png']
for n in evidence:files['evidence/portal-v6/'+n]='evidence/portal-v6/'+n
image=images[arch];assert sha(root/image['archive'])==image['sha256'];files[f'images/harness-intranet-registry-{arch}.tar.gz']=image['archive']
env=(root/'.env.example').read_bytes().replace(b'WAREHOUSE_ARCH=amd64',('WAREHOUSE_ARCH='+arch).encode())
hashes={n:sha(root/source) for n,source in files.items()};hashes['.env.example']=hashlib.sha256(env).hexdigest()
admission={'release':'20261111-portal-v6','architecture':arch,'plugins':236,'skills':220,'npmPackageVersions':244,'clientBaseline':'0.2.1-rc.5-kylin.1','checks':'offline npm install; actual packaged Loader; browser module delivery; skill provider; voice inference; archive scans; seed upgrade','unverified':['Physical Kylin hardware and every plugin UI/tool/LLM workflow','Public advisory coverage for local packages and embedded libraries','Actual intranet services and document engines'],'files':hashes}
admissionBytes=(json.dumps(admission,ensure_ascii=False,indent=2)+'\n').encode();hashes['ADMISSION.json']=hashlib.sha256(admissionBytes).hexdigest()
checks=''.join(h+'  '+n+'\n' for n,h in sorted(hashes.items())).encode()
out=root/'交付'/f'harness-offline-warehouse-20261111-portal-v6-linux-{arch}.tar.gz';tmp=out.with_name(out.name+'.partial')
with tarfile.open(tmp,'w:gz',compresslevel=1,format=tarfile.PAX_FORMAT) as t:
 def put(n,data):
  info=tarfile.TarInfo('harness-offline-warehouse/'+n);info.size=len(data);info.mode=0o600 if n=='.env' else 0o644;info.mtime=1794355200;t.addfile(info,io.BytesIO(data))
 for n,source in sorted(files.items()):
  if n=='.env.example':put(n,env);continue
  source=root/source;info=tarfile.TarInfo('harness-offline-warehouse/'+n);info.size=source.stat().st_size;info.mode=0o755 if n.endswith('.sh') else 0o644;info.mtime=1794355200
  with source.open('rb') as f:t.addfile(info,f)
 put('ADMISSION.json',admissionBytes);put('SHA256SUMS',checks);put('.env',env)
tmp.replace(out)
found={}
with tarfile.open(out) as t:
 for m in t:
  assert m.isfile() and m.name.startswith('harness-offline-warehouse/')
  n=m.name.split('/',1)[1];assert n not in found
  h=hashlib.sha256();f=t.extractfile(m)
  for b in iter(lambda:f.read(4*1024*1024),b''):h.update(b)
  found[n]=h.hexdigest()
assert set(found)==set(hashes)|{'SHA256SUMS','.env'}
for n,h in hashes.items():assert found[n]==h,n
assert found['.env']==hashlib.sha256(env).hexdigest()
assert found['SHA256SUMS']==hashlib.sha256(checks).hexdigest()
receipt={'status':'passed','file':out.name,'architecture':arch,'bytes':out.stat().st_size,'sha256':sha(out),'internalFilesVerified':len(found),'plugins':236,'skills':220,'npmPackageVersions':244,'imageId':image['id']}
(out.with_name(out.name+'.sha256')).write_text(receipt['sha256']+'  '+out.name+'\n')
(e/f'delivery-{arch}.json').write_text(json.dumps(receipt,indent=2)+'\n');print(json.dumps(receipt),flush=True)
