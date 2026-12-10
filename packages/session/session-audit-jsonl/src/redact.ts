/**
 * Command-line credential redaction helpers for audit records.
 *
 * @module @deepseek-ai/dsh-session-audit-jsonl/redact
 */

const AUTHORIZATION_SCHEME_PATTERN = /(\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s"']+)/giu
const BEARER_TOKEN_PATTERN = /(\bBearer\s+)([^\s"']+)/giu
const FLAG_ASSIGNMENT_PATTERN = /(--(?:password|passwd|token|api[-_]?key|secret|access[-_]?token|refresh[-_]?token|auth[-_]?token|private[-_]?key|client[-_]?secret))(=)("[^"]*"|'[^']*'|[^\s;|&]+)/giu
const FLAG_SPACE_PATTERN = /(--(?:password|passwd|token|api[-_]?key|secret|access[-_]?token|refresh[-_]?token|auth[-_]?token|private[-_]?key|client[-_]?secret))(\s+)(?!--)("[^"]*"|'[^']*'|[^\s;|&]+)/giu
const ENV_ASSIGNMENT_PATTERN = /(^|[\s;|&(:,])([A-Za-z0-9_]*(?:PASSWORD|PASSWD|TOKEN|API[-_]?KEY|KEY|SECRET|CREDENTIAL)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;|&)]+)/giu
const URL_USERINFO_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@\s/"']+):([^@\s/"']+)@/gu
const PREFIXED_KEY_PATTERN = /\b(sk|ghp|gho|ghs|ghu|ghr)-[A-Za-z0-9_-]{8,}\b|\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{10,}\b|\bAKIA[0-9A-Z]{16}\b/gu
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/gu

/**
 * Redact common credential patterns from a shell command string before auditing.
 *
 * Masks Authorization/Bearer tokens, `--password`/`--token`/`--api-key` flags,
 * `PASSWORD=`/`TOKEN=`/`KEY=` environment assignments, URL `user:pass@` userinfo,
 * `sk-...`/GitHub/AWS-style tokens, and JWTs.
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
    .replace(ENV_ASSIGNMENT_PATTERN, '$1$2=***')
    .replace(URL_USERINFO_PATTERN, '$1$2:***@')
    .replace(PREFIXED_KEY_PATTERN, (_match, prefix?: string) => (prefix === 'sk' ? 'sk-***' : '***'))
    .replace(JWT_PATTERN, '***')
}
