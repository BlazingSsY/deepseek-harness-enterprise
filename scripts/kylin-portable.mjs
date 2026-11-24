/** Portable folder archive that ships the final Kylin AppImage with a double-click launcher and icon. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { create, list } from 'tar'

const TEMPLATES = new URL('../apps/desktop/scripts/portable/', import.meta.url)
const APPIMAGE_NAME = /^deepseek-harness-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-(x86_64|arm64)\.AppImage$/u
const PLACEHOLDER = /@[A-Z]+@/u

/** Folder shortcut filename shown by Linux file managers. */
export const KYLIN_PORTABLE_ENTRY = 'DeepSeek Harness.desktop'

/** Icon name installed under the user's hicolor theme by the launcher. */
export const KYLIN_PORTABLE_ICON = 'deepseek-harness-portable.png'

/**
 * Resolve the archive name and exact entry list for one final AppImage.
 * @param {string} appImageName Basename produced by the Kylin packager.
 * @returns {{ archive: string, folder: string, version: string, arch: string, entries: Array<{ path: string, type: 'Directory' | 'File', mode: number }> }}
 *   Archive basename, top-level folder, and entries in archive order; other names fail.
 */
export function kylinPortableLayout(appImageName) {
  const match = APPIMAGE_NAME.exec(appImageName)
  if (match === null) throw new Error(`Kylin portable: unsupported AppImage name: ${appImageName}`)
  const folder = appImageName.slice(0, -'.AppImage'.length)
  return {
    archive: `${appImageName}.tar.gz`, folder, version: match[1], arch: match[2],
    entries: [
      { path: folder, type: 'Directory', mode: 0o755 },
      { path: `${folder}/.launcher`, type: 'Directory', mode: 0o755 },
      { path: `${folder}/.launcher/deepseek-harness.png`, type: 'File', mode: 0o644 },
      { path: `${folder}/.launcher/launch.sh`, type: 'File', mode: 0o755 },
      { path: `${folder}/${KYLIN_PORTABLE_ENTRY}`, type: 'File', mode: 0o755 },
      { path: `${folder}/README.txt`, type: 'File', mode: 0o644 },
      { path: `${folder}/${appImageName}`, type: 'File', mode: 0o755 },
    ],
  }
}

async function template(name, values) {
  let text = await readFile(new URL(name, TEMPLATES), 'utf8')
  for (const [key, value] of Object.entries(values)) text = text.replaceAll(`@${key}@`, value)
  if (PLACEHOLDER.test(text)) throw new Error(`Kylin portable: unresolved placeholder in ${name}`)
  return text
}

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

/**
 * Write `<AppImage>.tar.gz` beside the AppImage, replacing an earlier archive of the same name.
 * Entry order, modes, and timestamps are fixed; owner and host metadata are omitted.
 * @param {string} directory Artifact directory that contains the AppImage.
 * @param {string} appImageName AppImage basename.
 * @param {Date} mtime Timestamp written to every entry.
 * @returns {Promise<string>} Archive basename.
 */
export async function createKylinPortableArchive(directory, appImageName, mtime) {
  const layout = kylinPortableLayout(appImageName)
  const staging = await mkdtemp(join(tmpdir(), 'dsh-kylin-portable-'))
  try {
    const root = join(staging, layout.folder)
    await mkdir(join(root, '.launcher'), { recursive: true })
    await copyFile(new URL('deepseek-harness.png', TEMPLATES), join(root, '.launcher/deepseek-harness.png'))
    await writeFile(join(root, '.launcher/launch.sh'), await template('launch.sh', { APPIMAGE: appImageName }))
    await writeFile(join(root, KYLIN_PORTABLE_ENTRY), await template('entry.desktop', {}))
    await writeFile(join(root, 'README.txt'), await template('README.txt', { VERSION: layout.version, ARCH: layout.arch }))
    await copyFile(join(directory, appImageName), join(root, appImageName))
    for (const entry of layout.entries) await chmod(join(staging, entry.path), entry.mode)
    const archive = join(directory, layout.archive)
    await rm(archive, { force: true })
    await create({ file: archive, cwd: staging, gzip: { level: 6 }, portable: true, mtime, noDirRecurse: true, strict: true },
      layout.entries.map(entry => entry.path))
    return layout.archive
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

/**
 * Require the archive to contain exactly the portable layout and the AppImage bytes beside it.
 * @param {string} directory Artifact directory that contains both files.
 * @param {string} appImageName AppImage basename.
 * @returns {Promise<void>} Extra, missing, reordered, linked, or differently permissioned entries and AppImage differences throw.
 */
export async function verifyKylinPortableArchive(directory, appImageName) {
  const layout = kylinPortableLayout(appImageName)
  const appImagePath = `${layout.folder}/${appImageName}`
  const seen = []
  let archived
  await list({
    file: join(directory, layout.archive), strict: true,
    onReadEntry(entry) {
      const path = entry.path.replace(/\/$/u, '')
      seen.push({ path, type: entry.type, mode: (entry.mode ?? 0) & 0o7777 })
      if (path !== appImagePath) return
      const hash = createHash('sha256')
      entry.on('data', bytes => hash.update(bytes))
      archived = new Promise(resolve => entry.on('end', () => resolve(hash.digest('hex'))))
    },
  })
  if (JSON.stringify(seen) !== JSON.stringify(layout.entries)) {
    throw new Error(`Kylin portable: ${layout.archive} entries do not match the portable layout`)
  }
  if (await archived !== await sha256(join(directory, appImageName))) {
    throw new Error(`Kylin portable: ${layout.archive} does not contain the final AppImage bytes`)
  }
}

/**
 * Extract the archive with the host `tar` and start its launcher once with the given AppImage arguments.
 * The launcher writes its icon below a temporary XDG data home.
 * @param {string} directory Artifact directory that contains the archive.
 * @param {string} appImageName AppImage basename.
 * @param {readonly string[]} args Arguments forwarded to the AppImage.
 * @returns {Promise<string>} AppImage standard output; a failed launch, missing icon, or unchanged shortcut icon throws.
 */
export async function smokeKylinPortableArchive(directory, appImageName, args) {
  const layout = kylinPortableLayout(appImageName)
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-kylin-portable-smoke-'))
  try {
    const extracted = spawnSync('tar', ['-xzf', join(directory, layout.archive), '-C', temporary], { encoding: 'utf8' })
    if (extracted.error !== undefined) throw extracted.error
    if (extracted.status !== 0) throw new Error(`Kylin portable: tar could not extract ${layout.archive}: ${extracted.stderr}`)
    const root = join(temporary, layout.folder)
    const data = join(temporary, 'data')
    const result = spawnSync('sh', [join(root, '.launcher/launch.sh'), ...args], {
      encoding: 'utf8', env: { ...process.env, XDG_DATA_HOME: data },
    })
    if (result.error !== undefined) throw result.error
    if (result.status !== 0 || result.signal !== null) {
      throw new Error(`Kylin portable: launcher failed (${String(result.status ?? result.signal)}): ${result.stderr}`)
    }
    const icon = join(data, 'icons/hicolor/256x256/apps', KYLIN_PORTABLE_ICON)
    if (!(await stat(icon)).isFile()) throw new Error('Kylin portable: launcher did not install the icon')
    const entry = await readFile(join(root, KYLIN_PORTABLE_ENTRY), 'utf8')
    if (!entry.split('\n').includes(`Icon=${icon}`)) throw new Error('Kylin portable: launcher did not point the shortcut at the icon')
    return result.stdout
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
