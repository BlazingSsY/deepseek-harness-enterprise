/**
 * Path-containment helpers for the filesystem sandbox, delegating to the
 * shared hosted-fence module so every enforcement family uses one physical
 * canonicalization and containment implementation.
 * @module @deepseek-ai/dsh-fs-sandbox/containment
 */

import { fsErrorFromErrno } from '@deepseek-ai/dsh-fs'
import { isPathUnder as sandboxIsPathUnder } from '@deepseek-ai/dsh-sandbox'

export { canonicalizePathForFence } from '@deepseek-ai/dsh-sandbox'

/**
 * Determine whether a canonical target is a writable root or lies beneath it,
 * wrapping non-missing filesystem inspection errors as {@link FsError}.
 * @param path - canonical target key, which may end in a missing suffix.
 * @param root - canonical writable root.
 * @param caseSensitive - whether lexical comparison preserves case; defaults
 *   to the host filesystem convention used by supported platforms.
 * @returns whether the target is the root or a descendant of it.
 * @throws FsError when an ancestor or the root cannot be inspected, coded by the Node errno.
 */
export async function isPathUnder(
  path: string,
  root: string,
  caseSensitive?: boolean,
): Promise<boolean> {
  try {
    return await sandboxIsPathUnder(path, root, caseSensitive)
  } catch (error: unknown) {
    throw fsErrorFromErrno('stat', path, error)
  }
}
