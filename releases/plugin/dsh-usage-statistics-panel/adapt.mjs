/** Build the offline distribution from the archived upstream package without changing executable bytes. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, readdir, copyFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as tar from 'tar'

const root = path.dirname(fileURLToPath(import.meta.url))
const warehouse = path.resolve(root, '../../plugins/内网插件仓')
const upstream = path.join(warehouse, 'work/portal-v6/archives/dsh-usage-statistics-panel-0.3.4.tgz')
const dependency = path.join(warehouse, 'work/portal-v6/storage/zod/zod-4.6.7.tgz')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const original = new Map()
await tar.t({ file: upstream, onReadEntry(entry) {
  if (entry.type !== 'File') return
  const parts = []
  entry.on('data', data => parts.push(data))
  entry.on('end', () => original.set(entry.path, Buffer.concat(parts)))
} })
const manifest = JSON.parse(original.get('package/package.json'))
assert.equal(manifest.version, '0.3.4')
for (const [name, bytes] of original) {
  if (name === 'package/package.json') continue
  assert.equal(digest(await readFile(path.join(root, name))), digest(bytes), `Changed upstream file: ${name}`)
}
const version = '0.3.4-intranet.1'
manifest.version = version
manifest.dependencies = { zod: '4.6.7' }
manifest.peerDependenciesMeta = Object.fromEntries(Object.keys(manifest.peerDependencies).map(name => [name, { optional: true }]))
// The archive contains release artifacts. Installation must not run a compiler or resolve development tools.
delete manifest.scripts
delete manifest.devDependencies
await writeFile(path.join(root, 'package/package.json'), JSON.stringify(manifest, null, 2) + '\n')
const out = path.resolve(root, '../内网插件/usage-statistics-panel')
await mkdir(out, { recursive: true })
const file = `dsh-usage-statistics-panel-${version}.tgz`
const files = []
async function collect(dir) {
  for (const item of await readdir(path.join(root, dir), { withFileTypes: true })) {
    assert(!item.isSymbolicLink(), `Unexpected link: ${dir}/${item.name}`)
    if (item.isDirectory()) await collect(`${dir}/${item.name}`)
    else files.push(`${dir}/${item.name}`)
  }
}
await collect('package')
assert.equal(files.length, original.size)
await tar.c({ file: path.join(out, file), cwd: root, gzip: true, portable: true, mtime: new Date('2026-11-16T00:00:00Z') }, files.sort())
await copyFile(dependency, path.join(out, 'zod-4.6.7.tgz'))
const archive = await readFile(path.join(out, file))
const dependencyBytes = await readFile(dependency)
const record = {
  name: manifest.name, version, file, sha256: digest(archive), bytes: archive.length,
  upstream: { version: '0.3.4', sha256: digest(await readFile(upstream)) },
  executableFilesUnchanged: ['lib/index.js', 'lib/client.js', 'lib/client-registry.js'].map(file => ({ file, sha256: digest(original.get(`package/${file}`)) })),
  dependencies: [{ name: 'zod', version: '4.6.7', file: 'zod-4.6.7.tgz', sha256: digest(dependencyBytes) }],
}
await writeFile(path.join(root, 'artifact.json'), JSON.stringify(record, null, 2) + '\n')
await writeFile(path.join(out, 'SHA256SUMS'), `${record.sha256}  ${file}\n${digest(dependencyBytes)}  zod-4.6.7.tgz\n`)
console.log(JSON.stringify(record, null, 2))
