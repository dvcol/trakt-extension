import { fileURLToPath } from 'node:url';

import { MagicString } from 'magic-string';
import { normalizePath } from 'vite';

import type { Plugin } from 'vite';

const client = '@dvcol/trakt-http-client';
const json = 'core-js-pure/es/json/index.js';
const promises = 'core-js-pure/es/promise/with-resolvers.js';
const transport = '@dvcol/open-api-fetch-client';

interface ClientModule {
  source: string;
  id: string;
  directory: string;
}

/** Keep the embedding page's globals intact and preserve source locations for the bundled client. */
function prependImports(module: MagicString, imports: string[]): { code: string; map: string } {
  module.prepend(`${imports.join('\n')}\n`);
  return { code: module.toString(), map: module.generateMap({ hires: true }).toString() };
}

/** Apply only the browser features missing from the minimum supported versions. */
function compatibility({ source, id, directory }: ClientModule): { code: string; map: string } | undefined {
  const owned = id.startsWith(directory);
  if (!owned && !id.includes(`/node_modules/${transport}/`)) return undefined;
  const module = new MagicString(source);
  const imports: string[] = [];
  if (owned && source.includes('JSON.rawJSON(')) imports.push(`import JSON from '${json}';`);
  if (source.includes('Promise.withResolvers()')) {
    // Keep native promise scheduling. Replacing the constructor queues a second timer on cancelled polls.
    imports.push(`import withResolvers from '${promises}';`);
    module.replaceAll('Promise.withResolvers()', 'withResolvers.call(Promise)');
  }
  return imports.length > 0 ? prependImports(module, imports) : undefined;
}

function traktBrowser(): Plugin {
  const entry = import.meta.resolve(client);
  const directory = normalizePath(fileURLToPath(new URL('.', entry)));

  return {
    name: 'trakt-browser',
    enforce: 'pre',
    config: () => ({ optimizeDeps: { exclude: [client, transport], include: [json, promises] } }),
    transform: (source, id) => compatibility({ source, id, directory }),
  };
}

export { traktBrowser };
