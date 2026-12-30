import { Buffer } from 'node:buffer';
import { getEventListeners } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { browser, createSession, grant, LegacyController, limitedSession, redirectUri, stalledRequest } from './trakt-bundle';

import type { Trakt } from '@dvcol/trakt-http-client';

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

const opaqueValue = /^[a-zA-Z0-9_-]{43}$/u;

async function verifyExchange(request: Request, url: URL): Promise<void> {
  const body: unknown = await request.json();
  if (typeof body !== 'object' || body === null || !('code_verifier' in body) || typeof body.code_verifier !== 'string') {
    throw new Error('Missing verifier');
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.code_verifier));
  expect(url.searchParams.get('code_challenge')).toBe(Buffer.from(digest).toString('base64url'));
  expect(request.url).toBe('https://auth.trakt.tv/oauth/token');
  expect([request.headers.has('authorization'), request.headers.has('trakt-api-key')]).toStrictEqual([false, false]);
  expect(body).toMatchObject({ redirect_uri: redirectUri });
  expect(body.code_verifier).toMatch(opaqueValue);
  expect(body).not.toHaveProperty('client_secret');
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
    await api.history.removePlays(ids);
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
    await expect(api.history.removePlays([playId])).rejects.toThrow('offline');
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

async function leaveRefresh(api: Trakt, legacy: boolean): Promise<void> {
  const controller = legacy ? new LegacyController() : new AbortController();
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
  it.each([true, false])('renews a saved token directly and refuses cancelled requests (legacy %s)', async legacy => {
    expect.assertions(4);
    const controller = legacy ? new LegacyController() : new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(rotated));
    const options = { clientId: 'fixture', redirectUri, refreshToken: grant.refresh_token, signal: controller.signal, fetch };
    const client = browser(legacy);
    await expect(client.refreshTraktGrant(options)).resolves.toMatchObject(rotated);
    controller.abort();
    await expect(client.refreshTraktGrant(options)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new Request(...fetch.mock.calls[0]).url).toBe('https://auth.trakt.tv/oauth/token');
  });

  it.each([true, false])('saves the rotated grant once when the first subscriber cancels (legacy %s)', async legacy => {
    expect.assertions(3);
    const response = Promise.withResolvers<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(response.promise);
    const { api, save } = createSession(fetch, legacy);
    await leaveRefresh(api, legacy);
    const second = api.oauth.refresh();
    response.resolve(Response.json(rotated));
    await second;
    expect(fetch.mock.calls).toHaveLength(1);
    expect(save).toHaveBeenCalledExactlyOnceWith(rotated);
  });
});

function stopPropagation(): AbortController {
  const caller = new LegacyController();
  caller.signal.addEventListener('abort', event => {
    event.stopImmediatePropagation();
  });
  return caller;
}

describe('older abort implementations', () => {
  it('refuses an already cancelled removal before sending anything', async () => {
    expect.assertions(2);
    const fetch = vi.fn<typeof globalThis.fetch>();
    const { api } = createSession(fetch, true);
    const caller = new LegacyController();
    caller.abort();
    await expect(api.history.removePlays([playId], caller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops an in-flight read even when the caller blocks propagation and Fetch ignores cancellation', async () => {
    expect.assertions(2);
    const { started, response, fetch, api } = stalledRequest();
    const caller = stopPropagation();
    const read = api.history.list(target, {}, caller.signal);
    await started;
    caller.abort();
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch.mock.calls).toHaveLength(1);
    response.resolve(new Response('[]'));
  });

  it('blocks a late credential save when the sign-in was superseded', async () => {
    expect.assertions(2);
    const { response, api, save } = stalledRequest();
    const state = new URL(api.oauth.authorize()).searchParams.get('state') ?? '';
    const pending = api.oauth.exchange('fixture-code', state);
    api.oauth.authorize();
    response.resolve(Response.json(grant));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(save).not.toHaveBeenCalled();
  });
});

describe('timers on older browsers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('cancels a queued write after a 429 even if the caller blocks propagation', async () => {
    expect.assertions(3);
    const { api, fetch } = limitedSession();
    const caller = stopPropagation();
    await expect(api.history.removePlays([playId])).rejects.toMatchObject({ response: { status: 429 } });
    const removal = api.history.removePlays([playId], caller.signal);
    await vi.advanceTimersByTimeAsync(200);
    caller.abort();
    await expect(removal).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(1200);
    expect(fetch.mock.calls).toHaveLength(1);
  });

  it('cancels the device timer before polling without an abort reason', async () => {
    expect.assertions(3);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(deviceGrant));
    const { api } = createSession(fetch, true);
    const device = await api.oauth.startDevice();
    const controller = new LegacyController();
    const poll = api.oauth.poll(device, controller.signal);
    controller.abort();
    await expect(poll).rejects.toMatchObject({ name: 'AbortError', code: 'ABORT_ERR' });
    expect(vi.getTimerCount()).toBe(0);
    expect(fetch.mock.calls).toHaveLength(1);
  });
});

/** Retain the follower signals so a successful operation cannot hide stale subscriptions behind garbage collection. */
function trackedRequests(): { TrackedRequest: typeof Request; followers: AbortSignal[] } {
  const followers: AbortSignal[] = [];
  class TrackedRequest extends Request {
    public constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, init);
      followers.push(this.signal);
    }
  }
  return { TrackedRequest, followers };
}

describe('fallback listener cleanup', () => {
  it('releases the session and caller after success and failure', async () => {
    expect.assertions(3);
    const { TrackedRequest, followers } = trackedRequests();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response('[]')).mockRejectedValueOnce(new TypeError('offline'));
    const { api } = createSession(fetch, true, TrackedRequest);
    const { signal } = new LegacyController();
    await api.history.list(target, {}, signal);
    await expect(api.history.list(target, {}, signal)).rejects.toThrow('offline');
    expect(followers.length).toBeGreaterThan(0);
    expect(followers.flatMap(follower => getEventListeners(follower, 'abort'))).toHaveLength(0);
  });
});
