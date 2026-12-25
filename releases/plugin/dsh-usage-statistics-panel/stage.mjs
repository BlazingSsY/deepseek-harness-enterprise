/** Add the verified offline package to the local warehouse, preserving its previous seed and catalog. */
import assert from 'node:assert/strict'
import { constants, createReadStream } from 'node:fs'
import { readFile, writeFile, mkdir, copyFile, rename, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as tar from 'tar'

const root = path.dirname(fileURLToPath(import.meta.url))
const warehouse = path.resolve(root, '../../plugins/内网插件仓')
try {
  await readFile(path.join(warehouse, 'airgap-policy.json'))
  throw new Error('This baseline staging script is frozen after airgap filtering. Use the current seed and run scripts/verify-airgap.mjs; replaying the baseline would restore removed skills.')
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
const evidence = path.join(warehouse, 'evidence/usage-panel-20261116')
const baseline = path.join(evidence, 'baseline')
await mkdir(baseline, { recursive: true })
const record = JSON.parse(await readFile(path.join(root, 'artifact.json')))
const verification = JSON.parse(await readFile(path.join(root, 'verification.json')))
assert.equal(verification.sha256, record.sha256)
assert.equal(verification.checks.length, 2)
const readJson = async file => JSON.parse(await readFile(file))
const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n')
async function hashFile(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
for (const file of ['seed/registry-storage.tar.gz', 'market/index.template.json']) {
  const target = path.join(baseline, file)
  await mkdir(path.dirname(target), { recursive: true })
  try { await copyFile(path.join(warehouse, file), target, constants.COPYFILE_EXCL) }
  catch (error) { if (error.code !== 'EEXIST') throw error }
}
async function contents(file) {
  const entries = new Map()
  let database
  await tar.t({ file, onReadEntry(entry) {
    const name = entry.path.replace(/^\.\//, '')
    assert(['File', 'Directory'].includes(entry.type))
    assert(!name.startsWith('/') && !name.includes('..') && !name.includes('\\'))
    if (entry.type !== 'File') return
    assert(!entries.has(name), `Duplicate archive entry: ${name}`)
    const hash = createHash('sha256')
    const parts = []
    entry.on('data', bytes => { hash.update(bytes); if (name === '.verdaccio-db.json') parts.push(bytes) })
    entry.on('end', () => {
      entries.set(name, hash.digest('hex'))
      if (name === '.verdaccio-db.json') database = JSON.parse(Buffer.concat(parts))
    })
  } })
  return { entries, database }
}
const oldSeed = path.join(baseline, 'seed/registry-storage.tar.gz')
const previous = await contents(oldSeed)
assert(!previous.entries.has(`${record.name}/package.json`), 'The preserved baseline already contains this plugin')
const staged = path.join(evidence, 'storage')
await mkdir(staged, { recursive: true })
await tar.x({ file: oldSeed, cwd: staged, strict: true })
const packageDir = path.join(staged, record.name)
await mkdir(packageDir, { recursive: true })
const archive = path.resolve(root, '../内网插件/usage-statistics-panel', record.file)
assert.equal(await hashFile(archive), record.sha256)
await copyFile(archive, path.join(packageDir, record.file))
const bytes = await readFile(archive)
const manifest = await readJson(path.join(root, 'package/package.json'))
const shasum = createHash('sha1').update(bytes).digest('hex')
manifest.dist = { shasum, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`, tarball: `http://registry:4873/${record.name}/-/${record.file}` }
manifest._id = `${record.name}@${record.version}`
const time = '2026-11-16T00:00:00.000Z'
await writeJson(path.join(packageDir, 'package.json'), { name: record.name, _id: record.name, versions: { [record.version]: manifest }, 'dist-tags': { latest: record.version }, time: { created: time, modified: time, [record.version]: time }, users: {}, _uplinks: {}, _distfiles: {}, _attachments: { [record.file]: { shasum, version: record.version } }, readme: '' })
await writeJson(path.join(staged, '.verdaccio-db.json'), { ...previous.database, list: [...new Set([...previous.database.list, record.name])].sort() })
const newSeed = path.join(evidence, 'registry-storage.tar.gz')
await tar.c({ file: newSeed, cwd: staged, gzip: { level: 1 }, portable: true, mtime: new Date(time) }, [...previous.entries.keys(), `${record.name}/package.json`, `${record.name}/${record.file}`].sort().map(name => `./${name}`))
const next = await contents(newSeed)
for (const [name, hash] of previous.entries) if (name !== '.verdaccio-db.json') assert.equal(next.entries.get(name), hash, `Changed baseline bytes: ${name}`)
assert.equal(next.entries.size, previous.entries.size + 2)
assert(next.database.list.includes(record.name))
assert.equal(next.entries.get(`zod/zod-4.6.7.tgz`), record.dependencies[0].sha256)
const catalog = await readJson(path.join(baseline, 'market/index.template.json'))
assert.equal(catalog.plugins.length, 236)
catalog.plugins.push({
  name: record.name,
  title: { zh: '用量统计面板', en: 'Usage statistics panel' },
  description: { zh: '按日或小时查看 Token 用量、缓存命中率、活跃热力图及模型/供应商分布，支持历史回扫和本地持久化。', en: '本地 Token 用量统计，支持趋势、热力图和模型/供应商拆分。' },
  license: 'MIT', metadata: { category: 'development', labels: ['local-use'], keywords: ['token', 'usage', 'statistics'], sortKeys: {} },
  versions: [{ version: record.version, publishTimestamp: Date.parse(time) / 1000, source: { type: 'npm' }, engines: { dsh: '0.2.1-rc.5 || 0.2.2-rc.1' }, warehouse: {
    sha256: record.sha256, archiveName: record.file, architectures: ['amd64', 'arm64'], runtimeCondition: 'local', clientBaseline: '0.2.2-rc.1',
    requirements: '需要宿主 Web、会话持久化与 storageDomain 服务。仅含 JavaScript；Linux amd64/arm64 为分发目标，本次未做麒麟实机测试。',
    verification: { source: 'warehouse-tested', summary: '2026-11-16 Windows x64 / 0.2.2-rc.1：空缓存离线安装、真实存储/HTTP/事件服务、历史回扫、实时累计、重启去重和重建统计通过。前端沿用原包；未做本次 Linux 双架构、交互界面或真实模型验收。' },
  } }],
})
for (const locale of Object.keys(catalog.description)) catalog.description[locale] = '237个插件：236个保留v6原验证记录；用量统计面板为2026-11-16增补，验证范围见各条目。'
await writeJson(path.join(evidence, 'index.template.json'), catalog)
// Publish only after both the catalog and all seed payloads have been checked.
await copyFile(newSeed, path.join(warehouse, 'seed/registry-storage.tar.gz.partial'))
await rename(path.join(warehouse, 'seed/registry-storage.tar.gz.partial'), path.join(warehouse, 'seed/registry-storage.tar.gz'))
await copyFile(path.join(evidence, 'index.template.json'), path.join(warehouse, 'market/index.template.json'))
const csv = ['名称,包名,版本,验证范围', ...catalog.plugins.map(item => [item.title.zh, item.name, item.versions[0].version, item.versions[0].warehouse.verification.summary].map(value => `"${String(value).replaceAll('"', '""')}"`).join(','))].join('\n') + '\n'
await writeFile(path.join(warehouse, 'reports/当前插件清单.csv'), '\ufeff' + csv)
const sourceIndexFile = path.resolve(root, '../目录清单.json')
const sourceIndex = await readJson(sourceIndexFile)
if (!sourceIndex.entries.some(item => item.name === record.name)) {
  sourceIndex.entries.push({ name: record.name, version: record.version, directory: record.name, kind: 'standalone-plugin', archive: `内网插件/usage-statistics-panel/${record.file}`, status: 'windows-x64-offline-host-verified', sha256: record.sha256 })
  sourceIndex.pluginOrModuleDirectories++
  sourceIndex.standalonePluginArchives++
}
sourceIndex.date = '2026-11-16'
await writeJson(sourceIndexFile, sourceIndex)
const report = { date: '2026-11-16', plugins: catalog.plugins.length, skills: 220, npmPackageVersions: 245, package: record, verification, preservedSeedFiles: previous.entries.size - 1, previousSeedSha256: await hashFile(oldSeed), seedSha256: await hashFile(newSeed), catalogSha256: await hashFile(path.join(evidence, 'index.template.json')), historicalReleaseArchivesChanged: false }
await writeJson(path.join(evidence, 'integration.json'), report)
const changed = ['README.md', '内容清单.md', 'THIRD_PARTY_NOTICES.md', 'market/index.template.json', 'seed/registry-storage.tar.gz', 'reports/当前插件清单.csv', 'evidence/usage-panel-20261116/integration.json']
const sumsPath = path.join(warehouse, 'SHA256SUMS')
const sums = new Map((await readFile(sumsPath, 'utf8')).trim().split(/\r?\n/).map(line => [line.slice(66), line.slice(0, 64)]))
for (const file of changed) sums.set(file, await hashFile(path.join(warehouse, file)))
await writeFile(sumsPath, [...sums].sort(([a], [b]) => a.localeCompare(b)).map(([file, hash]) => `${hash}  ${file}\n`).join(''))
assert.equal(path.resolve(staged), path.join(path.resolve(evidence), 'storage'))
assert.equal(path.resolve(newSeed), path.join(path.resolve(evidence), 'registry-storage.tar.gz'))
await rm(staged, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
await rm(newSeed)
console.log(JSON.stringify({ plugins: report.plugins, npmPackageVersions: report.npmPackageVersions, preservedSeedFiles: report.preservedSeedFiles, seedSha256: report.seedSha256 }))
