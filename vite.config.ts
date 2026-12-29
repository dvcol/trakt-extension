import { readdir, readFile } from 'fs/promises';
import { dirname, join, relative } from 'path';
import { fileURLToPath, URL } from 'url';

import vue from '@vitejs/plugin-vue';
import MagicString from 'magic-string';

import { defineConfig } from 'vite';
import { checker } from 'vite-plugin-checker';
import dtsPlugin from 'vite-plugin-dts';
import { VitePWA } from 'vite-plugin-pwa';

import pkg from './package.json' with { type: 'json' };
import { traktBrowser } from './scripts/trakt-browser.ts';
import { base, isDev, port, resolveParent } from './scripts/utils.ts';

import type { PluginOption } from 'vite';

const isWeb = !!process.env.VITE_WEB;
const sourcemap = !!process.env.VITE_SOURCEMAP;

const getInput = (hmr: boolean, _isWeb: boolean): Record<string, string> => {
  if (hmr) return { background: resolveParent('src/scripts/background/index.ts') };

  const inputs: Record<string, string> = {
    background: resolveParent('src/scripts/background/index.ts'),
    options: resolveParent('src/views/options/index.html'),
    popup: resolveParent('src/views/popup/index.html'),
    panel: resolveParent('src/views/panel/index.html'),
  };

  if (_isWeb) {
    inputs.web = resolveParent('src/index.html');
    inputs.lib = resolveParent('src/index.ts');
    inputs.entry = resolveParent('src/web/define-component.ts');
  }
  return inputs;
};

const i18nRegex = /.*src\/i18n\/([a-zA-Z]+)\/.*\.json/;

const getPlugins = (_isDev: boolean, _isWeb: boolean): PluginOption[] => {
  const plugins: PluginOption[] = [
    traktBrowser(),
    vue({
      features: {
        customElement: true,
        // Plugin Vue 5.1 always enabled the Options API here. Preserve the 1.36.5 runtime.
        optionsAPI: true,
      },
    }),
    checker({
      vueTsc: {
        tsconfigPath: 'tsconfig.app.json',
      },
    }),
    {
      name: 'i18n-hmr',
      configureServer: server => {
        console.info('server start');
        server.ws.on('fetch:i18n', async () => {
          const dir = await readdir('dist/_locales');
          const locales = dir.map(_lang =>
            readFile(`dist/_locales/${_lang}/messages.json`, { encoding: 'utf-8' }).then(locale => ({ lang: _lang, locale: JSON.parse(locale) })),
          );
          server.ws.send({
            type: 'custom',
            event: 'update:i18n',
            data: await Promise.all(locales),
          });
        });
      },
      handleHotUpdate: async ({ server, file, read, modules }) => {
        const lang = file.match(i18nRegex)?.[1];
        if (lang) {
          console.info('Emit new i18n', file);
          const locale = JSON.parse(await read());
          server.ws.send({
            type: 'custom',
            event: 'update:i18n',
            data: [{ lang, locale }],
          });
        }
        return modules;
      },
    },

    // replace document query selector to inject naive-ui within shadow root instead of document head
    {
      name: 'chunk-transform',
      enforce: 'post',
      transform: (code, id) => {
        if (id.includes('css-render') || id.includes('naive-ui')) {
          const getReplacement = (fallback = 'document') => `(document.querySelector('wc-trakt-extension').shadowRoot ?? ${fallback})`;
          const _code = new MagicString(code)
            .replace(/document\.querySelector/g, `(${getReplacement()}).querySelector`)
            .replace(/document\.head/g, `(${getReplacement('document.head')})`);
          return {
            code: _code.toString(),
            map: _code.generateMap({ hires: true }),
          };
        }
      },
    },

    // rewrite assets to use relative path
    {
      name: 'assets-rewrite',
      enforce: 'post',
      apply: 'build',
      transformIndexHtml: (html, { path }) => html.replace(/"\/assets\//g, `"${relative(dirname(path), '/assets').replace(/\\/g, '/')}/`),
    },
  ];

  if (!_isDev && _isWeb) {
    const library = resolveParent('dist/lib');
    const declarations = new Set(['index.d.ts', join('web', 'define-component.d.ts')]);
    plugins.push(
      dtsPlugin({
        root: resolveParent(),
        tsconfigPath: resolveParent('tsconfig.app.json'),
        outDirs: library,
        entryRoot: resolveParent('src'),
        // The composite project needs its full Vue dependency graph. Publish only the library API.
        beforeWriteFile(file) {
          if (!declarations.has(relative(library, file))) return false;
        },
        afterDiagnostic(diagnostics) {
          if (diagnostics.length) throw new Error('Failed to generate public type declarations.');
        },
      }),
      VitePWA({
        scope: '/trakt-extension/',
        // Open tabs still import their own chunk URLs. Activate only after the previous worker has no clients.
        registerType: 'prompt',
        manifest: {
          name: pkg.title || pkg.name,
          short_name: 'Side Trakt',
          description: pkg.description,
          theme_color: '#80000a',
          background_color: '#181818',
          display: 'standalone',
          icons: [
            {
              src: 'icons/icon-512.png',
              sizes: '512x512',
              type: 'image/png',
            },
          ],
        },
        workbox: {
          clientsClaim: true,
          skipWaiting: false,
          // Worker maps include absolute paths and random build directories. Match the app's opt-in maps.
          sourcemap,
          // Public files are already copied into dist. Include each URL only once.
          globPatterns: ['**/*.{js,css,html,ico,png,svg,webp,json,mp4}'],
          // Our assets keep stable filenames. Override the plugin's default exemption for assets/.
          dontCacheBustURLsMatching: undefined,
        },
      }),
    );
  }

  return plugins;
};

export default defineConfig(() => ({
  root: resolveParent('src'),
  envDir: resolveParent('env'),
  resolve: {
    alias: {
      '~': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  define: {
    __DEV__: isDev,
    __VUE_PROD_DEVTOOLS__: isDev,
    'import.meta.env.PKG_VERSION': JSON.stringify(pkg.version),
    'import.meta.env.PKG_NAME': JSON.stringify(pkg.name),
  },
  plugins: getPlugins(isDev, isWeb),
  base,
  server: {
    port,
    strictPort: true,
    ws: process.env.VITEST ? false : { host: 'localhost' },
    open: true,
    host: true,
  },
  preview: {
    port: port + 1,
    cors: true,
    open: true,
    host: true,
  },
  build: {
    // Preserve the Vite 6 output targets for existing PWA and extension users.
    target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
    outDir: resolveParent('dist'),
    sourcemap: isDev || sourcemap ? 'inline' : false,
    minify: false,
    rolldownOptions: {
      preserveEntrySignatures: 'allow-extension',
      input: getInput(isDev, isWeb),
      output: {
        // Keep the third-party notices that Vite 6 emitted in each bundle.
        comments: { legal: true },
        minifyInternalExports: false,
        chunkFileNames: 'chunks/[name]-[hash].chunk.js',
        entryFileNames: entry => {
          if (entry.name === 'background') return 'scripts/[name].js';
          if (entry.name === 'entry') return 'entry/index.js';
          if (entry.name === 'lib') return 'lib/index.js';
          return 'scripts/[name]-[hash].js';
        },
        assetFileNames: asset => {
          const format = '[name][extname]';
          if (asset.names.some(name => name.endsWith('.css'))) return `styles/${format}`;
          // Both icon sets reuse basenames. A numeric suffix depends on which asset finishes first.
          if (asset.names.some(name => name.endsWith('.png'))) return 'assets/[name]-[hash][extname]';
          return `assets/[name][extname]`;
        },
      },
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    // Apply the same browser compatibility transforms to the SDK and its transport in jsdom.
    server: { deps: { inline: ['@dvcol/trakt-http-client', '@dvcol/open-api-fetch-client'] } },
    // Node 26 exposes localStorage without a backing file. Let jsdom own both stores in test workers.
    execArgv: ['--no-experimental-webstorage'],
    coverage: {
      // Include untested application modules after Vitest 4 removed coverage.all.
      include: ['**/*.{ts,vue}'],
      exclude: ['**/*.d.ts', '**/*.{spec,test}.ts', '**/__tests__/**'],
      reportsDirectory: './coverage',
    },
    setupFiles: [resolveParent('vitest.setup.ts')],
  },
  optimizeDeps: {
    exclude: ['path', 'fast-glob'],
  },
}));
