import { fileURLToPath } from 'node:url';

import { normalizePath } from 'vite';

import { resolveParent } from './utils.ts';

import type { Plugin } from 'vite';

const client = '@dvcol/trakt-v2';
const builtins = new Set(['node:crypto', 'node:events', 'node:timers/promises', 'node:util']);

/** Only the v2 client uses these browser adapters. Leave every other package's imports alone. */
function traktBrowser(): Plugin {
  const entry = import.meta.resolve(client);
  const directory = normalizePath(fileURLToPath(new URL('.', entry)));
  const runtime = resolveParent('src/services/trakt/browser-runtime.ts');

  return {
    name: 'trakt-browser',
    enforce: 'pre',
    config: () => ({ optimizeDeps: { exclude: [client] } }),
    resolveId(source, importer): string | undefined {
      return builtins.has(source) && importer?.startsWith(directory) === true ? runtime : undefined;
    },
  };
}

export { traktBrowser };
