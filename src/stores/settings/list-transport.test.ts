import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ref } from 'vue';

import { useAuthSettingsStore } from './auth.store';

import { DefaultLists, ListType } from '~/models/list.model';
import { deferred } from '~/regression/fixtures';
import { ErrorService } from '~/services/error.service';
import { NotificationService } from '~/services/notification.service';
import { stubProfileEdits } from '~/services/trakt/profile-edits.mock';
import { TraktService } from '~/services/trakt.service';
import { traktClientSettings } from '~/settings/trakt.api';
import { useListEdits } from '~/stores/composable/use-list-edits';
import { storage } from '~/utils/browser/browser-storage.utils';

const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn(), message: { warning: vi.fn() } } }));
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
    vi.mocked(NotificationService.message.warning).mockClear();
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
    { resource: 'history', field: 'watched_at' },
    { resource: 'collection', field: 'collected_at' },
  ] as const)('preserves the selected date on a $resource addition', async ({ resource, field }) => {
    expect.assertions(2);
    const body = { movies: [{ ids: { trakt: 42 }, [field]: '2026-03-01T04:05:06Z' }] };
    transport.mockResolvedValueOnce(Response.json(add, { status: 201 }));
    await TraktService.add[resource](body);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toStrictEqual(body);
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
    expect.assertions(3);
    const peer = stubProfileEdits();
    transport.mockResolvedValueOnce(Response.json(add, { status }));

    await expect(submit()).rejects.toBeInstanceOf(Error);
    expect(peer.messages).toStrictEqual([{ name: 'trakt-extension.edits.production.first', data: { sender: expect.any(String), key: 'watchlist' } }]);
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

  it('#486 sends only resolved targets and applies only confirmed IDs from a mixed receipt', async () => {
    expect.assertions(7);
    const apply = vi.fn();
    const reconcile = vi.fn();
    const edits = useListEdits({
      isAuthenticated: ref(true),
      isListUnavailable: (_list, target) => target?.id === 77,
      apply,
      reconcile,
    });
    const missing = { ids: { trakt: 103 } };
    transport.mockResolvedValueOnce(
      Response.json({ added: { movies: 1 }, existing: { movies: 0 }, not_found: { movies: [missing] } }, { status: 201 }),
    );
    const result = await edits.addToOrRemoveFromList({
      list: DefaultLists.Watchlist,
      itemType: 'movie',
      itemIds: [{ trakt: 42 }, { trakt: 77 }, missing.ids],
    });
    expect(result).toBe('partial');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toStrictEqual({ movies: [...movies, missing] });
    expect(apply).toHaveBeenCalledExactlyOnceWith(expect.anything(), { status: 'partial', accepted: [{ trakt: 42 }] });
    expect(reconcile).toHaveBeenCalledExactlyOnceWith(DefaultLists.Watchlist, 'unconfirmed');
    expect(NotificationService.message.warning).toHaveBeenCalledWith('list_unresolved');
    expect(NotificationService.message.warning).toHaveBeenCalledWith('list_partial');
  });

  it('#486 checks every target again after waiting for quota', async () => {
    expect.assertions(4);
    transport.mockResolvedValueOnce(Response.json(add)).mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await submit();
    let unresolved = false;
    const apply = vi.fn();
    const edits = useListEdits({
      isAuthenticated: ref(true),
      isListUnavailable: (_list, target) => unresolved && target?.id === 77,
      apply,
      reconcile: vi.fn(),
    });
    const queued = edits.addToOrRemoveFromList({
      list: DefaultLists.Watchlist,
      itemType: 'movie',
      itemIds: [{ trakt: 42 }, { trakt: 77 }],
      remove: true,
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(transport).toHaveBeenCalledTimes(1);
    unresolved = true;
    await vi.advanceTimersByTimeAsync(1500);
    await queued;
    expect(transport).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    expect(edits.writingType(ListType.Watchlist)).toBeFalsy();
  });

  it('does not send if the initiating grant was replaced in another view', async () => {
    expect.assertions(2);
    await storage.sync.set(key, { trakt: grant('changed') });
    await expect(submit()).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'empty list', selection: { movies: [] } },
    { name: 'multiple groups', selection: { movies, shows: movies } },
    { name: 'duplicate movie', selection: { movies: [...movies, ...movies] } },
    { name: 'extra provider IDs', selection: { movies: [{ ids: { trakt: 42, tmdb: 56 } }] } },
    { name: 'nested season filter', selection: { shows: [{ ids: { trakt: 1 }, seasons: [{ number: 2 }] }] } },
    { name: 'play date filter', selection: { movies: [{ ids: { trakt: 42 }, watched_at: '2026-01-01T04:05:06Z' }] } },
  ])('refuses a whole-title History removal with $name', async ({ selection }) => {
    expect.assertions(2);
    transport.mockResolvedValueOnce(Response.json(remove));
    const [outcome] = await Promise.allSettled([TraktService.remove.history(selection)]);
    expect(transport).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: 'rejected' });
  });

  const sources = [
    DefaultLists.Watchlist,
    DefaultLists.Favorites,
    DefaultLists.MovieCollection,
    { id: 'history', type: ListType.History, name: 'History' },
    { id: 42, type: ListType.Collaboration, name: 'Shared', owner: { username: 'Alice', ids: { slug: 'alice-smith' } } },
  ];
  it.each(sources.flatMap(source => [true, false].map(removing => ({ source, removing }))))(
    'does not submit a queued $source.type edit once the source has been reset (remove=$removing)',
    async ({ source, removing }) => {
      expect.assertions(3);
      transport.mockResolvedValueOnce(Response.json(add)).mockResolvedValueOnce(Response.json(remove));
      await submit();
      const apply = vi.fn();
      const edits = useListEdits({ isAuthenticated: ref(true), isListUnavailable: () => false, apply, reconcile: vi.fn() });
      const editing = edits.addToOrRemoveFromList({ list: source, itemType: 'movie', itemIds: { trakt: 42 }, remove: removing });
      await vi.advanceTimersByTimeAsync(20);
      expect(transport).toHaveBeenCalledTimes(1);
      edits.reset();
      await vi.advanceTimersByTimeAsync(1500);
      await editing;
      expect(transport).toHaveBeenCalledTimes(1);
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it('does not confirm a list edit if another view signed out while it was in flight', async () => {
    expect.assertions(2);
    const held = deferred<Response>();
    transport.mockReturnValueOnce(held.promise);
    const outcome = Promise.allSettled([submit()]);
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(transport).toHaveBeenCalledTimes(1);
      await storage.sync.remove(key);
    } finally {
      held.resolve(Response.json(add, { status: 201 }));
    }
    await expect(outcome).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
  });

  it.each([201, 503])('skips local state and follow-up reads after a different grant receives HTTP %i', async status => {
    expect.assertions(4);
    const apply = vi.fn();
    const reconcile = vi.fn();
    const edits = useListEdits({ isAuthenticated: ref(true), isListUnavailable: () => false, apply, reconcile });
    transport.mockImplementationOnce(async () => {
      await storage.sync.set(key, { trakt: grant('replacement') });
      return Response.json(add, { status });
    });
    const result = await edits.addToOrRemoveFromList({ list: DefaultLists.Watchlist, itemType: 'movie', itemIds: { trakt: 42 } });
    expect(result).toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
  });

  it.each(['add', 'remove'] as const)('uses the owner route without adding address fields to the %s payload', async operation => {
    expect.assertions(5);
    const { corsProxy, corsPrefix } = traktClientSettings;
    const target = { id: 'alice-smith', list_id: '42', movies };
    const routes = { add: '/users/alice-smith/lists/42/items', remove: '/users/alice-smith/lists/42/items/remove' };
    const replies = { add, remove };
    transport.mockResolvedValueOnce(Response.json(replies[operation]));
    try {
      traktClientSettings.corsProxy = 'https://proxy.invalid';
      traktClientSettings.corsPrefix = 'api-trakt';
      const edit = TraktService[operation].list(target);
      target.id = 'other';
      await edit;
    } finally {
      traktClientSettings.corsProxy = corsProxy;
      traktClientSettings.corsPrefix = corsPrefix;
    }
    const [url, init] = transport.mock.calls[0];
    expect(String(url)).toBe(`https://proxy.invalid/api-trakt${routes[operation]}`);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer first');
    expect(init?.redirect).toBe('error');
    expect(JSON.parse(String(init?.body))).toStrictEqual({ movies });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each(['movies', 'shows', 'episodes', 'seasons'] as const)('removes only the selected %s from History', async group => {
    expect.assertions(3);
    const body = { [group]: [{ ids: { trakt: 1 } }, { ids: { trakt: 2 } }] };
    transport.mockResolvedValueOnce(Response.json(remove));
    await TraktService.remove.history(body);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0];
    expect(new URL(String(url)).pathname).toBe('/sync/history/remove');
    expect(JSON.parse(String(init?.body))).toStrictEqual(body);
  });

  it('expires the prior snapshot if another view replaces the grant during a write', async () => {
    expect.assertions(5);
    const fresh = { type: 'movie', id: 111, movie: { ids: { trakt: 42 }, title: 'Moon' } };
    const saved = await storage.sync.get(key);
    const load = () => TraktService.watchlist({});
    transport
      .mockResolvedValueOnce(Response.json([]))
      .mockImplementationOnce(async () => {
        await storage.sync.set(key, { trakt: grant('replacement') });
        return Response.json(add, { status: 201 });
      })
      .mockResolvedValueOnce(Response.json([fresh]));
    await expect(load()).resolves.toMatchObject({ data: [] });
    await expect(load()).resolves.toMatchObject({ data: [] });
    await expect(submit()).rejects.toMatchObject({ name: 'AbortError' });
    await storage.sync.set(key, saved);
    await expect(load()).resolves.toMatchObject({ data: [fresh] });
    expect(transport.mock.calls.map(([, init]) => init?.method)).toStrictEqual(['GET', 'POST', 'GET']);
  });
});
