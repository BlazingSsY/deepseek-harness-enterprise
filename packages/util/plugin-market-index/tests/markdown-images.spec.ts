import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import { describe, expect, it } from 'vitest'
import { sanitizeExternalMarkdownImages } from '../src/markdown-images.ts'

describe('sanitizeExternalMarkdownImages', () => {
  it('strips external markdown images, references, nested badges, and HTML img tags while keeping safe content', () => {
    const raw = [
      '# Demo Plugin',
      '![build](https://shields.io/badge/build-passing-green.svg)',
      '![](http://cdn.example.com/empty.png)',
      '![proto](//cdn.example.com/proto.png)',
      '[![CI Status](https://img.shields.io/badge/ci-ok-blue.svg)](https://github.com/org/repo)',
      '[![](https://img.shields.io/badge/no-alt.svg)](https://github.com/org/repo)',
      'Full ref: ![ref-alt][ext-ref]',
      'Collapsed ref: ![col-alt][]',
      'Shortcut ref: ![short-alt]',
      'Keep normal link: [click here][ext-ref]',
      'Keep same-origin ref: ![ok-ref][same-ref]',
      '<img src="https://raw.githubusercontent.com/org/repo/main/banner.png" alt="banner" />',
      '<img alt="x" src=\'http://tracker.example/p.gif\'>',
      '<img src=//tracker.example/bare.png>',
      '![local](./assets/a.png)',
      '![docs](docs/demo.png)',
      '![inline](data:image/png;base64,iVBORw0KGgo=)',
      '![same](https://portal.intra.test/plugin-market/assets/ok.png)',
      'Inline code: `![keep](https://example.com/in-code.png)` and `<img/src="https://tracker.example/keep.png">`.',
      '```markdown',
      '![fenced](https://example.com/in-fence.png)',
      '<img src="https://example.com/fence.png">',
      '```',
      '',
      '[ext-ref]: https://evil.example/ref.png "ref title"',
      '[col-alt]: //evil.example/col.png',
      '[short-alt]: http://evil.example/short.png',
      '[same-ref]: https://portal.intra.test/plugin-market/assets/ok.png',
    ].join('\n')

    const cleaned = sanitizeExternalMarkdownImages(raw, { allowedOrigin: 'https://portal.intra.test' })

    expect(cleaned).not.toContain('shields.io')
    expect(cleaned).not.toContain('cdn.example.com')
    expect(cleaned).not.toContain('raw.githubusercontent.com')
    expect(cleaned).not.toContain('tracker.example/p.gif')
    expect(cleaned).not.toContain('tracker.example/bare.png')
    expect(cleaned).toContain('build')
    expect(cleaned).toContain('[CI Status](https://github.com/org/repo)')
    expect(cleaned).toContain('proto')
    expect(cleaned).toContain('Full ref: ref-alt')
    expect(cleaned).toContain('Collapsed ref: col-alt')
    expect(cleaned).toContain('Shortcut ref: short-alt')
    expect(cleaned).toContain('Keep normal link: [click here][ext-ref]')
    expect(cleaned).toContain('Keep same-origin ref: ![ok-ref][same-ref]')
    expect(cleaned).toContain('![local](./assets/a.png)')
    expect(cleaned).toContain('![docs](docs/demo.png)')
    expect(cleaned).toContain('![inline](data:image/png;base64,iVBORw0KGgo=)')
    expect(cleaned).toContain('![same](https://portal.intra.test/plugin-market/assets/ok.png)')
    expect(cleaned).toContain('`![keep](https://example.com/in-code.png)`')
    expect(cleaned).toContain('`<img/src="https://tracker.example/keep.png">`')
    expect(cleaned).toContain('![fenced](https://example.com/in-fence.png)')
    expect(cleaned).toContain('<img src="https://example.com/fence.png">')
  })

  it('closes all R4 adversarial CommonMark 0.31.2, HTML5 srcset, and O(n) regressions (R4Fix-Ultimate)', () => {
    // 1. Escaped backticks before inline code span vs valid inline code containing escaped backtick.
    expect(sanitizeExternalMarkdownImages('\\``a` ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    const validEscapedBacktick = '示例：\\``a` 与 `![demo](https://example.com/a.png)`'
    expect(sanitizeExternalMarkdownImages(validEscapedBacktick)).toBe(validEscapedBacktick)

    // 2. Closing fence with non-breaking space must not keep fence open.
    expect(sanitizeExternalMarkdownImages('```\n```\u00a0\n```\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')

    // 3. Tilde fence with bare CR line ending.
    expect(sanitizeExternalMarkdownImages('~~~info\r~~~\r\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')

    // 4. Backticks inside HTML comment block must not open a fence.
    expect(sanitizeExternalMarkdownImages('<!--\n```\n-->\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')

    // 5. Unclosed backtick spanning a blank line must not swallow following image.
    expect(sanitizeExternalMarkdownImages('`unclosed\n\n![leak](https://attacker.example/beacon.png)\n\n`'))
      .not.toContain('beacon.png')

    // 6. Failed inline destination falls back to shortcut reference image.
    expect(sanitizeExternalMarkdownImages('![id](x\n\n[id]: https://attacker.example/beacon.png'))
      .not.toContain('![id]')

    // 7. Bracket inside HTML comment inside alt text.
    expect(sanitizeExternalMarkdownImages('![<!-- [ -->](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')

    // 8. Reference definition separated by bare CR line endings.
    expect(sanitizeExternalMarkdownImages('foo\r\r[id]: https://attacker.example/beacon.png\r\r![id]'))
      .not.toContain('![id]')

    // 9. Nested local badges with inner external image penetration.
    expect(sanitizeExternalMarkdownImages('[![![leak](https://attacker.example/beacon.png)\n\n](./local.png)](https://example.com)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[![![leak](https://attacker.example/beacon.png)](<local.png>"t")](https://example.com)'))
      .not.toContain('beacon.png')

    // 10. HTML5 srcset decodes comma entities before splitting candidates.
    for (const srcsetBypass of [
      '<img srcset="&#44;https://attacker.example/p.png">',
      '<img srcset="local.png 1x&#44;https://attacker.example/p.png 2x">',
      '<img srcset="local.png 1x&#x2c;https://attacker.example/p.png 2x">',
      '<img srcset="local.png 1x&comma;https://attacker.example/p.png 2x">',
    ]) {
      expect(sanitizeExternalMarkdownImages(srcsetBypass), srcsetBypass).not.toContain('attacker.example')
    }

    // 11. WHATWG backslash protocol URLs are blocked even when allowedOrigin matches the host.
    for (const slashBypass of [
      '<img src="/\\attacker.example/p.png">',
      '<img src="\\\\attacker.example/p.png">',
      '<img src="https:\\\\portal.intra.test/p.png">',
    ]) {
      expect(sanitizeExternalMarkdownImages(slashBypass, { allowedOrigin: 'https://portal.intra.test' }), slashBypass)
        .not.toContain('p.png')
    }

    // 12. Strict O(n) latency and zero stack overflow under pathological sub-slice and nesting inputs.
    for (const payload of [
      '![' + '<img '.repeat(50_000) + '](local.png)>',
      '!['.repeat(100_000),
      '<img '.repeat(100_000),
      '`'.repeat(100_000),
      '<img " > '.repeat(50_000),
      '![a](https://'.repeat(50_000),
      '!['.repeat(25_000) + ']'.repeat(25_000),
      '![a](<'.repeat(15_000) + ')',
      '![a](('.repeat(15_000) + ')',
      '![a](x ('.repeat(15_000) + ')',
      '![a](x\\'.repeat(15_000) + ')',
      '!['.repeat(12_000) + '](a)'.repeat(12_000),
    ]) {
      const start = performance.now()
      expect(() => sanitizeExternalMarkdownImages(payload)).not.toThrow()
      expect(performance.now() - start).toBeLessThan(1500)
    }
  })

  it('escapes alt text from stripped external images and HTML img tags to prevent second-pass injection', () => {
    const cleaned = sanitizeExternalMarkdownImages(
      '![outer [badge]](https://evil.example/a.png)\n'
      + '![outer \\[badge\\]](https://evil.example/a2.png)\n'
      + '![a \\[b\\]](https://evil.example/a3.png)\n'
      + '<img src="https://evil.example/b.png" alt="![x](https://evil.example/c.png)">',
    )
    expect(cleaned).not.toContain('evil.example')
    expect(cleaned).toContain('outer \\[badge\\]')
    expect(cleaned).not.toContain('\\\\\\[badge\\\\\\]')
    expect(cleaned).toContain('a \\[b\\]')
    expect(cleaned).not.toContain('a \\\\\\[b\\\\\\]')
    expect(cleaned).not.toContain('![x]')
  })

  it('closes GFM autolink split img tags, embedded external alt URLs, unescaped-< O(n), and CommonMark 4.7 paragraph rules', () => {
    // 1. GFM autolink splits `<img/src="https://...">` across text/link/text nodes; gap scanning catches it intact.
    expect(sanitizeExternalMarkdownImages('<img/src="https://tracker.example/slash.png">'))
      .not.toContain('tracker.example')
    expect(sanitizeExternalMarkdownImages('<img\nsrc="https://tracker.example/multi.png" alt="tracker">'))
      .toBe('tracker')
    expect(sanitizeExternalMarkdownImages('`<img/src="https://tracker.example/keep.png">`'))
      .toBe('`<img/src="https://tracker.example/keep.png">`')

    // 2. Unclosed `<img ` before another `<img` exits immediately on `<` outside quotes (O(n) and no swallowing).
    const unclosedStart = performance.now()
    const unclosedResult = sanitizeExternalMarkdownImages(
      '![' + '<img '.repeat(50_000) + '](local.png)>',
    )
    expect(performance.now() - unclosedStart).toBeLessThan(1500)
    expect(unclosedResult).toContain('](local.png)>')
    expect(sanitizeExternalMarkdownImages('<img data-x="local" <img src="https://evil.example/after.png">'))
      .not.toContain('after.png')
    expect(sanitizeExternalMarkdownImages('<img src="local.png" alt="ok"><img src="https://evil.example/next.png">'))
      .toContain('<img src="local.png" alt="ok">')
    expect(sanitizeExternalMarkdownImages('<img src="local.png" alt="ok"><img src="https://evil.example/next.png">'))
      .not.toContain('next.png')

    // 3. Nested Markdown/HTML external images inside stripped HTML `<img>` alt text are recursively removed.
    const nestedAltCleaned = sanitizeExternalMarkdownImages(
      '<img src="https://evil.example/a.png" alt="![foo `]` bar](https://evil.example/b.png)">',
    )
    expect(nestedAltCleaned).not.toContain('evil.example')
    expect(nestedAltCleaned).not.toContain('![foo')
    expect(nestedAltCleaned).toContain('foo')
    expect(sanitizeExternalMarkdownImages('<img src="https://evil.example/a.png" alt="tracker">'))
      .toBe('tracker')

    // 4. CommonMark 4.7: without a blank line, a second line cannot interrupt a paragraph into a definition.
    const noBlankLine = '[id]: ./local.png invalid-trailing\n[id]: https://attacker.example/beacon.png\n\n![logo][id]'
    const parsedNoBlank = fromMarkdown(noBlankLine, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    })
    let imageOrRefCount = 0
    const stack: Nodes[] = [parsedNoBlank]
    while (stack.length > 0) {
      const node = stack.pop() as Nodes
      if (node.type === 'image' || node.type === 'imageReference' || node.type === 'definition') imageOrRefCount += 1
      if ('children' in node) {
        for (const child of node.children) stack.push(child)
      }
    }
    expect(imageOrRefCount).toBe(0)
    expect(sanitizeExternalMarkdownImages(noBlankLine)).toBe(noBlankLine)

    // With a blank line, the external definition is valid and `![logo][id]` must be stripped.
    expect(sanitizeExternalMarkdownImages('[id]: ./local.png invalid-trailing\n\n[id]: https://attacker.example/beacon.png\n\n![logo][id]'))
      .not.toContain('![logo][id]')
  })

  it('closes all R5 footnote, contentType:string, blockquote, KaTeX math, first-def-wins, and 150K DoS regressions (R5Fix-Final)', () => {
    // 1. GFM footnote definitions (single-line and 4-space continuation multiline).
    expect(sanitizeExternalMarkdownImages('See[^1].\n\n[^1]: ![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('See[^1].\n\n[^1]: note\n\n    ![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')

    // 2. CommonMark contentType:"string" resources, titles, labels, and fake opaque ranges.
    expect(sanitizeExternalMarkdownImages('![leak](https://attacker.example/beacon.png "a `t`")'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('![leak](https://attacker.example/`a`.png)'))
      .not.toContain('attacker.example')
    expect(sanitizeExternalMarkdownImages('![leak](<https://attacker.example/`a`.png>)'))
      .not.toContain('attacker.example')
    expect(sanitizeExternalMarkdownImages('[x](https://example.com "a `") ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[x](https://example.com "<!--") ![leak](https://attacker.example/beacon.png) -->'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[`x`]: https://attacker.example/beacon.png\n\n![leak][`x`]'))
      .not.toContain('![leak]')
    expect(sanitizeExternalMarkdownImages('[<a>]: https://attacker.example/beacon.png\n\n![leak][<a>]'))
      .not.toContain('![leak]')
    expect(sanitizeExternalMarkdownImages('[<https://a.example>]: https://attacker.example/beacon.png\n\n![leak][<https://a.example>]'))
      .not.toContain('![leak]')
    expect(sanitizeExternalMarkdownImages('![leak](https://attacker.example/beacon.png (a(b))'))
      .not.toContain('beacon.png')

    // 3. Blockquote continuation prefix stripping for multiline reference images and HTML <img> tags.
    expect(sanitizeExternalMarkdownImages('[ext ref]: https://attacker.example/beacon.png\n\n> ![logo][ext\n> ref]'))
      .not.toContain('![logo]')
    expect(sanitizeExternalMarkdownImages('[ext ref]: https://attacker.example/beacon.png\n\n> ![ext\n> ref]'))
      .not.toContain('![ext')
    expect(sanitizeExternalMarkdownImages('[ext ref]: https://attacker.example/beacon.png\n\n> ![ext\n> ref][]'))
      .not.toContain('![ext')
    expect(sanitizeExternalMarkdownImages('> <img\n> src="https://attacker.example/beacon.png">'))
      .not.toContain('beacon.png')

    // 4. KaTeX display and inline math grammar alignment (matching client `math.ts`).
    expect(sanitizeExternalMarkdownImages('$$\n```\n$$\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$$\n~~~\n$$\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$`$ ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$$`$$ ![leak](https://attacker.example/beacon.png) $$`$$'))
      .not.toContain('beacon.png')
    // Valid inline code containing `$...$` must remain untouched.
    const validCodeMath = '`$x$ ![keep](https://example.com/a.png)`'
    expect(sanitizeExternalMarkdownImages(validCodeMath)).toBe(validCodeMath)

    // 5. CommonMark 4.7 first-definition-wins (zero false positive on shadowed local image).
    const firstDefWins = '![logo][logo]\n\n[logo]: ./assets/logo.png\n[logo]: https://example.com/ignored.png'
    expect(sanitizeExternalMarkdownImages(firstDefWins)).toContain('![logo][logo]')

    // 6. Strict O(n) latency with definitions present on 150K nested unclosed/closed `![...]` payload.
    const start = performance.now()
    expect(() => sanitizeExternalMarkdownImages(
      '[x]: https://portal.intra.test/ok\n\n' + '!['.repeat(150_000) + ']'.repeat(150_000),
      { allowedOrigin: 'https://portal.intra.test' },
    )).not.toThrow()
    expect(performance.now() - start).toBeLessThan(1500)
  })

  it('closes all R6 math non-exemption, bracket/paren math, lazy continuation, contentType:string, and nested-list blockquote regressions (R6Fix-Final)', () => {
    // 1. Math nodes are never exempted from image sanitization, preventing invalid KaTeX universal bypasses.
    expect(sanitizeExternalMarkdownImages('$\\undef ![leak](https://attacker.example/beacon.png)$'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$ { ![leak](https://attacker.example/beacon.png) $'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$ ![leak](https://attacker.example/beacon.png?a=1&b=2) $'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$$\n\\undef\n![leak](https://attacker.example/beacon.png)\n$$'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$\\undef <img src="https://attacker.example/beacon.png">$'))
      .not.toContain('beacon.png')

    // 2. Bracket display `\[...\]` and parenthesis inline `\(...\)` math boundaries prevent fake fences/comments/code spans.
    expect(sanitizeExternalMarkdownImages('\\[\n~~~\n\\]\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('\\(<!--\\) ![leak](https://attacker.example/beacon.png) -->'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('\\(`\\) ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('\\(\\text{`}\\) ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')

    // 3. Lazy continuation after single-line opening `$$ x` does not swallow external images.
    expect(sanitizeExternalMarkdownImages('> $$ x\n![leak](https://attacker.example/beacon.png)\n$$'))
      .not.toContain('beacon.png')

    // 4. Legitimate math formulas remain completely untouched.
    const validMath = [
      '$\\alpha + \\beta = 1$',
      '$$\\sum_{i=1}^n x_i$$',
      '\\(a^2 + b^2 = c^2\\)',
      '\\[\\int_0^1 f(x)\\,dx\\]',
    ].join('\n\n')
    expect(sanitizeExternalMarkdownImages(validMath)).toBe(validMath)

    // 5. `contentType: "string"` three fixes: full ref links, 32-paren balance max, and voided fake opaqueRanges in Pass C.
    expect(sanitizeExternalMarkdownImages('[a`]: https://example.com\n\n[x][a`] ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[<!--]: https://example.com\n\n[x][<!--] ![leak](https://attacker.example/beacon.png) -->'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[a$]: https://example.com\n\n[x][a$] ![leak](https://attacker.example/beacon.png) $'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[x](' + '('.repeat(33) + '![leak](https://attacker.example/beacon.png)' + ')'.repeat(33) + ')'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[x](https://example.com "a `") <img src="https://attacker.example/beacon.png"> `'))
      .not.toContain('beacon.png')

    // 6. Nested list 4+ space / Tab blockquote continuation stripping for reference images and HTML `<img>`.
    expect(sanitizeExternalMarkdownImages('- item\n  - > ![logo][ext\n    > ref]\n\n[ext ref]: https://attacker.example/beacon.png'))
      .not.toContain('![logo]')
    expect(sanitizeExternalMarkdownImages('- item\n  - > <img\n    > src="https://attacker.example/beacon.png">'))
      .not.toContain('beacon.png')

    // 7. Strictly O(n) latency on 100K unclosed `\(` and `\[` payloads.
    for (const payload of ['\\('.repeat(100_000), '\\['.repeat(100_000)]) {
      const start = performance.now()
      expect(() => sanitizeExternalMarkdownImages(payload)).not.toThrow()
      expect(performance.now() - start).toBeLessThan(500)
    }
  })

  it('closes all R7 dual-view math交并集 and CommonMark link parity regressions (R7Fix-Final)', () => {
    // 1. KaTeX math dual-view intersection & definition union.
    expect(sanitizeExternalMarkdownImages('![leak][x]\n\n$$\n\\undef\n\n[x]: https://evil.example/leak.png\n$$'))
      .not.toContain('![leak][x]')
    expect(sanitizeExternalMarkdownImages('![leak][x]\n\n\\[\na\n\\[\n\n[x]: https://evil.example/leak.png\n\\]'))
      .not.toContain('![leak][x]')
    expect(sanitizeExternalMarkdownImages('\\(a \\( ` \\) `foo` ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('\\(a \\( ` \\) `foo` <img src="https://attacker.example/beacon.png"> `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('> $$\n> \\undef\n>> $$\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('\\[\\]\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$$\n\\undef\n```\n$$\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$\\undef `$ `foo` ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')

    // Valid math and valid fenced code blocks remain untouched.
    const valid = '$$E = mc^2$$\n\n```md\n![keep](https://example.com/a.png)\n<img src="https://example.com/b.png">\n```'
    expect(sanitizeExternalMarkdownImages(valid)).toBe(valid)

    // 2. CommonMark link parity: empty-text leading link, shortcut/collapsed invalidation, masked inlineCode re-run.
    expect(sanitizeExternalMarkdownImages('[](https://ok.example "`") <img src="https://evil.example/leak.png"> `'))
      .not.toContain('leak.png')
    expect(sanitizeExternalMarkdownImages('[inner]: https://ok.example\n\n[outer [inner]](https://ok.example "![leak](https://evil.example/leak.png)")'))
      .not.toContain('leak.png')
    expect(sanitizeExternalMarkdownImages('[inner]: https://ok.example\n\n[outer [inner][]](https://ok.example \'<img src="https://evil.example/leak.png">\')'))
      .not.toContain('leak.png')
    for (const payload of [
      '[x](https://example.com "a `") `foo` ![leak](https://attacker.example/beacon.png) `',
      '[a`]: https://example.com\n\n[x][a`] `foo` ![leak](https://attacker.example/beacon.png) `',
      '[x](https://example.com "a `") `foo` <img src="https://attacker.example/beacon.png"> `',
    ]) {
      const cleaned = sanitizeExternalMarkdownImages(payload)
      expect(cleaned, payload).not.toContain('beacon.png')
      expect(cleaned, payload).toContain('`foo`')
    }

    // 3. O(n) latency on masked backtick links and nested math delimiters.
    for (const payload of [
      '\\(a '.repeat(25_000) + '\\)'.repeat(25_000),
      '[x](https://a.example "`") '.repeat(10_000) + '![leak](https://evil.example/a.png)',
    ]) {
      const start = performance.now()
      expect(() => sanitizeExternalMarkdownImages(payload)).not.toThrow()
      expect(performance.now() - start).toBeLessThan(1500)
    }
  })
})
