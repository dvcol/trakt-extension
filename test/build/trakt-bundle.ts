import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { build } from 'vite';
import { vi } from 'vitest';

import { traktBrowser } from '../../scripts/trakt-browser';

import type { createTrakt, refreshTraktGrant, Trakt, TraktGrant, TraktOptions } from '@dvcol/trakt-http-client';

const external = /['"]node:|__vite[_-]browser[_-]external|\bBuffer\./u;

interface BrowserClient {
  createTrakt: typeof createTrakt;
  refreshTraktGrant: typeof refreshTraktGrant;
}

/** Check the public methods after bundling without loading the Node implementation. */
function isClient(value: unknown): value is BrowserClient {
  return (
    typeof value === 'object' &&
    value !== null &&
    'createTrakt' in value &&
    typeof value.createTrakt === 'function' &&
    'refreshTraktGrant' in value &&
    typeof value.refreshTraktGrant === 'function'
  );
}

// A direct import under Node would silently exercise the built-ins instead of the browser adapters.
async function bundleClient(): Promise<string> {
  const entry = fileURLToPath(import.meta.resolve('@dvcol/trakt-http-client'));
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
function browser(legacy: boolean, request = Request): BrowserClient {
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
  if (!isClient(client)) throw new Error('Missing Trakt browser exports');
  return client;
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
  const client = browser(legacy, request);
  const api = client.createTrakt({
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

/** Delay the provider so tests can cancel a browser operation after dispatch. */
function stalledRequest(): ReturnType<typeof createSession> & {
  started: Promise<true>;
  response: PromiseWithResolvers<Response>;
  fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
} {
  const started = Promise.withResolvers<true>();
  const response = Promise.withResolvers<Response>();
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
    started.resolve(true);
    return response.promise;
  });
  return { started: started.promise, response, fetch, ...createSession(fetch, true) };
}

export { browser, createSession, grant, LegacyController, limitedSession, redirectUri, stalledRequest };
