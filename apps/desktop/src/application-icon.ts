/** Resolves the application artwork used by native windows and the About panel. */

import { join } from 'node:path'
import { app } from 'electron'

/** @returns The packaged application icon or its platform development asset. */
export function applicationIconPath(): string {
  const filename = process.platform === 'win32' ? 'icon-windows.png' : 'icon.png'
  return app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(app.getAppPath(), 'resources', filename)
}
