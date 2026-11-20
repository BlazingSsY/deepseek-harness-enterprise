/** Apply the verified Bullseye Node-API binding before a Kylin runtime is sealed. */
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ORIGINAL_BINDING = 'd8f1181559e7aecaa99493e8c441c16a4d51a18a1f3fcdf48fd7884e510f3767'
const COMPATIBLE_BINDING = '899b18daf4603d818067f347e06e82bfb3190b4235b5b2adee78888c98c1239d'
const ENGINE_FILES = {
  'libonnxruntime.so': '4b3607aebd1784b26b6f9b20e4bd974c7ab8287043e4d095cb7d2cb40b5e566e',
  'libsherpa-onnx-c-api.so': 'b1019f8c9583e3e576c2ba6032b580677fcf6e2230c241a8b423c65aceded021',
  'libsherpa-onnx-cxx-api.so': '795b88737a57f63404c8d17ddd08b5f0c28b5679ee9517cd6766ae95ee6fdb0d',
}

function digest(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/**
 * Replace only the pinned AMD64 binding; ARM64 and other operating systems retain their upstream binaries.
 * Refuses changed engine files or an unexpected package version before touching the runtime.
 * @param runtimeRoot Directory containing the materialized runtime's node_modules.
 * @param target Platform and architecture of the package being built.
 * @returns Nothing; the caller writes its runtime inventory after this finishes.
 */
export function prepareKylinSpeechNative(runtimeRoot: string, target: { platform: string; arch: string }): void {
  if (target.platform !== 'linux' || target.arch !== 'x64') return
  const packageRoot = join(runtimeRoot, 'node_modules', 'sherpa-onnx-linux-x64')
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version: string }
  if (manifest.version !== '1.13.8') throw new Error('Kylin speech: requalify the native binding for this engine version')
  const inputs = resolve(import.meta.dirname, 'resources/kylin-sherpa/linux-x64')
  const replacement = join(inputs, 'sherpa-onnx.node')
  if (digest(replacement) !== COMPATIBLE_BINDING) throw new Error('Kylin speech: compatibility binding checksum mismatch')
  for (const [name, expected] of Object.entries(ENGINE_FILES)) {
    if (digest(join(packageRoot, name)) !== expected) throw new Error(`Kylin speech: engine checksum mismatch: ${name}`)
  }
  const installed = digest(join(packageRoot, 'sherpa-onnx.node'))
  if (installed !== ORIGINAL_BINDING && installed !== COMPATIBLE_BINDING) {
    throw new Error('Kylin speech: unrecognized native binding; refusing to replace it')
  }
  copyFileSync(replacement, join(packageRoot, 'sherpa-onnx.node'))
  const notices = join(packageRoot, 'kylin-compatibility')
  mkdirSync(notices, { recursive: true })
  for (const name of ['BUILD-MANIFEST.json', 'README.local-build.txt', 'source-files.json', 'load-verification.json', 'LICENSES']) {
    cpSync(join(inputs, name), join(notices, name), { recursive: true })
  }
}
