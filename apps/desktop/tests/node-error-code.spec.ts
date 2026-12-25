import { expect, it } from 'vitest'
import { errorCode } from '../src/node-error-code.ts'

it('reads the string code of a Node.js system error', () => {
  expect(errorCode(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe('ENOENT')
})

it.each([
  ['null', null],
  ['a string', 'ENOENT'],
  ['an error without a code', new Error('plain')],
  ['a numeric code', { code: 2 }],
])('returns undefined for %s', (_label, value) => {
  expect(errorCode(value)).toBeUndefined()
})
