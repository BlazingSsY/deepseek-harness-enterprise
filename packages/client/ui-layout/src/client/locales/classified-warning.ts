/** Mandatory confidentiality warning shown above every main panel. */
export const zh = { classifiedWarning: '禁止处理、存储、传输涉密文件' }
/** English copy for the same warning. */
export const en: Record<keyof typeof zh, string> = { classifiedWarning: 'Do not process, store, or transmit classified files' }

/** Japanese copy, checked against the English keys. */
export const ja = {
  classifiedWarning: '機密ファイルの処理・保存・送信は禁止されています',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = { classifiedWarning: 'Prohibido procesar, almacenar o transmitir archivos clasificados' } satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = { classifiedWarning: 'Interdiction de traiter, stocker ou transmettre des fichiers classifiés' } satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = { classifiedWarning: 'Verarbeitung, Speicherung und Übertragung von Verschlusssachen verboten' } satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = { classifiedWarning: 'Запрещено обрабатывать, хранить и передавать секретные файлы' } satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = { classifiedWarning: 'Proibido processar, armazenar ou transmitir arquivos classificados' } satisfies Record<keyof typeof en, string>
