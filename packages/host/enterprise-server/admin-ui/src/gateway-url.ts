function parseGatewayUrl(raw: string): URL | null {
  if (raw === '') return null
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

/**
 * Validate an upstream model gateway URL with the rules the server enforces on probes
 * and key rotation. Uses the `URL` constructor (Chromium 32+) instead of `URL.parse`
 * (Chromium 126+) so the administration console works on intranet Chromium 92 browsers.
 */
export function validateUrl(_: unknown, value?: string): Promise<void> {
  const url = parseGatewayUrl(value?.trim() ?? '')
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    return Promise.reject(new Error('请输入以 http:// 或 https:// 开头的地址'))
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return Promise.reject(new Error('地址不能包含账号、查询参数或片段'))
  }
  return Promise.resolve()
}
