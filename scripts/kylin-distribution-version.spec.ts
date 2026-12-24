import { expect, it } from 'vitest'
import { resolveKylinDistributionVersion } from './kylin-distribution-version.mjs'

it.each([undefined, ''])('selects the fixed -kylin tag when DSH_KYLIN_REVISION is %j', (revision) => {
  const env: NodeJS.ProcessEnv = revision === undefined ? {} : { DSH_KYLIN_REVISION: revision }
  const result = resolveKylinDistributionVersion('0.2.1-alpha.2', env)
  expect(result).toEqual({ artifactVersion: '0.2.1-alpha.2-kylin', buildNumber: 'kylin' })
  expect(result).not.toHaveProperty('revision')
})

it.each(['1', '2', '10'])('distinguishes distribution %s without changing the application version', (revision) => {
  expect(resolveKylinDistributionVersion('0.2.1-alpha.2', { DSH_KYLIN_REVISION: revision })).toEqual({
    artifactVersion: `0.2.1-alpha.2-kylin.${revision}`, revision: Number(revision), buildNumber: `kylin.${revision}`,
  })
})

it.each([' ', '\t', 'kylin', '-kylin', ';echo 1', '0', '-1', '01', '1.0', '2 ', ' 2', '2\n', '+2', '1e2', 'NaN', '9007199254740992', '../2'])
('rejects invalid revision %j before selecting output names', (revision) => {
  expect(() => resolveKylinDistributionVersion('0.2.1-alpha.2', { DSH_KYLIN_REVISION: revision }))
    .toThrow(/DSH_KYLIN_REVISION must be.*positive safe integer/u)
})
