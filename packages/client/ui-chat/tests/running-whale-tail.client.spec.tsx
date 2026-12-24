// @vitest-environment jsdom

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { RunningWhaleTail } from '../src/client/chat/RunningWhaleTail.tsx'

afterEach(cleanup)

const CHAT_DIR = resolve(import.meta.dirname, '../src/client/chat')

describe('RunningWhaleTail', () => {
  it('renders an aria-hidden inline geometric SVG icon without external images or inline animation elements', () => {
    const view = render(<RunningWhaleTail />)
    const icon = view.container.firstElementChild!
    expect(icon.tagName).toBe('SPAN')
    expect(icon.getAttribute('aria-hidden')).toBe('true')
    const svg = icon.querySelector('svg')!
    expect(svg).not.toBeNull()
    expect(svg.getAttribute('viewBox')).toBe('0 0 16 16')
    expect(svg.querySelectorAll('path')).toHaveLength(3)
    expect(svg.innerHTML).toContain('#0081cc')
    expect(icon.querySelector('img')).toBeNull()
    expect(view.container.querySelector('animate')).toBeNull()
    expect(view.container.querySelector('[style]')).toBeNull()
  })

  it('drives the icon with standard CSS motion and removes the legacy whale asset', () => {
    const css = readFileSync(resolve(CHAT_DIR, 'ChatView.module.css'), 'utf8')
    expect(css).not.toContain('running-whale')
    expect(css).not.toContain('@supports (mask-mode: alpha)')
    expect(css).toContain('@keyframes running-arcs-turn')
    expect(css).toContain('@keyframes running-pulse-blip')
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)')
    expect(existsSync(resolve(import.meta.dirname, '../src/client/assets/running-whale@2x.png'))).toBe(false)
  })
})
