/** Regression verification that Kylin packaging workflows inject enterprise secrets without plaintext leaks. */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { load } from 'js-yaml'
import { expect, it } from 'vitest'

const REQUIRED_ENTERPRISE_ENV_VARS = [
  'DSH_ENTERPRISE_AUTH_BASE',
  'DSH_ENTERPRISE_GATEWAY_BASE',
  'DSH_ENTERPRISE_CLIENT_KEY',
] as const

const OPTIONAL_ENTERPRISE_ENV_VARS = [
  'DSH_ENTERPRISE_MODELS_JSON',
  'DSH_ENTERPRISE_CA_CERT',
] as const

const TRACKED_ENTERPRISE_SECRET_ENV_SET: ReadonlySet<string> = new Set([
  ...REQUIRED_ENTERPRISE_ENV_VARS,
  ...OPTIONAL_ENTERPRISE_ENV_VARS,
])

const ALL_TRACKED_ENTERPRISE_NAMES = [
  ...REQUIRED_ENTERPRISE_ENV_VARS,
  ...OPTIONAL_ENTERPRISE_ENV_VARS,
  'DSH_ENTERPRISE_MODELS_FILE',
  'DSH_ENTERPRISE_CA_CERT_FILE',
  'authBase',
  'gatewayBase',
  'clientKey',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSecretExpressionFor(name: string, value: unknown): boolean {
  if (typeof value !== 'string') return false
  const pattern = new RegExp(
    `^\\$\\{\\{\\s*(?:inputs\\.edition\\s*===?\\s*'enterprise'\\s*&&\\s*)?secrets\\.${name}(?:\\s*\\|\\|\\s*'')?\\s*\\}\\}$`,
    'u',
  )
  return pattern.test(value.trim())
}

function hasDockerRunEnvFlag(runScript: string, name: string): boolean {
  const normalized = runScript.replace(/\\\r?\n/gu, ' ')
  const pattern = new RegExp(`(?:^|\\s)--env\\s+${name}(?=\\s|$)`, 'u')
  return pattern.test(normalized)
}

function assertNoPlaintextEnterpriseAssignments(yamlText: string): void {
  const urlOrLiteralAssignment = new RegExp(
    `(?:^|[\\s"'])(?:${ALL_TRACKED_ENTERPRISE_NAMES.join('|')})\\s*[:=]\\s*(?!\\$\\{\\{\\s*(?:inputs\\.edition\\s*===?\\s*'enterprise'\\s*&&\\s*)?secrets\\.)(?:https?://|["']?(?:k-|[^\\s"'#}{]+\\.[^\\s"'#}{]+))`,
    'iu',
  )
  for (const [index, line] of yamlText.split(/\r?\n/u).entries()) {
    if (/^\s*#/u.test(line)) continue
    if (urlOrLiteralAssignment.test(line)) {
      const matchedName = ALL_TRACKED_ENTERPRISE_NAMES.find(name => line.includes(name)) ?? 'enterprise'
      throw new Error(`Kylin workflow: plaintext or non-secret enterprise value for ${matchedName} at line ${String(index + 1)} (must read from secrets.*)`)
    }
  }
}

function validateEnvMapping(env: unknown, contextLabel: string): void {
  if (env === undefined) return
  if (!isRecord(env)) throw new Error(`Kylin workflow: ${contextLabel} env must be a mapping`)
  for (const [key, value] of Object.entries(env)) {
    if (key === 'DSH_ENTERPRISE_MODELS_FILE' || key === 'DSH_ENTERPRISE_CA_CERT_FILE') {
      throw new Error(`Kylin workflow: ${contextLabel} env must not pass ${key} into docker`)
    }
    if (key === 'authBase' || key === 'gatewayBase' || key === 'clientKey') {
      throw new Error(`Kylin workflow: ${contextLabel} env must not define raw ${key}`)
    }
    if (TRACKED_ENTERPRISE_SECRET_ENV_SET.has(key)) {
      if (!isSecretExpressionFor(key, value)) {
        throw new Error(`Kylin workflow: ${contextLabel} env.${key} must read from secrets.${key}`)
      }
    }
  }
}

/**
 * Validate that a Kylin packaging workflow injects enterprise embed settings from GitHub secrets,
 * forwards them via `docker run --env`, and contains no plaintext URLs or keys.
 * @param yamlText Raw workflow YAML content.
 * @returns Resolves without value when all workflow checks succeed; throws an explanatory error otherwise.
 */
export function verifyKylinPackageWorkflow(yamlText: string): void {
  assertNoPlaintextEnterpriseAssignments(yamlText)
  const parsed = load(yamlText)
  if (!isRecord(parsed) || !isRecord(parsed.jobs)) {
    throw new Error('Kylin workflow: workflow YAML must define a jobs mapping')
  }
  validateEnvMapping(parsed.env, 'workflow')

  let dockerSteps = 0
  for (const [jobId, job] of Object.entries(parsed.jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue
    validateEnvMapping(job.env, `job ${jobId}`)
    for (const [stepIndex, step] of job.steps.entries()) {
      if (!isRecord(step)) continue
      const label = `job ${jobId} step ${String(stepIndex + 1)}`
      validateEnvMapping(step.env, label)
      if (typeof step.run !== 'string') continue

      for (const name of [
        ...REQUIRED_ENTERPRISE_ENV_VARS,
        ...OPTIONAL_ENTERPRISE_ENV_VARS,
        'DSH_ENTERPRISE_MODELS_FILE',
        'DSH_ENTERPRISE_CA_CERT_FILE',
      ]) {
        const inlineAssign = new RegExp(`(?:--env\\s+|\\b)${name}=`, 'u')
        if (inlineAssign.test(step.run)) {
          throw new Error(`Kylin workflow: ${label} must not pass inline ${name}= value in run command (must read from secrets.*)`)
        }
      }

      if (!/\bdocker\s+run\b/u.test(step.run)) continue
      dockerSteps += 1
      if (!isRecord(step.env)) {
        throw new Error(`Kylin workflow: ${label} docker run step must define env from secrets.*`)
      }
      for (const required of REQUIRED_ENTERPRISE_ENV_VARS) {
        if (!isSecretExpressionFor(required, step.env[required])) {
          throw new Error(`Kylin workflow: ${label} env.${required} must read from secrets.${required}`)
        }
        if (!hasDockerRunEnvFlag(step.run, required)) {
          throw new Error(`Kylin workflow: ${label} docker run is missing --env ${required}`)
        }
      }
      for (const optional of OPTIONAL_ENTERPRISE_ENV_VARS) {
        const hasEnv = optional in step.env
        const hasFlag = hasDockerRunEnvFlag(step.run, optional)
        if (hasEnv !== hasFlag) {
          throw new Error(`Kylin workflow: ${label} must pair env.${optional} (secrets.*) with --env ${optional}`)
        }
        if (hasEnv && !isSecretExpressionFor(optional, step.env[optional])) {
          throw new Error(`Kylin workflow: ${label} env.${optional} must read from secrets.${optional}`)
        }
      }
    }
  }
  if (dockerSteps === 0) {
    throw new Error('Kylin workflow: missing docker run packaging step')
  }
}

/**
 * Validate that the Kylin packaging workflow uploads verified multi-arch artifacts
 * directly to a GitHub Draft Release instead of relying on Actions Artifacts storage.
 * @param yamlText Raw workflow YAML content.
 */
export function verifyKylinDraftReleaseUpload(yamlText: string): void {
  const parsed = load(yamlText)
  if (!isRecord(parsed) || !isRecord(parsed.jobs)) {
    throw new Error('Kylin workflow: workflow YAML must define a jobs mapping')
  }

  const permissions = parsed.permissions
  if (!isRecord(permissions) || permissions.contents !== 'write') {
    throw new Error('Kylin workflow: permissions.contents must be write for Draft Release uploads')
  }

  for (const [jobId, job] of Object.entries(parsed.jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue
    for (const [stepIndex, step] of job.steps.entries()) {
      if (!isRecord(step)) continue
      if (typeof step.uses === 'string' && step.uses.startsWith('actions/upload-artifact')) {
        throw new Error(`Kylin workflow: job ${jobId} step ${String(stepIndex + 1)} must not use actions/upload-artifact`)
      }
    }
  }

  const sourceJob = parsed.jobs.source
  if (!isRecord(sourceJob) || !isRecord(sourceJob.outputs) || typeof sourceJob.outputs.draft_release_tag !== 'string') {
    throw new Error('Kylin workflow: source job must output draft_release_tag')
  }
  const sourceSteps = Array.isArray(sourceJob.steps) ? sourceJob.steps : []
  const hasDraftCreate = sourceSteps.some(step =>
    isRecord(step)
    && typeof step.run === 'string'
    && /\bgh\s+release\s+create\b/u.test(step.run)
    && /--draft\b/u.test(step.run),
  )
  if (!hasDraftCreate) {
    throw new Error('Kylin workflow: source job must create or reuse a GitHub Draft Release via gh release')
  }

  const packageJob = parsed.jobs.package
  if (!isRecord(packageJob) || !Array.isArray(packageJob.steps)) {
    throw new Error('Kylin workflow: missing package job')
  }
  const hasUpload = packageJob.steps.some(step =>
    isRecord(step)
    && typeof step.run === 'string'
    && /\bgh\s+release\s+upload\b/u.test(step.run)
    && /--clobber\b/u.test(step.run)
    && /SHA256SUMS-\$\{arch\}\.txt/u.test(step.run)
    && /kylin-build-\$\{arch\}\.json/u.test(step.run),
  )
  if (!hasUpload) {
    throw new Error('Kylin workflow: package job must upload arch-scoped SHA256SUMS and build metadata via gh release upload --clobber')
  }
}

const ENTERPRISE_WORKFLOW_URL = new URL('../.github/workflows/kylin-package.yml', import.meta.url)
const ROOT_WORKFLOW_URL = new URL('../../.github/workflows/kylin-package.yml', import.meta.url)

it('desktop-app-T31 forwards enterprise secrets through docker run --env in tracked workflows without plaintext values', async () => {
  const enterpriseYaml = await readFile(ENTERPRISE_WORKFLOW_URL, 'utf8')
  expect(() => { verifyKylinPackageWorkflow(enterpriseYaml) }).not.toThrow()
  if (existsSync(ROOT_WORKFLOW_URL)) {
    const rootYaml = await readFile(ROOT_WORKFLOW_URL, 'utf8')
    expect(() => { verifyKylinPackageWorkflow(rootYaml) }).not.toThrow()
  }
})

it('desktop-app-T32 rejects workflow copies missing --env or using plaintext gateway URLs', async () => {
  const enterpriseYaml = await readFile(ENTERPRISE_WORKFLOW_URL, 'utf8')

  const missingClientKeyFlag = enterpriseYaml.replace(/--env DSH_ENTERPRISE_CLIENT_KEY\b/u, '')
  expect(missingClientKeyFlag).not.toBe(enterpriseYaml)
  expect(() => { verifyKylinPackageWorkflow(missingClientKeyFlag) }).toThrow(/missing --env DSH_ENTERPRISE_CLIENT_KEY/u)

  const plaintextGateway = enterpriseYaml.replace(
    /\$\{\{\s*secrets\.DSH_ENTERPRISE_GATEWAY_BASE\s*\}\}/u,
    'https://gw.intra.test/v1',
  )
  expect(plaintextGateway).not.toBe(enterpriseYaml)
  expect(() => { verifyKylinPackageWorkflow(plaintextGateway) }).toThrow(/DSH_ENTERPRISE_GATEWAY_BASE.*secrets\./u)
})

it('desktop-app-T33 uploads verified multi-arch artifacts to a GitHub Draft Release without actions/upload-artifact', async () => {
  const enterpriseYaml = await readFile(ENTERPRISE_WORKFLOW_URL, 'utf8')
  expect(() => { verifyKylinDraftReleaseUpload(enterpriseYaml) }).not.toThrow()

  const readOnlyPerms = enterpriseYaml.replace('contents: write', 'contents: read')
  expect(readOnlyPerms).not.toBe(enterpriseYaml)
  expect(() => { verifyKylinDraftReleaseUpload(readOnlyPerms) }).toThrow(/permissions\.contents must be write/u)

  const withUploadArtifact = `${enterpriseYaml}\n      - uses: actions/upload-artifact@v7.0.1\n`
  expect(() => { verifyKylinDraftReleaseUpload(withUploadArtifact) }).toThrow(/must not use actions\/upload-artifact/u)
})

it('supports optional fixed -kylin draft release tags without shell input interpolation', async () => {
  const enterpriseYaml = await readFile(ENTERPRISE_WORKFLOW_URL, 'utf8')
  const parsed = load(enterpriseYaml)
  expect(isRecord(parsed)).toBe(true)
  if (!isRecord(parsed) || !isRecord(parsed.jobs)) throw new Error('expected workflow jobs')
  const sourceJob = parsed.jobs.source
  if (!isRecord(sourceJob) || !Array.isArray(sourceJob.steps)) throw new Error('expected source steps')
  const draftStep: unknown = sourceJob.steps.find(
    (step: unknown) => isRecord(step) && step.id === 'draft_release',
  )
  expect(draftStep).toBeDefined()
  if (!isRecord(draftStep) || typeof draftStep.run !== 'string') throw new Error('expected draft_release run script')
  const concurrencyGroup = isRecord(parsed.concurrency) ? parsed.concurrency.group : undefined
  expect(concurrencyGroup).toBe("kylin-package-${{ inputs.revision || 'fixed-kylin' }}")
  expect(String(concurrencyGroup)).not.toContain('inputs.source_commit')
  expect(draftStep.run).toContain('DIST_SUFFIX="kylin"')
  expect(draftStep.run).toContain('DIST_SUFFIX="kylin.${REVISION}"')
  expect(draftStep.run).toContain('TAG="draft-kylin-${APP_VERSION}-${DIST_SUFFIX}"')
  expect(draftStep.run).toContain('TITLE="Draft Kylin Build ${APP_VERSION}-${DIST_SUFFIX}"')
  expect(draftStep.run).not.toContain('gh release edit')
  expect(draftStep.run).toContain("--json isDraft --jq '.isDraft'")
  expect(draftStep.run).toContain('gh release delete "$TAG" -R "$GITHUB_REPOSITORY" --yes')
  expect(draftStep.run).toMatch(
    /gh release create "\$TAG" -R "\$GITHUB_REPOSITORY"[\s\S]*--draft --prerelease --target "\$SOURCE_COMMIT"/u,
  )
  expect(draftStep.run).not.toMatch(/\$\{\{\s*inputs\./u)
})
