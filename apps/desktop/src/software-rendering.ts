/**
 * Software rendering detection shared by the main process and preloads. When
 * Chromium composites without a GPU, every `backdrop-filter` repaint runs on
 * the CPU; the main process passes {@link SOFTWARE_RENDERING_ARGUMENT} to each
 * window so the preload can mark `<html data-rendering="software">` and theme
 * CSS can replace blurred surfaces with opaque fills.
 */

/** Renderer command-line argument present only when the window composites in software. */
export const SOFTWARE_RENDERING_ARGUMENT = '--dsh-software-rendering'

/** The Electron `app` members {@link isSoftwareRendering} reads. */
export interface SoftwareRenderingProbe {
  isHardwareAccelerationEnabled(): boolean
  getGPUFeatureStatus(): { readonly gpu_compositing: string }
}

/**
 * Whether Chromium composites in software: hardware acceleration was disabled,
 * or GPU compositing reports `disabled_*` or `unavailable_*`.
 * @param app - Electron `app` after `ready`.
 * @returns `true` when compositing runs without a GPU.
 */
export function isSoftwareRendering(app: SoftwareRenderingProbe): boolean {
  if (!app.isHardwareAccelerationEnabled()) return true
  const status = app.getGPUFeatureStatus().gpu_compositing
  return status.startsWith('disabled') || status.startsWith('unavailable')
}

/**
 * Whether this renderer was started with {@link SOFTWARE_RENDERING_ARGUMENT}.
 * @param argv - the renderer process arguments.
 * @returns `true` when the main process detected software compositing.
 */
export function rendererUsesSoftwareRendering(argv: readonly string[]): boolean {
  return argv.includes(SOFTWARE_RENDERING_ARGUMENT)
}
