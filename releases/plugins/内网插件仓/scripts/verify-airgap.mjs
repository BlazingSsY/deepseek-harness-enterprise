/** Check current catalogs, seed payloads, dependency closure, and excluded skill paths without network access. */
import assert from 'node:assert/strict'
import { readFile, writeFile, access } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as tar from 'tar'
import { satisfies } from 'semver'
import { validatePlugin, validateSkills } from '../admin/content.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const releaseRoot = path.resolve(root, '../..')
const policy = JSON.parse(await readFile(path.join(root, 'airgap-policy.json')))
const catalog = JSON.parse(await readFile(path.join(root, 'market/index.template.json')))
for (const rule of policy.packages) assert.equal(catalog.plugins.find(p=>p.name===rule.name)?.versions[0]?.version,rule.to,`Missing filtered catalog package: ${rule.name}`)
const digest = (data, alg = 'sha256', encoding = 'hex') => createHash(alg).update(data).digest(encoding)
async function entries(bytes) {
  const result = new Map()
  await new Promise((resolve,reject) => {
    const parser = new tar.Parser({ onReadEntry(entry) {
      const name = entry.path.replace(/^\.\//,'').replace(/\/$/,'')
      assert(!name.startsWith('/') && !name.includes('\\') && !name.split('/').includes('..'))
      if (entry.type !== 'File') { entry.resume(); return }
      assert(!result.has(name), `Duplicate entry: ${name}`)
      const chunks = []
      entry.on('data', b=>chunks.push(b))
      entry.on('end', ()=>result.set(name,Buffer.concat(chunks)))
    } })
    parser.on('error',reject)
    parser.on('end',resolve)
    parser.end(bytes)
  })
  return result
}
function validateFilteredPackage(rule, files) {
  const manifest = JSON.parse(files.get('package/package.json'))
  assert.equal(manifest.version,rule.to,`${rule.name}: superseded version`)
  for (const item of rule.removedSkills) {
    assert(![...files.keys()].some(f=>f.startsWith(`package/${item.path}/`)),`Excluded skill remains: ${item.path}`)
  }
  assert.equal([...files.keys()].filter(f=>f.endsWith('/SKILL.md')).length,rule.expectedSkills-rule.removedSkills.length)
  if (files.has('package/dsh.plugin.json')) {
    const metadata = JSON.parse(files.get('package/dsh.plugin.json'))
    assert.equal(metadata.version,rule.to)
    assert.equal(metadata.contributes.skills.length,rule.expectedSkills-rule.removedSkills.length)
    for (const item of rule.removedSkills) assert(!metadata.contributes.skills.includes(path.posix.basename(item.path)))
  }
}
const seedBytes = await readFile(path.join(root,'seed/registry-storage.tar.gz'))
const seed = await entries(seedBytes)
const registry = new Map()
for (const [file,bytes] of seed) if (file.endsWith('/package.json')) {
  const metadata = JSON.parse(bytes)
  assert.equal(file,`${metadata.name}/package.json`)
  registry.set(metadata.name,metadata)
}
const database = JSON.parse(seed.get('.verdaccio-db.json'))
assert.deepEqual([...database.list].sort(),[...registry.keys()].sort())
let npmVersions=0, dependencyEdges=0, regressionRejections=0
const expectedSeedFiles=new Set(['.verdaccio-db.json'])
for (const meta of registry.values()) {
  expectedSeedFiles.add(`${meta.name}/package.json`)
  for (const manifest of Object.values(meta.versions)) {
    npmVersions++
    const filename=manifest.dist.tarball.split('/').at(-1)
    expectedSeedFiles.add(`${meta.name}/${filename}`)
    const bytes=seed.get(`${meta.name}/${filename}`)
    assert(bytes,`Missing tarball: ${meta.name}`)
    assert.equal(digest(bytes,'sha512','base64'),manifest.dist.integrity.slice('sha512-'.length))
    assert.equal(digest(bytes,'sha1'),manifest.dist.shasum)
    for (const [name,range] of Object.entries(manifest.dependencies??{})) {
      assert(registry.has(name) && Object.keys(registry.get(name).versions).some(v=>satisfies(v,range)),`Missing dependency: ${meta.name}: ${name}@${range}`)
      dependencyEdges++
    }
  }
}
assert.deepEqual([...seed.keys()].sort(),[...expectedSeedFiles].sort(),'Unregistered or superseded seed files')
const standaloneInventory = JSON.parse(await readFile(path.join(releaseRoot,'plugin/内网插件/v6/包清单.json')))
for (const plugin of catalog.plugins) {
  validatePlugin(plugin,catalog.metadata.categories)
  assert(!policy.removedPlugins.some(p=>p.name===plugin.name))
  for (const version of plugin.versions) {
    const meta=registry.get(plugin.name)
    assert(meta?.versions[version.version],`Missing catalog version: ${plugin.name}`)
    const bytes=seed.get(`${plugin.name}/${version.warehouse.archiveName}`)
    assert.equal(digest(bytes),version.warehouse.sha256)
    const payload=await entries(bytes)
    const manifest=JSON.parse(payload.get('package/package.json'))
    assert.equal(manifest.name,plugin.name)
    assert.equal(manifest.version,version.version)
    const rule=policy.packages.find(p=>p.name===plugin.name)
    if (rule) {
      validateFilteredPackage(rule,payload)
      const source = path.join(releaseRoot,'plugin',rule.name)
      for (const [file,body] of payload) assert.equal(digest(await readFile(path.join(source,file))),digest(body),`Source differs from archive: ${rule.name}/${file}`)
      for (const item of rule.removedSkills) await assert.rejects(access(path.join(source,'package',item.path)),{code:'ENOENT'})
      assert.deepEqual(Object.keys(meta.versions),[rule.to])
      const standalone=standaloneInventory.find(p=>p.name===plugin.name)
      assert.equal(standalone.version,rule.to)
      assert.equal(digest(await readFile(path.join(releaseRoot,'plugin/内网插件/v6',standalone.file))),version.warehouse.sha256)
      assert.equal(digest(await readFile(path.join(root,'work/portal-v6/storage',plugin.name,version.warehouse.archiveName))),version.warehouse.sha256)
      // Reintroducing a removed skill or the upstream version must fail this gate.
      const restored=new Map(payload)
      restored.set(`package/${rule.removedSkills[0].path}/SKILL.md`,Buffer.from('restored'))
      assert.throws(()=>validateFilteredPackage(rule,restored),/Excluded skill remains/)
      const stale=new Map(payload)
      stale.set('package/package.json',Buffer.from(JSON.stringify({...manifest,version:rule.from})))
      assert.throws(()=>validateFilteredPackage(rule,stale),/superseded version/)
      regressionRejections+=2
    }
  }
}
for (const plugin of policy.removedPlugins) {
  assert(!registry.has(plugin.name))
  await assert.rejects(access(path.join(releaseRoot,'plugin',plugin.name)),{code:'ENOENT'})
}
const skills=validateSkills(JSON.parse(await readFile(path.join(root,'market/skills.json'))))
let skillFiles=0
for (const skill of skills.skills) for (const version of skill.versions) {
  const bytes=await readFile(path.join(root,'skills/packages',version.sha256+'.tar.gz'))
  assert.equal(digest(bytes),version.sha256)
  const payload=await entries(bytes)
  skillFiles+=payload.size
  for (const [file,body] of payload) assert(!/https?:\/\/|\b(?:fetch|curl|wget|WebSearch|WebFetch|web_search)\b/.test(body.toString()),`Review new standalone network reference: ${skill.name}/${file}`)
}
const changes=JSON.parse(await readFile(path.join(root,'reports/airgap-20261116/changes.json')))
assert.equal(digest(seedBytes),changes.seedSha256)
const report={status:'passed',plugins:catalog.plugins.length,npmVersions,dependencyEdges,standaloneSkills:skills.skills.length,standaloneSkillFiles:skillFiles,filteredPackages:policy.packages.length,removedEmbeddedSkills:policy.packages.reduce((n,p)=>n+p.removedSkills.length,0),regressionRejections,seedSha256:digest(seedBytes),scope:'Catalog, archive integrity, excluded paths, dependency closure; provider discovery/read evidence is in changes.json. No complete Linux/ARM64 GUI or LLM workflow certification.'}
await writeFile(path.join(root,'reports/airgap-20261116/verification.json'),JSON.stringify(report,null,2)+'\n')
console.log(JSON.stringify(report))
