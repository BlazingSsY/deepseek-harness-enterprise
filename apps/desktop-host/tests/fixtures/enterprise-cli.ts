/** Launch the installed Desktop CLI carrier against an isolated runtime layout. */
const carrier = process.env.DSH_EXAMPLE_MODE === 'lib' ? '../../lib/cli.js' : '../../src/cli.ts'
const { runDesktopCli } = await import(new URL(carrier, import.meta.url).href) as typeof import('../../src/cli.ts')

const [runtimeDir, supportDir, ...args] = process.argv.slice(2)
if (runtimeDir === undefined || supportDir === undefined) throw new Error('Missing Desktop CLI fixture paths')
process.argv = [process.execPath, process.argv[1]!, ...args]
await runDesktopCli(runtimeDir, supportDir)
