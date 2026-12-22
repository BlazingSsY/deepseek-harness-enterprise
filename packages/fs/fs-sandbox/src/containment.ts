/**
 * Path-containment helpers for the filesystem sandbox, re-exported from the
 * shared hosted-fence module so every enforcement family uses one physical
 * canonicalization and containment implementation.
 * @module @deepseek-ai/dsh-fs-sandbox/containment
 */

export { canonicalizePathForFence, isPathUnder } from '@deepseek-ai/dsh-sandbox'
