#!/usr/bin/env node
/**
 * Command-line entry for dsh.
 * @module @deepseek-ai/dsh/bin
 */

/* v8 ignore file -- built-bin acceptance exercises this self-executing dispatch. */

import {
  EnterpriseConfigError,
  getDshRuntimeVersion,
  loadLayeredEnv,
  StartupError,
  SystemPolicyError,
} from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { parseDshArgs } from './args.ts'
import { reportStartupFailure } from './startup-diagnostics.ts'
import type { RunProfileOptions } from './profile-boot.ts'

/** Installation-owned dependencies supplied by a packaged CLI launcher. */
export type RunCliOptions = Pick<RunProfileOptions, 'packageManager'> & {
  /** Permit plugin commands for Desktop's existing profile; reserved for its installed carrier. */
  manageDesktopProfile?: boolean
}

/**
 * Run the public dsh command-line interface.
 * @param options - Package runtime and Desktop profile access supplied by the installation.
 * @returns a promise that settles when the selected command mode finishes.
 */
export async function runCli(options: RunCliOptions = {}): Promise<void> {
  const version = getDshRuntimeVersion()
  const { manageDesktopProfile, ...profileOptions } = options
  const invocation = parseDshArgs(process.argv.slice(2), version, manageDesktopProfile)

  switch (invocation.mode) {
    case 'exit':
      process.exitCode = invocation.exitCode
      return
    case 'profile': {
      const { runProfile } = await import('./profile-boot.ts')
      try {
        await runProfile({
          environment: loadLayeredEnv('dsh'),
          profile: invocation.profile,
          fromDefaultProfile: invocation.fromDefaultProfile,
          patchFiles: invocation.patches,
          args: invocation.args,
          ...profileOptions,
        })
      } catch (error) {
        if (error instanceof EnterpriseConfigError) {
          console.error(JSON.stringify({ errorKind: 'enterprise-config', code: error.code, path: error.path, field: error.field }))
          if (invocation.profile === 'web') {
            const { serveEnterpriseConfigError } = await import('./enterprise-error-page.ts')
            await serveEnterpriseConfigError(invocation.args)
          } else {
            process.exitCode = 1
          }
          return
        }
        if (error instanceof SystemPolicyError) {
          process.stderr.write(`${error.message}\n`)
          process.exitCode = 1
          return
        }
        if (!(error instanceof StartupError)) throw error
        await reportStartupFailure(error, { home: resolveDshHome(), version, profile: invocation.profile })
        process.exit(1)
      }
      break
    }
    case 'plugin': {
      const { runPlugin } = await import('./plugin.ts')
      process.exitCode = await runPlugin(invocation.profile, invocation.args, options.packageManager)
      break
    }
    case 'dump-config': {
      const { runDumpConfig } = await import('./dump-config.ts')
      try {
        runDumpConfig(
          invocation.profile,
          invocation.defaultOnly,
          invocation.patches,
          invocation.fromDefaultProfile,
        )
      } catch (error) {
        if (error instanceof SystemPolicyError) {
          process.stderr.write(`${error.message}\n`)
          process.exitCode = 1
          return
        }
        throw error
      }
      break
    }
    case 'dump-config-schema': {
      const { runDumpConfigSchema } = await import('./dump-config-schema.ts')
      try {
        await runDumpConfigSchema(invocation.profile, invocation.patches, invocation.fromDefaultProfile)
      } catch (error) {
        if (error instanceof SystemPolicyError) {
          process.stderr.write(`${error.message}\n`)
          process.exitCode = 1
          return
        }
        throw error
      }
      break
    }
    default:
      invocation satisfies never
      throw new Error(`dsh: unhandled invocation mode ${JSON.stringify(invocation)}`)
  }
}

if (import.meta.main) {
  // npm's command shim starts Node without the workspace launcher's TLS flag.
  if (!process.execArgv.includes('--use-system-ca')) {
    const { getCACertificates, setDefaultCACertificates } = await import('node:tls')
    setDefaultCACertificates([...getCACertificates('default'), ...getCACertificates('system')])
  }
  await runCli()
}
