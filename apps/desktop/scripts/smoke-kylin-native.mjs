#!/usr/bin/env node
/** Native Linux candidate smoke. Run from the checkout; requires apps/web's Playwright. */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { access, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const HOST_ENTRY = '/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'
const pause = milliseconds => new Promise(done => setTimeout(done, milliseconds))
const result = { ok: false, kind: 'native-linux-candidate-smoke', offlineVerified: false,
  networkIsolationVerified: false, hiSiliconHardwareVerified: false, phases: [], cleanup: [] }
let application, output, launcherIdentity, browserIdentity, testHome, dshHome
let outputCreated = false
const hosts = new Map()
const outputTail = []

function redact(value) {
  return String(value)
    .replace(/((?:authorization|cookie|set-cookie)\s*:\s*)[^\r\n]+/gi, '$1<REDACTED>')
    .replace(/\b(Bearer|Basic)\s+[^\s"'<>]+/gi, '$1 <REDACTED>')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1<REDACTED>@')
    .replace(/([?&](?:[\w-]*(?:token|key|secret|password))=)[^&#\s"'<>]+/gi, '$1<REDACTED>')
    .replace(/(["']?[\w-]*(?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}\]]+)/gi, '$1<REDACTED>')
    .replace(/(--[\w-]*(?:api[_-]?key|token|secret|password)\s+)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1<REDACTED>')
    .replace(/\bsk-[\w-]{8,}/gi, '<REDACTED>')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<REDACTED>')
}

function redactArguments(arguments_) {
  let redactNext = false
  return arguments_.map(argument => {
    const sanitized = redactNext ? '<REDACTED>' : redact(argument)
    redactNext = /^--[\w-]*(?:api[_-]?key|token|secret|password)$/i.test(argument)
    return sanitized
  })
}

function check(condition, message) { if (!condition) throw new Error(message) }
async function bounded(operation, milliseconds, label) {
  let timer
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds} ms`)), milliseconds)
    })])
  } finally { clearTimeout(timer) }
}
async function until(read, milliseconds, label) {
  const end = Date.now() + milliseconds
  do {
    const value = await bounded(read(), Math.max(1, end - Date.now()), label)
    if (value) return value
    await pause(100)
  } while (Date.now() < end)
  throw new Error(`${label} timed out after ${milliseconds} ms`)
}

async function identity(pid) {
  try {
    const raw = await readFile(`/proc/${pid}/stat`, 'utf8')
    const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/)
    check(fields[19] !== undefined, `Cannot identify process ${pid}`)
    return { pid: Number(pid), startTime: fields[19], state: fields[0] }
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error.code)) return undefined
    throw error
  }
}
async function sameProcess(expected) {
  const current = await identity(expected.pid)
  return current?.startTime === expected.startTime
}
async function findHosts() {
  const found = []
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      const command = await readFile(`/proc/${name}/cmdline`, 'utf8')
      if (!command.split('\0').some(argument => argument.includes(HOST_ENTRY))) continue
      // Read only candidate Host environments; retain only the exact private-home match, never the dump.
      const environment = await readFile(`/proc/${name}/environ`, 'utf8')
      if (!environment.split('\0').includes(`DSH_HOME=${dshHome}`)) continue
      const current = await identity(Number(name))
      if (current) { found.push(current); hosts.set(`${current.pid}:${current.startTime}`, current) }
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error
    }
  }
  return found
}

async function cleanupProcess(expected) {
  if (!expected || !await sameProcess(expected)) return
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (!await sameProcess(expected)) return
    const attempt = { pid: expected.pid, startTime: expected.startTime, signal }
    result.cleanup.push(attempt)
    try { process.kill(expected.pid, signal) }
    catch (error) { if (error.code !== 'ESRCH') throw error }
    for (let poll = 0; poll < 30 && await sameProcess(expected); poll++) await pause(100)
    attempt.exited = !await sameProcess(expected)
    if (attempt.exited) return
  }
  throw new Error(`Owned process ${expected.pid} did not exit after SIGKILL`)
}

async function main() {
  const options = new Map()
  for (let index = 2; index < process.argv.length; index += 2) {
    check(['--appimage', '--deb', '--out'].includes(process.argv[index]) && process.argv[index + 1],
      'Usage: node smoke-kylin-native.mjs <--appimage final.AppImage | --deb installed.deb> --out <new-output-directory>')
    check(!options.has(process.argv[index]), 'Duplicate option')
    options.set(process.argv[index], process.argv[index + 1])
  }
  check(options.size === 2 && options.has('--out') && (options.has('--appimage') || options.has('--deb')),
    'Exactly one package and --out are required')
  output = resolve(options.get('--out'))
  await mkdir(dirname(output), { recursive: true, mode: 0o700 })
  await mkdir(output, { mode: 0o700 }) // Refuse to overwrite any earlier evidence.
  outputCreated = true
  check(process.platform === 'linux', 'This smoke requires native Linux')
  check(process.getuid() !== 0, 'Run as a non-root desktop user; sandbox bypasses are forbidden')
  check(process.env.DISPLAY?.trim(), 'DISPLAY is required for the X11 candidate smoke')
  const isAppImage = options.has('--appimage')
  const artifact = await realpath(resolve(options.get(isAppImage ? '--appimage' : '--deb')))
  const executable = isAppImage ? artifact : '/opt/DeepSeek Harness/deepseek-harness'
  await access(executable, 1)
  const hash = createHash('sha256')
  for await (const part of createReadStream(artifact)) hash.update(part)
  result.artifact = { path: artifact, sha256: hash.digest('hex'), kind: isAppImage ? 'AppImage' : 'DEB' }
  if (!isAppImage) {
    const archiveVersion = spawnSync('dpkg-deb', ['--field', artifact, 'Version'], { encoding: 'utf8' })
    const installedVersion = spawnSync('dpkg-query', ['--show', '--showformat=${Version}', 'deepseek-harness'], { encoding: 'utf8' })
    check(archiveVersion.status === 0 && installedVersion.status === 0
      && archiveVersion.stdout.trim() === installedVersion.stdout.trim(), 'The installed DEB version differs from the candidate')
    result.installedVersion = installedVersion.stdout.trim()
  }
  result.platform = { os: process.platform, arch: process.arch, uid: process.getuid() }
  testHome = join(output, 'test-home')
  dshHome = join(testHome, 'harness')
  const directories = { HOME: testHome, DSH_HOME: dshHome, DSH_VOICE_HOME: join(testHome, 'voice-home'),
    XDG_CONFIG_HOME: join(testHome, 'config'), XDG_CACHE_HOME: join(testHome, 'cache'),
    XDG_DATA_HOME: join(testHome, 'data'), TMPDIR: join(testHome, 'tmp') }
  for (const path of Object.values(directories)) await mkdir(path, { recursive: true, mode: 0o700 })
  await writeFile(join(dshHome, 'cordis.patch.yml'), '- id: deepseek-account\n  disabled: false\n', { mode: 0o600 })
  result.privateTestHome = testHome // Kept for local diagnosis; never upload its raw application files.
  const environment = { ...directories, PATH: '/usr/local/bin:/usr/bin:/bin',
    USER: userInfo().username, LOGNAME: userInfo().username,
    DSH_LINUX_COMPATIBILITY: 'on', DSH_TELEMETRY_DISABLED: '1',
    DSH_SYSTEM_POLICY_OVERRIDE: join(testHome, 'absent-system-policy.yml'),
    ...isAppImage ? { APPIMAGE_EXTRACT_AND_RUN: '1' } : {} }
  for (const key of ['DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'LANG', 'LC_ALL', 'TZ']) {
    if (process.env[key] !== undefined) environment[key] = process.env[key]
  }
  const installedManifest = resolve(dirname(fileURLToPath(import.meta.url)), '../../web/package.json')
  const manifest = existsSync(installedManifest) ? installedManifest : resolve('apps/web/package.json')
  const { _electron } = createRequire(manifest)('playwright')
  const desktopRequire = createRequire(resolve(dirname(fileURLToPath(import.meta.url)), '../package.json'))
  const { generateAppRunScript } = desktopRequire('app-builder-lib/out/targets/appimage/appImageUtil.js')
  const expectedLauncher = generateAppRunScript({ DesktopFileName: 'deepseek-harness.desktop',
    ExecutableName: 'deepseek-harness', ProductName: 'DeepSeek Harness',
    ProductFilename: 'DeepSeek Harness', ResourceName: 'appimagekit-deepseek-harness' })
  // Match the inherited launcher's probe without changing host policy or adding launch flags.
  const namespaceProbe = spawnSync('unshare', ['-Ur', 'true'], { env: environment, encoding: 'utf8', timeout: 10_000 })
  check(namespaceProbe.signal === null && (!namespaceProbe.error || namespaceProbe.error.code === 'ENOENT'),
    'The user-namespace probe did not complete')
  const expectedFallback = isAppImage && namespaceProbe.status !== 0
  result.sandbox = { automationRequestedSandbox: true, userNamespacesAvailable: namespaceProbe.status === 0,
    namespaceProbeExitCode: namespaceProbe.status, namespaceProbeError: namespaceProbe.error?.code,
    namespaceProbeStderr: redact(namespaceProbe.stderr ?? ''), enforcementVerified: false }
  application = await _electron.launch({ executablePath: executable, chromiumSandbox: true, env: environment, timeout: 60_000 })
  const child = application.process()
  launcherIdentity = await identity(child.pid)
  check(launcherIdentity, 'The launched desktop process disappeared')
  for (const [stream, label] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
    if (!stream) continue
    createInterface({ input: stream }).on('line', line => {
      outputTail.push(`${label}: ${redact(line)}`)
      if (outputTail.length > 60) outputTail.shift()
    })
  }
  result.phases.push(isAppImage ? 'launched-with-stock-appimage-policy' : 'launched-installed-deb')
  const runtime = await application.evaluate(async ({ app }) => {
    await app.whenReady()
    return { pid: process.pid, arch: process.arch, argv: process.argv,
      appImage: process.env.APPIMAGE, appDir: process.env.APPDIR, ozone: app.commandLine.getSwitchValue('ozone-platform'),
      ozoneHint: app.commandLine.getSwitchValue('ozone-platform-hint'), gtkVersion: app.commandLine.getSwitchValue('gtk-version'),
      compatibilityMode: process.env.DSH_LINUX_COMPATIBILITY, isPackaged: app.isPackaged,
      gdkGl: process.env.GDK_GL, noSandbox: app.commandLine.hasSwitch('no-sandbox') }
  })
  browserIdentity = await identity(runtime.pid)
  check(browserIdentity, 'The native Electron main process disappeared')
  const nativeArgv = (await readFile(`/proc/${runtime.pid}/cmdline`, 'utf8')).split('\0').filter(Boolean)
  result.runtime = { ...runtime, argv: redactArguments(runtime.argv),
    nativeArgv: redactArguments(nativeArgv), chromiumSandboxRequested: true }
  if (isAppImage) {
    check(typeof runtime.appDir === 'string', 'The AppImage runtime did not provide APPDIR')
    const launcher = await readFile(join(runtime.appDir, 'AppRun'), 'utf8')
    check(launcher === expectedLauncher, 'The packaged AppRun differs from the pinned builder launcher')
    result.sandbox.launcherSha256 = createHash('sha256').update(launcher).digest('hex')
    check(runtime.appImage === artifact, 'APPIMAGE must retain the original absolute candidate path')
  } else {
    check(runtime.appDir === undefined && runtime.appImage === undefined, 'The installed DEB must not use AppImage storage')
  }
  const entry = await readFile(isAppImage ? join(runtime.appDir, 'deepseek-harness') : executable, 'utf8')
  check(entry === await readFile(new URL('./linux-launcher.sh', import.meta.url), 'utf8'),
    'The installed Linux entry differs from the source launcher')
  result.linuxEntrySha256 = createHash('sha256').update(entry).digest('hex')
  const appRootDir = isAppImage ? runtime.appDir : dirname(executable)
  const enterpriseResourcesDir = join(appRootDir, 'resources', 'runtime', 'enterprise')
  const embeddedConfigPath = join(enterpriseResourcesDir, 'enterprise.json')
  const embeddedConfigStat = await lstat(embeddedConfigPath)
  check(embeddedConfigStat.isFile() && embeddedConfigStat.size > 0,
    'The packaged enterprise configuration resource must be a nonempty regular file')
  result.enterpriseConfig = { embeddedPresent: true, embeddedBytes: embeddedConfigStat.size }
  const embeddedPolicyPath = join(enterpriseResourcesDir, 'policy.yml')
  const embeddedPolicyStat = await lstat(embeddedPolicyPath)
  check(embeddedPolicyStat.isFile() && embeddedPolicyStat.size > 0,
    'The packaged enterprise system policy resource must be a nonempty regular file')
  const embeddedPolicyText = await readFile(embeddedPolicyPath, 'utf8')
  check(embeddedPolicyText.includes('deepseek-account') && embeddedPolicyText.includes('disabled: true'),
    'The packaged enterprise system policy resource must lock deepseek-account disabled')
  result.systemPolicy = { embeddedPresent: true, embeddedBytes: embeddedPolicyStat.size }
  const nativeNoSandbox = nativeArgv.some(arg => /^--no-sandbox(?:=|$)/.test(arg))
  result.sandbox.processSandboxDisabled = runtime.noSandbox
  check(runtime.noSandbox === expectedFallback && nativeNoSandbox === expectedFallback,
    'The actual sandbox flag does not match the package launch policy')
  check(nativeArgv.includes('--ozone-platform=x11') && nativeArgv.includes('--disable-gpu'),
    'Compatibility graphics switches must reach Electron before native initialization')
  check(runtime.ozone === 'x11', 'Compatibility did not select the X11 Ozone backend')
  check(runtime.gdkGl === 'disable', 'Compatibility did not disable the GTK GL probe')

  // firstWindow() may be the initially hidden main window; wait for a real visible native window.
  const visible = await until(async () => {
    await findHosts()
    for (const page of application.windows()) {
      if (page.isClosed()) continue
      const window = await application.browserWindow(page)
      const state = await window.evaluate(win => ({ visible: win.isVisible(), destroyed: win.isDestroyed(),
        resizable: win.isResizable(), id: win.id }))
      const url = new URL(page.url())
      if (state.visible && !state.destroyed) {
        // Current Kylin builds skip onboarding. If it appears, use its real UI without credentials.
        if (url.protocol === 'file:' && url.pathname.endsWith('/renderer/welcome.html')) {
          if (!await page.locator('#skip-key').isVisible()) {
            await page.locator('#api-key').click({ timeout: 10_000 })
          }
          await page.locator('#skip-key').click({ timeout: 10_000 })
          result.phases.push('welcome-skipped-through-ui')
        } else if (state.resizable && url.protocol === 'dsh-app:' && url.hostname === 'app') {
          return { page, window, id: state.id }
        }
      }
      await window.dispose()
    }
    return undefined
  }, 60_000, 'Visible application BrowserWindow')
  await visible.page.waitForFunction(() => document.readyState === 'complete'
    && document.body?.childElementCount > 0 && document.body.getBoundingClientRect().width > 0, undefined, { timeout: 30_000 })
  const signinGate = visible.page.locator(
    '[data-enterprise-signin-gate], [role="dialog"][aria-modal="true"]:has(input[autocomplete="username"]):has(input[autocomplete="current-password"])',
  ).first()
  const conversation = visible.page.locator('[data-conversation-content]').first()
  const newSession = visible.page.locator('button[aria-keyshortcuts="Control+N"]').first()
  const readyPhase = await until(async () => {
    if (await signinGate.isVisible()) {
      const hasCustomGate = await visible.page.locator('[data-enterprise-signin-gate]').count() > 0
      const rootInert = await visible.page.evaluate(() => document.getElementById('root')?.inert === true)
      if (hasCustomGate || rootInert) return 'enterprise-signin-gate-ready'
    }
    if (await conversation.isVisible() && await newSession.isVisible()) {
      return 'workspace-conversation-and-new-session-ready'
    }
    return undefined
  }, 30_000, 'Visible enterprise sign-in gate or workspace')
  result.phases.push(readyPhase)
  const sandbox = await visible.window.evaluate(win => win.webContents.getLastWebPreferences().sandbox)
  check(sandbox === true, 'The visible renderer does not request sandboxing')
  result.sandbox.rendererSandboxPreference = sandbox
  await visible.window.evaluate(win => { if (win.isMaximized()) win.unmaximize() })
  const initial = await visible.window.evaluate(win => win.getContentSize())
  result.window = { id: visible.id, rendererSandboxPreference: sandbox, resizes: [] }
  for (const delta of [48, 96, 0]) {
    await visible.window.evaluate((win, size) => win.setContentSize(size[0], size[1]), [initial[0] + delta, initial[1] + delta])
    const expected = await visible.window.evaluate(win => win.getContentSize())
    await visible.page.waitForFunction(size => innerWidth === size[0] && innerHeight === size[1], expected, { timeout: 10_000 })
    const frame = await bounded(visible.page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => {
      done({ width: innerWidth, height: innerHeight, readyState: document.readyState,
        bodyChildren: document.body.childElementCount })
    })))), 10_000, 'Renderer animation frame')
    const png = await visible.page.screenshot({ timeout: 10_000 })
    check(png.length > 100 && png.subarray(1, 4).toString() === 'PNG', 'The renderer did not produce a PNG frame')
    result.window.resizes.push({ ...frame, pngBytes: png.length, pngSha256: createHash('sha256').update(png).digest('hex') })
  }
  check(new Set(result.window.resizes.map(frame => `${frame.width}:${frame.height}`)).size === 3,
    'The visible renderer did not respond to all three native resizes')
  result.gpu = await until(async () => {
    const status = await application.evaluate(({ app }) => app.getGPUFeatureStatus())
    return typeof status.gpu_compositing === 'string' && status.gpu_compositing ? status : undefined
  }, 15_000, 'GPU feature status')
  check(/^(?:disabled|unavailable)/.test(result.gpu.gpu_compositing), 'GPU compositing is enabled or its state is unknown')
  const activeHosts = await until(async () => {
    const found = await findHosts()
    return found.length > 0 ? found : undefined
  }, 30_000, 'Private-home Desktop Host')
  const hostEnvironment = (await readFile(`/proc/${activeHosts[0].pid}/environ`, 'utf8')).split('\0')
  check(hostEnvironment.includes(`DSH_DESKTOP_SYSTEM_POLICY=${embeddedPolicyPath}`),
    'The running Desktop Host did not receive DSH_DESKTOP_SYSTEM_POLICY')
  const runtimeEntry = isAppImage ? join(appRootDir, 'deepseek-harness') : executable
  const cliEntry = join(appRootDir, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
  const dump = spawnSync(runtimeEntry, ['--expose-internals', cliEntry, '--profile', 'desktop', '--dump-config'], {
    env: { ...environment, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 30_000,
  })
  check(dump.status === 0 && !dump.error, `Packaged desktop dump-config failed: ${redact(dump.stderr ?? '')}`)
  check(dump.stdout.includes('# source: embedded') && dump.stdout.includes(`# sourcePath: ${embeddedPolicyPath}`),
    'Packaged desktop profile dump-config did not apply embedded policy.yml')
  const hasEnabledDeepseekAccount = dump.stdout
    .split(/\r?\n(?=- )/u)
    .some(block => /\bid:\s*['"]?deepseek-account['"]?\b/u.test(block) && !/\bdisabled:\s*true\b/u.test(block))
  check(!hasEnabledDeepseekAccount,
    'Packaged desktop profile must keep deepseek-account disabled despite user cordis.patch.yml override')
  result.systemPolicy.hostPolicyApplied = true
  result.phases.push('visible-renderer-resized-and-gpu-compositing-disabled')
  await visible.window.dispose()
  await bounded(application.close(), 30_000, 'Normal Electron close')
  application = undefined
  await until(async () => {
    const matching = await findHosts()
    const stillPresent = await Promise.all([...hosts.values()].map(sameProcess))
    return matching.length === 0 && !stillPresent.some(Boolean) && !await sameProcess(browserIdentity)
  }, 15_000, 'Desktop Host exit after normal close')
  result.hosts = [...hosts.values()].map(({ pid, startTime }) => ({ pid, startTime, exited: true }))
  result.phases.push('normal-close-and-host-exit-confirmed')
  result.ok = true
}

try { await bounded(main(), 300_000, 'Native desktop smoke') }
catch (error) { result.error = redact(error.stack ?? error.message ?? error); process.exitCode = 1 }
finally {
  if (application) {
    try { await bounded(application.close(), 5_000, 'Failure cleanup close') }
    catch (error) { result.cleanup.push({ closeError: redact(error.message) }) }
  }
  if (!result.ok) {
    for (const target of [browserIdentity, launcherIdentity, ...hosts.values()]) {
      try { await cleanupProcess(target) }
      catch (error) { result.cleanup.push({ error: redact(error.message) }) }
    }
  }
  result.outputTail = outputTail
  result.hosts ??= [...hosts.values()].map(({ pid, startTime }) => ({ pid, startTime }))
  result.limitations = ['Network access was not isolated; offline operation was not independently verified.',
    'OS sandbox enforcement is not verified; the unchanged AppRun can disable it when user namespaces are unavailable.',
    'This smoke does not establish a HiSilicon driver fix or microphone/model correctness.',
    'Only result.json is sanitized; do not upload the retained private test-home directory.']
  const json = JSON.stringify(result, (_key, value) => typeof value === 'string' ? redact(value) : value, 2) + '\n'
  if (outputCreated) {
    try { await writeFile(join(output, 'result.json'), json, { mode: 0o600, flag: 'wx' }) }
    catch (error) { process.exitCode = 1; process.stderr.write(`${redact(error.message)}\n`) }
  }
  process.stdout.write(json)
}
