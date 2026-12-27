import { describe, expect, it } from 'vitest'
import {
  compareMarketVersions, isMarketPrerelease, isMarketVersionNewer, isValidMarketVersion,
  parseMarketIndex, parseMarketVersion, rcompareMarketVersions, satisfiesMarketVersion,
} from '../src/index.ts'

describe('market version comparator', () => {
  it('parses standard SemVer and enterprise -intranet.<N> revisions', () => {
    expect(parseMarketVersion('1.0.2-intranet.1')).toEqual({ raw: '1.0.2-intranet.1', base: '1.0.2', intranetRevision: 1 })
    expect(parseMarketVersion('1.0.2-intranet.12+meta.1')).toEqual({ raw: '1.0.2-intranet.12+meta.1', base: '1.0.2', intranetRevision: 12 })
    expect(parseMarketVersion('1.0.2')).toEqual({ raw: '1.0.2', base: '1.0.2', intranetRevision: null })
    expect(parseMarketVersion('1.0.2-rc.1')).toEqual({ raw: '1.0.2-rc.1', base: '1.0.2-rc.1', intranetRevision: null })
    expect(parseMarketVersion('1.0.2-intranet.0')).toEqual({ raw: '1.0.2-intranet.0', base: '1.0.2-intranet.0', intranetRevision: null })
    expect(parseMarketVersion('dev')).toBeNull()
    expect(parseMarketVersion('')).toBeNull()
    expect(isValidMarketVersion('1.0.2-intranet.1')).toBe(true)
    expect(isValidMarketVersion('dev')).toBe(false)
  })

  it('treats -intranet.<N> revisions (N >= 1) as stable releases and standard hyphens as prereleases', () => {
    expect(isMarketPrerelease('1.0.2-intranet.1')).toBe(false)
    expect(isMarketPrerelease('0.6.1-intranet.3')).toBe(false)
    expect(isMarketPrerelease('1.0.2-intranet.2+build.9')).toBe(false)
    expect(isMarketPrerelease('1.0.2')).toBe(false)
    expect(isMarketPrerelease('1.0.2-intranet.0')).toBe(true)
    expect(isMarketPrerelease('1.0.2-rc.1')).toBe(true)
    expect(isMarketPrerelease('1.0.2-beta.1')).toBe(true)
  })

  it('orders 1.0.2-rc.1 < 1.0.2 < 1.0.2-intranet.1 < 1.0.2-intranet.2 < 1.0.3', () => {
    const ascending = ['1.0.2-rc.1', '1.0.2', '1.0.2-intranet.1', '1.0.2-intranet.2', '1.0.3']
    const shuffled = ['1.0.2', '1.0.2-intranet.2', '1.0.3', '1.0.2-rc.1', '1.0.2-intranet.1']
    expect([...shuffled].sort(compareMarketVersions)).toEqual(ascending)
    expect([...shuffled].sort(rcompareMarketVersions)).toEqual([...ascending].reverse())
    expect(compareMarketVersions('1.0.2-intranet.1', '1.0.2-intranet.1+build.2')).toBe(0)
    expect(compareMarketVersions('dev', '1.0.0')).toBe(-1)
    expect(compareMarketVersions('1.0.0', 'dev')).toBe(1)
  })

  it('safely compares newer versions without throwing on invalid strings such as dev', () => {
    expect(isMarketVersionNewer('1.0.2-intranet.1', '1.0.2')).toBe(true)
    expect(isMarketVersionNewer('1.0.2-intranet.2', '1.0.2-intranet.1')).toBe(true)
    expect(isMarketVersionNewer('0.6.1', '0.6.1-intranet.3')).toBe(false)
    expect(isMarketVersionNewer('1.0.2', 'dev')).toBe(false)
    expect(isMarketVersionNewer('dev', '1.0.2')).toBe(false)
    expect(isMarketVersionNewer('dev', 'alpha')).toBe(false)
  })

  it('evaluates semver ranges against base version for -intranet.<N> revisions', () => {
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '^1.0.0')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '>=1.0.2 <2.0.0')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '^2.0.0')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2-rc.1', '^1.0.0')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2', '^1.0.0')).toBe(true)
    expect(satisfiesMarketVersion('dev', '*')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2', '')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2', '   ')).toBe(false)
  })

  it('evaluates -intranet.<N> comparator clauses accurately', () => {
    // Exact and `=` matching.
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '1.0.2-intranet.1')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '=1.0.2-intranet.1')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '= 1.0.2-intranet.1')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2-intranet.2', '1.0.2-intranet.1')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2', '1.0.2-intranet.1')).toBe(false)

    // Ordering operators (`>`, `>=`, `<`, `<=`) including operator whitespace.
    expect(satisfiesMarketVersion('1.0.2', '>=1.0.2-intranet.2')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '>=1.0.2-intranet.2')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2-intranet.2', '>=1.0.2-intranet.2')).toBe(true)
    expect(satisfiesMarketVersion('1.0.3', '>=1.0.2-intranet.2')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2', '>= 1.0.2-intranet.2')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2-intranet.3', '>1.0.2-intranet.2')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2-intranet.2', '>1.0.2-intranet.2')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '<1.0.2-intranet.2')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2-intranet.2', '<=1.0.2-intranet.2')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2-intranet.3', '<=1.0.2-intranet.2')).toBe(false)

    // Caret (`^`) and tilde (`~`) with intranet lower bounds.
    expect(satisfiesMarketVersion('1.0.2', '^1.0.2-intranet.1')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '^1.0.2-intranet.1')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2-intranet.2', '^1.0.2-intranet.1')).toBe(true)
    expect(satisfiesMarketVersion('1.9.9', '^1.0.2-intranet.1')).toBe(true)
    expect(satisfiesMarketVersion('2.0.0', '^1.0.2-intranet.1')).toBe(false)
    expect(satisfiesMarketVersion('0.2.3-intranet.2', '^0.2.3-intranet.1')).toBe(true)
    expect(satisfiesMarketVersion('0.3.0', '^0.2.3-intranet.1')).toBe(false)
    expect(satisfiesMarketVersion('0.0.3-intranet.2', '^0.0.3-intranet.1')).toBe(true)
    expect(satisfiesMarketVersion('0.0.4', '^0.0.3-intranet.1')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2', '~1.0.2-intranet.1')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '~1.0.2-intranet.1')).toBe(true)
    expect(satisfiesMarketVersion('1.0.9', '~1.0.2-intranet.1')).toBe(true)
    expect(satisfiesMarketVersion('1.1.0', '~1.0.2-intranet.1')).toBe(false)

    // Compound ranges, `||` unions, and invalid inputs.
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '>=1.0.2-intranet.1 <2.0.0')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2', '>=1.0.2-intranet.1 <2.0.0')).toBe(false)
    expect(satisfiesMarketVersion('2.0.0', '>=1.0.2-intranet.1 <2.0.0')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '1.0.2-intranet.2 || 1.0.2-intranet.1')).toBe(true)
    expect(satisfiesMarketVersion('1.0.2', '1.0.2-intranet.2 || >=2.0.0')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '>=1.0.2-intranet.1 invalid')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '>=1.0.2-intranet.abc')).toBe(false)
    expect(satisfiesMarketVersion('1.0.2-intranet.1', '>=')).toBe(false)
    expect(satisfiesMarketVersion('invalid', '>=1.0.2-intranet.1')).toBe(false)
  })

  it('orders intranet revisions ahead of the base release inside parseMarketIndex', () => {
    const parsed = parseMarketIndex({
      format: 1,
      title: 'Test',
      plugins: [{
        name: 'dsh-intranet-demo',
        versions: [
          { version: '1.0.2-rc.1', publishTimestamp: 1, source: { type: 'npm' } },
          { version: '1.0.2', publishTimestamp: 2, source: { type: 'npm' } },
          { version: '1.0.2-intranet.2', publishTimestamp: 4, source: { type: 'npm' } },
          { version: '1.0.2-intranet.1', publishTimestamp: 3, source: { type: 'npm' } },
        ],
      }],
    }, 'https://market.example/index.json')
    expect(parsed.plugins[0]?.versions.map(v => v.version)).toEqual([
      '1.0.2-intranet.2',
      '1.0.2-intranet.1',
      '1.0.2',
      '1.0.2-rc.1',
    ])
  })
})
