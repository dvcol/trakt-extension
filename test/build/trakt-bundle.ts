import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { build } from 'vite';
import { vi } from 'vitest';

import { traktBrowser } from '../../scripts/trakt-browser';

import type { createTrakt, Trakt, TraktGrant, TraktOptions } from '@dvcol/trakt-v2';

const external = /['"]node:|__vite[_-]browser[_-]external|\bBuffer\./u;

function isClient(value: unknown): value is { createTrakt: typeof createTrakt } {
  return typeof value === 'object' && value !== null && 'createTrakt' in value && typeof value.createTrakt === 'function';
}

// A direct import under Node would silently exercise the built-ins instead of the browser adapters.
async function bundleClient(): Promise<string> {
  const entry = fileURLToPath(import.meta.resolve('@dvcol/trakt-v2'));
  const result = await build({
    configFile: false,
    plugins: [traktBrowser()],
    logLevel: 'silent',
    build: { write: false, lib: { entry, formats: ['iife'], name: 'Trakt' } },
  });
  const [output] = Array.isArray(result) ? result : [result];
  if (!('output' in output)) throw new Error('Missing client bundle');
  const [chunk] = output.output;
  if (chunk.type !== 'chunk' || chunk.imports.length > 0 || external.test(chunk.code)) throw new Error('Client has external dependencies');
  return chunk.code;
}

const bundle = await bundleClient();
const olderBrowser = `
  const registry = Object.freeze({ versions: Object.freeze([]) });
  globalThis['__core-js_shared__'] = registry;
  const nativeParse = JSON.parse;
  JSON.parse = (text, revive) => nativeParse(text, revive && ((name, value) => revive(name, value)));
  delete JSON.rawJSON;
  delete JSON.isRawJSON;
  delete Promise.withResolvers;
  const oldSymbol = Object.setPrototypeOf(Symbol.bind(null), Symbol);
  globalThis.Symbol = Object.defineProperty(oldSymbol, 'dispose', { value: undefined });
`;
const checkHost = `
  if (globalThis['__core-js_shared__'] !== registry) throw new Error('Replaced the host registry');
  if (JSON.rawJSON || JSON.isRawJSON || Promise.withResolvers || AbortSignal.any || Symbol.dispose) throw new Error('Modified the host page');
`;
const checkEmptyHost = `
  if ('__core-js_shared__' in globalThis) throw new Error('Created a global registry');
`;

/** Mask only new APIs on this fixture. Do not modify the host AbortSignal prototype. */
class LegacyController extends AbortController {
  public constructor() {
    super();
    Object.defineProperties(this.signal, { reason: { value: undefined }, throwIfAborted: { value: undefined } });
  }
}

/** Run the bundle without Node globals or dynamic code generation, as in a restricted extension page. */
function browser(legacy: boolean, request = Request): typeof createTrakt {
  const source = legacy ? `${olderBrowser}\n${bundle}\n${checkHost}` : `${bundle}\n${checkEmptyHost}`;
  const globals = {
    Date,
    crypto,
    TextEncoder,
    btoa,
    URL,
    URLSearchParams,
    Headers,
    Response,
    Request: request,
    AbortSignal: legacy ? {} : AbortSignal,
    AbortController: legacy ? LegacyController : AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    queueMicrotask,
  };
  const client: unknown = runInNewContext(`${source}\nTrakt`, globals, {
    contextCodeGeneration: { strings: false, wasm: false },
    timeout: 1000,
  });
  if (!isClient(client)) throw new Error('Missing Trakt constructor');
  return client.createTrakt;
}

const redirectUri = 'https://example.invalid/trakt-extension';
const grant: TraktGrant = {
  access_token: 'fixture-access',
  refresh_token: 'fixture-refresh',
  created_at: 1_700_000_000,
  expires_in: 3600,
  token_type: 'bearer',
  scope: 'public',
};

function createSession(fetch: typeof globalThis.fetch, legacy = false, request = Request): { api: Trakt; save: TraktOptions['save'] } {
  const save = vi.fn<TraktOptions['save']>().mockResolvedValue();
  const createBrowserClient = browser(legacy, request);
  const api = createBrowserClient({
    clientId: 'fixture',
    redirectUri,
    current: () => grant,
    clear: vi.fn<TraktOptions['clear']>(),
    save,
    fetch,
  });
  return { api, save };
}

function limitedSession(): { api: Trakt; fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>> } {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('', { status: 429, headers: { 'Retry-After': '1' } }));
  return { api: createSession(fetch, true).api, fetch };
}

export { createSession, grant, LegacyController, limitedSession, redirectUri };
