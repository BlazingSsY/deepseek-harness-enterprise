/** Native desktop file operations after verification through the Host filesystem. */
import { hostname } from 'node:os'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import { canOpenNativePath, nativeFileManager, nativeFileApplications, openNativeFileApplication, openNativeAssociatedPath, revealNativePath } from '@deepseek-ai/dsh-native-command'
import type { NativeFileApplication } from '@deepseek-ai/dsh-native-command/types'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { DesktopFileOpenRequest, DesktopFileOpenValue } from './types.ts'

/**
 * Read the hosted workspace fence root from the process environment.
 * @returns the trimmed non-empty `DSH_WORKSPACE_ROOT` path, or `undefined` outside hosted mode.
 */
export function hostedWorkspaceRoot(): string | undefined {
  const raw = process.env['DSH_WORKSPACE_ROOT']?.trim()
  return raw === undefined || raw === '' ? undefined : raw
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Verified file-opening actions on the serving desktop. */
    desktopFiles: DesktopFiles
  }
}

/** Host integrations replaceable by direct unit tests. */
export interface DesktopFileIntegrations {
  /** Native default-application handoff. */
  readonly openPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native file-association query. */
  readonly fileApplications?: typeof nativeFileApplications
  /** Explicit registered-application handoff. */
  readonly openFileApplication?: typeof openNativeFileApplication
  /** Native file-manager handoff. */
  readonly revealPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native handoff availability probe. */
  readonly canOpenPath?: () => boolean
}

/** Verified open, reveal, and file-association queries on the Host desktop. */
export class DesktopFiles extends TypertRemoteService {
  static inject = ['fs']

  private readonly openPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly fileApplications: typeof nativeFileApplications
  private readonly openFileApplication: typeof openNativeFileApplication
  private readonly revealPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly canOpenPath: () => boolean

  /**
   * @param ctx - Host context carrying the composed filesystem.
   * @param config - optional deployment override for desktop opener detection.
   * @param internals - native command implementations.
   */
  constructor(ctx: Context, config: { readonly nativeOpen?: boolean }, internals: DesktopFileIntegrations = {}) {
    super(ctx, 'desktopFiles')
    this.fileApplications = internals.fileApplications ?? nativeFileApplications
    this.openFileApplication = internals.openFileApplication ?? openNativeFileApplication
    this.openPath = internals.openPath ?? openNativeAssociatedPath
    this.revealPath = internals.revealPath ?? revealNativePath
    this.canOpenPath = internals.canOpenPath
      ?? (() => config.nativeOpen ?? (internals.openPath !== undefined || canOpenNativePath()))
  }

  /**
   * Report whether this deployment can hand a Host path to a native desktop.
   * @returns true when the matching open operation is available.
   */
  @Remote
  canOpen(): boolean {
    return hostedWorkspaceRoot() === undefined && this.canOpenPath()
  }

  /**
   * Describe the serving desktop for authenticated file-action routes.
   * @returns Host name, configured availability, and platform-specific file-manager behavior.
   */
  hostDesktop(): { name: string; available: boolean; fileManager: 'finder' | 'explorer' | 'directory' | null } {
    const fileManager = nativeFileManager()
    const available = hostedWorkspaceRoot() === undefined && fileManager !== null && this.canOpenPath()
    return { name: hostname(), available, fileManager }
  }

  /**
   * Verify one path through the composed filesystem and open it on the Host desktop.
   * @param request - Host path, already resolved by a Session-aware caller, and the requested action.
   * @param signal - caller lifetime; abort terminates the native command.
   * @returns confirmation after the native opener accepts the path.
   * @throws RemoteError when the request is invalid, forbidden, has no verified Host mapping, is cancelled, or the opener fails.
   */
  @Remote
  async open(
    request: DesktopFileOpenRequest,
    signal: AbortSignal,
  ): Promise<DesktopFileOpenValue> {
    if (hostedWorkspaceRoot() !== undefined) {
      throw new RemoteError(
        'desktop-file/forbidden',
        'desktop file opening is disabled in hosted web mode',
        { path: request.path },
      )
    }
    if (!this.canOpenPath()) {
      throw new RemoteError(
        'desktop-file/forbidden',
        'desktop file opening is unavailable',
        { path: request.path },
      )
    }
    try {
      const path = await this.verifyDesktopPath(request.path, signal)
      if (request.action === 'reveal') await this.revealPath(path, signal)
      else if (request.application !== undefined) await this.openFileApplication(path, request.application, signal)
      else await this.openPath(path, signal)
      return { opened: true }
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'path open was aborted', {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError(
        'gateway/internal',
        'path open failed',
        {},
        { cause: error },
      )
    }
  }

  /**
   * Query current file handlers on the serving desktop.
   * @param request - file path in Host filesystem syntax.
   * @param signal - caller lifetime, propagated to filesystem and desktop queries.
   * @returns OS application names, icons, and default selection; empty when desktop opening is unavailable.
   * @throws RemoteError when disabled in hosted mode, the path is invalid, the query is cancelled, or native discovery fails.
   */
  @Remote
  async applications(
    request: { readonly path: string }, signal: AbortSignal,
  ): Promise<readonly NativeFileApplication[]> {
    if (hostedWorkspaceRoot() !== undefined) {
      throw new RemoteError(
        'desktop-file/forbidden',
        'desktop file application queries are disabled in hosted web mode',
        { path: request.path },
      )
    }
    if (!this.canOpenPath()) return []
    try {
      const path = await this.verifyDesktopPath(request.path, signal)
      return await this.fileApplications(path, signal)
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'application query was aborted', {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError('gateway/internal', 'file application query failed', {}, { cause: error })
    }
  }

  private resolveWorkspaceRoots(): readonly string[] {
    const policy = this.ctx.get('sandboxPolicy')
    if (policy === undefined) return []
    const roots = new Set<string>([policy.workspaceRoot])
    for (const extra of policy.additionalWritableRoots ?? []) roots.add(extra)
    const sessions = this.ctx.get('sessions')
    if (sessions !== undefined) {
      for (const session of sessions.list()) {
        roots.add(policy.resolve({ session }).workspaceRoot)
      }
    }
    return [...roots]
  }

  private async isInsideAnyRoot(target: FsTarget, roots: readonly string[], signal: AbortSignal): Promise<boolean> {
    for (const root of roots) {
      try {
        const rootTarget = await this.ctx.fs.resolve(root, { signal })
        if (this.ctx.fs.contains(rootTarget, target)) return true
      } catch {
        // Ignore an unresolvable root candidate; other roots may still match.
      }
    }
    return false
  }

  private async verifyDesktopPath(path: string, signal: AbortSignal): Promise<string> {
    if (path.length === 0) throw new RemoteError('gateway/bad-request', 'A non-empty file path is required', {})
    signal.throwIfAborted()
    const hostPath = resolve(path)
    const { fs } = this.ctx
    const mapped = fs.processPathFromHostPath(hostPath)
    if (mapped === undefined) {
      throw new RemoteError('gateway/bad-request', 'Path has no verified Host path', {})
    }
    const target = await fs.resolve(mapped, { signal })
    if (fs.processPath(target) !== hostPath) {
      throw new RemoteError('gateway/bad-request', 'Path has no verified Host path', {})
    }
    const workspaceRoots = this.resolveWorkspaceRoots()
    if (workspaceRoots.length > 0 && !await this.isInsideAnyRoot(target, workspaceRoots, signal)) {
      throw new RemoteError('workspace-file/outside-workspace', `"${path}" is outside the workspace`, { path })
    }
    signal.throwIfAborted()
    return hostPath
  }
}
