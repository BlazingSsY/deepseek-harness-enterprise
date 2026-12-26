/** Per-user hosted `dsh --profile web` lifecycle manager, isolation sandbox, and signed session cookies. */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { insertRefreshToken, readAuthSetting, revokeRefreshTokenChain } from '../db/repository.ts'
import { ClientKeyService } from './client-key-service.ts'
import { LocalLlmBridge } from './local-llm-bridge.ts'
import { LocalLlmTunnelRegistry } from './local-llm-tunnel.ts'
import type { EnterpriseUserId } from '../types.ts'

/** Error thrown when all hosted web slots are busy and no idle instance can be evicted. */
export class WorkspaceCapacityError extends Error {
  /** Machine-readable error code identifying workspace capacity exhaustion. */
  readonly code = 'workspace_capacity_reached' as const

  constructor(maxInstances: number) {
    super(`Hosted web workspace capacity reached (max ${String(maxInstances)})`)
    this.name = 'WorkspaceCapacityError'
  }
}

/** Error thrown when a user identifier fails path-safety validation. */
export class InvalidHostedUserIdError extends Error {
  constructor(userId: string) {
    super(`Invalid hosted web user identifier: ${JSON.stringify(userId)}`)
    this.name = 'InvalidHostedUserIdError'
  }
}

/** Public user profile written into the isolated enterprise credential grant. */
export interface HostedUserProfile {
  readonly userId: EnterpriseUserId
  readonly username: string
  readonly displayName: string
  readonly employeeNo: string
  readonly company: string
  readonly department: string
}

/** Per-user profile and TTL used when minting an isolated hosted refresh-token chain. */
export interface HostedUserSeed {
  readonly profile: HostedUserProfile
  readonly refreshExpiresAt: number
}

/** Materialized isolated directories and generated runtime config files for one user. */
export interface HostedUserWorkspace {
  /** Root directory containing all isolated files for this user. */
  readonly userRootDir: string
  /** Isolated `HOME` and `DSH_HOME` directory for the user's `dsh web` process. */
  readonly homeDir: string
  /** Working directory and workspace root mounted for the user's sessions. */
  readonly workspaceDir: string
  /** Runtime directory storing generated enterprise config and Cordis patch files. */
  readonly runtimeDir: string
  /** Path to the generated per-user `enterprise.json` configuration file. */
  readonly enterpriseConfigPath: string
  /** Path to the generated `hosted-web.patch.yml` Cordis overlay file. */
  readonly hostedPatchPath: string
  /** Path to the user's isolated `.credentials.yaml` file inside `homeDir`. */
  readonly credentialsPath: string
}

/** Launch parameters passed to the process launcher (production spawner or test stub). */
export interface HostedWebLaunchContext {
  /** Validated enterprise user identifier owning this hosted instance. */
  readonly userId: string
  /** Materialized isolated workspace paths for the launched instance. */
  readonly workspace: HostedUserWorkspace
  /** Scrubbed environment variables passed to the spawned `dsh web` process. */
  readonly env: NodeJS.ProcessEnv
  /** Command-line arguments forwarded to the `dsh` entrypoint. */
  readonly args: readonly string[]
  /** Executable script or binary path invoked to start `dsh web`. */
  readonly binPath: string
  /** Maximum time in milliseconds to wait for the instance readiness line. */
  readonly startupTimeoutMs: number
}

/** Running per-user hosted web instance handle returned by a launcher. */
export interface HostedWebLaunchedProcess {
  /** Loopback TCP port where the per-user `dsh web` server is listening. */
  readonly port: number
  /** Single-use internal launch token emitted on startup for cookie exchange. */
  readonly launchToken: string
  /** Operating system process ID of the spawned child process, when available. */
  readonly pid?: number
  stop(): Promise<void>
  onExit?(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void
}

/** Pluggable launcher abstraction for starting a per-user `dsh --profile web` process. */
export type HostedWebLauncher = (context: HostedWebLaunchContext) => Promise<HostedWebLaunchedProcess>

/** Logger subset used by HostedWebManager. */
export interface HostedWebLogger {
  info?(...args: unknown[]): void
  warn(...args: unknown[]): void
}

/** Configuration for per-user hosted `dsh web` management. */
export interface HostedWebConfig {
  /** Enable hosted web routes and per-user instances. Default: true. */
  enabled?: boolean
  /** Base data directory containing `users/<userId>/{home,workspace,runtime}`. Defaults to dirname(dbPath). */
  dataDir?: string
  /** Maximum concurrent per-user instances. Default: 20. */
  maxInstances?: number
  /** Idle timeout in milliseconds before graceful eviction. Default: 1_800_000 (30 min). */
  idleTimeoutMs?: number
  /** Subprocess startup timeout in milliseconds. Default: 30_000. */
  startupTimeoutMs?: number
  /** Signed session cookie TTL in seconds. Default: 86_400 (24h). */
  sessionTtlSeconds?: number
  /** Enterprise gateway base URL written into per-user `enterprise.json`. Default: `https://harness.jz`. */
  gatewayBaseUrl?: string
  /** Optional explicit client key for hosted sub-instances; auto-provisioned if omitted. */
  clientKey?: string
  /** Path to the `dsh` CLI entrypoint. Default: `/app/lib/bin.js`. */
  dshBinPath?: string
  /** Optional extra CA certificate bundle path injected as `NODE_EXTRA_CA_CERTS`. */
  extraCaCerts?: string
  /** Optional explicit HMAC secret for signing `dsh_hosted_session` cookies. */
  sessionSecret?: string
  /** Optional custom process launcher (used in unit/integration tests). */
  launcher?: HostedWebLauncher
  /** Graceful stop wait in milliseconds before SIGKILL. Default: 5_000. */
  stopGraceMs?: number
}

/** Verified payload carried inside the `dsh_hosted_session` signed cookie. */
export interface HostedSessionClaims {
  readonly userId: EnterpriseUserId
  readonly sessionId: string
  readonly tokenVersion: number
  readonly issuedAt: number
  readonly expiresAt: number
}

/** Live handle for proxying one request/upgrade to a user's isolated instance. */
export interface HostedInstanceHandle {
  readonly userId: string
  readonly port: number
  readonly internalCookie: string
  readonly workspace: HostedUserWorkspace
  touch(): void
  acquireStream(): () => void
}

/** Instance lifecycle state reported by `GET /app/session/status`. */
export type HostedInstanceState = 'starting' | 'running'

interface HostedInstanceEntry {
  readonly userId: string
  state: 'starting' | 'running' | 'stopping'
  lastActiveAt: number
  activeStreams: number
  workspace: HostedUserWorkspace
  hostedRefreshTokenHash?: string | undefined
  startPromise?: Promise<HostedInstanceHandle>
  process?: HostedWebLaunchedProcess
  port?: number
  internalCookie?: string
  bridgeToken?: string | undefined
  stopped?: boolean
}

const SAFE_USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u
const DEFAULT_MAX_INSTANCES = 20
const DEFAULT_IDLE_TIMEOUT_MS = 1_800_000
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000
const DEFAULT_SESSION_TTL_SECONDS = 86_400
const DEFAULT_STOP_GRACE_MS = 5_000
const DEFAULT_GATEWAY_BASE_URL = 'https://harness.jz'
const DEFAULT_DSH_BIN_PATH = '/app/lib/bin.js'
const HOSTED_CLIENT_KEY_FILE = 'hosted-web-client-key'
const HOSTED_CLIENT_KEY_NAME = 'hosted-web-internal'
const COOKIE_VERSION = 1

/** Safe baseline environment keys forwarded from the host process to per-user children. */
const ALLOWED_BASE_ENV_KEYS = [
  'PATH',
  'Path',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NO_COLOR',
  'FORCE_COLOR',
] as const

/** Explicitly stripped server-secret environment keys (defense in depth on top of allowlist). */
const FORBIDDEN_ENV_PREFIXES = [
  'DSH_ENTERPRISE_',
  'DSH_HOSTED_WEB_',
] as const

const FORBIDDEN_ENV_KEYS = new Set<string>([
  'DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD',
  'DSH_ENTERPRISE_BOOTSTRAP_ADMIN_USERNAME',
  'DSH_ENTERPRISE_DB_PATH',
  'DSH_ENTERPRISE_DOWNLOADS_DIR',
  'DSH_ENTERPRISE_TLS_CERT',
  'DSH_ENTERPRISE_TLS_KEY',
  'DSH_ENTERPRISE_HOST',
  'DSH_ENTERPRISE_PORT',
  'DSH_HOSTED_WEB_CLIENT_KEY',
  'DSH_HOSTED_WEB_SESSION_SECRET',
  'DSH_BOOTSTRAP_ADMIN_PASSWORD',
])

/**
 * Validate a user ID against path traversal and unsafe filesystem characters.
 * @param userId - Candidate user identifier.
 * @returns The validated user ID.
 */
export function assertSafeHostedUserId(userId: string): string {
  if (!SAFE_USER_ID_PATTERN.test(userId) || userId === '.' || userId === '..') {
    throw new InvalidHostedUserIdError(userId)
  }
  return userId
}

/** Loopback bridge coordinates injected into one hosted child environment. */
export interface HostedLocalLlmBridgeEnv {
  /** Full per-user bridge endpoint URL bound to `127.0.0.1`. */
  readonly url: string
  /** One-time bearer token authorizing only this user's bridge requests. */
  readonly token: string
}

/**
 * Build the isolated environment for a per-user `dsh --profile web` child process.
 * Strips all enterprise-server secrets and binds `DSH_HOME` / `DSH_DESKTOP_ENTERPRISE_CONFIG`.
 *
 * @param parentEnv Parent process environment variables to filter.
 * @param workspace Materialized user workspace paths bound into the child environment.
 * @param extraCaCerts Optional path to additional CA certificates for `NODE_EXTRA_CA_CERTS`.
 * @param localLlmBridge Optional loopback bridge URL and one-time token for custom model forwarding.
 * @returns Scrubbed environment object safe to pass to `child_process.spawn`.
 */
export function buildIsolatedChildEnv(
  parentEnv: NodeJS.ProcessEnv,
  workspace: HostedUserWorkspace,
  extraCaCerts?: string,
  localLlmBridge?: HostedLocalLlmBridgeEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ALLOWED_BASE_ENV_KEYS) {
    const value = parentEnv[key]
    if (value !== undefined && !FORBIDDEN_ENV_KEYS.has(key)) {
      env[key] = value
    }
  }
  // Defense-in-depth scrub in case any key matches forbidden prefixes.
  /* v8 ignore next 5 -- ALLOWED_BASE_ENV_KEYS never includes forbidden enterprise prefixes; kept as defense in depth. */
  for (const key of Object.keys(env)) {
    if (FORBIDDEN_ENV_KEYS.has(key) || FORBIDDEN_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) {
      Reflect.deleteProperty(env, key)
    }
  }
  env['HOME'] = workspace.homeDir
  env['USERPROFILE'] = workspace.homeDir
  env['DSH_HOME'] = workspace.homeDir
  env['DSH_AGENTS_HOME'] = join(workspace.homeDir, '.agents')
  env['DSH_TELEMETRY_DISABLED'] = '1'
  env['DSH_DESKTOP_ENTERPRISE_CONFIG'] = workspace.enterpriseConfigPath
  env['DSH_WORKSPACE_ROOT'] = workspace.workspaceDir
  if (extraCaCerts !== undefined && extraCaCerts.trim() !== '') {
    env['NODE_EXTRA_CA_CERTS'] = extraCaCerts
  }
  if (localLlmBridge !== undefined) {
    env['DSH_LOCAL_LLM_BRIDGE_URL'] = localLlmBridge.url
    env['DSH_LOCAL_LLM_BRIDGE_TOKEN'] = localLlmBridge.token
  }
  return env
}

/**
 * Render the `hosted-web.patch.yml` overlay that disables unsafe presets, host-level
 * shell/PTC/plugin-management plugins, desktop launchers, and directory browsing, and
 * rewrites `preset-standard` to remove every shell/terminal/PTC/plugin-management tool.
 *
 * @returns YAML text of the hosted web Cordis patch overlay.
 */
export function renderHostedWebPatchYaml(): string {
  return [
    '# Auto-generated by enterprise-server HostedWebManager.',
    '# Disables non-standard presets, local shell/terminal/PTC execution, introspection, plugin/config mutation, remote/MCP/CUA, external web/telemetry, and host directory browsing.',
    '- id: identity-enterprise',
    '  config:',
    '    persistSession: true',
    // Presets & executors
    '- id: preset-chat',
    '  disabled: true',
    '- id: preset-ptc',
    '  disabled: true',
    '- id: preset-minimal',
    '  disabled: true',
    '- id: preset-cordis',
    '  disabled: true',
    '- id: ptc-runtime',
    '  disabled: true',
    '- id: workflow-ptc',
    '  disabled: true',
    '- id: tool-workflow',
    '  disabled: true',
    '- id: tool-registry-ptc',
    '  disabled: true',
    // Cordis & introspection
    '- id: cordis-host-runner',
    '  disabled: true',
    '- id: cordis-client-runner',
    '  disabled: true',
    '- id: ui-cordis',
    '  disabled: true',
    '- id: entry-customization',
    '  disabled: true',
    '- id: plugin-inventory',
    '  disabled: true',
    // Plugin, config, HMR, directory picker, open-in-app
    '- id: plugin-manager',
    '  disabled: true',
    '- id: ui-plugin-manager',
    '  disabled: true',
    '- id: tool-plugin-manager',
    '  disabled: true',
    '- id: plugin-market',
    '  disabled: true',
    '- id: ui-plugin-market',
    '  disabled: true',
    '- id: config-editor',
    '  disabled: true',
    '- id: hmr',
    '  disabled: true',
    '- id: directory-picker',
    '  disabled: true',
    '- id: ui-directory-picker-browse',
    '  disabled: true',
    '- id: ui-directory-picker-native',
    '  disabled: true',
    '- id: open-in-app',
    '  disabled: true',
    '- id: ui-open-in-app',
    '  disabled: true',
    // Terminal, shell, jobs, GPU shared-texture, CUA runtime (disabling group disables all 6 children)
    '- id: terminal-controller',
    '  disabled: true',
    '- id: ui-sidebar-terminal',
    '  disabled: true',
    '- id: bash-sandbox',
    '  disabled: true',
    '- id: pwsh-sandbox',
    '  disabled: true',
    '- id: tool-bash',
    '  disabled: true',
    '- id: tool-pwsh',
    '  disabled: true',
    '- id: tool-jobs',
    '  disabled: true',
    '- id: ui-settings-shell',
    '  disabled: true',
    '- id: shared-texture',
    '  disabled: true',
    '- id: ui-cua',
    '  disabled: true',
    '- id: cua-runtime',
    '  disabled: true',
    // Remote, MCP, native office, host-path leaks & session log export
    '- id: remote-connection',
    '  disabled: true',
    '- id: device-hub',
    '  disabled: true',
    '- id: ui-device-info',
    '  disabled: true',
    '- id: mcp-manager',
    '  disabled: true',
    '- id: mcp-account',
    '  disabled: true',
    '- id: office-kit',
    '  disabled: true',
    '- id: skill-office',
    '  disabled: true',
    '- id: workspace-dependencies',
    '  disabled: true',
    '- id: harness-dev-context',
    '  disabled: true',
    '- id: workspace-changes',
    '  disabled: true',
    '- id: session-log-download',
    '  disabled: true',
    // Session control, agent team, script realm
    '- id: tool-session-control',
    '  disabled: true',
    '- id: agent-team',
    '  disabled: true',
    '- id: tool-agent-team',
    '  disabled: true',
    '- id: ui-agent-team',
    '  disabled: true',
    '- id: script-realm',
    '  disabled: true',
    '- id: script-realm-iframe',
    '  disabled: true',
    // Remaining upstream DeepSeek / external web / catalog entries present in base+web-app
    '- id: deepseek-llm-api-extensions',
    '  disabled: true',
    '- id: web',
    '  disabled: true',
    '- id: web-fetch-http',
    '  disabled: true',
    '- id: plugin-package-inventory-deepseek',
    '  disabled: true',
    '- id: upstream-skills',
    '  disabled: true',
    '- id: preset-standard',
    '  config:',
    '    id: standard',
    '    order: 1',
    '    plugins:',
    '      - id: persona',
    '        name: "@deepseek-ai/dsh-persona"',
    '        config:',
    '          prefix: "你是“机载Harness办公助手”，面向企业研发与办公场景的智能助手。你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文。"',
    '      - id: agent-instructions',
    '        name: "@deepseek-ai/dsh-agent-instructions"',
    '        config:',
    '          maxBytes: 65536',
    '      - id: time-context',
    '        name: "@deepseek-ai/dsh-time-context"',
    '      - id: tool-fs',
    '        name: "@deepseek-ai/dsh-tool-fs"',
    '        config:',
    '          applyPatch: false',
    '      - id: tool-fs-search',
    '        name: "@deepseek-ai/dsh-tool-fs-search"',
    '        config:',
    '          sampleOverCapGlobResults: false',
    '      - id: tool-schedule',
    '        name: "@deepseek-ai/dsh-tool-schedule"',
    '      - id: skill-filesystem',
    '        name: "@deepseek-ai/dsh-skill-filesystem"',
    '      - id: tool-skill',
    '        name: "@deepseek-ai/dsh-tool-skill"',
    '      - id: command-goal',
    '        name: "@deepseek-ai/dsh-command-goal"',
    '      - id: tool-goal',
    '        name: "@deepseek-ai/dsh-tool-goal"',
    '      - id: planning',
    '        name: "cordis:group"',
    '        group: true',
    '        isolate:',
    '          planMode: true',
    '        config:',
    '          - id: plan-mode',
    '            name: "@deepseek-ai/dsh-plan-mode"',
    '            config:',
    '              section: |',
    '                You are in plan mode. Stay in plan mode until the user approves your plan through exit_plan_mode or switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user\'s conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.',
    '',
    '                Explore first. Use non-mutating reads, searches, static analysis, and checks to ground the plan in the actual repository. Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan. Prefer existing functions and patterns over new machinery.',
    '',
    '                The tool catalog stays the same across modes for request-cache stability. These plan-mode rules override any later tool description or guidance that suggests using mutation tools; those tools remain listed to keep the tool catalog unchanged. Do not use todo_write to track this planning phase: it tracks implementation after an approved plan, while the plan itself belongs in exit_plan_mode.',
    '',
    '                Resolve discoverable facts by inspection. Use ask_user_question only for user-owned choices or material ambiguity that inspection cannot answer. Do not ask the user where code lives or how current behavior works when you can find out.',
    '',
    '                Make the plan decision-complete: state the goal and success criteria; group implementation changes by subsystem; identify public API, schema, and data-flow changes; cover edge cases, failure modes, tests, acceptance criteria, and explicit assumptions. Keep it concise enough to review but detailed enough that another engineer can implement it without making design decisions.',
    '',
    '                When ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Make exit_plan_mode the only and final tool call in that assistant response: it presents the plan for approval, and implementation begins only in a later step after approval. Do not paste the final plan as a plain reply or ask "should I proceed?" through prose or ask_user_question. If review rejects it, incorporate the feedback and present again. If the review channel is unavailable or aborted, stay in plan mode and ask the user to switch modes manually; do not proceed with implementation.',
    '      - id: compaction',
    '        name: "cordis:group"',
    '        group: true',
    '        isolate:',
    '          compaction: true',
    '          toolResultPruner: true',
    '        config:',
    '          - id: compaction-basic',
    '            name: "@deepseek-ai/dsh-compaction-basic"',
    '          - id: command-compact',
    '            name: "@deepseek-ai/dsh-command-compact"',
    '          - id: tool-result-pruner',
    '            name: "@deepseek-ai/dsh-compaction-tool-result-pruner"',
    '            config:',
    '              thresholdChars: 8192',
    '              headChars: 4096',
    '              tailChars: 1024',
    '      - id: delegation',
    '        name: "cordis:group"',
    '        group: true',
    '        isolate:',
    '          workflowEngine: true',
    '        config:',
    '          - id: tool-subagent-control',
    '            name: "@deepseek-ai/dsh-tool-subagent-control"',
    '            config:',
    '              interrupt: false',
    '          - id: tool-subagent',
    '            name: "@deepseek-ai/dsh-tool-subagent"',
    '            config:',
    '              provider: spawn',
    '              toolName: subagent',
    '              modelSelection: true',
    '              modelDiscovery: true',
    '          - id: tool-subagent-fork',
    '            name: "@deepseek-ai/dsh-tool-subagent"',
    '            config:',
    '              provider: fork',
    '              toolName: subagent_fork',
    '      - id: tool-ask-user',
    '        name: "@deepseek-ai/dsh-tool-ask-user"',
    '      - id: tool-todo',
    '        name: "@deepseek-ai/dsh-tool-todo"',
    '        config:',
    '          allowParallelInProgress: true',
    '      - id: tool-web',
    '        name: "@deepseek-ai/dsh-tool-web"',
    '        config:',
    '          fetch: false',
    '          search: false',
    '          searchTimeoutMs: 60000',
    '      - id: present',
    '        name: "@deepseek-ai/dsh-tool-present"',
    '',
  ].join('\n')
}

function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true })
  if (process.platform !== 'win32') {
    chmodSync(dirPath, 0o700)
  }
}

function writePrivateFileAtomic(filePath: string, content: string): void {
  const tempPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
  writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') {
    chmodSync(tempPath, 0o600)
  }
  renameSync(tempPath, filePath)
}

function normalizeGatewayBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, '')
  if (trimmed.endsWith('/v1')) return trimmed.slice(0, -3)
  if (trimmed.endsWith('/auth')) return trimmed.slice(0, -5)
  return trimmed
}

/**
 * Format the `identity-enterprise/default` record block for `$DSH_HOME/.credentials.yaml`.
 * Never writes plaintext passwords — only the refresh token grant and public profile.
 */
function renderEnterpriseGrantRecordLines(authBase: string, refreshToken: string, seed: HostedUserSeed): string[] {
  const { profile } = seed
  return [
    '  identity-enterprise/default:',
    '    kind: grant',
    '    payload:',
    '      version: 1',
    `      authBase: ${JSON.stringify(authBase)}`,
    `      refreshToken: ${JSON.stringify(refreshToken)}`,
    `      refreshExpiresAt: ${String(Math.max(0, Math.trunc(seed.refreshExpiresAt)))}`,
    '      profile:',
    `        userId: ${JSON.stringify(profile.userId)}`,
    `        username: ${JSON.stringify(profile.username)}`,
    `        displayName: ${JSON.stringify(profile.displayName)}`,
    `        employeeNo: ${JSON.stringify(profile.employeeNo)}`,
    `        company: ${JSON.stringify(profile.company)}`,
    `        department: ${JSON.stringify(profile.department)}`,
  ]
}

/**
 * Upsert `records['identity-enterprise/default']` inside `$DSH_HOME/.credentials.yaml`
 * while preserving any existing `refs` or sibling `records` (such as `client-connection/browser-session`).
 *
 * @param credentialsPath Target `.credentials.yaml` file path inside the user's isolated home.
 * @param authBase Enterprise gateway auth base URL stored in the grant record.
 * @param refreshToken Newly minted hosted refresh token to seed into the record.
 * @param seed User profile and refresh token expiry metadata.
 */
export function writeEnterpriseCredentialSeed(
  credentialsPath: string, authBase: string, refreshToken: string, seed: HostedUserSeed,
): void {
  const grantBlock = renderEnterpriseGrantRecordLines(authBase, refreshToken, seed)
  if (!existsSync(credentialsPath)) {
    const content = ['version: 1', 'records:', ...grantBlock, ''].join('\n')
    writePrivateFileAtomic(credentialsPath, content)
    return
  }

  const existing = readFileSync(credentialsPath, 'utf8')
  const lines = existing.split(/\r?\n/u)
  const recordsIndex = lines.findIndex(line => /^records:\s*$/u.test(line))
  if (recordsIndex === -1) {
    const trimmed = existing.trimEnd()
    const prefix = trimmed === '' ? 'version: 1' : trimmed
    const content = `${prefix}\nrecords:\n${grantBlock.join('\n')}\n`
    writePrivateFileAtomic(credentialsPath, content)
    return
  }

  // Locate the end of the `records:` top-level section.
  let sectionEnd = lines.length
  for (let i = recordsIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] as string
    if (line.length > 0 && !line.startsWith(' ') && !line.startsWith('\t') && !line.startsWith('#')) {
      sectionEnd = i
      break
    }
  }

  // Locate an existing `identity-enterprise/default:` entry inside `records:`.
  let entryStart = -1
  let entryEnd = -1
  for (let i = recordsIndex + 1; i < sectionEnd; i += 1) {
    const line = lines[i] as string
    if (/^  (?:identity-enterprise\/default|"identity-enterprise\/default"|'identity-enterprise\/default'):\s*$/u.test(line)) {
      entryStart = i
      entryEnd = sectionEnd
      for (let j = i + 1; j < sectionEnd; j += 1) {
        const sub = lines[j] as string
        if (/^  [^\s#]/u.test(sub)) {
          entryEnd = j
          break
        }
      }
      break
    }
  }

  const nextLines = [...lines]
  if (entryStart !== -1) {
    nextLines.splice(entryStart, entryEnd - entryStart, ...grantBlock)
  } else {
    nextLines.splice(recordsIndex + 1, 0, ...grantBlock)
  }
  const normalized = nextLines.join('\n').replace(/\n*$/u, '\n')
  writePrivateFileAtomic(credentialsPath, normalized)
}

/**
 * Exchange the internal `launchToken` with the loopback `dsh web` instance and extract
 * the `dsh-auth-*` cookie pair (`name=value`). External clients never see either value.
 *
 * @param port Loopback TCP port of the per-user `dsh web` instance.
 * @param launchToken Internal startup launch token printed by `dsh web`.
 * @param timeoutMs Request timeout in milliseconds.
 * @returns Internal `dsh-auth-*=value` cookie pair for reverse-proxy forwarding.
 */
export async function exchangeInternalAuthCookie(port: number, launchToken: string, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolveCookie, rejectCookie) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: `/?token=${encodeURIComponent(launchToken)}`,
        method: 'GET',
        headers: {
          host: `127.0.0.1:${String(port)}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume()
        const setCookies = res.headers['set-cookie'] ?? []
        for (const rawCookie of setCookies) {
          const pair = rawCookie.split(';', 1)[0]?.trim()
          if (pair !== undefined && pair.startsWith('dsh-auth-')) {
            resolveCookie(pair)
            return
          }
        }
        rejectCookie(new Error(`Hosted web instance on 127.0.0.1:${String(port)} did not issue a dsh-auth-* cookie (HTTP ${String(res.statusCode)})`))
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error(`Timed out exchanging internal launch token with 127.0.0.1:${String(port)}`))
    })
    req.on('error', rejectCookie)
    req.end()
  })
}

const READY_URL_PATTERN = /https?:\/\/127\.0\.0\.1:(\d+)\/?\?[^\s]*token=([A-Za-z0-9_-]+)/u

/**
 * Default production launcher: spawns `dsh --profile web --patch <hosted-web.patch.yml> --no-open --host 127.0.0.1 --port 0`
 * and waits for the `dsh web: http://127.0.0.1:<port>/?token=<launchToken>` readiness line.
 *
 * @param stopGraceMs Grace period in milliseconds after `SIGTERM` before sending `SIGKILL`.
 * @returns Configured {@link HostedWebLauncher} function.
 */
export function createDefaultHostedWebLauncher(stopGraceMs: number = DEFAULT_STOP_GRACE_MS): HostedWebLauncher {
  return async (context: HostedWebLaunchContext): Promise<HostedWebLaunchedProcess> => {
    const child: ChildProcess = spawn(process.execPath, [context.binPath, ...context.args], {
      cwd: context.workspace.workspaceDir,
      env: context.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>()
    let exited = false
    let inflightStop: Promise<void> | undefined

    const hasExited = (): boolean => exited || child.exitCode !== null || child.signalCode !== null
    const stop = async (): Promise<void> => {
      if (hasExited()) return
      if (inflightStop !== undefined) return inflightStop
      const stopping = new Promise<void>((resolveStop) => {
        let settled = false
        let killTimer: NodeJS.Timeout | undefined = undefined
        const finish = (): void => {
          /* v8 ignore next -- defensive guard for duplicate exit/error/timer callbacks. */
          if (settled) return
          settled = true
          clearTimeout(killTimer)
          child.off('exit', finish)
          child.off('error', finish)
          resolveStop()
        }
        child.once('exit', finish)
        child.once('error', finish)
        try {
          child.kill('SIGTERM')
        } catch {
          finish()
          return
        }
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          finish()
        }, stopGraceMs)
        killTimer.unref()
      })
      inflightStop = stopping
      await stopping
      if (!hasExited()) inflightStop = undefined
    }

    child.on('exit', (code, signal) => {
      exited = true
      for (const listener of exitListeners) listener(code, signal)
    })

    return new Promise<HostedWebLaunchedProcess>((resolveLaunch, rejectLaunch) => {
      let stderrTail = ''
      let stdoutBuffer = ''

      const cleanup = (): void => {
        clearTimeout(timer)
        child.stdout?.off('data', onOutput)
        child.stderr?.off('data', onStderr)
        child.off('error', onError)
        child.off('exit', onEarlyExit)
      }

      const fail = (error: Error): void => {
        cleanup()
        void stop().finally(() => { rejectLaunch(error) })
      }

      const inspectChunk = (chunk: string): void => {
        stdoutBuffer += chunk
        const match = READY_URL_PATTERN.exec(stdoutBuffer)
        if (match !== null) {
          const port = Number(match[1])
          const launchToken = match[2] as string
          if (Number.isInteger(port) && port > 0 && port <= 65535) {
            cleanup()
            resolveLaunch({
              port,
              launchToken,
              /* v8 ignore next -- spawned Node child always has a pid before readiness output. */
              ...(child.pid === undefined ? {} : { pid: child.pid }),
              stop,
              onExit: (listener) => {
                if (exited) listener(child.exitCode, child.signalCode)
                else exitListeners.add(listener)
              },
            })
            return
          }
        }
        if (stdoutBuffer.length > 16_384) {
          stdoutBuffer = stdoutBuffer.slice(-4_096)
        }
      }

      const onOutput = (data: Buffer | string): void => {
        inspectChunk((data as Buffer).toString('utf8'))
      }

      const onStderr = (data: Buffer | string): void => {
        const text = (data as Buffer).toString('utf8')
        stderrTail = (stderrTail + text).slice(-2_048)
        inspectChunk(text)
      }

      const onError = (error: Error): void => {
        fail(new Error(`Failed to spawn hosted web process for ${context.userId}: ${error.message}`))
      }

      const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        fail(new Error(
          `Hosted web process for ${context.userId} exited before ready (code=${String(code)}, signal=${String(signal)}): ${stderrTail.trim()}`,
        ))
      }

      const timer = setTimeout(() => {
        fail(new Error(`Hosted web process for ${context.userId} timed out after ${String(context.startupTimeoutMs)}ms`))
      }, context.startupTimeoutMs)
      timer.unref()

      child.stdout?.on('data', onOutput)
      child.stderr?.on('data', onStderr)
      child.once('error', onError)
      child.once('exit', onEarlyExit)
    })
  }
}

/** Manages per-user isolated `dsh web` instances, signed session cookies, capacity, and idle eviction. */
export class HostedWebManager {
  /** Whether hosted web routes and per-user instances are enabled. */
  readonly enabled: boolean
  /** Resolved base data directory containing per-user isolated workspaces. */
  readonly dataDir: string
  /** Maximum number of concurrent per-user hosted instances allowed. */
  readonly maxInstances: number
  /** Idle duration in milliseconds before an inactive instance becomes eligible for reaping. */
  readonly idleTimeoutMs: number
  /** Maximum startup wait time in milliseconds for a newly spawned `dsh web` instance. */
  readonly startupTimeoutMs: number
  /** Lifetime in seconds of signed `dsh_hosted_session` cookies. */
  readonly sessionTtlSeconds: number
  /** Normalized enterprise gateway base URL injected into per-user configs. */
  readonly gatewayBaseUrl: string
  /** Path to the `dsh` executable or entrypoint script launched for each user. */
  readonly dshBinPath: string
  /** Optional extra CA certificate bundle path forwarded to child processes. */
  readonly extraCaCerts: string | undefined
  /** Authenticated per-user desktop tunnel connections reused by the loopback bridge. */
  readonly localLlmTunnelRegistry: LocalLlmTunnelRegistry

  private readonly localLlmBridge: LocalLlmBridge
  private readonly instances = new Map<string, HostedInstanceEntry>()
  private readonly pendingEnsures = new Map<string, Promise<HostedInstanceHandle>>()
  private readonly revokedSessions = new Map<string, number>()
  private readonly launcher: HostedWebLauncher
  private readonly clock: () => number
  private readonly sessionSecret: Buffer
  private cachedClientKey: string | undefined
  private closed = false

  constructor(
    private readonly db: DatabaseSync,
    config: HostedWebConfig,
    defaultDataDir: string,
    clock: () => number = Date.now,
    private readonly logger?: HostedWebLogger,
  ) {
    this.enabled = config.enabled ?? true
    this.dataDir = resolve(config.dataDir ?? defaultDataDir)
    this.maxInstances = Math.max(1, config.maxInstances ?? DEFAULT_MAX_INSTANCES)
    this.idleTimeoutMs = Math.max(1_000, config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)
    this.startupTimeoutMs = Math.max(500, config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS)
    this.sessionTtlSeconds = Math.max(60, config.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS)
    this.gatewayBaseUrl = normalizeGatewayBaseUrl(config.gatewayBaseUrl ?? DEFAULT_GATEWAY_BASE_URL)
    this.dshBinPath = config.dshBinPath ?? DEFAULT_DSH_BIN_PATH
    this.extraCaCerts = config.extraCaCerts
    this.cachedClientKey = config.clientKey?.trim() || undefined
    this.clock = clock
    this.launcher = config.launcher ?? createDefaultHostedWebLauncher(config.stopGraceMs ?? DEFAULT_STOP_GRACE_MS)
    this.localLlmTunnelRegistry = new LocalLlmTunnelRegistry(logger)
    this.localLlmBridge = new LocalLlmBridge(this.localLlmTunnelRegistry, logger)

    const rawSecret = config.sessionSecret ?? readAuthSetting(db, 'jwt_secret')
    this.sessionSecret = createHmac('sha256', rawSecret).update('dsh-hosted-web-session-v1').digest()
  }

  /**
   * Sign a new `dsh_hosted_session` cookie token bound to `userId` and `tokenVersion`.
   *
   * @param userId Enterprise user identifier bound to the session.
   * @param tokenVersion Current account token version for invalidation checks.
   * @returns Signed cookie token, generated session ID, expiry timestamp, and max-age in seconds.
   */
  issueSessionToken(
    userId: EnterpriseUserId,
    tokenVersion: number,
  ): { token: string; sessionId: string; expiresAt: number; maxAgeSeconds: number } {
    assertSafeHostedUserId(userId)
    const now = this.clock()
    const expiresAt = now + this.sessionTtlSeconds * 1000
    const sessionId = randomBytes(16).toString('base64url')
    const payload = Buffer.from(JSON.stringify({
      v: COOKIE_VERSION,
      uid: userId,
      sid: sessionId,
      tv: tokenVersion,
      iat: now,
      exp: expiresAt,
    }), 'utf8').toString('base64url')
    const sig = createHmac('sha256', this.sessionSecret).update(payload).digest('base64url')
    return {
      token: `v${String(COOKIE_VERSION)}.${payload}.${sig}`,
      sessionId,
      expiresAt,
      maxAgeSeconds: this.sessionTtlSeconds,
    }
  }

  /**
   * Verify a `dsh_hosted_session` cookie token against signature, expiry, and revocation.
   *
   * @param token Raw `dsh_hosted_session` cookie value.
   * @returns Verified session claims if valid, otherwise `undefined`.
   */
  verifySessionToken(token: string | undefined): HostedSessionClaims | undefined {
    if (token === undefined || token === '') return undefined
    const parts = token.split('.')
    if (parts.length !== 3) return undefined
    const [version, payload, sig] = parts
    if (version !== `v${String(COOKIE_VERSION)}` || !payload || !sig) return undefined

    const expectedSig = createHmac('sha256', this.sessionSecret).update(payload).digest()
    const actualSig = Buffer.from(sig, 'base64url')
    if (actualSig.byteLength !== expectedSig.byteLength || !timingSafeEqual(actualSig, expectedSig)) {
      return undefined
    }

    let decoded: unknown
    try {
      decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    } catch {
      return undefined
    }
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return undefined
    const record = decoded as Record<string, unknown>
    if (
      record['v'] !== COOKIE_VERSION
      || typeof record['uid'] !== 'string'
      || typeof record['sid'] !== 'string'
      || typeof record['tv'] !== 'number'
      || !Number.isSafeInteger(record['tv'])
      || typeof record['iat'] !== 'number'
      || typeof record['exp'] !== 'number'
    ) {
      return undefined
    }
    try {
      assertSafeHostedUserId(record['uid'])
    } catch {
      return undefined
    }

    const now = this.clock()
    if (record['exp'] <= now) return undefined
    if (this.revokedSessions.has(record['sid'])) return undefined

    return {
      userId: record['uid'] as EnterpriseUserId,
      sessionId: record['sid'],
      tokenVersion: record['tv'],
      issuedAt: record['iat'],
      expiresAt: record['exp'],
    }
  }

  /**
   * Revoke a session ID so its cookie cannot be replayed after logout.
   *
   * @param sessionId Session identifier to mark as revoked.
   * @param expiresAt Original session expiry timestamp in milliseconds used to prune the revocation map.
   */
  revokeSession(sessionId: string, expiresAt: number): void {
    this.revokedSessions.set(sessionId, expiresAt)
    const now = this.clock()
    for (const [sid, exp] of this.revokedSessions) {
      if (exp <= now) this.revokedSessions.delete(sid)
    }
  }

  /**
   * Build the `Set-Cookie` header value for an issued session token.
   *
   * @param token Signed `dsh_hosted_session` token value.
   * @param maxAgeSeconds Cookie lifetime in seconds.
   * @returns Formatted `Set-Cookie` header value scoped to `/app`.
   */
  formatSessionCookie(token: string, maxAgeSeconds: number): string {
    return `dsh_hosted_session=${token}; Path=/app; HttpOnly; Secure; SameSite=Lax; Max-Age=${String(maxAgeSeconds)}`
  }

  /**
   * Build the `Set-Cookie` header value that clears `dsh_hosted_session`.
   *
   * @returns Formatted `Set-Cookie` header value that expires the cookie immediately.
   */
  formatClearSessionCookie(): string {
    return 'dsh_hosted_session=; Path=/app; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT'
  }

  /**
   * Return the user's isolated directory layout (validated against path traversal).
   *
   * @param userId Enterprise user identifier.
   * @returns Resolved directory and configuration paths for the user's workspace.
   */
  resolveUserWorkspace(userId: string): HostedUserWorkspace {
    const safeId = assertSafeHostedUserId(userId)
    const usersRoot = resolve(this.dataDir, 'users')
    const userRootDir = resolve(usersRoot, safeId)
    /* v8 ignore next 3 -- assertSafeHostedUserId already rejects path separators and traversal segments. */
    if (!userRootDir.startsWith(usersRoot + sep)) {
      throw new InvalidHostedUserIdError(userId)
    }
    const homeDir = join(userRootDir, 'home')
    const workspaceDir = join(userRootDir, 'workspace')
    const runtimeDir = join(userRootDir, 'runtime')
    return {
      userRootDir,
      homeDir,
      workspaceDir,
      runtimeDir,
      enterpriseConfigPath: join(runtimeDir, 'enterprise.json'),
      hostedPatchPath: join(runtimeDir, 'hosted-web.patch.yml'),
      credentialsPath: join(homeDir, '.credentials.yaml'),
    }
  }

  /**
   * Return current lifecycle state for a user's instance, or undefined if not running.
   *
   * @param userId Enterprise user identifier.
   * @returns Current instance lifecycle state, or `undefined` when absent or stopping.
   */
  getInstanceState(userId: string): HostedInstanceState | undefined {
    const entry = this.instances.get(userId)
    if (entry === undefined || entry.state === 'stopping') return undefined
    return entry.state
  }

  /** Return current number of tracked per-user instances. */
  get activeInstanceCount(): number {
    return this.instances.size
  }

  /**
   * Ensure the user has a running isolated `dsh web` instance (Single-flight per user).
   * Evicts the longest-idle instance when at capacity; throws `WorkspaceCapacityError` if still full.
   *
   * @param userId Enterprise user identifier.
   * @param seed Optional user profile and TTL, or a resolver invoked only on a cold start, used to mint
   * a fresh hosted refresh-token chain on launch.
   * @returns Active hosted instance handle with loopback port and internal auth cookie.
   */
  async ensureInstance(
    userId: string,
    seed?: HostedUserSeed | (() => HostedUserSeed | undefined),
  ): Promise<HostedInstanceHandle> {
    if (this.closed) throw new Error('HostedWebManager is closed')
    const safeId = assertSafeHostedUserId(userId)

    // Reuse an already running or starting instance without overwriting its rotated credentials.
    const existing = this.instances.get(safeId)
    if (existing !== undefined) {
      existing.lastActiveAt = this.clock()
      if (existing.state === 'running' && existing.port !== undefined && existing.internalCookie !== undefined) {
        return this.toHandle(existing)
      }
      return existing.startPromise as Promise<HostedInstanceHandle>
    }

    const inFlight = this.pendingEnsures.get(safeId)
    if (inFlight !== undefined) return inFlight

    const pending = this.startColdInstance(safeId, seed).finally(() => {
      if (this.pendingEnsures.get(safeId) === pending) {
        this.pendingEnsures.delete(safeId)
      }
    })
    this.pendingEnsures.set(safeId, pending)
    return pending
  }

  private async startColdInstance(
    safeId: string,
    seed?: HostedUserSeed | (() => HostedUserSeed | undefined),
  ): Promise<HostedInstanceHandle> {
    if (this.instances.size >= this.maxInstances) {
      const evicted = await this.evictLongestIdleInstance()
      if (!evicted || this.instances.size >= this.maxInstances) {
        throw new WorkspaceCapacityError(this.maxInstances)
      }
    }
    if (this.closed) throw new Error('HostedWebManager is closed')

    let hostedRefreshTokenHash: string | undefined
    let hostedRefreshToken: string | undefined
    const resolvedSeed = typeof seed === 'function' ? seed() : seed
    if (resolvedSeed !== undefined) {
      hostedRefreshToken = 'dsh_hrt_' + randomBytes(32).toString('base64url')
      hostedRefreshTokenHash = createHash('sha256').update(hostedRefreshToken).digest('hex')
    }

    const workspace = this.prepareUserWorkspace(safeId, resolvedSeed, hostedRefreshToken)
    if (resolvedSeed !== undefined) {
      insertRefreshToken(this.db, resolvedSeed.profile.userId, hostedRefreshTokenHash as string, this.clock())
    }

    const entry: HostedInstanceEntry = {
      userId: safeId,
      state: 'starting',
      lastActiveAt: this.clock(),
      activeStreams: 0,
      workspace,
      ...(hostedRefreshTokenHash === undefined ? {} : { hostedRefreshTokenHash }),
    }
    this.instances.set(safeId, entry)

    const startPromise = this.launchForEntry(entry)
    entry.startPromise = startPromise
    return startPromise
  }

  /**
   * Gracefully stop and remove a user's hosted instance (e.g. on logout).
   *
   * @param userId Enterprise user identifier whose instance should be stopped.
   */
  async terminateUser(userId: string): Promise<void> {
    const entry = this.instances.get(userId)
    if (entry === undefined) return
    await this.stopEntry(entry)
  }

  /**
   * Reap all running instances that have been idle for at least `idleTimeoutMs` with zero active streams.
   *
   * @param now Current timestamp in milliseconds (defaults to the manager's clock).
   * @returns List of user IDs whose idle instances were stopped and removed.
   */
  async reapIdleInstances(now: number = this.clock()): Promise<string[]> {
    const victims: HostedInstanceEntry[] = []
    for (const entry of this.instances.values()) {
      if (entry.state === 'running' && entry.activeStreams === 0 && (now - entry.lastActiveAt) >= this.idleTimeoutMs) {
        victims.push(entry)
      }
    }
    const reaped: string[] = []
    for (const victim of victims) {
      await this.stopEntry(victim)
      reaped.push(victim.userId)
    }
    return reaped
  }

  /** Shut down every managed per-user instance and close the loopback bridge. */
  async close(): Promise<void> {
    this.closed = true
    const entries = [...this.instances.values()]
    await Promise.all(entries.map(entry => this.stopEntry(entry)))
    this.instances.clear()
    this.revokedSessions.clear()
    this.localLlmTunnelRegistry.close()
    await this.localLlmBridge.close()
  }

  private revokeEntryBridgeToken(entry: HostedInstanceEntry): void {
    const token = entry.bridgeToken
    if (token === undefined) return
    entry.bridgeToken = undefined
    this.localLlmBridge.revokeToken(token)
  }

  private revokeEntryCredentials(entry: HostedInstanceEntry): void {
    this.revokeEntryBridgeToken(entry)
    const tokenHash = entry.hostedRefreshTokenHash
    if (tokenHash === undefined) return
    entry.hostedRefreshTokenHash = undefined
    try {
      revokeRefreshTokenChain(this.db, tokenHash, this.clock())
    } catch (error) {
      this.logger?.warn('Failed to revoke hosted web refresh token chain', entry.userId, error)
    }
  }

  private resolveInternalClientKey(): string {
    if (this.cachedClientKey !== undefined) return this.cachedClientKey
    ensurePrivateDir(this.dataDir)
    const keyFilePath = join(this.dataDir, HOSTED_CLIENT_KEY_FILE)
    if (existsSync(keyFilePath)) {
      const saved = readFileSync(keyFilePath, 'utf8').trim()
      if (saved.length > 0) {
        this.cachedClientKey = saved
        return saved
      }
    }
    const keyService = new ClientKeyService(this.db, this.clock)
    const created = keyService.create(HOSTED_CLIENT_KEY_NAME)
    writePrivateFileAtomic(keyFilePath, `${created.key}\n`)
    this.cachedClientKey = created.key
    return created.key
  }

  private prepareUserWorkspace(userId: string, seed?: HostedUserSeed, hostedRefreshToken?: string): HostedUserWorkspace {
    const workspace = this.resolveUserWorkspace(userId)
    ensurePrivateDir(this.dataDir)
    ensurePrivateDir(resolve(this.dataDir, 'users'))
    ensurePrivateDir(workspace.userRootDir)
    ensurePrivateDir(workspace.homeDir)
    ensurePrivateDir(workspace.workspaceDir)
    ensurePrivateDir(workspace.runtimeDir)

    const authBase = `${this.gatewayBaseUrl}/auth`
    const gatewayBase = `${this.gatewayBaseUrl}/v1`
    const enterpriseConfig = {
      schema: 1,
      authBase,
      gatewayBase,
      clientKey: this.resolveInternalClientKey(),
    }
    writePrivateFileAtomic(workspace.enterpriseConfigPath, JSON.stringify(enterpriseConfig, null, 2) + '\n')
    writePrivateFileAtomic(workspace.hostedPatchPath, renderHostedWebPatchYaml())

    if (seed !== undefined && hostedRefreshToken !== undefined) {
      writeEnterpriseCredentialSeed(workspace.credentialsPath, authBase, hostedRefreshToken, seed)
    }
    return workspace
  }

  private async launchForEntry(entry: HostedInstanceEntry): Promise<HostedInstanceHandle> {
    let launched: HostedWebLaunchedProcess | undefined
    try {
      const bridgeUrl = await this.localLlmBridge.ensureStarted()
      const bridgeToken = this.localLlmBridge.registerToken(entry.userId)
      entry.bridgeToken = bridgeToken
      const env = buildIsolatedChildEnv(process.env, entry.workspace, this.extraCaCerts, {
        url: bridgeUrl,
        token: bridgeToken,
      })
      const args = [
        '--profile', 'web',
        '--patch', entry.workspace.hostedPatchPath,
        '--no-open',
        '--host', '127.0.0.1',
        '--port', '0',
      ]
      launched = await this.launcher({
        userId: entry.userId,
        workspace: entry.workspace,
        env,
        args,
        binPath: this.dshBinPath,
        startupTimeoutMs: this.startupTimeoutMs,
      })

      if (entry.stopped || this.closed || this.instances.get(entry.userId) !== entry) {
        throw new Error(`Hosted web instance for ${entry.userId} was cancelled during startup`)
      }

      const internalCookie = await exchangeInternalAuthCookie(launched.port, launched.launchToken, this.startupTimeoutMs)

      if (this.isCancelledEntry(entry)) {
        throw new Error(`Hosted web instance for ${entry.userId} was cancelled after auth exchange`)
      }

      entry.process = launched
      entry.port = launched.port
      entry.internalCookie = internalCookie
      entry.state = 'running'
      entry.lastActiveAt = this.clock()

      launched.onExit?.(() => {
        this.revokeEntryCredentials(entry)
        if (this.instances.get(entry.userId) === entry) {
          this.instances.delete(entry.userId)
        }
      })

      return this.toHandle(entry)
    } catch (error) {
      this.revokeEntryCredentials(entry)
      if (launched !== undefined) {
        await launched.stop().catch(() => undefined)
      }
      if (this.instances.get(entry.userId) === entry) {
        this.instances.delete(entry.userId)
      }
      throw error
    }
  }

  private isCancelledEntry(entry: HostedInstanceEntry): boolean {
    return entry.stopped === true || this.closed || this.instances.get(entry.userId) !== entry
  }

  private toHandle(entry: HostedInstanceEntry): HostedInstanceHandle {
    /* v8 ignore next 3 -- running entries always have port and internalCookie; toHandle is only called after launch completes. */
    if (entry.port === undefined || entry.internalCookie === undefined) {
      throw new Error(`Hosted web instance for ${entry.userId} is not running`)
    }
    const port = entry.port
    const internalCookie = entry.internalCookie
    return {
      userId: entry.userId,
      port,
      internalCookie,
      workspace: entry.workspace,
      touch: () => {
        entry.lastActiveAt = this.clock()
      },
      acquireStream: () => {
        entry.activeStreams += 1
        entry.lastActiveAt = this.clock()
        let released = false
        return () => {
          if (released) return
          released = true
          entry.activeStreams = Math.max(0, entry.activeStreams - 1)
          entry.lastActiveAt = this.clock()
        }
      },
    }
  }

  private async evictLongestIdleInstance(): Promise<boolean> {
    let candidate: HostedInstanceEntry | undefined
    for (const entry of this.instances.values()) {
      if (entry.state !== 'running' || entry.activeStreams > 0) continue
      if (candidate === undefined || entry.lastActiveAt < candidate.lastActiveAt) {
        candidate = entry
      }
    }
    if (candidate === undefined) return false
    await this.stopEntry(candidate)
    return true
  }

  private async stopEntry(entry: HostedInstanceEntry): Promise<void> {
    entry.stopped = true
    entry.state = 'stopping'
    this.revokeEntryCredentials(entry)
    if (this.instances.get(entry.userId) === entry) {
      this.instances.delete(entry.userId)
    }
    try {
      await entry.process?.stop()
    } catch (error) {
      this.logger?.warn('Failed to stop hosted web instance cleanly', entry.userId, error)
    }
  }
}
