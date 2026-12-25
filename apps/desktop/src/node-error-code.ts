/** Node.js system error code extraction for Linux distribution file operations. */

/**
 * Read the string `code` of a Node.js system error.
 * @param error - Value caught from a Node.js file system or process call.
 * @returns The error code such as `ENOENT`, or `undefined` when the value carries no string code.
 */
export function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined
}
