// Guard against DOM APIs added after Chromium 92 (intranet browser baseline).
interface URLConstructor {
  /** Forbidden in admin-ui: added in Chromium 126; use `new URL(...)` inside `try/catch`. */
  parse?: never
  /** Forbidden in admin-ui: added in Chromium 120; use `new URL(...)` inside `try/catch`. */
  canParse?: never
}
