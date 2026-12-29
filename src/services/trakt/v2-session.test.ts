import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { authKey, changeAuth, restoreAuth, SignInRequired } from './grant-store';
import { IncompleteGrant, restoreV2Session } from './v2-session';

import type { TraktGrant } from '@dvcol/trakt-http-client';

import { storage } from '~/utils/browser/browser-storage.utils';

const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});

const account = 'test/viewer';
const key = authKey(account);
const created = Date.UTC(2026, 11, 28);
const expires = created + 3600000;
const legacy = { access_token: 'first', refresh_token: 'first-refresh', created, expires };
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

function restore() {
  return restoreV2Session(account, new AbortController().signal);
}

/** Pause a real client response until the competing view has made its change. */
async function holdExchange(signal: AbortSignal) {
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  transport.mockImplementationOnce(() => {
    started.resolve();
    return response.promise;
  });
  const session = restoreV2Session(account, signal);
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

describe('handoff to the v2 client', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(created);
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await storage.sync.set(key, { ...companion, trakt: legacy });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('~/utils/browser/browser-storage.utils');
    vi.unstubAllGlobals();
    vi.useRealTimers();
    transport.mockReset();
    localStorage.clear();
  });

  it('accepts a complete saved response without a request or a write and exposes only provider fields', async () => {
    expect.assertions(5);
    await storage.sync.set(key, { ...companion, trakt: { ...complete.trakt, state: 'unrelated' } });
    const save = vi.spyOn(storage.sync, 'set');
    const { auth, grant } = await restore();
    expect(grant).toStrictEqual(provider);
    expect(Object.isFrozen(grant)).toBeTruthy();
    expect(auth).toMatchObject(complete);
    expect(save).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it('renews a legacy grant once across views, restart and a later v1 rollback', async () => {
    expect.assertions(6);
    transport.mockResolvedValueOnce(Response.json(provider));
    const [first, second] = await Promise.all([restore(), restore()]);
    expect(first.grant).toStrictEqual(provider);
    expect(second.grant).toStrictEqual(provider);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(complete);
    await expect(restore()).resolves.toStrictEqual(first);
    await expect(restoreAuth(account, vi.fn())).resolves.toStrictEqual(complete);
    expect(transport.mock.calls).toHaveLength(1);
  });

  it.each([{ created: created + 1 }, { expires: expires + 1 }, { expires_in: 0 }, { created_at: 1.5 }, { access_token: ' ' }, { expires: created }])(
    'rejects inconsistent saved data %o',
    async changes => {
      expect.assertions(2);
      await storage.sync.set(key, { trakt: { ...complete.trakt, ...changes } });
      transport.mockResolvedValueOnce(Response.json(provider));
      await expect(restore()).resolves.toMatchObject({ grant: provider });
      expect(transport.mock.calls).toHaveLength(1);
    },
  );

  it('keeps an access-only session intact until it expires', async () => {
    expect.assertions(3);
    const record = { trakt: { ...complete.trakt, refresh_token: ' ' } };
    await storage.sync.set(key, record);
    await expect(restore()).rejects.toBeInstanceOf(IncompleteGrant);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(record);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([{ scope: undefined }, { token_type: undefined }, { scope: ' ' }, { token_type: 'other' }])(
    'preserves a usable grant when the exchange returns %o without repeated attempts',
    async changes => {
      expect.assertions(4);
      transport.mockResolvedValueOnce(Response.json({ ...provider, ...changes }));
      await expect(restore()).rejects.toBeInstanceOf(IncompleteGrant);
      await expect(restore()).rejects.toBeInstanceOf(IncompleteGrant);
      await expect(restoreAuth(account, vi.fn())).resolves.toMatchObject({
        trakt: { ...legacy, access_token: provider.access_token, refresh_token: provider.refresh_token },
      });
      expect(transport.mock.calls).toHaveLength(1);
    },
  );

  it('does not replace legacy data on malformed lifetime or outage', async () => {
    expect.assertions(3);
    transport.mockResolvedValueOnce(Response.json({ ...provider, expires_in: '3600' })).mockRejectedValueOnce(new TypeError('offline'));
    await expect(restore()).rejects.toMatchObject({ name: 'OAuthError', status: 200, message: 'invalid_token_response' });
    await expect(restore()).rejects.toThrow('offline');
    await expect(storage.sync.get(key)).resolves.toStrictEqual({ ...companion, trakt: legacy });
  });

  it('keeps an unexpired access token usable when the optional upgrade is declined', async () => {
    expect.assertions(5);
    transport.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(restore()).rejects.toBeInstanceOf(IncompleteGrant);
    await expect(restore()).rejects.toBeInstanceOf(IncompleteGrant);
    await expect(restoreAuth(account, vi.fn())).resolves.toMatchObject({ trakt: legacy });
    vi.setSystemTime(expires);
    transport.mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(restore()).rejects.toBeInstanceOf(SignInRequired);
    expect(transport.mock.calls).toHaveLength(2);
  });

  it('uses the original provider clock when both millisecond fields are absent', async () => {
    expect.assertions(3);
    const raw = { ...companion, trakt: provider };
    await storage.sync.set(key, raw);
    await expect(restore()).resolves.toStrictEqual({ grant: provider, auth: complete });
    await expect(storage.sync.get(key)).resolves.toStrictEqual(raw);
    expect(transport).not.toHaveBeenCalled();
  });

  it('completes a rejected grant replacement before accepting a still-current stored record', async () => {
    expect.assertions(4);
    await storage.sync.set(key, complete);
    const next = { ...provider, access_token: 'third', refresh_token: 'third-refresh' };
    transport.mockResolvedValueOnce(Response.json(next));
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('quota'));
    await expect(restoreV2Session(account, new AbortController().signal, provider)).rejects.toThrow('quota');
    await expect(restore()).resolves.toMatchObject({ grant: next });
    await expect(storage.sync.get(key)).resolves.toMatchObject({ trakt: next });
    expect(transport.mock.calls).toHaveLength(1);
  });

  it('waits for the durable write and resumes a quota failure before another exchange', async () => {
    expect.assertions(4);
    transport.mockResolvedValueOnce(Response.json(provider));
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('quota'));
    await expect(restore()).rejects.toThrow('quota');
    await expect(storage.sync.get(key)).resolves.toStrictEqual({ ...companion, trakt: legacy });
    await expect(restore()).resolves.toStrictEqual({ grant: provider, auth: complete });
    expect(transport.mock.calls).toHaveLength(1);
  });

  it('never restores a logout while a rotation finishes', async () => {
    expect.assertions(2);
    const { session, release } = await holdExchange(new AbortController().signal);
    await changeAuth(account, () => companion);
    release();
    await expect(session).rejects.toBeInstanceOf(SignInRequired);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(companion);
  });

  it('finishes saving an issued token after the view disappears without installing its result', async () => {
    expect.assertions(3);
    const view = new AbortController();
    const { session, release } = await holdExchange(view.signal);
    view.abort();
    release();
    await expect(session).rejects.toMatchObject({ name: 'AbortError' });
    await expect(restore()).resolves.toStrictEqual({ grant: provider, auth: complete });
    expect(transport.mock.calls).toHaveLength(1);
  });

  it('detaches a cancelled view before a delayed rejection reaches the remaining owner', async () => {
    expect.assertions(3);
    const view = new AbortController();
    const { session, release } = await holdExchange(view.signal);
    view.abort();
    await expect(session).rejects.toMatchObject({ name: 'AbortError' });
    const next = restore();
    release(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(next).rejects.toBeInstanceOf(IncompleteGrant);
    expect(transport.mock.calls).toHaveLength(1);
  });

  it('does not renew for a closed view', async () => {
    expect.assertions(2);
    const view = new AbortController();
    view.abort();
    await expect(restoreV2Session(account, view.signal)).rejects.toMatchObject({ name: 'AbortError' });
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
    vi.resetModules();
    vi.doMock('~/utils/browser/browser-storage.utils', () => ({ storage }));
    const other = await import('./v2-session');
    transport.mockResolvedValueOnce(Response.json(provider));
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('quota'));
    await expect(restore()).rejects.toThrow('quota');
    expect(held.size).toBe(1);
    await expect(other.restoreV2Session(account, new AbortController().signal)).rejects.toThrow('Another view');
    await expect(restore()).resolves.toMatchObject({ grant: provider });
    expect(held.size).toBe(0);
    expect(transport.mock.calls).toHaveLength(1);
  });

  it('observes logout during a pending lock query before issuing a request', async () => {
    expect.assertions(2);
    const { session, release } = await holdLockQuery();
    await changeAuth(account, () => companion);
    release();
    await expect(session).rejects.toBeInstanceOf(SignInRequired);
    expect(transport).not.toHaveBeenCalled();
  });

  it('observes a replacement during a pending lock query before supplying the snapshot', async () => {
    expect.assertions(2);
    const { session, release } = await holdLockQuery();
    await changeAuth(account, () => complete);
    release();
    await expect(session).resolves.toStrictEqual({ grant: provider, auth: complete });
    expect(transport).not.toHaveBeenCalled();
  });

  it('ignores a malformed refusal flag', async () => {
    expect.assertions(2);
    await storage.sync.set(key, { trakt: { ...legacy, upgradeDeclined: 'false' } });
    transport.mockResolvedValueOnce(Response.json(provider));
    await expect(restore()).resolves.toMatchObject({ grant: provider });
    expect(transport.mock.calls).toHaveLength(1);
  });

  it('reuses a newer replacement on a delayed rejection across views', async () => {
    expect.assertions(3);
    await storage.sync.set(key, complete);
    const next = { ...provider, access_token: 'last', refresh_token: 'last-refresh' };
    transport.mockResolvedValueOnce(Response.json(next));
    const { signal } = new AbortController();
    await expect(restoreV2Session(account, signal, provider)).resolves.toMatchObject({ grant: next });
    await expect(restoreV2Session(account, signal, provider)).resolves.toMatchObject({ grant: next });
    expect(transport.mock.calls).toHaveLength(1);
  });
});
