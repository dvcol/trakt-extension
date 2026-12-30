import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { authKey, changeAuth, restoreAuth, SignInRequired } from './grant-store';
import { renewToken } from './token';

import type { TraktGrant } from '@dvcol/trakt-http-client';

import { storage } from '~/utils/browser/browser-storage.utils';

const transport = vi.fn<typeof fetch>();

const account = 'test/viewer';
const key = authKey(account);
const recoveryKey = `trakt-renewal:${key}`;
const created = Date.UTC(2026, 11, 28);
const expires = created + 3600000;
const legacy = { access_token: 'first', refresh_token: 'first-refresh', created, expires };
const previous = { ...legacy, created: created - 3600000, expires: created };
const companion = { simkl: { access_token: 'companion' } };
const provider: TraktGrant = {
  access_token: 'second',
  refresh_token: 'second-refresh',
  created_at: created / 1000,
  expires_in: 3600,
  token_type: 'bearer',
  scope: 'public',
};
const complete = { ...companion, trakt: { ...provider, created, expires } };

/** Give another view its own module state while sharing both storage areas. */
async function reopen() {
  vi.resetModules();
  vi.doMock('~/utils/browser/browser-storage.utils', () => ({ storage }));
  return import('./grant-store');
}

/** Exercise the same renewal and storage path as the account store. */
function restore(signal?: AbortSignal) {
  return restoreAuth(account, renewToken, { signal });
}

/** Pause a real client response until the competing view has made its change. */
async function holdExchange(signal: AbortSignal) {
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  transport.mockImplementationOnce(() => {
    started.resolve();
    return response.promise;
  });
  const session = restore(signal);
  await started.promise;
  return { session, release: (result = Response.json(provider)) => response.resolve(result) };
}

/** Allow another login or logout while this view checks for a pending storage write. */
async function holdLockQuery() {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const locks = {
    request: (_name: string, _options: object, callback: () => Promise<unknown>) => callback(),
    async query() {
      started.resolve();
      await gate.promise;
      return { held: [] };
    },
  };
  vi.stubGlobal('navigator', { locks });
  const session = restore();
  await started.promise;
  return { session, release: gate.resolve };
}

describe('restore a saved Trakt account', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(created);
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await storage.sync.set(key, { ...companion, trakt: previous });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('~/utils/browser/browser-storage.utils');
    vi.unstubAllGlobals();
    vi.useRealTimers();
    transport.mockReset();
    localStorage.clear();
  });

  it.each([
    { kind: 'older', grant: legacy },
    { kind: 'complete', grant: complete.trakt },
  ])('restores a valid $kind session without requesting extra metadata or rewriting storage', async ({ grant }) => {
    expect.assertions(3);
    const record = { ...companion, trakt: grant };
    await storage.sync.set(key, record);
    const save = vi.spyOn(storage.sync, 'set');
    await expect(restore()).resolves.toStrictEqual(record);
    expect(save).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it('renews an expired grant once across views and preserves the companion account', async () => {
    expect.assertions(4);
    transport.mockResolvedValueOnce(Response.json(provider));
    await expect(Promise.all([restore(), restore()])).resolves.toStrictEqual([complete, complete]);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(complete);
    await expect(restore()).resolves.toStrictEqual(complete);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([{ expires_in: 0 }, { created_at: 1.5 }, { access_token: ' ' }, { expires: created }, { expires: 'bad' }])(
    'renews an unusable saved session %o',
    async changes => {
      expect.assertions(2);
      await storage.sync.set(key, { trakt: { ...provider, ...changes } });
      transport.mockResolvedValueOnce(Response.json(provider));
      await expect(restore()).resolves.toStrictEqual({ trakt: complete.trakt });
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps an access-only session intact until it expires', async () => {
    expect.assertions(4);
    const record = { trakt: { access_token: legacy.access_token, expires } };
    await storage.sync.set(key, record);
    await expect(restore()).resolves.toStrictEqual(record);
    vi.setSystemTime(expires);
    await expect(restore()).rejects.toBeInstanceOf(SignInRequired);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(record);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([{ scope: undefined }, { token_type: undefined }, { scope: ' ' }, { token_type: 'other' }])(
    'saves a rotated pair once even when the exchange returns %o',
    async changes => {
      expect.assertions(4);
      transport.mockResolvedValueOnce(Response.json({ ...provider, ...changes }));
      const expected = { ...companion, trakt: { access_token: provider.access_token, refresh_token: provider.refresh_token, created, expires } };
      await expect(restore()).resolves.toMatchObject(expected);
      await expect(storage.sync.get(key)).resolves.toMatchObject(expected);
      await expect(restore()).resolves.toMatchObject(expected);
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );

  it('does not replace legacy data on malformed lifetime or outage', async () => {
    expect.assertions(3);
    transport.mockResolvedValueOnce(Response.json({ ...provider, expires_in: '3600' })).mockRejectedValueOnce(new TypeError('offline'));
    await expect(restore()).rejects.toMatchObject({ name: 'OAuthError', status: 200, message: 'invalid_token_response' });
    await expect(restore()).rejects.toThrow('offline');
    await expect(storage.sync.get(key)).resolves.toStrictEqual({ ...companion, trakt: previous });
  });

  it('requests sign-in only after the provider rejects the expired grant', async () => {
    expect.assertions(4);
    await storage.sync.set(key, { trakt: legacy });
    transport.mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(restore()).resolves.toStrictEqual({ trakt: legacy });
    vi.setSystemTime(expires);
    await expect(restore()).rejects.toBeInstanceOf(SignInRequired);
    await expect(storage.sync.get(key)).resolves.toStrictEqual({ trakt: legacy });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('uses the original provider clock when both millisecond fields are absent', async () => {
    expect.assertions(3);
    const raw = { ...companion, trakt: provider };
    await storage.sync.set(key, raw);
    await expect(restore()).resolves.toStrictEqual(complete);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(raw);
    expect(transport).not.toHaveBeenCalled();
  });

  it('completes a rejected grant replacement before accepting a still-current stored record', async () => {
    expect.assertions(4);
    await storage.sync.set(key, complete);
    const next = { ...provider, access_token: 'third', refresh_token: 'third-refresh' };
    transport.mockResolvedValueOnce(Response.json(next));
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('quota'));
    await expect(restoreAuth(account, renewToken, { rejected: provider })).rejects.toThrow('quota');
    await expect(restore()).resolves.toMatchObject({ trakt: next });
    await expect(storage.sync.get(key)).resolves.toMatchObject({ trakt: next });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('waits for the durable write and resumes a quota failure before another exchange', async () => {
    expect.assertions(4);
    transport.mockResolvedValueOnce(Response.json(provider));
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('quota'));
    await expect(restore()).rejects.toThrow('quota');
    await expect(storage.sync.get(key)).resolves.toStrictEqual({ ...companion, trakt: previous });
    await expect(restore()).resolves.toStrictEqual(complete);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('never restores a logout while a rotation finishes', async () => {
    expect.assertions(2);
    const { session, release } = await holdExchange(new AbortController().signal);
    await changeAuth(account, () => companion);
    release();
    await expect(session).resolves.toStrictEqual(companion);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(companion);
  });

  it('finishes saving an issued token after the view disappears without installing its result', async () => {
    expect.assertions(3);
    const view = new AbortController();
    const { session, release } = await holdExchange(view.signal);
    view.abort();
    release();
    await expect(session).rejects.toMatchObject({ name: 'AbortError' });
    await expect(restore()).resolves.toStrictEqual(complete);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer sign-in when a cancelled view receives a delayed rejection', async () => {
    expect.assertions(3);
    const view = new AbortController();
    const { session, release } = await holdExchange(view.signal);
    view.abort();
    await expect(session).rejects.toMatchObject({ name: 'AbortError' });
    await changeAuth(account, () => complete);
    const next = restore();
    release(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(next).resolves.toStrictEqual(complete);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('#440 sends an expired refresh token once when a concurrent view receives invalid_grant', async () => {
    expect.assertions(3);
    const view = new AbortController();
    const { session, release } = await holdExchange(view.signal);
    transport.mockImplementation(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const next = restore();
    release(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(session).rejects.toBeInstanceOf(SignInRequired);
    await expect(next).rejects.toBeInstanceOf(SignInRequired);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([400, 401])('#440 remembers a confirmed HTTP %i rejection after restart even before local expiry', async status => {
    expect.assertions(7);
    await storage.sync.set(key, complete);
    transport.mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status }));
    await expect(restoreAuth(account, renewToken, { rejected: provider })).rejects.toBeInstanceOf(SignInRequired);
    const record = await storage.local.get(recoveryKey);
    expect(record).toStrictEqual({ owner: expect.any(String), rejected: true });
    const other = await reopen();
    await expect(other.restoreAuth(account, renewToken)).rejects.toBeInstanceOf(other.SignInRequired);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(complete);
    expect(transport).toHaveBeenCalledTimes(1);
    const login = { ...companion, trakt: legacy };
    await other.changeAuth(account, () => login);
    await expect(other.restoreAuth(account, renewToken)).resolves.toStrictEqual(login);
    await expect(storage.local.get(recoveryKey)).resolves.toBeUndefined();
  });

  it.each([
    { status: 400, error: 'invalid_client' },
    { status: 429, error: 'invalid_grant' },
    { status: 503, error: 'invalid_grant' },
  ])('#440 allows another attempt after HTTP $status with $error', async ({ status, error }) => {
    expect.assertions(3);
    transport.mockResolvedValueOnce(Response.json({ error }, { status })).mockResolvedValueOnce(Response.json(provider));
    await expect(restore()).rejects.toMatchObject({ status });
    await expect(restore()).resolves.toStrictEqual(complete);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('#440 shares a confirmed rejection when the local write fails', async () => {
    expect.assertions(5);
    transport.mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    vi.spyOn(storage.local, 'set').mockRejectedValueOnce(new Error('quota'));
    await expect(restore()).rejects.toBeInstanceOf(SignInRequired);
    await expect(restore()).rejects.toBeInstanceOf(SignInRequired);
    const other = await reopen();
    await expect(other.restoreAuth(account, renewToken)).rejects.toBeInstanceOf(other.SignInRequired);
    await expect(storage.sync.get(key)).resolves.toStrictEqual({ ...companion, trakt: previous });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('#440 falls back after a stalled rejection write without blocking a new login', async () => {
    expect.assertions(5);
    const gate = Promise.withResolvers<void>();
    const { set } = storage.local;
    vi.spyOn(storage.local, 'set').mockImplementationOnce(async (name, value) => {
      await gate.promise;
      await set(name, value);
    });
    transport.mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await Promise.all([expect(restore()).rejects.toBeInstanceOf(SignInRequired), vi.advanceTimersByTimeAsync(2000)]);
    const other = await reopen();
    await expect(other.restoreAuth(account, renewToken)).rejects.toBeInstanceOf(other.SignInRequired);
    await changeAuth(account, () => complete);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await expect(restore()).resolves.toStrictEqual(complete);
    await expect(storage.local.get(recoveryKey)).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('#440 keeps the rejection in this view if neither store accepts writes', async () => {
    expect.assertions(4);
    transport.mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    vi.spyOn(storage.local, 'set').mockRejectedValueOnce(new Error('quota'));
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('quota'));
    await expect(restore()).rejects.toBeInstanceOf(SignInRequired);
    await expect(restore()).rejects.toBeInstanceOf(SignInRequired);
    await changeAuth(account, () => complete);
    await expect(restore()).resolves.toStrictEqual(complete);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('#440 preserves the provider decision when the account reread fails', async () => {
    expect.assertions(4);
    transport.mockImplementationOnce(async () => {
      vi.spyOn(storage.sync, 'get').mockRejectedValueOnce(new Error('read unavailable'));
      return Response.json({ error: 'invalid_grant' }, { status: 401 });
    });
    await expect(restore()).rejects.toBeInstanceOf(SignInRequired);
    const other = await reopen();
    await expect(other.restoreAuth(account, renewToken)).rejects.toBeInstanceOf(other.SignInRequired);
    await storage.sync.set(key, complete);
    await expect(restore()).resolves.toStrictEqual(complete);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('does not renew for a closed view', async () => {
    expect.assertions(2);
    const view = new AbortController();
    view.abort();
    await expect(restore(view.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).not.toHaveBeenCalled();
  });

  it('protects an unsaved replacement across two independent modules and releases it after retry', async () => {
    expect.assertions(6);
    const held = new Set<string>();
    const locks = {
      async request(name: string, options: object | (() => Promise<void>), callback?: () => Promise<void>) {
        if (callback) return callback();
        if (typeof options !== 'function') throw new Error('Missing callback');
        held.add(name);
        try {
          await options();
        } finally {
          held.delete(name);
        }
      },
      query: async () => ({ held: [...held].map(name => ({ name })) }),
    };
    vi.stubGlobal('navigator', { locks });
    const other = await reopen();
    transport.mockResolvedValueOnce(Response.json(provider));
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('quota'));
    await expect(restore()).rejects.toThrow('quota');
    expect(held.size).toBe(1);
    const waiting = other.restoreAuth(account, renewToken).catch((error: unknown) => other.sessionRecovery(account, error));
    await expect(waiting).resolves.toBe('other-window');
    await expect(restore()).resolves.toMatchObject({ trakt: provider });
    expect(held.size).toBe(0);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('observes logout during a pending lock query before issuing a request', async () => {
    expect.assertions(2);
    const { session, release } = await holdLockQuery();
    await changeAuth(account, () => companion);
    release();
    await expect(session).resolves.toStrictEqual(companion);
    expect(transport).not.toHaveBeenCalled();
  });

  it('observes a replacement during a pending lock query before supplying the snapshot', async () => {
    expect.assertions(2);
    const { session, release } = await holdLockQuery();
    await changeAuth(account, () => complete);
    release();
    await expect(session).resolves.toStrictEqual(complete);
    expect(transport).not.toHaveBeenCalled();
  });

  it('reuses a newer replacement on a delayed rejection across views', async () => {
    expect.assertions(3);
    await storage.sync.set(key, complete);
    const next = { ...provider, access_token: 'last', refresh_token: 'last-refresh' };
    transport.mockResolvedValueOnce(Response.json(next));
    const { signal } = new AbortController();
    await expect(restoreAuth(account, renewToken, { signal, rejected: provider })).resolves.toMatchObject({ trakt: next });
    await expect(restoreAuth(account, renewToken, { signal, rejected: provider })).resolves.toMatchObject({ trakt: next });
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
