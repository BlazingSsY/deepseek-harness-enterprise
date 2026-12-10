import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const loaderSmokeManifest = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-loader-smoke/package.json')
const fixtures = join(dirname(loaderSmokeManifest), 'tests/fixtures')

/** Isolated installation and deployment paths for tests of ordinary client startup. */
export const enterpriseClientEnv = {
  DSH_DESKTOP_ENTERPRISE_CONFIG: join(fixtures, 'enterprise-client.json'),
  DSH_ENTERPRISE_DEPLOY_PATH: join(fixtures, 'absent-deploy.yml'),
}
