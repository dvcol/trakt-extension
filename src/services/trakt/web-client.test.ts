import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createWebTrakt } from './web-client';

import type { TraktGrant } from '@dvcol/trakt-http-client';

const redirectUri = 'https://example.invalid/trakt-extension';
const grant = {
  access_token: 'fixture-access',
  refresh_token: 'fixture-refresh',
  created_at: 1700000000,
  expires_in: 3600,
  token_type: 'bearer',
  scope: 'public',
};

function signIn() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const save = vi.fn(async () => {});
  const options = { clientId: 'fixture', redirectUri, fetch, current: () => undefined, save, clear: vi.fn() };
  const initial = createWebTrakt(options);
  const url = new URL(initial.oauth.authorize());
  const state = url.searchParams.get('state') ?? '';
  return { initial, state, options, fetch, save, challenge: url.searchParams.get('code_challenge') };
}

function challengeFrom(body: RequestInit['body']) {
  if (typeof body !== 'string') throw new Error('Missing token request');
  const data: unknown = JSON.parse(body);
  if (!data || typeof data !== 'object' || !('code_verifier' in data) || typeof data.code_verifier !== 'string') throw new Error('Missing verifier');
  return createHash('sha256').update(data.code_verifier).digest('base64url');
}

async function endExchange(action: string, options: ReturnType<typeof signIn>['options']) {
  if (action === 'device') await createWebTrakt(options).oauth.startDevice();
  else if (action === 'logout') await createWebTrakt(options).oauth.revoke();
  else window.dispatchEvent(new Event('pagehide'));
}

async function heldWrite(previous?: TraktGrant) {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let current = previous;
  const { state, options, fetch } = signIn();
  const store = {
    ...options,
    current: () => current,
    async save(value: TraktGrant) {
      if (value.access_token === grant.access_token) {
        started.resolve();
        await gate.promise;
      }
      current = value;
    },
    async clear() {
      current = undefined;
    },
  };
  fetch.mockResolvedValueOnce(Response.json(grant));
  const pending = createWebTrakt(store).oauth.exchange('first', state);
  const original = Promise.allSettled([pending]);
  await started.promise;
  return { store, fetch, gate, original };
}

describe('web authorization across navigation', () => {
  afterEach(() => {
    sessionStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['http://example.invalid/', 'chrome-extension://fixture/options', `${redirectUri}#`, `${redirectUri}#callback`])(
    'refuses a web login with %s',
    redirect => {
      expect.assertions(1);
      const { options } = signIn();
      expect(() => createWebTrakt({ ...options, redirectUri: redirect })).toThrow('Expected an HTTPS redirect');
    },
  );

  it('lets only one returning page exchange the original attempt', async () => {
    expect.assertions(8);
    const { initial, state, options, fetch, save, challenge } = signIn();
    const response = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(response.promise);
    const callback = createWebTrakt(options);
    await expect(callback.oauth.exchange('fixture-code', 'different')).rejects.toThrow('invalid_callback');
    expect(fetch).not.toHaveBeenCalled();
    const pending = callback.oauth.exchange('fixture-code', state);
    expect(sessionStorage).toHaveLength(0);
    await expect(initial.oauth.exchange('fixture-code', state)).rejects.toThrow('invalid_callback');
    await expect(createWebTrakt(options).oauth.exchange('fixture-code', state)).rejects.toThrow('invalid_callback');
    response.resolve(Response.json(grant));
    await pending;
    expect(fetch.mock.calls).toHaveLength(1);
    expect(save).toHaveBeenCalledExactlyOnceWith(grant);
    expect(challengeFrom(fetch.mock.calls[0]?.[1]?.body)).toBe(challenge);
  });

  it.each([{ clientId: 'other' }, { redirectUri: `${redirectUri}/` }])('binds the attempt to the exact configuration %o', async override => {
    expect.assertions(3);
    const { state, options, fetch } = signIn();
    const wrong = createWebTrakt({ ...options, ...override });
    await expect(wrong.oauth.exchange('fixture-code', state)).rejects.toThrow('invalid_callback');
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(Response.json(grant));
    await createWebTrakt(options).oauth.exchange('fixture-code', state);
    expect(fetch.mock.calls).toHaveLength(1);
  });

  it.each([-1, 15 * 60 * 1000])('drops an attempt after a clock change of %i ms', async change => {
    expect.assertions(3);
    vi.useFakeTimers({ toFake: ['Date'] });
    const { state, options, fetch } = signIn();
    vi.setSystemTime(Date.now() + change);
    await expect(createWebTrakt(options).oauth.exchange('fixture-code', state)).rejects.toThrow('invalid_callback');
    expect(fetch).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
  });

  it.each(['', '{', '{}', '{"verifier":"broken"}'])('rejects malformed saved data %s', async corrupt => {
    expect.assertions(3);
    const { state, options, fetch } = signIn();
    sessionStorage.setItem(sessionStorage.key(0) ?? '', corrupt);
    await expect(createWebTrakt(options).oauth.exchange('fixture-code', state)).rejects.toThrow('invalid_callback');
    expect(fetch).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
  });

  it('clears the attempt when the user cancels the session or starts device login', async () => {
    expect.assertions(4);
    const { initial, state, options, fetch } = signIn();
    await initial.oauth.revoke();
    await expect(createWebTrakt(options).oauth.exchange('fixture-code', state)).rejects.toThrow('invalid_callback');
    expect(fetch).not.toHaveBeenCalled();
    const next = signIn();
    next.fetch.mockRejectedValueOnce(new TypeError('offline'));
    await expect(next.initial.oauth.startDevice()).rejects.toThrow('offline');
    await expect(createWebTrakt(next.options).oauth.exchange('fixture-code', next.state)).rejects.toThrow('invalid_callback');
  });

  it('never retries a spent code after losing the response', async () => {
    expect.assertions(3);
    const { state, options, fetch } = signIn();
    fetch.mockRejectedValueOnce(new TypeError('offline'));
    await expect(createWebTrakt(options).oauth.exchange('fixture-code', state)).rejects.toThrow('offline');
    await expect(createWebTrakt(options).oauth.exchange('fixture-code', state)).rejects.toThrow('invalid_callback');
    expect(fetch.mock.calls).toHaveLength(1);
  });

  it('prevents a superseded sign-in from overwriting the newer one', async () => {
    expect.assertions(3);
    const { state, options, fetch } = signIn();
    const next = signIn();
    await expect(createWebTrakt(options).oauth.exchange('fixture-code', state)).rejects.toThrow('invalid_callback');
    expect(fetch).not.toHaveBeenCalled();
    next.fetch.mockResolvedValueOnce(Response.json(grant));
    await createWebTrakt(next.options).oauth.exchange('fixture-code', next.state);
    expect(next.save).toHaveBeenCalledExactlyOnceWith(grant);
  });

  it('keeps another client’s pending redirect on logout', async () => {
    expect.assertions(1);
    const { state, options, fetch, save } = signIn();
    await createWebTrakt({ ...options, clientId: 'other' }).oauth.revoke();
    fetch.mockResolvedValueOnce(Response.json(grant));
    await createWebTrakt(options).oauth.exchange('fixture-code', state);
    expect(save).toHaveBeenCalledExactlyOnceWith(grant);
  });

  it('revokes and clears the grant even when session storage refuses cleanup', async () => {
    expect.assertions(5);
    const { options, fetch, state } = signIn();
    const client = createWebTrakt({ ...options, current: () => grant });
    fetch.mockResolvedValueOnce(new Response(undefined, { status: 204 }));
    const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('unavailable', 'SecurityError');
    });
    await expect(client.oauth.revoke()).rejects.toThrow('unavailable');
    remove.mockRestore();
    expect(sessionStorage.getItem(sessionStorage.key(0) ?? '')).toBe('');
    await expect(createWebTrakt(options).oauth.exchange('fixture-code', state)).rejects.toThrow('invalid_callback');
    expect(fetch.mock.calls).toHaveLength(1);
    expect(options.clear.mock.calls).toHaveLength(1);
  });

  it('rejects a cancelled redirect when both deletion and writes were blocked during logout', async () => {
    expect.assertions(4);
    const { initial, state, options, fetch } = signIn();
    const deny = () => {
      throw new DOMException('unavailable', 'SecurityError');
    };
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(deny);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(deny);
    await expect(initial.oauth.revoke()).rejects.toThrow('unavailable');
    vi.restoreAllMocks();
    await expect(createWebTrakt(options).oauth.exchange('fixture-code', state)).rejects.toThrow('invalid_callback');
    expect(fetch).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
  });

  it('rejects a delayed exchange after a second client signs in', async () => {
    expect.assertions(2);
    const { options, fetch, state, save } = signIn();
    const response = Promise.withResolvers<Response>();
    const newer = { ...grant, access_token: 'replacement' };
    fetch.mockReturnValueOnce(response.promise).mockResolvedValueOnce(Response.json(newer));
    const first = createWebTrakt(options).oauth.exchange('first', state);
    const exchanges = Promise.allSettled([first]);
    const newUrl = new URL(createWebTrakt(options).oauth.authorize());
    const next = newUrl.searchParams.get('state') ?? '';
    await createWebTrakt(options).oauth.exchange('second', next);
    response.resolve(Response.json(grant));
    await expect(exchanges).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(save).toHaveBeenCalledExactlyOnceWith(newer);
  });

  it.each(['logout', 'device', 'pagehide'])('rejects a delayed response after %s', async action => {
    expect.assertions(2);
    const { options, fetch, state, save } = signIn();
    const response = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(response.promise).mockResolvedValueOnce(
      Response.json({
        device_code: 'test',
        user_code: 'abc',
        verification_url: 'https://example.invalid/',
        expires_in: 60,
        interval: 1,
      }),
    );
    const first = createWebTrakt(options).oauth.exchange('first', state);
    const exchanges = Promise.allSettled([first]);
    await endExchange(action, options);
    response.resolve(Response.json(grant));
    await expect(exchanges).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(save).not.toHaveBeenCalled();
  });

  it('orders a second sign-in after the previous grant has finished writing', async () => {
    expect.assertions(2);
    const { store, fetch, gate, original } = await heldWrite();
    const newer = { ...grant, access_token: 'replacement' };
    fetch.mockResolvedValueOnce(Response.json(newer));
    const next = new URL(createWebTrakt(store).oauth.authorize()).searchParams.get('state') ?? '';
    const pending = createWebTrakt(store).oauth.exchange('second', next);
    await setImmediate();
    gate.resolve();
    await pending;
    await expect(original).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(store.current()).toStrictEqual(newer);
  });

  it.each(['explicit', 'automatic'])('discards an %s refresh queued behind a different login', async mode => {
    expect.assertions(3);
    const previous = { ...grant, access_token: 'previous', refresh_token: 'previous-refresh' };
    const { store, fetch, gate, original } = await heldWrite(previous);
    const client = createWebTrakt(store);
    fetch.mockImplementation(async url => {
      if (String(url).startsWith('https://auth.trakt.tv/')) return Response.json({ ...previous, access_token: 'rotated' });
      return new Response(undefined, { status: 401 });
    });
    const pending = mode === 'automatic' ? client.sync.lastActivities() : client.oauth.refresh();
    const result = Promise.allSettled([pending]);
    await setImmediate();
    gate.resolve();
    await expect(original).resolves.toMatchObject([{ status: 'fulfilled' }]);
    await expect(result).resolves.toMatchObject([{ status: 'rejected', reason: { message: 'session_changed' } }]);
    expect(store.current()).toStrictEqual(grant);
  });

  it('queues an interactive device login behind a pending grant write', async () => {
    expect.assertions(2);
    const { store, fetch, gate, original } = await heldWrite();
    const newer = { ...grant, access_token: 'device', refresh_token: 'device-refresh' };
    const client = createWebTrakt(store);
    fetch
      .mockResolvedValueOnce(
        Response.json({
          device_code: 'test',
          user_code: 'abc',
          verification_url: 'https://example.invalid/',
          expires_in: 60,
          interval: 1,
        }),
      )
      .mockResolvedValueOnce(Response.json(newer));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const device = await client.oauth.startDevice();
    const pending = client.oauth.poll(device);
    await vi.advanceTimersByTimeAsync(1000);
    gate.resolve();
    await pending;
    await expect(original).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(store.current()).toStrictEqual(newer);
  });

  it('cancels the exchange even when another caller listener stops propagation', async () => {
    expect.assertions(2);
    const { options, fetch, state, save } = signIn();
    const response = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(response.promise);
    const caller = new AbortController();
    caller.signal.addEventListener('abort', event => event.stopImmediatePropagation(), { once: true });
    const pending = createWebTrakt(options).oauth.exchange('code', state, caller.signal);
    caller.abort();
    response.resolve(Response.json(grant));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(save).not.toHaveBeenCalled();
  });

  it('drops a cancelled callback queued behind a previous storage write', async () => {
    expect.assertions(3);
    const { store, fetch, gate, original } = await heldWrite();
    fetch.mockResolvedValueOnce(Response.json({ ...grant, access_token: 'cancelled' }));
    const client = createWebTrakt(store);
    const state = new URL(client.oauth.authorize()).searchParams.get('state') ?? '';
    const caller = new AbortController();
    const pending = client.oauth.exchange('second', state, caller.signal);
    await setImmediate();
    caller.abort();
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(original).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(store.current()).toStrictEqual(grant);
  });

  it('leaves a replacement callback pending when a client is signing out', async () => {
    expect.assertions(3);
    const { fetch, options } = signIn();
    const revoking = createWebTrakt({ ...options, current: () => grant });
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<Response>();
    fetch.mockImplementationOnce(async () => {
      started.resolve();
      return gate.promise;
    });
    const logout = revoking.oauth.revoke();
    await started.promise;
    const next = signIn();
    await expect(revoking.oauth.exchange('fixture-code', next.state)).rejects.toThrow('session_changed');
    gate.resolve(new Response(undefined, { status: 204 }));
    await logout;
    expect(fetch.mock.calls).toHaveLength(1);
    next.fetch.mockResolvedValueOnce(Response.json(grant));
    await next.initial.oauth.exchange('fixture-code', next.state);
    expect(next.save).toHaveBeenCalledExactlyOnceWith(grant);
  });

  it('waits for the saved grant before revoking it from a new client', async () => {
    expect.assertions(3);
    const { store, fetch, gate, original } = await heldWrite();
    fetch.mockResolvedValueOnce(new Response(undefined, { status: 204 }));
    const logout = createWebTrakt(store).oauth.revoke();
    gate.resolve();
    await logout;
    await expect(original).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(fetch.mock.calls).toHaveLength(2);
    expect(store.current()).toBeUndefined();
  });

  it('keeps a new redirect while logout drains a previous write', async () => {
    expect.assertions(2);
    const { store, fetch, gate, original } = await heldWrite();
    fetch.mockResolvedValueOnce(new Response(undefined, { status: 204 }));
    const logout = createWebTrakt(store).oauth.revoke();
    const next = new URL(createWebTrakt(store).oauth.authorize()).searchParams.get('state') ?? '';
    gate.resolve();
    await logout;
    await expect(original).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    const newer = { ...grant, access_token: 'replacement' };
    fetch.mockResolvedValueOnce(Response.json(newer));
    await createWebTrakt(store).oauth.exchange('second', next);
    expect(store.current()).toStrictEqual(newer);
  });

  it('finishes clearing the previous account before committing a new login', async () => {
    expect.assertions(1);
    const { options, fetch } = signIn();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let current: TraktGrant | undefined = grant;
    const store = {
      ...options,
      current: () => current,
      async save(value: TraktGrant) {
        current = value;
      },
      async clear() {
        started.resolve();
        await gate.promise;
        current = undefined;
      },
    };
    const newer = { ...grant, access_token: 'replacement' };
    fetch.mockResolvedValueOnce(new Response(undefined, { status: 204 })).mockResolvedValueOnce(Response.json(newer));
    const logout = createWebTrakt(store).oauth.revoke();
    await started.promise;
    const next = new URL(createWebTrakt(store).oauth.authorize()).searchParams.get('state') ?? '';
    const login = createWebTrakt(store).oauth.exchange('second', next);
    await setImmediate();
    gate.resolve();
    await Promise.all([logout, login]);
    expect(store.current()).toStrictEqual(newer);
  });

  it('keeps processing new credentials after a previous write fails', async () => {
    expect.assertions(2);
    const { store, fetch, gate, original } = await heldWrite();
    const newer = { ...grant, access_token: 'replacement' };
    fetch.mockResolvedValueOnce(Response.json(newer));
    const next = new URL(createWebTrakt(store).oauth.authorize()).searchParams.get('state') ?? '';
    const pending = createWebTrakt(store).oauth.exchange('second', next);
    gate.reject(new Error('quota'));
    await expect(original).resolves.toMatchObject([{ status: 'rejected', reason: { message: 'quota' } }]);
    await pending;
    expect(store.current()).toStrictEqual(newer);
  });

  it('stops before redirecting when the verifier cannot be stored', () => {
    expect.assertions(1);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('unavailable', 'QuotaExceededError');
    });
    expect(signIn).toThrow('unavailable');
  });

  it('does not send credentials when consuming the attempt fails', async () => {
    expect.assertions(2);
    const { state, options, fetch } = signIn();
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('unavailable', 'SecurityError');
    });
    await expect(createWebTrakt(options).oauth.exchange('fixture-code', state)).rejects.toThrow('unavailable');
    expect(fetch).not.toHaveBeenCalled();
  });
});
