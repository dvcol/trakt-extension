import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthSettingsStore } from './auth.store';

import { deferred } from '~/regression/fixtures';
import { ErrorService } from '~/services/error.service';
import { TraktService } from '~/services/trakt.service';
import { storage } from '~/utils/browser/browser-storage.utils';

const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStore: () => ({}) }));

const account = 'first';
const key = 'settings.auth.first';
function grant(token: string) {
  const created = Date.now();
  return {
    access_token: token,
    refresh_token: token,
    created,
    expires: created + 3600000,
    created_at: created / 1000,
    expires_in: 3600,
    token_type: 'bearer',
    scope: 'public',
  };
}
describe('list write receipts', () => {
  let pinia: Pinia;
  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await storage.sync.set('settings.last-user', account);
    await storage.sync.set(key, { trakt: grant(account) });
    await useAuthSettingsStore().initAuthStore();
  });
  afterEach(() => {
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    transport.mockReset();
    localStorage.clear();
    ErrorService.clear();
  });

  const movies = [{ ids: { trakt: 42 } }];
  const list = { id: 'viewer', list_id: '42', movies };
  const add = { added: { movies: 1 }, not_found: {} };
  const remove = { deleted: { movies: 1 }, not_found: {} };
  const submit = () => TraktService.add.watchlist({ movies });

  it.each([
    { name: 'watchlist', path: '/sync/watchlist', send: submit },
    { name: 'favorites', path: '/sync/favorites', send: () => TraktService.add.favorites({ movies }) },
    { name: 'personal', path: '/users/viewer/lists/42/items', send: () => TraktService.add.list(list) },
    { name: 'collection', path: '/sync/collection', send: () => TraktService.add.collection({ movies }) },
    { name: 'history', path: '/sync/history', send: () => TraktService.add.history({ movies }) },
  ])('submits one $name addition with a validated session', async ({ path, send }) => {
    expect.assertions(6);
    transport.mockResolvedValueOnce(Response.json(add, { status: 201 }));
    await expect(send()).resolves.toStrictEqual(add);
    expect(transport).toHaveBeenCalledTimes(1);
    const [input, init] = transport.mock.calls[0];
    expect(new URL(String(input)).pathname).toBe(path);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    expect(JSON.parse(String(init?.body))).toStrictEqual({ movies });
  });

  it.each([
    { path: '/sync/watchlist/remove', send: () => TraktService.remove.watchlist({ movies }) },
    { path: '/sync/favorites/remove', send: () => TraktService.remove.favorites({ movies }) },
    { path: '/users/viewer/lists/42/items/remove', send: () => TraktService.remove.list(list) },
    { path: '/sync/collection/remove', send: () => TraktService.remove.collection({ movies }) },
    { path: '/sync/history/remove', send: () => TraktService.remove.history({ movies }) },
  ])('sends one removal to $path', async ({ path, send }) => {
    expect.assertions(5);
    transport.mockResolvedValueOnce(Response.json(remove));
    await expect(send()).resolves.toStrictEqual(remove);
    expect(transport).toHaveBeenCalledTimes(1);
    const [input, init] = transport.mock.calls[0];
    expect(new URL(String(input)).pathname).toBe(path);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toStrictEqual({ movies });
  });

  it.each([401, 429, 503, 202])('never replays a write after HTTP %i', async status => {
    expect.assertions(2);
    transport.mockResolvedValueOnce(Response.json(add, { status }));
    await expect(submit()).rejects.toBeInstanceOf(Error);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('expires the prior account page when a POST times out after dispatch', async () => {
    expect.assertions(6);
    const sent = deferred<void>();
    const lost = deferred<Response>();
    const movie = { type: 'movie', id: 111, movie: { ids: { trakt: 42 }, title: 'Moon' } };
    transport
      .mockResolvedValueOnce(Response.json([]))
      .mockImplementationOnce(() => {
        sent.resolve();
        return lost.promise;
      })
      .mockResolvedValueOnce(Response.json([movie]));
    const read = () => TraktService.watchlist({});
    await expect(read()).resolves.toMatchObject({ data: [] });
    const outcome = Promise.allSettled([submit()]);
    try {
      await sent.promise;
      await vi.advanceTimersByTimeAsync(15001);
      await expect(outcome).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
      expect(transport.mock.calls[1][1]?.signal?.aborted).toBeTruthy();
      await expect(read()).resolves.toMatchObject({ data: [movie] });
      expect(transport.mock.calls.map(([, init]) => init?.method)).toStrictEqual(['GET', 'POST', 'GET']);
      expect(transport).toHaveBeenCalledTimes(3);
    } finally {
      lost.resolve(Response.json(add, { status: 201 }));
    }
  });

  it('checks whether the selection still exists immediately before sending a list change', async () => {
    expect.assertions(3);
    const current = vi.fn(() => false);
    await expect(TraktService.add.list(list, current)).rejects.toMatchObject({ name: 'AbortError' });
    expect(current).toHaveBeenCalledTimes(1);
    expect(transport).not.toHaveBeenCalled();
  });

  it('does not send if the initiating grant was replaced in another view', async () => {
    expect.assertions(2);
    await storage.sync.set(key, { trakt: grant('changed') });
    await expect(submit()).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).not.toHaveBeenCalled();
  });
});
