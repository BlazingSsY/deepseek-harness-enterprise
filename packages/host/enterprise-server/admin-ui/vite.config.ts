import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url))

/**
 * Build the administration UI into the package's `static/` directory. File names carry no
 * content hash: the server sends `no-cache` with ETags, and stable names keep the committed
 * output's diffs readable. Asset URLs start at `/admin/`, which the server maps to `static/`.
 */
export default defineConfig({
  root: here('.'),
  base: '/admin/',
  publicDir: false,
  plugins: [react()],
  server: { proxy: { '/admin/api': 'http://127.0.0.1:8443', '/healthz': 'http://127.0.0.1:8443' } },
  build: {
    outDir: here('../static'),
    emptyOutDir: true,
    target: 'chrome92',
    cssTarget: 'chrome92',
    // Inlined data URLs would duplicate the logos inside the script.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 1400,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          return /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/u.test(id) ? 'react' : 'antd'
        },
      },
    },
  },
})
