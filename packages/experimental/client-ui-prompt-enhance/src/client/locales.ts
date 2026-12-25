/** Locale-owned copy for the experimental prompt-enhance composer control. */
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

/** Dictionary namespace for every enhance control. */
export const NS = 'prompt-enhance'

/** Chinese dictionary and key source. */
export const zh = {
  enhance: '增强提示词',
  busy: '正在增强…',
  cancel: '取消',
  retry: '重试',
  close: '关闭',
  emptyDraft: '请先在输入框输入内容',
  tooLong: '草稿过长，最多 {max} 个字符',
  conflict: '增强期间草稿已被修改',
  applyAnyway: '仍然替换',
  discard: '放弃',
  failed: '增强失败：{message}',
} as const

/** Keys accepted by the enhance control translator. */
export type PromptEnhanceKey = keyof typeof zh

/** English dictionary with the same complete key set. */
export const en: Record<PromptEnhanceKey, string> = {
  enhance: 'Enhance prompt',
  busy: 'Enhancing…',
  cancel: 'Cancel',
  retry: 'Retry',
  close: 'Close',
  emptyDraft: 'Type something in the composer first',
  tooLong: 'The draft is too long; {max} characters maximum',
  conflict: 'The draft changed while enhancing',
  applyAnyway: 'Replace anyway',
  discard: 'Discard',
  failed: 'Enhancement failed: {message}',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Experimental prompt-enhancement composer control. */
    'prompt-enhance': PromptEnhanceKey
  }
}
