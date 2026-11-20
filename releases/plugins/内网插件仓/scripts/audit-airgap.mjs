/** Inventory network references in the exact packages selected by the current offline catalog. */
import { readFile, writeFile, mkdir, access } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as tar from 'tar'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const output = path.join(root, 'reports/airgap-20261116')
await mkdir(output, { recursive: true })
const catalog = JSON.parse(await readFile(path.join(root, 'market/index.template.json')))
const skills = JSON.parse(await readFile(path.join(root, 'market/skills.json')))
const report = []
const network = /(?:https?:\/\/[^\s"'`<>\\)\]}]+|\b(?:fetch|axios|WebSocket|EventSource|importScripts)\s*\(|https?\.(?:get|request)\s*\(|\b(?:curl|wget|git clone|npx|npm install|pip install)\b)/g
for (const plugin of catalog.plugins) {
  const version = plugin.versions[0]
  const candidate = path.join(root, 'work/portal-v6/storage', plugin.name, version.warehouse.archiveName)
  const supplemental = path.resolve(root, '../../plugin/内网插件/usage-statistics-panel', version.warehouse.archiveName)
  let archive = candidate
  try { await access(archive) } catch (error) { if (error.code !== 'ENOENT') throw error; archive = supplemental }
  const bytes = await readFile(archive)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== version.warehouse.sha256) throw new Error(`Catalog digest mismatch: ${plugin.name}`)
  const texts = []
  let manifest
  await tar.t({ file: archive, onReadEntry(entry) {
    if (entry.type !== 'File' || entry.size > 15 * 1024 * 1024 || !/\.(?:md|[cm]?js|tsx?|json|html|css|ya?ml|sh|py)$/i.test(entry.path)) { entry.resume(); return }
    const parts = []
    entry.on('data', bytes => parts.push(bytes))
    entry.on('end', () => {
      const text = Buffer.concat(parts).toString('utf8')
      if (entry.path === 'package/package.json') manifest = JSON.parse(text)
      texts.push({ file: entry.path, text })
    })
  } })
  const references = []
  for (const { file, text } of texts) {
    if (file === 'package/package.json' || /(?:lock|locale).*\.json$/.test(file)) continue
    const seen = new Set()
    for (const match of text.matchAll(network)) {
      const token = match[0]
      if (seen.has(token)) continue
      seen.add(token)
      const start = Math.max(0, match.index - 100)
      references.push({ file, token, snippet: text.slice(start, match.index + token.length + 180).replace(/\s+/g, ' ') })
    }
  }
  const folder = plugin.name.replaceAll('/', '__')
  const selected = texts.filter(item => /(?:README|SKILL|skills\/|prompts\/)/i.test(item.file) || references.some(ref => ref.file === item.file))
  await writeFile(path.join(output, folder + '.json'), JSON.stringify({ manifest, files: selected }, null, 2) + '\n')
  report.push({ name: plugin.name, title: plugin.title.zh, version: version.version, sha256, archive: path.relative(root, archive).replaceAll('\\', '/'), description: plugin.description.zh, references, filesScanned: texts.length })
}
await writeFile(path.join(output, 'plugins.json'), JSON.stringify(report, null, 2) + '\n')
const skillReport = skills.skills.map(skill => ({ name: skill.name, title: skill.title, description: skill.description, versions: skill.versions.map(version => ({ version: version.version, sha256: version.sha256, requirements: version.warehouse.requirements, preview: version.warehouse.preview, networkReferences: [...(version.warehouse.preview ?? '').matchAll(network)].map(match => match[0]) })) }))
await writeFile(path.join(output, 'skills.json'), JSON.stringify(skillReport, null, 2) + '\n')
console.log(JSON.stringify({ plugins: report.length, skills: skillReport.length, pluginsWithReferences: report.filter(item => item.references.length).length }))
