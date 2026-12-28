import { fileURLToPath } from 'node:url';

import { MagicString } from 'magic-string';
import { normalizePath } from 'vite';

import { resolveParent } from './utils.ts';

import type { Plugin } from 'vite';

const client = '@dvcol/trakt-v2';
const json = 'core-js-pure/es/json/index.js';
const promises = 'core-js-pure/es/promise/index.js';
const transport = '@dvcol/open-api-fetch-client';
const builtins = new Set(['node:crypto', 'node:events', 'node:timers/promises', 'node:util']);

interface ClientModule {
  source: string;
  id: string;
  directory: string;
}

function prependImports(source: string, imports: string[]): { code: string; map: string } {
  const module = new MagicString(source);
  module.prepend(`${imports.join('\n')}\n`);
  return { code: module.toString(), map: module.generateMap({ hires: true }).toString() };
}

/** Shadow the built-ins only in the client modules that need them. Leave the embedding page alone. */
function compatibility({ source, id, directory }: ClientModule): { code: string; map: string } | undefined {
  const owned = id.startsWith(directory);
  const imports: string[] = [];
  if (owned && source.includes('JSON.rawJSON(')) imports.push(`import JSON from '${json}';`);
  if ((owned || id.includes(`/node_modules/${transport}/`)) && source.includes('Promise.withResolvers(')) {
    imports.push(`import Promise from '${promises}';`);
  }
  return imports.length > 0 ? prependImports(source, imports) : undefined;
}

function traktBrowser(): Plugin {
  const entry = import.meta.resolve(client);
  const directory = normalizePath(fileURLToPath(new URL('.', entry)));
  const runtime = resolveParent('src/services/trakt/browser-runtime.ts');

  return {
    name: 'trakt-browser',
    enforce: 'pre',
    config: () => ({ optimizeDeps: { exclude: [client, transport], include: [json, promises] } }),
    transform: (source, id) => compatibility({ source, id, directory }),
    resolveId(source, importer): string | undefined {
      return builtins.has(source) && importer?.startsWith(directory) === true ? runtime : undefined;
    },
  };
}

export { traktBrowser };
