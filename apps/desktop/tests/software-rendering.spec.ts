import { describe, expect, it } from 'vitest'
import {
  isSoftwareRendering,
  rendererUsesSoftwareRendering,
  SOFTWARE_RENDERING_ARGUMENT,
  type SoftwareRenderingProbe,
} from '../src/software-rendering.ts'

function probe(accelerated: boolean, gpuCompositing: string): SoftwareRenderingProbe {
  return {
    isHardwareAccelerationEnabled: () => accelerated,
    getGPUFeatureStatus: () => ({ gpu_compositing: gpuCompositing }),
  }
}

describe('isSoftwareRendering', () => {
  it('reports software rendering when hardware acceleration was disabled', () => {
    expect(isSoftwareRendering(probe(false, 'enabled'))).toBe(true)
  })

  it.each(['disabled_software', 'disabled_off', 'unavailable_software', 'unavailable_off'])(
    'reports software rendering when GPU compositing is %s', (status) => {
      expect(isSoftwareRendering(probe(true, status))).toBe(true)
    })

  it.each(['enabled', 'enabled_on'])('reports GPU rendering when GPU compositing is %s', (status) => {
    expect(isSoftwareRendering(probe(true, status))).toBe(false)
  })
})

describe('rendererUsesSoftwareRendering', () => {
  it('detects the argument the main process adds', () => {
    expect(rendererUsesSoftwareRendering(['electron', '--type=renderer', SOFTWARE_RENDERING_ARGUMENT])).toBe(true)
  })

  it('ignores renderers started without the argument', () => {
    expect(rendererUsesSoftwareRendering(['electron', '--type=renderer'])).toBe(false)
  })
})
