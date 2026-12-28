import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { build } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { traktBrowser } from '../../scripts/trakt-browser';

import type { createTrakt, Trakt, TraktGrant, TraktOptions } from '@dvcol/trakt-v2';

const redirectUri = 'https://example.invalid/trakt-extension';
const grant: TraktGrant = {
  access_token: 'fixture-access',
  refresh_token: 'fixture-refresh',
  created_at: 1_700_000_000,
  expires_in: 3600,
  token_type: 'bearer',
  scope: 'public',
};
const deviceGrant = {
  device_code: 'test',
  user_code: 'abc',
  verification_url: 'https://example.invalid/',
  expires_in: 60,
  interval: 1,
};
const rotated = { ...grant, access_token: 'replacement', refresh_token: 'replacement-refresh' };
const playId = '9223372036854775807';
const target = { type: 'movies', id: '42' };
const play = `{"id":${playId},"movie":{"ids":{"trakt":42},"title":"Moonrise"}}`;
const external = /['"]node:|__vite[_-]browser[_-]external|\bBuffer\./u;

const opaqueValue = /^[a-zA-Z0-9_-]{43}$/u;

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
`;
const checkHost = `
  if (globalThis['__core-js_shared__'] !== registry) throw new Error('Replaced the host registry');
  if (JSON.rawJSON || JSON.isRawJSON || Promise.withResolvers) throw new Error('Modified the host page');
`;
const checkEmptyHost = `
  if ('__core-js_shared__' in globalThis) throw new Error('Created a global registry');
`;

/** Run the bundle without Node globals or dynamic code generation, as in a restricted extension page. */
function browser(legacy: boolean): typeof createTrakt {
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
    Request,
    AbortSignal,
    AbortController,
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

function createSession(fetch: typeof globalThis.fetch, legacy = false): { api: Trakt; save: TraktOptions['save'] } {
  const save = vi.fn<TraktOptions['save']>().mockResolvedValue();
  const createBrowserClient = browser(legacy);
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

async function verifyExchange(request: Request, url: URL): Promise<void> {
  const body: unknown = await request.json();
  if (typeof body !== 'object' || body === null || !('code_verifier' in body) || typeof body.code_verifier !== 'string') {
    throw new Error('Missing verifier');
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.code_verifier));
  expect(url.searchParams.get('code_challenge')).toBe(Buffer.from(digest).toString('base64url'));
  expect(request.url).toBe('https://auth.trakt.tv/oauth/token');
  expect(request.headers.has('authorization')).toBeFalsy();
  expect(request.headers.has('trakt-api-key')).toBeFalsy();
  expect(body).toMatchObject({ redirect_uri: redirectUri });
  expect(body.code_verifier).toMatch(opaqueValue);
}

describe('browser sign-in', () => {
  it('creates a new state and PKCE challenge for each attempt', () => {
    expect.assertions(5);
    const { api } = createSession(vi.fn());
    const first = new URL(api.oauth.authorize());
    const second = new URL(api.oauth.authorize());
    expect(first.origin).toBe('https://auth.trakt.tv');
    expect(first.searchParams.get('state')).toMatch(opaqueValue);
    expect(first.searchParams.get('code_challenge_method')).toBe('S256');
    expect(first.searchParams.get('state')).not.toBe(second.searchParams.get('state'));
    expect(first.searchParams.get('code_challenge')).not.toBe(second.searchParams.get('code_challenge'));
  });

  it('exchanges the original verifier once on the OAuth origin, without API credentials', async () => {
    expect.assertions(9);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(grant));
    const { api, save } = createSession(fetch);
    const url = new URL(api.oauth.authorize());
    const state = url.searchParams.get('state') ?? '';
    await api.oauth.exchange('fixture-code', state);
    await expect(api.oauth.exchange('fixture-code', state)).rejects.toThrow('invalid_callback');
    expect(fetch.mock.calls).toHaveLength(1);
    await verifyExchange(new Request(...fetch.mock.calls[0]), url);
    expect(save).toHaveBeenCalledExactlyOnceWith(grant);
  });
});

describe('browser history', () => {
  it('preserves the original integer through read and removal without modern JSON and Promise APIs', async () => {
    expect.assertions(2);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(`[${play}]`))
      .mockResolvedValueOnce(Response.json({}));
    const { api } = createSession(fetch, true);
    const page = await api.history.list(target);
    const ids = Array.from(page.data, entry => entry.id);
    expect(ids).toStrictEqual([playId]);
    await api.history.remove(ids);
    expect(fetch.mock.calls[1]?.[1]?.body).toBe(`{"ids":[${playId}]}`);
  });

  it('coalesces a repeated play regardless of JSON key order and rejects conflicting records', async () => {
    expect.assertions(2);
    const reordered = `{"movie":{"title":"Moonrise","ids":{"trakt":42}},"id":${playId}}`;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(`[${play},${reordered}]`))
      .mockResolvedValueOnce(new Response(`[${play},${play.replace('42', '43')}]`));
    const { api } = createSession(fetch);
    const page = await api.history.list(target);
    expect(page.data).toMatchObject([{ id: playId }]);
    await expect(api.history.list(target)).rejects.toThrow('Conflicting history entries');
  });

  it('sends one exact viewing ID and never repeats a write after losing its response', async () => {
    expect.assertions(3);
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new TypeError('offline'));
    const { api } = createSession(fetch);
    await expect(api.history.remove([playId])).rejects.toThrow('offline');
    expect(fetch.mock.calls).toHaveLength(1);
    expect(fetch.mock.calls[0]?.[1]?.body).toBe(`{"ids":[${playId}]}`);
  });
});

describe('shared requests', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('cancels a rate-limited read before the next network call', async () => {
    expect.assertions(2);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('', { status: 429, headers: { 'Retry-After': '1' } }));
    const { api } = createSession(fetch);
    const controller = new AbortController();
    const pending = api.history.list(target, {}, controller.signal);
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch.mock.calls).toHaveLength(1);
  });

  it('cancels the delay itself with an abort error that preserves the reason', async () => {
    expect.assertions(2);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(deviceGrant));
    const { api } = createSession(fetch);
    const device = await api.oauth.startDevice();
    const controller = new AbortController();
    const poll = api.oauth.poll(device, controller.signal);
    controller.abort('route');
    await expect(poll).rejects.toMatchObject({ name: 'AbortError', code: 'ABORT_ERR', cause: 'route' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resumes a read when the server delay elapses', async () => {
    expect.assertions(2);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '1' } }))
      .mockResolvedValueOnce(new Response(`[${play}]`));
    const { api } = createSession(fetch);
    const pending = api.history.list(target);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch.mock.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ data: [{ id: playId }] });
  });
});

async function leaveRefresh(api: Trakt): Promise<void> {
  const controller = new AbortController();
  controller.signal.addEventListener(
    'abort',
    event => {
      event.stopImmediatePropagation();
    },
    { once: true },
  );
  const pending = api.oauth.refresh(controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
}

describe('shared refresh', () => {
  it.each([true, false])('saves the rotated grant once when the first subscriber cancels (legacy %s)', async legacy => {
    expect.assertions(3);
    const response = Promise.withResolvers<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(response.promise);
    const { api, save } = createSession(fetch, legacy);
    await leaveRefresh(api);
    const second = api.oauth.refresh();
    response.resolve(Response.json(rotated));
    await second;
    expect(fetch.mock.calls).toHaveLength(1);
    expect(save).toHaveBeenCalledExactlyOnceWith(rotated);
  });
});
