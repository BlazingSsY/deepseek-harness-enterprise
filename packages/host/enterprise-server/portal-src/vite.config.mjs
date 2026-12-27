/**
 * Offline Vite config for the v3 portal (React 18 only — no UI component library).
 *
 * Nothing is installed here: react, react-dom, vite and @vitejs/plugin-react are resolved from
 * packages/host/enterprise-server/node_modules (pnpm store under enterprise/node_modules/.pnpm).
 *
 * createConfig('production', outDir) -> portal.js + portal.css + logos/avic-logo.png
 *                                      (served at /portal-assets/*, loaded by production/portal-index.html)
 * createConfig('preview', outDir)    -> classic IIFE + CSS with the logo inlined as Base64; tools/build.mjs
 *                                      inlines both into the single-file portal-preview.html.
 * Target: chrome83 (奇安信可信浏览器 Chromium 83–92, Chrome 92).
 */
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = dirname(fileURLToPath(import.meta.url))
export const SERVER_PKG = resolve(ROOT, '..')
export const PORTAL_STATIC = resolve(SERVER_PKG, 'portal-static')
export const ADMIN_SRC = resolve(SERVER_PKG, 'admin-ui', 'src')
export const ENTERPRISE = resolve(SERVER_PKG, '..', '..', '..')
export const BROWSER_TARGET = 'chrome83'

/** Real (pnpm store) directory of a package linked into `<from>/node_modules/<name>`. */
const pkgDir = (from, name) => {
  const dir = realpathSync(join(from, 'node_modules', name))
  if (!existsSync(join(dir, 'package.json'))) throw new Error('missing offline package: ' + name)
  return dir
}

export const DEPS = {
  react: pkgDir(SERVER_PKG, 'react'),
  'react-dom': pkgDir(SERVER_PKG, 'react-dom'),
}

/** Import vite and plugin-react from the enterprise-server install (ESM entry points). */
export async function loadToolchain() {
  const viteDir = pkgDir(SERVER_PKG, 'vite')
  const pluginDir = pkgDir(SERVER_PKG, '@vitejs/plugin-react')
  const vite = await import(pathToFileURL(join(viteDir, 'dist', 'node', 'index.js')).href)
  const pluginReact = (await import(pathToFileURL(join(pluginDir, 'dist', 'index.js')).href)).default
  return { vite, pluginReact }
}

/**
 * @param {'production'|'preview'} target
 * @param {Function} pluginReact
 * @param {string} outDir
 */
export function createConfig(target, pluginReact, outDir) {
  const preview = target === 'preview'
  return {
    configFile: false,
    root: ROOT,
    mode: 'production',
    logLevel: 'warn',
    base: preview ? './' : '/portal-assets/',
    publicDir: false,
    plugins: [pluginReact({ jsxRuntime: 'automatic' })],
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    resolve: {
      alias: Object.entries(DEPS).map(([find, replacement]) => ({ find: new RegExp('^' + find + '(?=/|$)'), replacement })),
      dedupe: ['react', 'react-dom'],
    },
    esbuild: { target: BROWSER_TARGET, legalComments: 'none' },
    build: {
      target: BROWSER_TARGET,
      cssTarget: BROWSER_TARGET,
      outDir,
      emptyOutDir: false,
      assetsDir: '',
      // Preview inlines the logo as Base64; production ships /portal-assets/logos/avic-logo.png.
      assetsInlineLimit: preview ? 100 * 1024 : 0,
      cssCodeSplit: false,
      modulePreload: false,
      sourcemap: false,
      reportCompressedSize: false,
      chunkSizeWarningLimit: 4096,
      rollupOptions: {
        input: join(ROOT, 'app', preview ? 'preview.jsx' : 'main.jsx'),
        output: {
          format: 'iife',
          inlineDynamicImports: true,
          entryFileNames: 'portal.js',
          assetFileNames: info => {
            const name = (info.names && info.names[0]) || info.name || ''
            return /\.css$/.test(name) ? 'portal.css' : 'logos/[name][extname]'
          },
        },
      },
    },
  }
}
