/**
 * Bespoke offline platform emblems and delivery glyphs (inline SVG, no external assets).
 * Gradient ids are fixed per mark; duplicate identical <defs> across instances render the same.
 */

/** Platform emblem tile: Windows版 (four panes), 信创 x86 (shield + processor), 信创 arm64 (hex core chip). */
export function PlatformMark({ id, size = 40 }) {
  if (id === 'windows-x64') {
    return (
      <svg className="pmark" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id="pm-win-bg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#3b82f6" /><stop offset="1" stopColor="#1e40af" />
          </linearGradient>
        </defs>
        <rect x="0" y="0" width="48" height="48" rx="12" fill="url(#pm-win-bg)" />
        <path d="M11 13.6 22.4 12v10.9H11z" fill="#ffffff" />
        <path d="M24.2 11.8 37 10v12.9H24.2z" fill="#ffffff" opacity="0.92" />
        <path d="M11 24.7h11.4v10.9L11 34z" fill="#ffffff" opacity="0.92" />
        <path d="M24.2 24.7H37V37.6l-12.8-1.8z" fill="#ffffff" opacity="0.82" />
      </svg>
    )
  }
  if (id === 'kylin-x64') {
    return (
      <svg className="pmark" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id="pm-x86-bg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#6366f1" /><stop offset="1" stopColor="#3730a3" />
          </linearGradient>
        </defs>
        <rect x="0" y="0" width="48" height="48" rx="12" fill="url(#pm-x86-bg)" />
        <path d="M24 8.5 36.5 13v9.6c0 7.6-5.3 13.9-12.5 16-7.2-2.1-12.5-8.4-12.5-16V13z" fill="none" stroke="#ffffff" strokeWidth="1.8" strokeLinejoin="round" opacity="0.95" />
        <rect x="17.5" y="17" width="13" height="13" rx="2.5" fill="#ffffff" />
        <path d="M20.5 14.2v2.8M24 14.2v2.8M27.5 14.2v2.8M20.5 30v2.8M24 30v2.8M27.5 30v2.8M14.7 20h2.8M14.7 23.5h2.8M14.7 27h2.8M30.5 20h2.8M30.5 23.5h2.8M30.5 27h2.8" stroke="#ffffff" strokeWidth="1.5" strokeLinecap="round" opacity="0.85" />
        <text x="24" y="26.1" textAnchor="middle" fontFamily="Inter, sans-serif" fontSize="6.4" fontWeight="700" fill="#3730a3">x86</text>
      </svg>
    )
  }
  return (
    <svg className="pmark" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="pm-arm-bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#14b8a6" /><stop offset="1" stopColor="#0e7490" />
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="48" height="48" rx="12" fill="url(#pm-arm-bg)" />
      <rect x="12" y="12" width="24" height="24" rx="5" fill="none" stroke="#ffffff" strokeWidth="1.8" opacity="0.95" />
      <path d="M24 16.4 30.6 20.2v7.6L24 31.6l-6.6-3.8v-7.6z" fill="#ffffff" />
      <path d="M17 8v4M24 8v4M31 8v4M17 36v4M24 36v4M31 36v4M8 17h4M8 24h4M8 31h4M36 17h4M36 24h4M36 31h4" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round" opacity="0.8" />
      <text x="24" y="26.2" textAnchor="middle" fontFamily="Inter, sans-serif" fontSize="6.6" fontWeight="700" fill="#0e7490">64</text>
    </svg>
  )
}

/** Delivery glyph: installer package (box + shield check) or portable archive (zip box + lightning). */
export function DeliveryGlyph({ mode, size = 48 }) {
  if (mode === 'install') {
    return (
      <svg className="dglyph" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id="dg-ins-bg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#eff6ff" /><stop offset="1" stopColor="#dbeafe" />
          </linearGradient>
        </defs>
        <rect x="0.5" y="0.5" width="47" height="47" rx="13" fill="url(#dg-ins-bg)" stroke="#bfdbfe" />
        <path d="M22 11.5 33 17v12.5L22 35l-11-5.5V17z" fill="#ffffff" stroke="#1e40af" strokeWidth="1.6" strokeLinejoin="round" />
        <path d="M11 17 22 22.5 33 17M22 22.5V35" fill="none" stroke="#1e40af" strokeWidth="1.6" strokeLinejoin="round" />
        <path d="M33.5 26.5 39 28.6v3.6c0 3-2.3 5.4-5.5 6.3-3.2-.9-5.5-3.3-5.5-6.3v-3.6z" fill="#1e40af" />
        <path d="m31.2 32.3 1.7 1.7 3.1-3.2" fill="none" stroke="#ffffff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  return (
    <svg className="dglyph" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="dg-port-bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f0fdfa" /><stop offset="1" stopColor="#ccfbf1" />
        </linearGradient>
      </defs>
      <rect x="0.5" y="0.5" width="47" height="47" rx="13" fill="url(#dg-port-bg)" stroke="#99f6e4" />
      <rect x="11" y="13" width="22" height="23" rx="3.5" fill="#ffffff" stroke="#0f766e" strokeWidth="1.6" />
      <path d="M11 19h22" stroke="#0f766e" strokeWidth="1.6" />
      <path d="M20 13v3M22 16v3M20 19v3M22 22v3M20 25v2.5" stroke="#0f766e" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="34.5" cy="32" r="6.5" fill="#0f766e" />
      <path d="m35.4 28.2-3.2 4.4h2.6l-.9 3.4 3.2-4.4h-2.6z" fill="#ffffff" />
    </svg>
  )
}
