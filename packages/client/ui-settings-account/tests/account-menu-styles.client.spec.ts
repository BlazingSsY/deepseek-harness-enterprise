/** Sidebar Settings launcher geometry owned by the account plugin. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/AccountMenu.module.css', import.meta.url), 'utf8')

it('lets the launcher root fill the settings carrier without an account inset', () => {
  expect(css).toMatch(/\.root\s*\{[^}]*flex: 1;[^}]*min-width: 0;/)
  expect(css).not.toMatch(/data-inset/)
})

it('keeps the wide launcher row and the 36px rail button', () => {
  const trigger = css.match(/\.trigger\s*\{([^}]+)\}/)?.[1]
  expect(trigger).toContain('height: 36px;')
  expect(trigger).toContain('padding: 6px;')
  const rail = css.match(/\.trigger\[data-collapsed='true'\]\s*\{([^}]+)\}/)?.[1]
  for (const declaration of ['box-sizing: border-box;', 'width: 36px;', 'height: 36px;', 'padding: 0;']) {
    expect(rail).toContain(declaration)
  }
})
