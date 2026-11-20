/**
 * Build a prerm script that refuses removal while the installed client runs.
 * @returns FPM before-remove script; upgrades and reinstalls pass unchanged.
 */
export function createLinuxVoiceBeforeRemoveScript(): string

/**
 * Extend electron-builder's current postrm without replacing its cleanup behavior.
 * @returns FPM after-remove template with a self-contained Python cleanup program.
 */
export function createLinuxVoiceAfterRemoveScript(): string
