import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'

const storageModule = fileURLToPath(new URL('../src/linux-portable-storage.ts', import.meta.url))

interface LaunchResult {
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly error: Error | undefined
  readonly stdout: string
  readonly stderr: string
}

function launch(code: string) {
  const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', code], {
    cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, killSignal: 'SIGKILL',
  })
  onTestFinished(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  let stdout = ''
  let stderr = ''
  let error: Error | undefined
  let paused!: () => void
  let stoppedBeforePause!: (error: Error) => void
  const writerPaused = new Promise<void>((resolve, reject) => { paused = resolve; stoppedBeforePause = reject })
  // Only the first process has a controlled writer pause; the second may finish normally without it.
  void writerPaused.catch(() => undefined)
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString()
    if (stdout.includes('WRITER_PAUSED\n')) paused()
  })
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  child.on('error', (failure) => { error = failure })
  const finished = new Promise<LaunchResult>((resolve) => {
    child.on('close', (status, signal) => {
      stoppedBeforePause(new Error(`Portable writer exited before its pause: ${stderr}`))
      resolve({ status, signal, error, stdout, stderr })
    })
  })
  return { writerPaused, finished }
}

it.skipIf(process.platform === 'win32')('shares a complete owner marker across simultaneous first launches before the instance lock', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-portable-concurrency-')))
  onTestFinished(() => { rmSync(directory, { recursive: true, force: true }) })
  const home = join(directory, 'home')
  const applications = join(directory, 'applications')
  const root = join(applications, 'portable-data')
  const release = join(directory, 'release-writer')
  mkdirSync(home, { mode: 0o700 })
  mkdirSync(applications, { mode: 0o700 })
  const options = { packagedLinux: true, compatibilityEnabled: true,
    account: { homedir: home, uid: userInfo().uid }, environment: { DSH_PORTABLE_HOME: root },
    dshHome: join(home, '.dsh'), userData: join(home, '.config', 'deepseek-harness') }
  const prepare = `
    const { prepareLinuxPortableStorage } = await import(${JSON.stringify(storageModule)});
    try {
      const result = prepareLinuxPortableStorage(${JSON.stringify(options)});
      console.log(JSON.stringify({ root: result.root, home: result.environment.DSH_HOME }));
    } catch (error) { console.error(error); process.exitCode = 1; }
  `
  // Pause only between opening and writing the first ownership file. Both launchers use real files;
  // a second process must never observe a half-written marker or reject another valid first launch.
  const first = launch(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFileSync;
    fs.writeFileSync = (...args) => {
      if (typeof args[0] === 'number' && typeof args[1] === 'string'
        && args[1].includes('"purpose":"portable-storage"')) {
        process.stdout.write('WRITER_PAUSED\\n');
        const deadline = Date.now() + 10_000;
        while (!fs.existsSync(${JSON.stringify(release)})) {
          if (Date.now() > deadline) throw new Error('Concurrent launcher did not release the writer');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      return write(...args);
    };
    syncBuiltinESMExports();
    ${prepare}
  `)
  await first.writerPaused
  let second
  try { second = await launch(prepare).finished }
  finally { writeFileSync(release, 'continue', { flag: 'wx' }) }
  const firstResult = await first.finished
  for (const result of [firstResult, second]) {
    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status, result.stderr).toBe(0)
    const line = result.stdout.trim().split('\n').at(-1) ?? ''
    expect(JSON.parse(line)).toEqual({ root, home: join(root, 'harness') })
  }
  expect(JSON.parse(readFileSync(join(root, '.dsh-portable-owner.json'), 'utf8')))
    .toEqual({ version: 1, application: 'deepseek-harness', purpose: 'portable-storage', uid: userInfo().uid })
}, 25_000)
