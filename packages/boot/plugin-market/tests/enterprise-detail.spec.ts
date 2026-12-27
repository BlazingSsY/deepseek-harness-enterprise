import { describe, expect, it, vi, afterEach } from 'vitest'
import { enterpriseMarketDetailFiles, sanitizeExternalImages } from '../src/enterprise-detail.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('sanitizeExternalImages', () => {
  it('strips external markdown images, nested badges, and HTML img tags while keeping relative, data, same-origin, and code blocks', () => {
    const raw = [
      '# Demo Plugin',
      '![build](https://shields.io/badge/build-passing-green.svg)',
      '![](http://cdn.example.com/empty.png)',
      '![proto](//cdn.example.com/proto.png)',
      '[![CI Status](https://img.shields.io/badge/ci-ok-blue.svg)](https://github.com/org/repo)',
      '[![](https://img.shields.io/badge/no-alt.svg)](https://github.com/org/repo)',
      '<img src="https://raw.githubusercontent.com/org/repo/main/banner.png" alt="banner" />',
      '<img alt="x" src=\'http://tracker.example/p.gif\'>',
      '<img src=//tracker.example/bare.png>',
      '![local](./assets/a.png)',
      '![docs](docs/demo.png)',
      '![inline](data:image/png;base64,iVBORw0KGgo=)',
      '![same](https://portal.intra.test/plugin-market/assets/ok.png)',
      'Inline code: `![keep](https://example.com/in-code.png)`',
      '```markdown',
      '![fenced](https://example.com/in-fence.png)',
      '<img src="https://example.com/fence.png">',
      '```',
    ].join('\n')

    const cleaned = sanitizeExternalImages(raw, 'https://portal.intra.test')

    expect(cleaned).not.toContain('shields.io')
    expect(cleaned).not.toContain('cdn.example.com')
    expect(cleaned).not.toContain('raw.githubusercontent.com')
    expect(cleaned).not.toContain('tracker.example')
    expect(cleaned).toContain('build')
    expect(cleaned).toContain('CI Status')
    expect(cleaned).toContain('proto')
    expect(cleaned).toContain('![local](./assets/a.png)')
    expect(cleaned).toContain('![docs](docs/demo.png)')
    expect(cleaned).toContain('![inline](data:image/png;base64,iVBORw0KGgo=)')
    expect(cleaned).toContain('![same](https://portal.intra.test/plugin-market/assets/ok.png)')
    expect(cleaned).toContain('`![keep](https://example.com/in-code.png)`')
    expect(cleaned).toContain('![fenced](https://example.com/in-fence.png)')
    expect(cleaned).toContain('<img src="https://example.com/fence.png">')
  })

  it('sanitizes markdown README returned by enterpriseMarketDetailFiles', async () => {
    const payload = {
      name: 'dsh-demo',
      version: '1.0.0',
      defaultReadme: 'README.md',
      files: {
        'README.md': [
          '# Demo',
          '[![Badge](https://img.shields.io/badge/v1-green)](https://example.com)',
          '<img src="https://github.com/a/b/raw/main/shot.png">',
          '![local](./assets/a.png)',
          '![data](data:image/png;base64,AA==)',
        ].join('\n'),
      },
      assets: ['assets/a.png'],
    }
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))))
    const files = enterpriseMarketDetailFiles(
      'https://portal.intra.test/plugin-market/index.json',
      'dsh-demo',
      '1.0.0',
      { timeoutMs: 5000, lifetime: new AbortController().signal, languages: ['zh-CN', 'en'] },
    )
    const found = await files.readme('', 64 * 1024, new AbortController().signal)
    expect(found).toBeDefined()
    const text = new TextDecoder().decode(found!.bytes)
    expect(text).not.toContain('img.shields.io')
    expect(text).not.toContain('github.com/a/b/raw')
    expect(text).not.toContain('<img')
    expect(text).toContain('Badge')
    expect(text).toContain('![local](./assets/a.png)')
    expect(text).toContain('![data](data:image/png;base64,AA==)')
  })

  it('handles CommonMark document-level bypasses (references, multiline, escapes, HTML variants, fences)', () => {
    const raw = [
      'Full ref: ![ref-alt][ext-ref]',
      'Collapsed ref: ![col-alt][]',
      'Shortcut ref: ![short-alt]',
      'Keep normal link: [click here][ext-ref]',
      'Keep same-origin ref: ![ok-ref][same-ref]',
      'Multiline inline: ![multi\nalt](https://evil.example/multi.png\n"a (quoted) title")',
      'Escaped brackets: ![a \\[b\\] c](https://evil.example/escaped.png)',
      'Nested brackets: [![outer [badge]](https://evil.example/badge.png)](https://example.com)',
      'HTML slash: <img/src="https://evil.example/slash.png">',
      'HTML multiline: <img\n  alt="m"\n  src=\'//evil.example/mline.png\'\n>',
      'HTML unquoted: <img src=https://evil.example/unq.png/>',
      'HTML data-src untouched: <img data-src="https://evil.example/lazy.png" src="./local.png">',
      'Escaped image syntax: \\![keep-escaped](https://evil.example/esc.png)',
      'Multiline code: `![code-a](https://evil.example/code-a.png)\n![code-b](https://evil.example/code-b.png)`',
      '~~~md',
      '[fake-def]: https://evil.example/fake.png',
      '![in-tilde](https://evil.example/tilde.png)',
      '~~~',
      'Undefined fake ref stays: ![fake-def]',
      '',
      '[ext-ref]: https://evil.example/ref.png "ref title"',
      '[col-alt]: //evil.example/col.png',
      '[short-alt]: http://evil.example/short.png',
      '[same-ref]: https://portal.intra.test/plugin-market/assets/ok.png',
    ].join('\n')

    const cleaned = sanitizeExternalImages(raw, 'https://portal.intra.test')

    // Reference images stripped, ordinary link and same-origin ref preserved.
    expect(cleaned).toContain('Full ref: ref-alt')
    expect(cleaned).toContain('Collapsed ref: col-alt')
    expect(cleaned).toContain('Shortcut ref: short-alt')
    expect(cleaned).toContain('Keep normal link: [click here][ext-ref]')
    expect(cleaned).toContain('Keep same-origin ref: ![ok-ref][same-ref]')

    // Multiline, escaped, nested badge, and HTML variants stripped.
    expect(cleaned).not.toContain('evil.example/multi.png')
    expect(cleaned).not.toContain('evil.example/escaped.png')
    expect(cleaned).not.toContain('evil.example/badge.png')
    expect(cleaned).not.toContain('evil.example/slash.png')
    expect(cleaned).not.toContain('evil.example/mline.png')
    expect(cleaned).not.toContain('evil.example/unq.png')
    expect(cleaned).toContain('outer \\[badge\\]')
    expect(cleaned).toContain('HTML data-src untouched: <img data-src="https://evil.example/lazy.png" src="./local.png">')

    // Escaped syntax, multiline inline code, and tilde fences preserved.
    expect(cleaned).toContain('\\![keep-escaped](https://evil.example/esc.png)')
    expect(cleaned).toContain('`![code-a](https://evil.example/code-a.png)\n![code-b](https://evil.example/code-b.png)`')
    expect(cleaned).toContain('![in-tilde](https://evil.example/tilde.png)')
    expect(cleaned).toContain('Undefined fake ref stays: ![fake-def]')
  })

  it('sanitizes .markdown detail documents returned by enterpriseMarketDetailFiles', async () => {
    const payload = {
      name: 'dsh-md',
      version: '1.0.0',
      defaultReadme: 'README.markdown',
      files: {
        'README.markdown': '# Demo\n\n![ext](https://evil.example/pic.png)\n![ok](./local.png)',
      },
      assets: ['local.png'],
    }
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))))
    const files = enterpriseMarketDetailFiles(
      'https://portal.intra.test/plugin-market/index.json',
      'dsh-md',
      '1.0.0',
      { timeoutMs: 5000, lifetime: new AbortController().signal, languages: ['en'] },
    )
    const found = await files.read('README.markdown', 64 * 1024, new AbortController().signal)
    expect(found).toBeDefined()
    const text = new TextDecoder().decode(found)
    expect(text).not.toContain('evil.example/pic.png')
    expect(text).toContain('![ok](./local.png)')
  })

  it('blocks CommonMark destination decoding, container ref defs, backtick info strings, HTML alt injection, and O(n^2) inputs (R2Fix-Sec)', () => {
    const raw = [
      'Escaped colon: ![logo](https\\://attacker.example/p.png)',
      'Decimal colon: ![logo](https&#58;//attacker.example/p1.png)',
      'Decimal letter: ![logo](&#104;ttps://attacker.example/p2.png)',
      'Hex letter: ![logo](&#x68;ttps://attacker.example/p3.png)',
      'Named colon: ![logo](https&colon;//attacker.example/p4.png)',
      'Control char: ![logo](ht&#9;tps://attacker.example/p5.png)',
      'Same-origin encoded: ![ok-enc](&#104;ttps://portal.intra.test/plugin-market/assets/ok.png)',
      '> [bq-id]: https://attacker.example/bq.png',
      '> > [nested-bq]: https://attacker.example/nbq.png',
      '- [list-id]: https\\://attacker.example/list.png',
      '![bq-logo][bq-id]',
      '![nbq-logo][nested-bq]',
      '![list-logo][list-id]',
      'HTML alt inject: <img src="https://evil.example/a.png" alt="![foo `]` bar](https://evil.example/b.png)">',
      '```code```',
      '![foo `]` bar](https://evil.example/fence-bypass.png)',
    ].join('\n')

    const cleaned = sanitizeExternalImages(raw, 'https://portal.intra.test')
    expect(cleaned).not.toContain('attacker.example/p.png')
    expect(cleaned).not.toContain('attacker.example/p1.png')
    expect(cleaned).not.toContain('attacker.example/p2.png')
    expect(cleaned).not.toContain('attacker.example/p3.png')
    expect(cleaned).not.toContain('attacker.example/p4.png')
    expect(cleaned).not.toContain('attacker.example/p5.png')
    expect(cleaned).toContain('![ok-enc](&#104;ttps://portal.intra.test/plugin-market/assets/ok.png)')
    expect(cleaned).not.toContain('![bq-logo][bq-id]')
    expect(cleaned).not.toContain('![nbq-logo][nested-bq]')
    expect(cleaned).not.toContain('![list-logo][list-id]')
    expect(cleaned).toContain('bq-logo')
    expect(cleaned).toContain('nbq-logo')
    expect(cleaned).toContain('list-logo')
    expect(cleaned).not.toContain('evil.example/a.png')
    expect(cleaned).not.toContain('evil.example/b.png')
    expect(cleaned).not.toContain('evil.example/fence-bypass.png')
    expect(cleaned).not.toContain('![foo')
    expect(cleaned).toContain('foo')

    // Ensure O(n) linear scaling on pathological inputs.
    for (const payload of [
      '!['.repeat(100_000),
      '<img '.repeat(100_000),
      '`'.repeat(100_000),
      '<img " > '.repeat(50_000),
      '![a](https://'.repeat(50_000),
    ]) {
      const start = performance.now()
      sanitizeExternalImages(payload, 'https://portal.intra.test')
      expect(performance.now() - start).toBeLessThan(1000)
    }
  })

  it('closes R3 cache poisoning, CommonMark 0.31.2 divergences, HTML bypasses, O(n^2) paths, and deep nesting (R3Fix-All)', () => {
    // 1. Subrange alt sanitization must not poison document-level failure watermarks or memo arrays.
    const nestedParenCache = sanitizeExternalImages('![![a](x](local.png)\n![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test')
    expect(nestedParenCache).not.toContain('beacon.png')

    const nestedImgCache = sanitizeExternalImages('![<img ](local.png)\n<img src="https://attacker.example/beacon.png">', 'https://portal.intra.test')
    expect(nestedImgCache).not.toContain('beacon.png')

    // 2. CommonMark 0.31.2 divergences: non-ASCII-space fence indents, backslashes in code spans, ref shadowing.
    expect(sanitizeExternalImages('\t```\n![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test')).not.toContain('beacon.png')
    expect(sanitizeExternalImages('\u00a0```\n![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test')).not.toContain('beacon.png')

    const validBackslashCode = 'Windows 路径分隔符 `\\`。\n示例：`![demo](https://example.com/a.png)`'
    expect(sanitizeExternalImages(validBackslashCode, 'https://portal.intra.test')).toBe(validBackslashCode)
    const escapedCloseCode = sanitizeExternalImages('`foo\\` ![leak](https://attacker.example/beacon.png) `', 'https://portal.intra.test')
    expect(escapedCloseCode).not.toContain('beacon.png')
    expect(escapedCloseCode).toContain('`foo\\`')

    // CommonMark 4.7: with a blank line, the external definition is valid and `![logo][id]` must be stripped.
    expect(sanitizeExternalImages('[id]: ./local.png invalid-trailing\n\n[id]: https://attacker.example/beacon.png\n\n![logo][id]', 'https://portal.intra.test'))
      .not.toContain('![logo][id]')
    // Without a blank line, line 2 cannot interrupt the paragraph (0 defs/images; verified via fromMarkdown in plugin-market-index).
    const noBlankRef = '[id]: ./local.png invalid-trailing\n[id]: https://attacker.example/beacon.png\n\n![logo][id]'
    expect(sanitizeExternalImages(noBlankRef, 'https://portal.intra.test')).toBe(noBlankRef)
    expect(sanitizeExternalImages('Paragraph\n[id]: ./local.png\n\n[id]: https://attacker.example/beacon.png\n\n![logo][id]', 'https://portal.intra.test'))
      .not.toContain('![logo][id]')

    // 3. HTML <img> leading-zero/no-semicolon numeric entities, srcset, and WHATWG backslash protocol URLs.
    for (const htmlBypass of [
      '<img src="https&#00000058;//attacker.example/p.png">',
      '<img src="https&#58//attacker.example/p.png">',
      '<img srcset="https://attacker.example/p.png 1x, ./local.png 2x">',
      '<img src="/\\attacker.example/p.png">',
      '<img src="\\\\attacker.example/p.png">',
      '<img src="https:\\\\attacker.example/p.png">',
    ]) {
      const cleaned = sanitizeExternalImages(htmlBypass, 'https://portal.intra.test')
      expect(cleaned, htmlBypass).not.toContain('attacker.example')
    }

    // 4. O(n) latency and zero stack overflow under pathological nesting and destination inputs.
    for (const payload of [
      '!['.repeat(25_000) + ']'.repeat(25_000),
      '![a](<'.repeat(15_000) + ')',
      '![a](('.repeat(15_000) + ')',
      '![a](x ('.repeat(15_000) + ')',
      '![a](x\\'.repeat(15_000) + ')',
      '!['.repeat(12_000) + '](a)'.repeat(12_000),
    ]) {
      const start = performance.now()
      expect(() => sanitizeExternalImages(payload, 'https://portal.intra.test')).not.toThrow()
      expect(performance.now() - start).toBeLessThan(1500)
    }
  })

  it('closes all R4 CommonMark 0.31.2, HTML5 srcset, and sub-slice O(n) regressions (R4Fix-Ultimate)', () => {
    expect(sanitizeExternalImages('\\``a` ![leak](https://attacker.example/beacon.png) `', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    const validEscapedBacktick = '示例：\\``a` 与 `![demo](https://example.com/a.png)`'
    expect(sanitizeExternalImages(validEscapedBacktick, 'https://portal.intra.test')).toBe(validEscapedBacktick)
    expect(sanitizeExternalImages('```\n```\u00a0\n```\n![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('~~~info\r~~~\r\n![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('<!--\n```\n-->\n![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('`unclosed\n\n![leak](https://attacker.example/beacon.png)\n\n`', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('![id](x\n\n[id]: https://attacker.example/beacon.png', 'https://portal.intra.test'))
      .not.toContain('![id]')
    expect(sanitizeExternalImages('![<!-- [ -->](https://attacker.example/beacon.png)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('foo\r\r[id]: https://attacker.example/beacon.png\r\r![id]', 'https://portal.intra.test'))
      .not.toContain('![id]')
    expect(sanitizeExternalImages('[![![leak](https://attacker.example/beacon.png)\n\n](./local.png)](https://example.com)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('[![![leak](https://attacker.example/beacon.png)](<local.png>"t")](https://example.com)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    for (const srcsetBypass of [
      '<img srcset="&#44;https://attacker.example/p.png">',
      '<img srcset="local.png 1x&#44;https://attacker.example/p.png 2x">',
      '<img srcset="local.png 1x&#x2c;https://attacker.example/p.png 2x">',
      '<img srcset="local.png 1x&comma;https://attacker.example/p.png 2x">',
    ]) {
      expect(sanitizeExternalImages(srcsetBypass, 'https://portal.intra.test'), srcsetBypass)
        .not.toContain('attacker.example')
    }
    const subSliceStart = performance.now()
    expect(() => sanitizeExternalImages('![' + '<img '.repeat(50_000) + '](local.png)>', 'https://portal.intra.test')).not.toThrow()
    expect(performance.now() - subSliceStart).toBeLessThan(1500)
  })

  it('closes all R5 footnote, contentType:string, blockquote, KaTeX math, first-def-wins, and 150K DoS regressions (R5Fix-Final)', () => {
    expect(sanitizeExternalImages('See[^1].\n\n[^1]: ![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('See[^1].\n\n[^1]: note\n\n    ![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('![leak](https://attacker.example/beacon.png "a `t`")', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('![leak](https://attacker.example/`a`.png)', 'https://portal.intra.test'))
      .not.toContain('attacker.example')
    expect(sanitizeExternalImages('![leak](<https://attacker.example/`a`.png>)', 'https://portal.intra.test'))
      .not.toContain('attacker.example')
    expect(sanitizeExternalImages('[x](https://example.com "a `") ![leak](https://attacker.example/beacon.png) `', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('[x](https://example.com "<!--") ![leak](https://attacker.example/beacon.png) -->', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('[`x`]: https://attacker.example/beacon.png\n\n![leak][`x`]', 'https://portal.intra.test'))
      .not.toContain('![leak]')
    expect(sanitizeExternalImages('[<a>]: https://attacker.example/beacon.png\n\n![leak][<a>]', 'https://portal.intra.test'))
      .not.toContain('![leak]')
    expect(sanitizeExternalImages('![leak](https://attacker.example/beacon.png (a(b))', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('[ext ref]: https://attacker.example/beacon.png\n\n> ![logo][ext\n> ref]', 'https://portal.intra.test'))
      .not.toContain('![logo]')
    expect(sanitizeExternalImages('[ext ref]: https://attacker.example/beacon.png\n\n> ![ext\n> ref]', 'https://portal.intra.test'))
      .not.toContain('![ext')
    expect(sanitizeExternalImages('> <img\n> src="https://attacker.example/beacon.png">', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('$$\n```\n$$\n![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('$$\n~~~\n$$\n![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('$`$ ![leak](https://attacker.example/beacon.png) `', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('$$`$$ ![leak](https://attacker.example/beacon.png) $$`$$', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('![logo][logo]\n\n[logo]: ./assets/logo.png\n[logo]: https://example.com/ignored.png', 'https://portal.intra.test'))
      .toContain('![logo][logo]')
    const start = performance.now()
    expect(() => sanitizeExternalImages(
      '[x]: https://portal.intra.test/ok\n\n' + '!['.repeat(150_000) + ']'.repeat(150_000),
      'https://portal.intra.test',
    )).not.toThrow()
    expect(performance.now() - start).toBeLessThan(1500)
  })

  it('closes all R6 math non-exemption, bracket/paren math, lazy continuation, contentType:string, and nested-list blockquote regressions (R6Fix-Final)', () => {
    expect(sanitizeExternalImages('$\\undef ![leak](https://attacker.example/beacon.png)$', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('$ { ![leak](https://attacker.example/beacon.png) $', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('$ ![leak](https://attacker.example/beacon.png?a=1&b=2) $', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('$$\n\\undef\n![leak](https://attacker.example/beacon.png)\n$$', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('\\[\n~~~\n\\]\n![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('\\(<!--\\) ![leak](https://attacker.example/beacon.png) -->', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('\\(`\\) ![leak](https://attacker.example/beacon.png) `', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('\\(\\text{`}\\) ![leak](https://attacker.example/beacon.png) `', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('> $$ x\n![leak](https://attacker.example/beacon.png)\n$$', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('[a`]: https://example.com\n\n[x][a`] ![leak](https://attacker.example/beacon.png) `', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('[x](' + '('.repeat(33) + '![leak](https://attacker.example/beacon.png)' + ')'.repeat(33) + ')', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('[x](https://example.com "a `") <img src="https://attacker.example/beacon.png"> `', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('- item\n  - > ![logo][ext\n    > ref]\n\n[ext ref]: https://attacker.example/beacon.png', 'https://portal.intra.test'))
      .not.toContain('![logo]')
    expect(sanitizeExternalImages('- item\n  - > <img\n    > src="https://attacker.example/beacon.png">', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    const validMath = '$\\alpha + \\beta = 1$\n\n$$\\sum_{i=1}^n x_i$$'
    expect(sanitizeExternalImages(validMath, 'https://portal.intra.test')).toBe(validMath)
    for (const payload of ['\\('.repeat(100_000), '\\['.repeat(100_000)]) {
      const start = performance.now()
      expect(() => sanitizeExternalImages(payload, 'https://portal.intra.test')).not.toThrow()
      expect(performance.now() - start).toBeLessThan(500)
    }
  })

  it('closes R7 dual-view math, CommonMark link parity, and extensionless README sanitization (R7Fix-Final)', async () => {
    // Dual-view math交并集: hidden definitions, nested delimiters, backtick flips, extra `>`, empty `\[\]`.
    expect(sanitizeExternalImages('![leak][x]\n\n$$\n\\undef\n\n[x]: https://evil.example/leak.png\n$$', 'https://portal.intra.test'))
      .not.toContain('![leak][x]')
    expect(sanitizeExternalImages('![leak][x]\n\n\\[\na\n\\[\n\n[x]: https://evil.example/leak.png\n\\]', 'https://portal.intra.test'))
      .not.toContain('![leak][x]')
    expect(sanitizeExternalImages('\\(a \\( ` \\) `foo` ![leak](https://attacker.example/beacon.png) `', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('> $$\n> \\undef\n>> $$\n![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalImages('\\[\\]\n![leak](https://attacker.example/beacon.png)', 'https://portal.intra.test'))
      .not.toContain('beacon.png')
    // Valid code block and math remain untouched.
    const valid = '$$E = mc^2$$\n\n```md\n![keep](https://example.com/a.png)\n```'
    expect(sanitizeExternalImages(valid, 'https://portal.intra.test')).toBe(valid)

    // CommonMark link 3 fixes: empty text link at block start, shortcut/collapsed invalidating outer `[`, masked inlineCode re-run.
    expect(sanitizeExternalImages('[](https://ok.example "`") <img src="https://evil.example/leak.png"> `', 'https://portal.intra.test'))
      .not.toContain('leak.png')
    expect(sanitizeExternalImages('[inner]: https://ok.example\n\n[outer [inner]](https://ok.example "![leak](https://evil.example/leak.png)")', 'https://portal.intra.test'))
      .not.toContain('leak.png')
    expect(sanitizeExternalImages('[inner]: https://ok.example\n\n[outer [inner][]](https://ok.example \'<img src="https://evil.example/leak.png">\')', 'https://portal.intra.test'))
      .not.toContain('leak.png')
    const backtickLink = sanitizeExternalImages('[x](https://example.com "a `") `foo` ![leak](https://attacker.example/beacon.png) `', 'https://portal.intra.test')
    expect(backtickLink).not.toContain('beacon.png')
    expect(backtickLink).toContain('`foo`')
    const refBacktickLink = sanitizeExternalImages('[a`]: https://example.com\n\n[x][a`] `foo` ![leak](https://attacker.example/beacon.png) `', 'https://portal.intra.test')
    expect(refBacktickLink).not.toContain('beacon.png')
    expect(refBacktickLink).toContain('`foo`')
    const htmlBacktickLink = sanitizeExternalImages('[x](https://example.com "a `") `foo` <img src="https://attacker.example/beacon.png"> `', 'https://portal.intra.test')
    expect(htmlBacktickLink).not.toContain('beacon.png')
    expect(htmlBacktickLink).toContain('`foo`')

    // Extensionless README sanitization via enterpriseMarketDetailFiles.
    const payload = {
      name: 'dsh-bare',
      version: '1.0.0',
      defaultReadme: 'README',
      files: {
        README: '# Bare\n![ext](https://evil.example/pic.png)\n![ok](./local.png)',
      },
      assets: ['local.png'],
    }
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))))
    const files = enterpriseMarketDetailFiles(
      'https://portal.intra.test/plugin-market/index.json',
      'dsh-bare',
      '1.0.0',
      { timeoutMs: 5000, lifetime: new AbortController().signal, languages: ['en'] },
    )
    const found = await files.readme('', 64 * 1024, new AbortController().signal)
    expect(found?.path).toBe('README')
    const text = new TextDecoder().decode(found?.bytes)
    expect(text).not.toContain('evil.example')
    expect(text).toContain('![ok](./local.png)')
  })
})
