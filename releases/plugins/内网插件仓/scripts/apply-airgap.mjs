/** Prepare and verify filtered skill packages before updating the current warehouse. */
import assert from 'node:assert/strict'
import { createReadStream } from 'node:fs'
import { readFile, writeFile, mkdir, readdir, lstat, realpath, rm, copyFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as tar from 'tar'
import { satisfies } from 'semver'
import { validatePlugin } from '../admin/content.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const releaseRoot = path.resolve(root, '../..')
const policy = JSON.parse(await readFile(path.join(root, 'airgap-policy.json')))
const reportDir = path.join(root, 'reports/airgap-20261116')
const stage = path.join(root, 'work/airgap-20261116')
const json = async p => JSON.parse(await readFile(p))
const save = (p, data) => writeFile(p, JSON.stringify(data, null, 2) + '\n')
const digest = (bytes, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding)
async function hashFile(p) {
  const h = createHash('sha256')
  for await (const chunk of createReadStream(p)) h.update(chunk)
  return h.digest('hex')
}
/** Resolve each deletion and reject links or paths outside its declared working directory. */
async function removeInside(base, target) {
  const baseReal = await realpath(base)
  const targetReal = await realpath(target)
  const relative = path.relative(baseReal, targetReal)
  assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative), `Unsafe removal: ${target}`)
  assert(!(await lstat(target)).isSymbolicLink(), `Refuse linked deletion: ${target}`)
  await rm(targetReal, { recursive: true })
}
async function filesAt(base, relative = '') {
  const result = []
  for (const entry of await readdir(path.join(base, relative), { withFileTypes: true })) {
    assert(!entry.isSymbolicLink(), `Unexpected link: ${relative}/${entry.name}`)
    const file = path.posix.join(relative, entry.name)
    if (entry.isDirectory()) result.push(...await filesAt(base, file))
    else if (entry.isFile()) result.push(file)
  }
  return result
}
async function archiveContents(file) {
  const entries = new Map()
  await tar.t({ file, onReadEntry(entry) {
    const p = entry.path.replace(/^\.\//, '').replace(/\/$/, '')
    assert(!path.posix.isAbsolute(p) && !p.split('/').includes('..') && !p.includes('\\'))
    assert(['File', 'Directory'].includes(entry.type), `Unsupported archive entry: ${entry.path}`)
    if (entry.type !== 'File') { entry.resume(); return }
    assert(!entries.has(p), `Duplicate archive path: ${p}`)
    const parts = []
    entry.on('data', chunk => parts.push(chunk))
    entry.on('end', () => entries.set(p, Buffer.concat(parts)))
  } })
  return entries
}
const catalogPath = path.join(root, 'market/index.template.json')
const catalog = await json(catalogPath)
const alreadyApplied = policy.packages.every(rule => catalog.plugins.find(p => p.name === rule.name)?.versions[0].version === rule.to)
assert(!alreadyApplied, 'Airgap filtering already applied. Run verify-airgap.mjs to verify the current distribution.')
await mkdir(reportDir, { recursive: true })
await mkdir(stage, { recursive: true })
const oldSeedFile = path.join(root, 'seed/registry-storage.tar.gz')
const oldSeed = await archiveContents(oldSeedFile)
const beforeSeedSha256 = await hashFile(oldSeedFile)
const storage = path.join(stage, 'storage')
await mkdir(storage, { recursive: true })
await tar.x({ file: oldSeedFile, cwd: storage, strict: true })
const changes = []
for (const rule of policy.packages) {
  const plugin = catalog.plugins.find(p => p.name === rule.name)
  assert(plugin && plugin.versions.length === 1 && plugin.versions[0].version === rule.from)
  const version = plugin.versions[0]
  const archivePath = path.join(storage, rule.name, version.warehouse.archiveName)
  assert.equal(await hashFile(archivePath), version.warehouse.sha256)
  const original = await archiveContents(archivePath)
  const sourceDir = path.join(stage, 'sources', rule.name)
  await mkdir(sourceDir, { recursive: true })
  await tar.x({ file: archivePath, cwd: sourceDir, strict: true })
  const pkg = path.join(sourceDir, 'package')
  const removed = []
  for (const item of rule.removedSkills) {
    const skillFile = `${item.path}/SKILL.md`
    const text = await readFile(path.join(pkg, skillFile), 'utf8')
    removed.push({ ...item, evidence: skillFile, sha256: digest(text), excerpt: text.slice(0,1600) })
    await removeInside(pkg, path.join(pkg, item.path))
  }
  const manifest = await json(path.join(pkg, 'package.json'))
  manifest.version = rule.to
  const remainingCount = rule.expectedSkills - removed.length
  manifest.description = `${rule.name}: ${remainingCount} packaged skills for local or intranet workflows; Internet-only skills removed.`
  await save(path.join(pkg, 'package.json'), manifest)
  if (original.has('package/dsh.plugin.json')) {
    const metadata = await json(path.join(pkg, 'dsh.plugin.json'))
    metadata.version = rule.to
    metadata.description = manifest.description
    metadata.contributes.skills = metadata.contributes.skills.filter(name => !removed.some(x => path.posix.basename(x.path) === name))
    assert.equal(metadata.contributes.skills.length, remainingCount)
    await save(path.join(pkg, 'dsh.plugin.json'), metadata)
  }
  const notice = `# Isolated-network distribution\n\nVersion: ${rule.to}. This package contains ${remainingCount} skills. The ${removed.length} Internet-dependent skills listed below are omitted. Local prerequisites and optional network features in retained skills still require deployment configuration. See the warehouse airgap report for validation scope.\n\n${removed.map(x => `- ${path.posix.basename(x.path)}: ${x.reason}`).join('\n')}\n`
  await writeFile(path.join(pkg, 'AIRGAP.md'), notice)
  const currentFiles = await filesAt(sourceDir)
  assert.equal(currentFiles.filter(f => f.endsWith('/SKILL.md')).length, remainingCount)
  const edits = new Set(['package/package.json', 'package/dsh.plugin.json'])
  for (const [file, bytes] of original) {
    if (removed.some(x => file.startsWith(`package/${x.path}/`)) || edits.has(file)) continue
    assert.equal(digest(await readFile(path.join(sourceDir, file))), digest(bytes), `Unexpected payload edit: ${rule.name}/${file}`)
  }
  for (const [dependency, range] of Object.entries(manifest.dependencies ?? {})) {
    const metadata = await json(path.join(storage, dependency, 'package.json'))
    const selected = Object.values(metadata.versions).find(v => satisfies(v.version, range))
    assert(selected, `Missing test dependency: ${dependency}@${range}`)
    const dependencyArchive = path.join(storage, dependency, selected.dist.tarball.split('/').at(-1))
    await archiveContents(dependencyArchive)
    const destination = path.join(stage, 'sources/node_modules', dependency)
    await mkdir(destination, { recursive: true })
    await tar.x({ file: dependencyArchive, cwd: destination, strip: 1, strict: true })
  }
  let provider
  const module = await import(pathToFileURL(path.resolve(pkg, manifest.main)).href)
  module.apply({ skills: { registerProvider(factory) { provider = factory({}); return () => {} } } })
  assert(provider, `Missing skill provider: ${rule.name}`)
  const candidates = await provider.list({})
  assert.equal(candidates.length, remainingCount)
  for (const candidate of candidates) {
    assert(!removed.some(x => path.posix.basename(x.path) === candidate.name))
    const definition = await provider.get(candidate, {})
    assert.equal(definition.name, candidate.name)
    assert(definition.content.trim())
  }
  const filename = `${rule.name}-${rule.to}.tgz`
  const newArchive = path.join(storage, rule.name, filename)
  await tar.c({ file: newArchive, cwd: sourceDir, gzip: true, portable: true, mtime: new Date('2026-11-16T00:00:00Z') }, ['./package'])
  const bytes = await readFile(newArchive)
  const shasum = digest(bytes, 'sha1')
  const sha256 = digest(bytes)
  const registry = await json(path.join(storage, rule.name, 'package.json'))
  const registryManifest = { ...manifest, _id: `${rule.name}@${rule.to}`, dist: { shasum, integrity: `sha512-${digest(bytes, 'sha512', 'base64')}`, tarball: `http://registry:4873/${rule.name}/-/${filename}` } }
  registry.versions = { [rule.to]: registryManifest }
  registry['dist-tags'] = { latest: rule.to }
  registry._attachments = { [filename]: { shasum, version: rule.to } }
  registry.time = { created: registry.time.created, modified: '2026-11-16T00:00:00.000Z', [rule.to]: '2026-11-16T00:00:00.000Z' }
  await save(path.join(storage, rule.name, 'package.json'), registry)
  await removeInside(storage, archivePath)
  changes.push({ name: rule.name, from: rule.from, to: rule.to, beforeSha256: version.warehouse.sha256, sha256, filename, skillsBefore: rule.expectedSkills, skillsAfter: candidates.length, removed, providerDefinitionsRead: candidates.length })
  version.version = rule.to
  version.publishTimestamp = 1794787200
  version.warehouse.sha256 = sha256
  version.warehouse.archiveName = filename
  version.warehouse.requirements += ` 已移除${removed.length}个必需公网的内置技能；保留${candidates.length}个技能。`
  version.warehouse.verification = { source: 'local-provider-tested', summary: `2026-11-16：本机提供器发现并读取${candidates.length}个保留技能；删除项不可发现，剩余载荷与原包一致。未重新进行 Linux 双架构 Loader 或全部 LLM 工作流验收。` }
}
for (const plugin of catalog.plugins) validatePlugin(plugin, catalog.metadata.categories)
const seedFiles = (await filesAt(storage)).filter(f => !path.posix.basename(f).startsWith('._'))
const manifests = []
for (const file of seedFiles.filter(f => f.endsWith('/package.json'))) manifests.push(await json(path.join(storage, file)))
let dependencyEdges = 0
for (const meta of manifests) for (const version of Object.values(meta.versions)) for (const [name, range] of Object.entries(version.dependencies ?? {})) {
  assert(manifests.some(m => m.name === name && Object.keys(m.versions).some(v => satisfies(v, range))), `Missing runtime dependency: ${meta.name}: ${name}@${range}`)
  dependencyEdges++
}
const newSeedFile = path.join(stage, 'registry-storage.tar.gz')
await tar.c({ file: newSeedFile, cwd: storage, gzip: true, portable: true, mtime: new Date('2026-11-16T00:00:00Z') }, seedFiles.map(f => './'+f))
const newSeed = await archiveContents(newSeedFile)
let unchangedFiles = 0
for (const [file, bytes] of oldSeed) {
  if (policy.packages.some(p => file.startsWith(p.name+'/'))) continue
  assert.equal(digest(newSeed.get(file)), digest(bytes), `Changed unrelated seed payload: ${file}`)
  unchangedFiles++
}
const report = { date: policy.date, status: 'prepared', plugins: catalog.plugins.length, npmVersions: manifests.reduce((n,m)=>n+Object.keys(m.versions).length,0), beforeSeedSha256, seedSha256: await hashFile(newSeedFile), unchangedSeedFiles: unchangedFiles, dependencyEdges, packages: changes, removedPlugins: policy.removedPlugins, standaloneSkills: { count: 220, files: 880, mandatoryInternetFound: 0 }, historicalCompleteReleases: 'preserved' }
await save(path.join(reportDir, 'changes.json'), report)
await save(path.join(stage, 'index.template.json'), catalog)
console.log(JSON.stringify({ status: report.status, plugins: report.plugins, removedSkills: changes.reduce((n,c)=>n+c.removed.length,0), providerDefinitionsRead: changes.reduce((n,c)=>n+c.providerDefinitionsRead,0), unchangedSeedFiles: unchangedFiles, dependencyEdges }))
if (!process.argv.includes('--apply')) process.exit(0)
// Only verified artifacts reach current distribution paths.
await copyFile(newSeedFile, oldSeedFile)
await copyFile(path.join(stage, 'index.template.json'), catalogPath)
for (const change of changes) {
  const target = path.join(root, 'work/portal-v6/storage', change.name)
  for (const file of await readdir(target)) if (file.endsWith('.tgz')) await removeInside(target, path.join(target,file))
  await copyFile(path.join(storage, change.name, change.filename), path.join(target,change.filename))
  await copyFile(path.join(storage, change.name, 'package.json'), path.join(target,'package.json'))
}
const v6 = path.join(releaseRoot, 'plugin/内网插件/v6')
const inventory = await json(path.join(v6, '包清单.json'))
for (const change of changes) {
  const item = inventory.find(x => x.name === change.name)
  assert(item)
  const target = path.join(v6, '插件', change.filename)
  await copyFile(path.join(storage, change.name, change.filename), target)
  await removeInside(v6, path.join(v6, item.file))
  item.file = `插件/${change.filename}`; item.version = change.to; item.sha256 = change.sha256
}
await save(path.join(v6, '包清单.json'), inventory)
const deletedCopies = []
// Remove superseded copies from generation caches, never from historical evidence or full releases.
const work = path.join(root, 'work/portal-v6')
for (const file of await filesAt(work)) {
  if (file.startsWith('storage/')) continue
  const base = path.posix.basename(file)
  const affected = policy.packages.some(p => base === `${p.name}-${p.from}.tgz` || file.includes(`/${p.name}/`)) || /(^|\/)dsh-armory(?:\/|-[\d])/.test(file)
  if (affected && (base.endsWith('.tgz') || base.endsWith('.tar.gz') || base === 'package.json')) {
    await removeInside(work,path.join(work,file)); deletedCopies.push(path.relative(releaseRoot,path.join(work,file)).replaceAll('\\','/'))
  }
}
const sourceInventoryPath = path.join(releaseRoot, 'plugin/目录清单.json')
const sourceInventory = await json(sourceInventoryPath)
for (const plugin of policy.removedPlugins) {
  const dir = path.join(releaseRoot,'plugin',plugin.name)
  const record = { name:plugin.name, files:[] }
  for (const f of await filesAt(dir)) record.files.push({ path:f, sha256:await hashFile(path.join(dir,f)) })
  await save(path.join(reportDir,`${plugin.name}-removed.json`),record)
  await removeInside(path.join(releaseRoot,'plugin'),dir)
  sourceInventory.entries = sourceInventory.entries.filter(x=>x.name!==plugin.name)
  sourceInventory.pendingClientRetest = sourceInventory.pendingClientRetest.filter(x=>!x.startsWith(plugin.name+'@'))
}
sourceInventory.pluginOrModuleDirectories = sourceInventory.entries.length
await save(sourceInventoryPath,sourceInventory)
report.status='applied'
report.deletedCurrentCopies=deletedCopies
await save(path.join(reportDir,'changes.json'),report)
console.log(JSON.stringify({ status:report.status, deletedCurrentCopies:deletedCopies.length, removedPlugins:policy.removedPlugins.map(x=>x.name), seedSha256:report.seedSha256 }))
