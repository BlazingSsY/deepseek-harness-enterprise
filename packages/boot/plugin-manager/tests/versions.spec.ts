/** Reading `pnpm view` answers about published versions. */
import { expect, it } from 'vitest'
import { newerVersions, versionFacts } from '../src/versions.ts'

it('reads one version\'s manifest, keeping the asked identity when the answer omits it', () => {
  const bundle = { bundle: { patch: './p.yml' } }
  expect(versionFacts({ name: 'x', version: '1.0.0', engines: { dsh: '>=1' }, peerDependencies: { a: '1' }, deprecated: 'old', dsh: bundle }, 'y', '2.0.0')).toEqual({
    manifest: { name: 'x', version: '1.0.0', engines: { dsh: '>=1' }, peerDependencies: { a: '1' } }, bundle: true, deprecated: 'old',
  })
  expect(versionFacts({ dsh: { bundle: 'no' }, deprecated: '' }, 'y', '2.0.0')).toEqual({ manifest: { name: 'y', version: '2.0.0' }, bundle: false })
  expect(versionFacts('scalar', 'y', '2.0.0')).toEqual({ manifest: { name: 'y', version: '2.0.0' }, bundle: false })
})

it('orders newer semver versions newest first and ignores time and tags that are not objects', () => {
  expect(newerVersions({ versions: ['1.0.0', '1.10.0', '1.2.0', 7], time: 'x', 'dist-tags': [] }, '1.0.0')).toEqual([
    { version: '1.10.0', tags: [], prerelease: false },
    { version: '1.2.0', tags: [], prerelease: false },
  ])
  expect(() => newerVersions(null, '1.0.0')).toThrow('pnpm view answered no versions')
})

it('treats -intranet.<N> revisions as newer stable releases and safely handles invalid installed versions', () => {
  expect(newerVersions({
    versions: ['0.6.1', '0.6.1-rc.1', '0.6.1-intranet.1', '0.6.1-intranet.3', '0.6.2-beta.1'],
    time: {},
    'dist-tags': {},
  }, '0.6.1')).toEqual([
    { version: '0.6.2-beta.1', tags: [], prerelease: true },
    { version: '0.6.1-intranet.3', tags: [], prerelease: false },
    { version: '0.6.1-intranet.1', tags: [], prerelease: false },
  ])
  expect(newerVersions({ versions: ['0.6.1', '0.6.1-intranet.2'], time: {}, 'dist-tags': {} }, '0.6.1-intranet.3')).toEqual([])
  expect(newerVersions({ versions: ['1.0.0', '1.1.0'], time: {}, 'dist-tags': {} }, 'dev')).toEqual([])
})
