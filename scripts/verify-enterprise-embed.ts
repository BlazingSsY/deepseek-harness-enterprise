/** Reject enterprise client installation values in tracked delivery inputs. */
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { JSON_SCHEMA, loadAll, type Mark, Type, YAMLException } from 'js-yaml'
import ts from 'typescript'

const keyFields = new Map([
  ['authBase', 'DSH_ENTERPRISE_AUTH_BASE'], ['gatewayBase', 'DSH_ENTERPRISE_GATEWAY_BASE'], ['clientKey', 'DSH_ENTERPRISE_CLIENT_KEY'],
])
const names = [...keyFields.keys(), ...keyFields.values()]
const sourceSuffixes = ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'json5',
  'yml', 'yaml', 'sh', 'bash', 'zsh', 'ps1', 'psm1', 'cmd', 'bat', 'py', 'go', 'rs', 'toml', 'cfg', 'conf', 'ini', 'properties', 'env']
const pathspecs = [...sourceSuffixes.map(suffix => '*.' + suffix), '*.example', '*.sample', '.env*', '*/.env*',
  'Dockerfile*', '*/Dockerfile*', 'Makefile', '*/Makefile']
const privateName = /(?:^|\/)enterprise(?:\.local)?\.json$/iu
const fixtureDirectory = /(?:^|\/)(?:fixtures|__fixtures__)\//u
const yamlSchema = JSON_SCHEMA.extend(new Type('tag:yaml.org,2002:js', { kind: 'scalar' }))

function isSource(file: string): boolean {
  const name = basename(file).toLowerCase().replace(/\.(?:example|sample)$/u, '')
  return sourceSuffixes.includes(name.split('.').at(-1) ?? '') || /^\.env(?:\.|$)|^dockerfile(?:\.|$)|^makefile$/u.test(name)
}

function safeLiteral(field: string, raw: string, example: boolean): boolean {
  const value = raw.trim()
  const env = keyFields.get(field) ?? field
  if (!value || value === '<REDACTED>' || value === env) return true
  if (/^\$(?:\w+|\{\w+\}|env:\w+)$/iu.test(value)) return true
  // A secret reference may have an edition guard and an empty fallback in the shared workflow.
  if (SECRET_REFERENCE.test(value)) return true
  if (env === 'DSH_ENTERPRISE_CLIENT_KEY') return example && /^(?:k-|mcp-client\/)[\w.-]+$/u.test(value)
  if (!URL.canParse(value)) return example && !/[.:/@]/u.test(value)
  const host = new URL(value).hostname.toLowerCase()
  return /(?:^|\.)(?:example|intra)\.test$/u.test(host)
}

type Inspect = (field: string, value: string, line: number) => void

function inspectScript(file: string, text: string, inspect: Inspect): void {
  const json = /\.json[5c]?$/iu.test(file)
  const source = json ? ts.parseJsonText(file, text) : ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
  function nameOf(node: ts.Node): string | undefined {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text
    if (ts.isPropertyAccessExpression(node)) return node.name.text
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text
    if (ts.isComputedPropertyName(node) && ts.isStringLiteralLike(node.expression)) return node.expression.text
    return undefined
  }
  function constantText(value: ts.Expression): string | undefined {
    if (ts.isStringLiteralLike(value) || ts.isNumericLiteral(value)) return value.text
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = constantText(value.left)
      const right = constantText(value.right)
      if (left !== undefined && right !== undefined) return left + right
    }
    return undefined
  }
  function literals(field: string, value: ts.Expression): void {
    const text = constantText(value)
    if (text !== undefined) {
      inspect(field, text, source.getLineAndCharacterOfPosition(value.getStart(source)).line + 1)
      return
    }
    if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) {
      literals(field, value.expression)
    } else if (ts.isConditionalExpression(value)) {
      literals(field, value.whenTrue)
      literals(field, value.whenFalse)
    } else if (ts.isBinaryExpression(value) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.AmpersandAmpersandToken].includes(value.operatorToken.kind)) {
      literals(field, value.left)
      literals(field, value.right)
    } else if (ts.isTemplateExpression(value) && /^https?:\/\/[^/]+/iu.test(value.head.text)) {
      inspect(field, value.head.text, source.getLineAndCharacterOfPosition(value.getStart(source)).line + 1)
    }
  }
  function visit(node: ts.Node): void {
    let field: string | undefined
    let value: ts.Expression | undefined
    if (ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) {
      field = nameOf(node.name)
      value = node.initializer
    } else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
      ts.SyntaxKind.BarBarEqualsToken].includes(node.operatorToken.kind)) {
      field = nameOf(node.left)
      value = node.right
    }
    if (field && names.includes(field) && value) literals(field, value)
    ts.forEachChild(node, visit)
  }
  visit(source)
}

interface YamlNode { start: number; line: number; value?: unknown; children: YamlNode[] }

// A secret reference may have an edition guard and an empty fallback in the shared workflow.
const SECRET_REFERENCE = new RegExp('^\\$\\{\\{\\s*'
  + "(?:inputs\\.edition\\s*===?\\s*'enterprise'\\s*&&\\s*)?"
  + '(?:secrets|env|vars|inputs)\\.\\w+'
  + "(?:\\s*\\|\\|\\s*'')?"
  + '\\s*\\}\\}$', 'u')

function inspectYaml(text: string, inspect: Inspect, lines: Set<number>): void {
  const stack: YamlNode[] = []
  try {
    loadAll(text, () => undefined, { schema: yamlSchema, onWarning: () => undefined, listener(event, state) {
      if (event === 'open') {
        stack.push({ start: state.position, line: state.line + 1, children: [] })
        return
      }
      const node = stack.pop()
      if (node === undefined) throw new Error('YAML listener closed a node that was never opened')
      node.value = state.result
      if (state.kind === 'mapping') {
        for (let i = 0; i + 1 < node.children.length; i += 2) {
          const fieldNode = node.children[i]
          const child = node.children[i + 1]
          if (fieldNode === undefined || child === undefined) continue
          if (typeof fieldNode.value !== 'string' || !names.includes(fieldNode.value)) continue
          if (typeof child.value !== 'string' && typeof child.value !== 'number') continue
          const prefix = /^[ \t]*(?:[|>][^\n]*\n)?\s*/u.exec(text.slice(child.start))?.[0] ?? ''
          inspect(fieldNode.value, String(child.value), child.line + prefix.split('\n').length - 1)
        }
      }
      node.children = []
      stack.at(-1)?.children.push(node)
    } })
  } catch (error) {
    // YAMLException.message and .mark.snippet contain the original configuration.
    if (!(error instanceof YAMLException)) throw error
    // The declared mark type is required, but js-yaml leaves it unset for non-parse errors.
    const mark = error.mark as Mark | undefined
    lines.add((mark?.line ?? 0) + 1)
  }
}

function inspectAssignments(text: string, yaml: boolean, inspect: Inspect): void {
  const pattern = new RegExp('(?<![\\w$])["\']?(authBase|gatewayBase|clientKey|DSH_ENTERPRISE_(?:AUTH_BASE|GATEWAY_BASE|CLIENT_KEY))'
    + '["\']?\\s*([:=])(?!=)\\s*(?:"([^"]*)"|\'([^\']*)\'|(\\$\\{\\w+\\}|[^\\s#,;}]+))', 'gu')
  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    if (/^\s*(?:#|\/\/)/u.test(line)) continue
    for (const match of line.matchAll(pattern)) {
      const field = match[1]
      const value = match[3] ?? match[4] ?? match[5]
      if (field === undefined || value === undefined) continue
      if (!yaml || match[2] === '=') inspect(field, value, index + 1)
    }
  }
}

function findings(file: string, bytes: Buffer): number[] {
  if (bytes.includes(0)) return []
  const text = bytes.toString('utf8')
  if (!names.some(name => text.includes(name))) return []
  const lines = new Set<number>()
  const example = fixtureDirectory.test(file)
    || /(?:^|\/)(?:tests?|__tests__|examples?|snapshots)\/|\.(?:example|sample|spec|test|e2e)(?:\.|$)/u.test(file)
  const inspect: Inspect = (field, value, line) => {
    if (!safeLiteral(field, value, example)) lines.add(line)
  }
  const name = file.replace(/\.(?:example|sample)$/iu, '')
  if (/\.(?:[cm]?[jt]sx?|json[5c]?)$/iu.test(name)) {
    inspectScript(name, text, inspect)
  } else {
    const yaml = /\.ya?ml$/iu.test(name)
    if (yaml) inspectYaml(text, inspect, lines)
    inspectAssignments(text, yaml, inspect)
  }
  return [...lines]
}

function git(cwd: string, args: string[], input?: string, noMatches = false): Buffer {
  const result = spawnSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    input, windowsHide: true, maxBuffer: 128 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'],
  })
  if (result.error || (result.status !== 0 && !(noMatches && result.status === 1))) {
    throw new Error('Could not inspect tracked enterprise delivery inputs')
  }
  return result.stdout
}

function paths(bytes: Buffer): string[] {
  return bytes.toString('utf8').split('\0').filter(Boolean)
}

function workingFile(root: string, file: string): Buffer | undefined {
  let path = root
  const parts = file.split('/')
  for (const [index, part] of parts.entries()) {
    path = join(path, part)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat || (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) return undefined
  }
  return readFileSync(path)
}

/**
 * Find private configuration filenames and embedded literals in staged or tracked working files.
 * @param cwd Any directory in the delivery repository, including the nested enterprise edition.
 * @returns Deduplicated Git-root-relative locations in path and one-based line order.
 */
export function verifyEnterpriseEmbed(cwd: string): string[] {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).toString('utf8').trimEnd()
  const index = paths(git(root, ['ls-files', '--stage', '-z']))
  if (!index.length) throw new Error('No tracked delivery inputs')
  const hits = new Map<string, Set<number>>()
  const add = (file: string, lines: number[]) => {
    if (!lines.length) return
    const set = hits.get(file) ?? new Set<number>()
    for (const line of lines) set.add(line)
    hits.set(file, set)
  }
  const tracked = new Map<string, string>()
  for (const row of index) {
    const tab = row.indexOf('\t')
    const [mode, oid, stage] = row.slice(0, tab).split(' ')
    const file = row.slice(tab + 1)
    if (privateName.test(file) && !fixtureDirectory.test(file)) add(file, [1])
    else if (isSource(file) && stage !== '0') add(file, [1])
    else if (mode?.startsWith('100') && oid && isSource(file)) tracked.set(file, oid)
  }
  // Git's content prefilter sees index blobs only and never opens forbidden configurations.
  const matched = new Set(paths(git(root, ['grep', '--cached', '--no-textconv', '-IlzF',
    ...names.flatMap(name => ['-e', name]), '--', ...pathspecs.map(glob => ':(icase)' + glob),
    ':(exclude,icase,glob)**/enterprise.local.json', ':(exclude,icase,glob)**/enterprise.json'], undefined, true)))
  const candidates = [...tracked].filter(([file]) => matched.has(file) || privateName.test(file))
  // Read candidate blobs in batches so a large checkout does not spawn Git once per file.
  for (let i = 0; i < candidates.length; i += 32) {
    const batch = candidates.slice(i, i + 32)
    const data = git(root, ['cat-file', '--batch'], batch.map(([, oid]) => oid).join('\n') + '\n')
    let offset = 0
    for (const [file, oid] of batch) {
      const end = data.indexOf(10, offset)
      const [hash, type, size] = data.toString('ascii', offset, end).split(' ')
      const length = Number(size)
      if (end < 0 || hash !== oid || type !== 'blob' || !Number.isSafeInteger(length) || length < 0 || end + length + 1 >= data.length) {
        throw new Error('Could not read a tracked Git blob')
      }
      offset = end + 1
      add(file, findings(file, data.subarray(offset, offset + length)))
      offset += length + 1
    }
  }
  for (const file of paths(git(root, ['diff-files', '--name-only', '--no-ext-diff', '--no-textconv', '-z', '--diff-filter=MT']))) {
    if (!tracked.has(file)) continue
    const bytes = workingFile(root, file)
    if (bytes) add(file, findings(file, bytes))
  }
  return [...hits.keys()].sort().flatMap((file) => {
    const printable = file.replace(/[\u0000-\u001f\u007f]/gu, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
    const lines = hits.get(file)
    return lines === undefined ? [] : [...lines].sort((a, b) => a - b).map(line => printable + ':' + String(line))
  })
}

if (import.meta.main) {
  try {
    const locations = verifyEnterpriseEmbed(process.cwd())
    for (const location of locations) console.error(location)
    if (locations.length) process.exitCode = 1
  } catch {
    console.error('verify-enterprise-embed could not inspect tracked delivery inputs')
    process.exitCode = 1
  }
}
