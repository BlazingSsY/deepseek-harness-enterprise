import { expect, it } from 'vitest'
import { resolveKylinDistributionVersion } from './kylin-distribution-version.mjs'

it('preserves legacy artifact naming when no distribution revision is selected', () => {
  expect(resolveKylinDistributionVersion('0.2.1-alpha.2', {})).toEqual({ artifactVersion: '0.2.1-alpha.2' })
})

it.each(['1', '2', '10'])('distinguishes distribution %s without changing the application version', (revision) => {
  expect(resolveKylinDistributionVersion('0.2.1-alpha.2', { DSH_KYLIN_REVISION: revision })).toEqual({
    artifactVersion: `0.2.1-alpha.2-kylin.${revision}`, revision: Number(revision), buildNumber: `kylin.${revision}`,
  })
})

it.each(['', '0', '-1', '01', '1.0', '2 ', ' 2', '2\n', '+2', '1e2', 'NaN', '9007199254740992', '../2'])
('rejects invalid revision %j before selecting output names', (revision) => {
  expect(() => resolveKylinDistributionVersion('0.2.1-alpha.2', { DSH_KYLIN_REVISION: revision }))
    .toThrow('DSH_KYLIN_REVISION must be a positive safe integer')
})
