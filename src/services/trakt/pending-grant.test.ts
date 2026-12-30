import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { authKey } from './grant-store';

import { storage } from '~/utils/browser/browser-storage.utils';

const account = 'test/viewer';
const key = authKey(account);
const backup = `trakt-renewal:${key}`;
const now = Date.UTC(2026, 11, 28);
const previous = { access_token: 'old-access', refresh_token: 'spent', expires: now - 1 };
const replacement = {
  access_token: 'renewed',
  refresh_token: 'unused',
  created_at: now / 1000,
  expires_in: 3600,
  created: now,
  expires: now + 3600000,
};
const newer = { ...replacement, access_token: 'new-login', refresh_token: 'new-login-refresh' };
const companion = { simkl: { access_token: 'companion' } };
const page = 'trakt-profile:test%2Fviewer:v2:production:calendar:shows';
const full = new DOMException('storage full', 'QuotaExceededError');

/** A new document gets its own pending map and reads the same browser storage. */
async function reopen() {
  vi.resetModules();
  return import('./grant-store');
}

/** Leave the owner without a successful primary write or a chance to retry. */
async function interrupt() {
  const owner = await reopen();
  vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(full);
  await expect(owner.restoreAuth(account, async () => replacement)).rejects.toMatchObject({ name: 'QuotaExceededError' });
  return owner;
}

describe('#435 interrupted Trakt renewal', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.doMock('~/utils/browser/browser-storage.utils', () => ({ storage }));
    await storage.sync.set(key, { trakt: previous });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('~/utils/browser/browser-storage.utils');
    vi.useRealTimers();
    localStorage.clear();
  });

  it('#529 sacrifices only replaceable responses to save a renewal before the window closes', async () => {
    expect.assertions(5);
    const keep = {
      'trakt-profile:test%2Fviewer:meta:v2:production:calendar:revision': 'revision',
      'trakt-profile:test%2Fviewer:meta:profile-read': 'request',
      'trakt-profile:test%2Fviewer2:v2:production:calendar:shows': 'other',
      'simkl-profile:test%2Fviewer:history': 'companion',
      'settings.theme': 'light',
    };
    await Promise.all(Object.entries(keep).map(([name, value]) => storage.local.set(name, value)));
    await storage.local.set(page, 'reclaimable');
    const owner = await reopen();
    const renew = vi.fn().mockResolvedValue(replacement);
    const write = vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(full);
    await expect(owner.restoreAuth(account, renew)).resolves.toStrictEqual({ trakt: replacement });
    expect(write).toHaveBeenCalledTimes(2);
    await expect(storage.local.getAll()).resolves.toStrictEqual(keep);
    const restarted = await reopen();
    await expect(restarted.restoreAuth(account, renew)).resolves.toStrictEqual({ trakt: replacement });
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it('#529 falls back to the backup if a single retry still exceeds quota', async () => {
    expect.assertions(5);
    await storage.local.set(page, 'small');
    const owner = await reopen();
    const renew = vi.fn().mockResolvedValue(replacement);
    const write = vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(full).mockRejectedValueOnce(full);
    await expect(owner.restoreAuth(account, renew)).rejects.toBe(full);
    expect(write).toHaveBeenCalledTimes(2);
    await expect(storage.local.get(backup)).resolves.toMatchObject({ grant: replacement });
    const restarted = await reopen();
    await expect(restarted.restoreAuth(account, renew)).resolves.toStrictEqual({ trakt: replacement });
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it('#529 retains cached responses after a non-quota error', async () => {
    expect.assertions(3);
    await storage.local.set(page, 'keep');
    const owner = await reopen();
    const write = vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('unavailable'));
    await expect(owner.restoreAuth(account, async () => replacement)).rejects.toThrow('unavailable');
    expect(write).toHaveBeenCalledTimes(1);
    await expect(storage.local.get(page)).resolves.toBe('keep');
  });

  it.each([
    { action: 'logout', auth: undefined },
    { action: 'a new login', auth: { trakt: newer } },
  ])('#529 respects $action while waiting for the cache', async ({ auth }) => {
    expect.assertions(4);
    const owner = await reopen();
    await storage.local.set(page, 'keep');
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(full);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    vi.spyOn(storage.local, 'getAll').mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return { [page]: 'keep' };
    });
    const saving = owner.restoreAuth(account, async () => replacement);
    await started.promise;
    try {
      await owner.changeAuth(account, () => auth);
    } finally {
      gate.resolve();
    }
    await expect(saving).resolves.toStrictEqual(auth);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(auth);
    await expect(storage.local.get(page)).resolves.toBe('keep');
    await expect(storage.local.get(backup)).resolves.toBeUndefined();
  });

  it('#529 respects a companion update committed during eviction', async () => {
    expect.assertions(2);
    const owner = await reopen();
    await storage.local.set(page, 'reclaimable');
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(full);
    const { removeAll } = storage.local;
    vi.spyOn(storage.local, 'removeAll').mockImplementationOnce(async filter => {
      await removeAll(filter);
      await owner.changeAuth(account, current => ({ ...current, ...companion }));
    });
    const updated = { ...companion, trakt: replacement };
    await expect(owner.restoreAuth(account, async () => replacement)).resolves.toStrictEqual(updated);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(updated);
  });

  it('#529 stops waiting for cached pages and ignores their late arrival', async () => {
    expect.assertions(3);
    const owner = await reopen();
    await storage.local.set(page, 'keep');
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(full);
    const gate = Promise.withResolvers<unknown>();
    vi.spyOn(storage.local, 'getAll').mockReturnValueOnce(gate.promise);
    await Promise.all([
      expect(owner.restoreAuth(account, async () => replacement)).rejects.toMatchObject({ name: 'AbortError' }),
      vi.advanceTimersByTimeAsync(2000),
    ]);
    gate.resolve({ [page]: 'keep' });
    await vi.advanceTimersByTimeAsync(0);
    await expect(storage.local.get(page)).resolves.toBe('keep');
    await expect(storage.local.get(backup)).resolves.toMatchObject({ grant: replacement });
  });

  it('saves the replacement after restart without reusing the spent token or losing companion changes', async () => {
    expect.assertions(7);
    await interrupt();
    const local = JSON.stringify(await storage.local.get(backup));
    expect(local).not.toContain('spent');
    expect(local).not.toContain('old-access');
    await storage.sync.set(key, { ...companion, trakt: previous });
    const restarted = await reopen();
    const renew = vi.fn();
    const saved = { ...companion, trakt: replacement };
    await expect(restarted.restoreAuth(account, renew)).resolves.toStrictEqual(saved);
    expect(renew).not.toHaveBeenCalled();
    await expect(storage.sync.get(key)).resolves.toStrictEqual(saved);
    await expect(storage.local.get(backup)).resolves.toBeUndefined();
  });

  it('rotates an expired replacement and keeps the latest one through a second failed save', async () => {
    expect.assertions(5);
    await interrupt();
    vi.setSystemTime(replacement.expires);
    const latest = { ...newer, created: replacement.expires, created_at: replacement.expires / 1000, expires: replacement.expires + 3600000 };
    const renew = vi.fn().mockResolvedValue(latest);
    const restarted = await reopen();
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('quota'));
    await expect(restarted.restoreAuth(account, renew)).rejects.toThrow('quota');
    const next = await reopen();
    await expect(next.restoreAuth(account, renew)).resolves.toStrictEqual({ trakt: latest });
    expect(renew.mock.calls).toStrictEqual([['unused']]);
    await expect(storage.local.get(backup)).resolves.toBeUndefined();
  });

  it.each([
    { action: 'logout', auth: undefined },
    { action: 'replacement login', auth: { trakt: newer } },
  ])('clears the pending write on $action from a separate view', async ({ auth }) => {
    expect.assertions(4);
    await interrupt();
    const other = await reopen();
    await other.changeAuth(account, () => auth);
    await expect(storage.local.get(backup)).resolves.toBeUndefined();
    const restarted = await reopen();
    const renew = vi.fn();
    await expect(restarted.restoreAuth(account, renew)).resolves.toStrictEqual(auth);
    expect(renew).not.toHaveBeenCalled();
  });

  it('refuses a record for another account or a different access token', async () => {
    expect.assertions(5);
    await interrupt();
    const other = 'second';
    await storage.sync.set(authKey(other), { trakt: previous });
    await storage.local.set(`trakt-renewal:${authKey(other)}`, await storage.local.get(backup));
    const updated = { ...previous, access_token: 'changed', expires: now + 3600000 };
    await storage.sync.set(key, { trakt: updated });
    const restarted = await reopen();
    const renew = vi.fn().mockResolvedValue(newer);
    await expect(restarted.restoreAuth(account, renew)).resolves.toStrictEqual({ trakt: updated });
    await expect(restarted.restoreAuth(other, renew)).resolves.toStrictEqual({ trakt: newer });
    expect(renew.mock.calls).toStrictEqual([['spent']]);
    await expect(storage.local.get(backup)).resolves.toBeUndefined();
  });

  it('retains the replacement even when the primary read after a failed save also fails', async () => {
    expect.assertions(3);
    const owner = await reopen();
    vi.spyOn(storage.sync, 'set').mockImplementationOnce(async () => {
      vi.spyOn(storage.sync, 'get').mockRejectedValueOnce(new Error('read unavailable'));
      throw new Error('write unavailable');
    });
    await expect(owner.restoreAuth(account, async () => replacement)).rejects.toThrow('read unavailable');
    const restarted = await reopen();
    const renew = vi.fn();
    await expect(restarted.restoreAuth(account, renew)).resolves.toStrictEqual({ trakt: replacement });
    expect(renew).not.toHaveBeenCalled();
  });

  it('lets logout proceed after a stalled local read and ignores the late reply', async () => {
    expect.assertions(4);
    await interrupt();
    const restarted = await reopen();
    const gate = Promise.withResolvers<unknown>();
    const local = await storage.local.get(backup);
    vi.spyOn(storage.local, 'get').mockReturnValueOnce(gate.promise);
    const renew = vi.fn();
    await Promise.all([
      expect(restarted.restoreAuth(account, renew)).rejects.toMatchObject({ name: 'AbortError' }),
      vi.advanceTimersByTimeAsync(2000),
    ]);
    await restarted.changeAuth(account, () => undefined);
    gate.resolve(local);
    await expect(restarted.restoreAuth(account, renew)).resolves.toBeUndefined();
    expect(renew).not.toHaveBeenCalled();
  });

  it('keeps cleanup after a stalled backup write in order without blocking logout', async () => {
    expect.assertions(3);
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const { set: write } = storage.local;
    vi.spyOn(storage.local, 'set').mockImplementationOnce(async (name, value) => {
      started.resolve();
      await gate.promise;
      await write(name, value);
    });
    const waiting = interrupt();
    await started.promise;
    await vi.advanceTimersByTimeAsync(2000);
    const owner = await waiting;
    await owner.changeAuth(account, () => undefined);
    await expect(storage.sync.get(key)).resolves.toBeUndefined();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await expect(storage.local.get(backup)).resolves.toBeUndefined();
  });

  it('completes account selection without waiting for cleanup and orders the next backup after it', async () => {
    expect.assertions(5);
    const owner = await interrupt();
    const gate = Promise.withResolvers<void>();
    const { remove } = storage.local;
    vi.spyOn(storage.local, 'remove').mockImplementationOnce(async name => {
      await gate.promise;
      await remove(name);
    });
    const select = vi.fn().mockResolvedValue(undefined);
    await expect(owner.changeAuth(account, () => ({ trakt: newer }), { current: () => true, select })).resolves.toStrictEqual({ trakt: newer });
    expect(select).toHaveBeenCalledTimes(1);
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('quota'));
    const next = owner.restoreAuth(account, async () => replacement, { rejected: newer });
    await vi.advanceTimersByTimeAsync(0);
    gate.resolve();
    await expect(next).rejects.toThrow('quota');
    const restarted = await reopen();
    await expect(restarted.restoreAuth(account, vi.fn())).resolves.toStrictEqual({ trakt: replacement });
  });

  it('refuses to reuse a spent token if its matching replacement is unreadable', async () => {
    expect.assertions(3);
    await interrupt();
    const stored = await storage.local.get<Record<string, unknown>>(backup);
    await storage.local.set(backup, { ...stored, grant: { ...replacement, refresh_token: '' } });
    const restarted = await reopen();
    const renew = vi.fn();
    await expect(restarted.restoreAuth(account, renew)).rejects.toBeInstanceOf(restarted.SignInRequired);
    expect(renew).not.toHaveBeenCalled();
  });

  it('#440 stops retrying an expired replacement after Trakt rejects it', async () => {
    expect.assertions(5);
    await interrupt();
    vi.setSystemTime(replacement.expires);
    const owner = await reopen();
    const renew = vi.fn().mockRejectedValue(new owner.RejectedGrant());
    await expect(owner.restoreAuth(account, renew)).rejects.toBeInstanceOf(owner.SignInRequired);
    const other = await reopen();
    await expect(other.restoreAuth(account, renew)).rejects.toBeInstanceOf(other.SignInRequired);
    expect(renew.mock.calls).toStrictEqual([['unused']]);
    await expect(storage.local.get(backup)).resolves.toStrictEqual({ owner: expect.any(String), rejected: true });
  });

  it('keeps the original view able to save if both writes fail', async () => {
    expect.assertions(3);
    vi.spyOn(storage.local, 'set').mockRejectedValueOnce(new Error('local quota'));
    const owner = await interrupt();
    const renew = vi.fn();
    await expect(owner.restoreAuth(account, renew)).resolves.toStrictEqual({ trakt: replacement });
    expect(renew).not.toHaveBeenCalled();
  });
});
