import { defineConfig } from 'tsdown'

/** Each published entry includes its local helpers without shared runtime chunks. */
export default defineConfig(['index', 'provider-support'].map(entry => ({
  entry: [`lib/types/${entry}.js`],
  outDir: 'lib', format: ['esm'], platform: 'node', target: 'es2024',
  fixedExtension: false, dts: false, clean: false,
  outputOptions: { codeSplitting: false },
})))
