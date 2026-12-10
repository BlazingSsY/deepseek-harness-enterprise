/**
 * Command-line credential redaction helpers for audit records.
 *
 * @module @deepseek-ai/dsh-session-audit-jsonl/redact
 */

const AUTHORIZATION_SCHEME_PATTERN = /(\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s"']+)/giu
const BEARER_TOKEN_PATTERN = /(\bBearer\s+)([^\s"']+)/giu
const SENSITIVE_ARGUMENT_NAMES = 'password|passwd|token|api[-_]?key|secret|access[-_]?token|refresh[-_]?token|auth[-_]?token|private[-_]?key|client[-_]?secret'
const FLAG_ASSIGNMENT_PATTERN = new RegExp(`(--(?:${SENSITIVE_ARGUMENT_NAMES}))(=)("[^"]*"|'[^']*'|[^\\s;|&]+)`, 'giu')
const FLAG_SPACE_PATTERN = new RegExp(`(--(?:${SENSITIVE_ARGUMENT_NAMES}))(\\s+)(?!--)("[^"]*"|'[^']*'|[^\\s;|&]+)`, 'giu')
const SINGLE_DASH_FLAG_PATTERN = new RegExp(`(^|\\s)(-(?:${SENSITIVE_ARGUMENT_NAMES}))(\\s+)(?!--)(["'][^"']*["']|[^\\s;|&"']+)`, 'giu')
const CURL_USER_PATTERN = new RegExp('(^|\\s)(-u|--user)(\\s+|=)(?!--)("[^"]*"|\'[^\']*\'|[^\\s;&|"\']+)', 'giu')
const SENSITIVE_ENV_NAME_SOURCE = '\\w*(?:PASSWORD|PASSWD|TOKEN|API[-_]?KEY|KEY|SECRET|CREDENTIAL)\\w*'
const ENV_ASSIGNMENT_PATTERN = new RegExp(`(^|[\\s;|&(:,])(${SENSITIVE_ENV_NAME_SOURCE})\\s*=\\s*("[^"]*"|'[^']*'|[^\\s;|&)"']+)`, 'giu')
const URL_USERINFO_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@\s/"']+):([^@\s/"']+)@/gu
const HTTP_HEADER_TOKEN_PATTERN = /(\b(?:x-api-key|x-auth-token)\s*:\s*)([^\s"']+)/giu
const HTTP_COOKIE_HEADER_PATTERN = /(\b(?:set-)?cookie\s*:\s*)([^\n"']+)/giu
const PREFIXED_KEY_SOURCE = '\\b(sk|ghp|gho|ghs|ghu|ghr)-[A-Za-z0-9_-]{8,}\\b|\\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{10,}\\b|\\bAKIA[0-9A-Z]{16}\\b'
const PREFIXED_KEY_PATTERN = new RegExp(PREFIXED_KEY_SOURCE, 'gu')
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/gu

/**
 * Redact common credential patterns from a shell command string before auditing.
 *
 * Masks Authorization/Bearer tokens, `--password`/`--token`/`--api-key` flags and
 * their single-dash PowerShell spellings, `PASSWORD=`/`TOKEN=`/`KEY=` environment
 * assignments (with or without surrounding spaces, including `$env:`), `curl -u`/`--user`
 * credentials, `X-API-Key:`/`X-Auth-Token:`/`Cookie:`/`Set-Cookie:` request headers,
 * URL `user:pass@` userinfo, `sk-...`/GitHub/AWS-style tokens, and JWTs.
 *
 * @param command - raw shell command string passed to `bash` or `pwsh`.
 * @returns credential-redacted command string safe for audit persistence.
 */
export function redactCommandCredentials(command: string): string {
  return command
    .replace(AUTHORIZATION_SCHEME_PATTERN, '$1***')
    .replace(BEARER_TOKEN_PATTERN, '$1***')
    .replace(FLAG_ASSIGNMENT_PATTERN, '$1$2***')
    .replace(FLAG_SPACE_PATTERN, '$1$2***')
    .replace(SINGLE_DASH_FLAG_PATTERN, '$1$2$3***')
    .replace(CURL_USER_PATTERN, '$1$2$3***')
    .replace(ENV_ASSIGNMENT_PATTERN, '$1$2=***')
    .replace(HTTP_HEADER_TOKEN_PATTERN, '$1***')
    .replace(HTTP_COOKIE_HEADER_PATTERN, '$1***')
    .replace(URL_USERINFO_PATTERN, '$1$2:***@')
    .replace(PREFIXED_KEY_PATTERN, (_match, prefix?: string) => (prefix === 'sk' ? 'sk-***' : '***'))
    .replace(JWT_PATTERN, '***')
}
