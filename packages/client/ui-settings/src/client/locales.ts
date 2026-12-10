/** Locale dictionaries for policy-locked configuration copy owned by `ui-settings`. */

/** Simplified Chinese dictionary (key-set source of truth). */
export const zh = {
  configuredByAdmin: '由管理员配置',
  policyLocked: '由管理员配置，无法修改。',
} satisfies Record<string, string>

/** Locale keys owned by `ui-settings`. */
export type UiSettingsLocaleKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  configuredByAdmin: 'Configured by administrator',
  policyLocked: 'Configured by administrator; this setting cannot be modified.',
} satisfies Record<UiSettingsLocaleKey, string>

/** Japanese dictionary, checked against the English keys. */
export const ja = {
  configuredByAdmin: '管理者によって設定',
  policyLocked: '管理者によって設定されているため、変更できません。',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  configuredByAdmin: 'Configurado por el administrador',
  policyLocked: 'Configurado por el administrador; esta configuración no se puede modificar.',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  configuredByAdmin: "Configuré par l'administrateur",
  policyLocked: "Configuré par l'administrateur ; ce paramètre ne peut pas être modifié.",
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  configuredByAdmin: 'Vom Administrator konfiguriert',
  policyLocked: 'Vom Administrator konfiguriert; diese Einstellung kann nicht geändert werden.',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  configuredByAdmin: 'Настроено администратором',
  policyLocked: 'Настроено администратором; этот параметр нельзя изменить.',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  configuredByAdmin: 'Configurado pelo administrador',
  policyLocked: 'Configurado pelo administrador; esta configuração não pode ser modificada.',
} satisfies Record<keyof typeof en, string>

const DICTIONARIES: Readonly<Record<string, Record<UiSettingsLocaleKey, string>>> = {
  zh,
  en,
  ja,
  es,
  fr,
  de,
  ru,
  pt,
}

/**
 * Resolve one localized message from `ui-settings` dictionaries for the active document language.
 * @param key - Message key to look up.
 * @param locale - Optional BCP 47 tag; defaults to `document.documentElement.lang` in browsers or `'en'`.
 * @returns Localized message text.
 */
export function resolveUiSettingsMessage(key: UiSettingsLocaleKey, locale?: string): string {
  const tag = (locale ?? (typeof document !== 'undefined' ? document.documentElement.lang : '')).trim().toLowerCase()
  const primary = tag.split(/[-_]/u)[0] ?? ''
  const dict = Object.hasOwn(DICTIONARIES, primary) ? DICTIONARIES[primary] : undefined
  return (dict ?? en)[key]
}
