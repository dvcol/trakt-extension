import { HttpError } from '@dvcol/trakt-http-client';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { restoreAuth } from './grant-store';
import { clearProfileCache, profileCache, removeLegacyCaches } from './profile-cache';

import type { Pinia } from 'pinia';

import { MOVIE } from '~/regression/fixtures';
import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStore: () => ({ setUserSetting: vi.fn() }) }));

const historyResponse = (id: number) =>
  Response.json([{ id, type: 'movie', movie: MOVIE, watched_at: '2026-03-01T04:05:06Z' }], {
    headers: { 'X-Pagination-Page': '1', 'X-Pagination-Limit': '10', 'X-Pagination-Page-Count': '1', 'X-Pagination-Item-Count': '1' },
  });
const calendarPage = (title: string) => [
  {
    show: { title, ids: { trakt: 103 } },
    episode: { title: 'Pilot', season: 1, number: 1, ids: { trakt: 104 } },
    first_aired: '2026-12-27T14:00:00Z',
  },
];
const first = 'first';
const second = 'second';
const key = 'history';
const query = { start_date: '2026-12-27', days: 7 };
const grant = (token: string) => ({ trakt: { access_token: token, refresh_token: token, expires: Date.now() + 3600000 } });
const value = (body: string) => ({ key, value: Response.json(body), cachedAt: Date.now() });

function openCache(controller = new AbortController(), account = first) {
  return profileCache<Response>('trakt', { account, signal: controller.signal, auth: grant(account) }, 3600000);
}

describe('profile cache ownership', () => {
  let pinia: Pinia;
  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await storage.sync.set('settings.last-user', first);
    await storage.sync.set('settings.auth.first', grant(first));
    await storage.sync.set('settings.auth.second', grant(second));
    await useAuthSettingsStore().initAuthStore();
  });
  afterEach(() => {
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    transport.mockReset();
    localStorage.clear();
  });

  it.each(['second', 'first'])('discards a delayed calendar replay after switching to B and ending on %s', async account => {
    expect.assertions(4);
    const session = useAuthSettingsStore();
    const held = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    vi.spyOn(TraktService, 'renewGrant').mockResolvedValueOnce(grant('renewed').trakt);
    transport
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockImplementationOnce(() => {
        started.resolve();
        return held.promise;
      })
      .mockResolvedValueOnce(Response.json(calendarPage('current')));
    const old = TraktService.calendar(query);
    await started.promise;
    await session.setCurrentUser(second);
    await session.setCurrentUser(account);
    held.resolve(Response.json(calendarPage('old')));
    await expect(old).rejects.toMatchObject({ name: 'AbortError' });
    const restored = TraktService.calendar(query);
    await expect(restored).resolves.toStrictEqual(calendarPage('current'));
    await expect(TraktService.calendar(query)).resolves.toStrictEqual(calendarPage('current'));
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('#529 keeps the reclaimed space until the renewed session replaces the old cache owner', async () => {
    expect.assertions(4);
    const cache = openCache();
    const page = 'trakt-profile:first:history';
    await cache.set(key, value('[1]'));
    const { removeAll } = storage.local;
    let writing: Promise<unknown> | undefined;
    vi.spyOn(storage.local, 'removeAll').mockImplementationOnce(async filter => {
      await removeAll(filter);
      writing = cache.set(key, value('[2]'));
    });
    const retry = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { set } = storage.sync;
    vi.spyOn(storage.sync, 'set')
      .mockRejectedValueOnce(new DOMException('storage full', 'QuotaExceededError'))
      .mockImplementationOnce(async (name, saved) => {
        retry.resolve();
        await release.promise;
        await set(name, saved);
      });
    const next = grant('renewed');
    const saving = restoreAuth(first, async () => next.trakt, { rejected: grant(first).trakt });
    await retry.promise;
    try {
      expect(writing).toBeDefined();
      await vi.advanceTimersByTimeAsync(0);
      await expect(storage.local.get(page)).resolves.toBeUndefined();
    } finally {
      release.resolve();
      await Promise.all([saving, writing]);
    }
    await expect(storage.sync.get('settings.auth.first')).resolves.toStrictEqual(next);
    await expect(storage.local.get(page)).resolves.toBeUndefined();
  });

  it('persists only the active profile and evicts the currently selected client after reopening', async () => {
    expect.assertions(6);
    transport
      .mockResolvedValueOnce(Response.json(calendarPage('first')))
      .mockResolvedValueOnce(Response.json(calendarPage('second')))
      .mockResolvedValueOnce(Response.json(calendarPage('first updated')));
    const session = useAuthSettingsStore();
    await expect(TraktService.calendar(query)).resolves.toStrictEqual(calendarPage('first'));
    await session.setCurrentUser(second);
    await expect(TraktService.calendar(query)).resolves.toStrictEqual(calendarPage('second'));
    await session.setCurrentUser(first);
    session.destroyAuthStore();
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    await useAuthSettingsStore().initAuthStore();
    await expect(TraktService.calendar(query)).resolves.toStrictEqual(calendarPage('first'));
    await TraktService.evict.calendar();
    await expect(TraktService.calendar(query)).resolves.toStrictEqual(calendarPage('first updated'));
    await useAuthSettingsStore().setCurrentUser(second);
    await expect(TraktService.calendar(query)).resolves.toStrictEqual(calendarPage('second'));
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('keeps the active profile cache when removing another profile', async () => {
    expect.assertions(4);
    transport.mockResolvedValueOnce(Response.json(calendarPage('first'))).mockResolvedValueOnce(Response.json(calendarPage('second')));
    await TraktService.calendar(query);
    const auth = useAuthSettingsStore();
    await auth.setCurrentUser(second);
    await TraktService.calendar(query);
    await TraktService.logout(first);
    expect(auth.user).toBe(second);
    await expect(TraktService.calendar(query)).resolves.toStrictEqual(calendarPage('second'));
    expect(transport).toHaveBeenCalledTimes(2);
    await expect(storage.local.getAll('^trakt-profile:first:')).resolves.toStrictEqual({});
  });

  it('rejects a cache hit when the session ends during the storage read', async () => {
    expect.assertions(2);
    const controller = new AbortController();
    const cache = openCache(controller);
    await cache.set(key, value('old'));
    const read = storage.local.get;
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    vi.spyOn(storage.local, 'get').mockImplementationOnce(async <Stored>(name: string) => {
      started.resolve();
      await held.promise;
      return read<Stored>(name);
    });
    const previous = cache.get(key);
    await started.promise;
    controller.abort();
    held.resolve();
    await expect(previous).rejects.toMatchObject({ name: 'AbortError' });
    await expect((await openCache().get(key)).value.json()).resolves.toBe('old');
  });

  it('drops a companion response arriving after that service signs out', async () => {
    expect.assertions(3);
    const auth = useAuthSettingsStore();
    await auth.setAuth({ simkl: { access_token: 'companion' } });
    const held = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    transport.mockImplementationOnce(() => {
      started.resolve();
      return held.promise;
    });
    const read = TraktService.simkl.movie(3);
    await started.promise;
    await TraktService.simkl.logout(first);
    held.resolve(Response.json({ title: 'late' }));
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    expect(auth.isAuthenticated).toBeTruthy();
    await expect(storage.local.getAll('^simkl-profile')).resolves.toStrictEqual({});
  });

  it.each(['switch', 'return', 'logout'] as const)('checks the original History body after %s while parsing', async action => {
    expect.assertions(1);
    const auth = useAuthSettingsStore();
    const held = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    const response = Response.json([]);
    vi.spyOn(response, 'text').mockImplementationOnce(() => {
      started.resolve();
      return held.promise;
    });
    transport.mockResolvedValueOnce(response);
    const pending = TraktService.history({ pagination: { page: 1, limit: 10 } });
    await started.promise;
    const change = {
      switch: () => auth.setCurrentUser(second),
      return: async () => {
        await auth.setCurrentUser(second);
        await auth.setCurrentUser(first);
      },
      logout: () => TraktService.logout(first),
    };
    await change[action]();
    held.resolve('[]');
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects a response after a different tab signs out', async () => {
    expect.assertions(2);
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<Response>();
    transport.mockImplementationOnce(() => {
      started.resolve();
      return held.promise;
    });
    const read = TraktService.history({ pagination: { page: 1, limit: 10 } });
    await started.promise;
    await storage.sync.remove('settings.auth.first');
    await clearProfileCache('trakt', first);
    held.resolve(historyResponse(1));
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    await expect(storage.local.getAll('^trakt-profile')).resolves.toStrictEqual({});
  });

  it('keeps fresh results available during a sync storage outage without persisting them', async () => {
    expect.assertions(3);
    vi.spyOn(storage.sync, 'get').mockRejectedValue(new Error('sync read unavailable'));
    transport.mockResolvedValueOnce(Response.json(['live'])).mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(TraktService.calendar(query)).resolves.toStrictEqual(['live']);
    await expect(storage.local.getAll('^trakt-profile')).resolves.toStrictEqual({});
    await expect(TraktService.calendar(query)).rejects.toBeInstanceOf(HttpError);
    await vi.advanceTimersByTimeAsync(1);
  });

  it('releases the cache lock when logout interrupts an unresolved ownership check', async () => {
    expect.assertions(2);
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<never>();
    transport.mockResolvedValueOnce(Response.json(['live']));
    vi.spyOn(storage.sync, 'get').mockImplementationOnce(() => {
      started.resolve();
      return held.promise;
    });
    const read = TraktService.calendar(query);
    await started.promise;
    const completion = read.catch((error: unknown) => error);
    await TraktService.logout(first);
    await expect(completion).resolves.toMatchObject({ name: 'AbortError' });
    await expect(storage.sync.get('settings.auth.first')).resolves.toBeUndefined();
  });

  it('skips caching if ownership cannot be checked within the deadline', async () => {
    expect.assertions(2);
    const started = Promise.withResolvers<void>();
    const withheld = Promise.withResolvers<never>();
    transport.mockResolvedValueOnce(Response.json(['live']));
    vi.spyOn(storage.sync, 'get').mockImplementationOnce(() => {
      started.resolve();
      return withheld.promise;
    });
    const read = TraktService.calendar(query);
    await started.promise;
    await vi.advanceTimersByTimeAsync(1500);
    await expect(read).resolves.toStrictEqual(['live']);
    await expect(storage.local.getAll('^trakt-profile')).resolves.toStrictEqual({});
  });

  it('completes profile cleanup even when cache eviction fails', async () => {
    expect.assertions(2);
    await storage.sync.set('settings.user.first', { user: { username: first } });
    vi.spyOn(storage.local, 'removeAll').mockRejectedValueOnce(new Error('cache unavailable'));
    await TraktService.logout(first);
    await expect(storage.sync.get('settings.auth.first')).resolves.toBeUndefined();
    await expect(storage.sync.get('settings.user.first')).resolves.toBeUndefined();
  });

  it('does not cancel a Trakt request on companion logout', async () => {
    expect.assertions(2);
    const auth = useAuthSettingsStore();
    await auth.setAuth({ simkl: { access_token: 'companion' } });
    const held = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    transport.mockImplementationOnce(() => {
      started.resolve();
      return held.promise;
    });
    const read = TraktService.calendar(query);
    await started.promise;
    vi.setSystemTime(Date.now() + 43200000);
    await TraktService.simkl.logout(first);
    held.resolve(Response.json(['current']));
    await expect(read).resolves.toStrictEqual(['current']);
    expect(TraktService.auth.trakt?.access_token).toBe(first);
  });

  it('retires companion responses when the connected profile changes', async () => {
    expect.assertions(3);
    const auth = useAuthSettingsStore();
    await auth.setAuth({ simkl: { access_token: 'first-companion' } });
    transport.mockResolvedValueOnce(Response.json({ title: 'original' })).mockResolvedValueOnce(Response.json({ title: 'new' }));
    await expect(TraktService.simkl.movie(3)).resolves.toStrictEqual({ title: 'original' });
    await auth.setAuth({ simkl: { access_token: 'replacement' } });
    await expect(TraktService.simkl.movie(3)).resolves.toStrictEqual({ title: 'new' });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('blocks pre-logout pages until failed cleanup succeeds after a restart', async () => {
    expect.assertions(7);
    transport.mockResolvedValueOnce(historyResponse(1)).mockResolvedValueOnce(historyResponse(2)).mockResolvedValueOnce(historyResponse(3));
    const history = () => TraktService.history({ pagination: { page: 1, limit: 10 } });
    await expect(history()).resolves.toMatchObject({ data: [{ id: 1 }] });
    const cleanup = vi.spyOn(storage.local, 'removeAll').mockRejectedValue(new Error('unavailable'));
    await TraktService.logout(first);
    await expect(storage.local.get('cache-cleanup:trakt-profile:first')).resolves.toBeTruthy();
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    await storage.sync.set('settings.auth.first', grant('replacement'));
    await useAuthSettingsStore().initAuthStore();
    await expect(history()).resolves.toMatchObject({ data: [{ id: 2 }] });
    cleanup.mockRestore();
    await expect(history()).resolves.toMatchObject({ data: [{ id: 3 }] });
    await expect(history()).resolves.toMatchObject({ data: [{ id: 3 }] });
    await expect(storage.local.get('cache-cleanup:trakt-profile:first')).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('persists invalidation before waiting for a stalled cache read at logout', async () => {
    expect.assertions(4);
    transport.mockResolvedValueOnce(historyResponse(1)).mockResolvedValueOnce(historyResponse(2));
    const history = () => TraktService.history({ pagination: { page: 1, limit: 10 } });
    await history();
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const { get } = storage.local;
    vi.spyOn(storage.local, 'get').mockImplementationOnce(async <Stored>(name: string) => {
      const result = await get<Stored>(name);
      started.resolve();
      await held.promise;
      return result;
    });
    const read = history().catch((error: unknown) => error);
    await started.promise;
    const logout = TraktService.logout(first);
    await vi.advanceTimersByTimeAsync(1501);
    await logout;
    await expect(storage.local.get('cache-cleanup:trakt-profile:first')).resolves.toBeTruthy();
    held.resolve();
    await expect(read).resolves.toMatchObject({ name: 'AbortError' });
    await useAuthSettingsStore().setAuth(grant('replacement'), first);
    await expect(history()).resolves.toMatchObject({ data: [{ id: 2 }] });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('ignores a previous companion cache if eviction fails', async () => {
    expect.assertions(3);
    const auth = useAuthSettingsStore();
    await auth.setAuth({ simkl: { access_token: 'original' } });
    transport.mockResolvedValueOnce(Response.json({ title: 'original' })).mockResolvedValueOnce(Response.json({ title: 'new' }));
    await expect(TraktService.simkl.movie(3)).resolves.toStrictEqual({ title: 'original' });
    const cleanup = vi.spyOn(storage.local, 'removeAll').mockRejectedValue(new Error('offline'));
    await auth.setAuth({ simkl: { access_token: 'replacement' } });
    await expect(TraktService.simkl.movie(3)).resolves.toStrictEqual({ title: 'new' });
    expect(transport).toHaveBeenCalledTimes(2);
    cleanup.mockRestore();
    await clearProfileCache('simkl', first);
  });

  it('does not repopulate the cache after the view is destroyed', async () => {
    expect.assertions(2);
    const response = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    transport.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    const read = TraktService.history({ pagination: { page: 1, limit: 10 } });
    await started.promise;
    useAuthSettingsStore().destroyAuthStore();
    response.resolve(Response.json([]));
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    await expect(storage.local.getAll('^trakt-profile')).resolves.toStrictEqual({});
  });

  it('checks ownership after the cloned body finishes parsing', async () => {
    expect.assertions(2);
    const controller = new AbortController();
    const cache = openCache(controller);
    const body = Promise.withResolvers<string>();
    const entry = value('old');
    vi.spyOn(entry.value, 'json').mockReturnValueOnce(body.promise);
    const save = cache.set(key, entry);
    controller.abort();
    body.resolve('old');
    await expect(save).rejects.toMatchObject({ name: 'AbortError' });
    await expect(openCache().get(key)).resolves.toBeUndefined();
  });

  it('drains a cancelled write before a reopened session can reuse the key', async () => {
    expect.assertions(2);
    const controller = new AbortController();
    const cache = openCache(controller);
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const save = storage.local.set;
    vi.spyOn(storage.local, 'set').mockImplementationOnce(async (name, data) => {
      started.resolve();
      await held.promise;
      return save(name, data);
    });
    const old = cache.set(key, value('old'));
    await started.promise;
    controller.abort();
    const reopened = openCache();
    const fresh = reopened.set(key, value('current'));
    held.resolve();
    await expect(old).rejects.toMatchObject({ name: 'AbortError' });
    await fresh;
    await expect((await reopened.get(key)).value.json()).resolves.toBe('current');
  });

  it('rejects cache hits and writes by a second view after logout', async () => {
    expect.assertions(2);
    const other = openCache();
    await other.set(key, value('old'));
    await TraktService.logout(first);
    await expect(other.get(key)).resolves.toBeUndefined();
    await other.set(key, value('late'));
    await expect(storage.local.getAll('^trakt-profile')).resolves.toStrictEqual({});
  });

  it('evicts only the requested account when profile names have regular expression characters', async () => {
    expect.assertions(2);
    await storage.sync.set('settings.auth.a.b', grant('a.b'));
    await storage.sync.set('settings.auth.axb', grant('axb'));
    const selected = openCache(undefined, 'a.b');
    const neighbor = openCache(undefined, 'axb');
    await selected.set(key, value('one'));
    await neighbor.set(key, value('two'));
    await clearProfileCache('trakt', 'a.b');
    await expect(selected.get(key)).resolves.toBeUndefined();
    await expect((await neighbor.get(key)).value.json()).resolves.toBe('two');
  });

  it('never restores a legacy response and removes only legacy personal caches', async () => {
    expect.assertions(3);
    const legacy = `trakt-cache-first:${key}`;
    await storage.local.set(legacy, value('uncertain'));
    await storage.local.set(`simkl-cache-second:${key}`, 1);
    await storage.local.set(`tmdb-cache:${key}`, 2);
    await storage.local.set('settings.theme', 'dark');
    await expect(openCache().get(key)).resolves.toBeUndefined();
    await removeLegacyCaches();
    await expect(storage.local.getAll('^(?:trakt|simkl)-cache')).resolves.toStrictEqual({});
    await expect(storage.local.getAll('^(?:tmdb-cache|settings)')).resolves.toStrictEqual({ 'tmdb-cache:history': 2, 'settings.theme': 'dark' });
  });
});
