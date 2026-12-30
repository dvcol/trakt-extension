import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { useListStore } from './list.store';

import { DefaultLists, DefaultListId, ListType, type ListEntity } from '~/models/list.model';
import { ProfileChanged } from '~/services/trakt/profile-cache';
import { stubProfileEdits } from '~/services/trakt/profile-edits.mock';
import { useWatchedUpdates } from '~/stores/composable/use-list-update';

const { add, remove, read, notify, progress, history, collection } = vi.hoisted(() => {
  const methods = () => ({ watchlist: vi.fn(), favorites: vi.fn(), history: vi.fn(), collection: vi.fn(), list: vi.fn() });
  return {
    add: methods(),
    remove: methods(),
    read: methods(),
    notify: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
    progress: vi.fn(),
    history: vi.fn(),
    collection: vi.fn(),
  };
});
const user = ref('viewer');
const isAuthenticated = ref(true);
const { Watchlist, Favorites, MovieCollection } = DefaultLists;
const activeList = ref<ListEntity>(Watchlist);
vi.mock('~/services/trakt.service', () => ({ TraktService: { add, remove, ...read } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { message: notify, error: notify.error } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/data/lists.store', () => ({ useListsStoreRefs: () => ({ activeList }) }));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => ({ evicted: {} }) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));
vi.mock('~/stores/data/history.store', () => ({ useHistoryStore: () => ({ fetchHistory: history }) }));
vi.mock('~/stores/data/movie.store', () => ({ useMovieStore: () => ({ fetchMovieWatched: progress, fetchMovieCollected: collection }) }));
vi.mock('~/stores/data/show.store', () => ({ useShowStore: () => ({ fetchShowProgress: progress, fetchShowCollectionProgress: collection }) }));
const first = { trakt: 42 };
const second = { trakt: 77 };
const accepted = { added: { movies: 1 }, not_found: {} };
const deleted = { deleted: { movies: 1 }, not_found: {} };
const rejected = { added: { movies: 0 }, not_found: { movies: [{ ids: first }] } };
const movie = { itemType: 'movie', itemIds: first } as const;
const action = { list: Watchlist, ...movie };
const personal = { id: 1234, name: 'Movies', owner: { username: 'viewer' }, type: ListType.List } as const;
const collaboration = { ...personal, type: ListType.Collaboration, owner: { username: 'owner' } };
const feed = { id: DefaultListId.History, type: ListType.History, name: 'History' } as const;
const page = (...ids: number[]) => ({ data: ids.map(trakt => ({ id: trakt + 100, type: 'movie', movie: { title: 'Title', ids: { trakt } } })) });
const member = (id: number) => useListStore().isItemInList(Watchlist.id, 'movie', id);
const lists = [
  { list: Watchlist, endpoint: 'watchlist' },
  { list: Favorites, endpoint: 'favorites' },
  { list: personal, endpoint: 'list' },
  { list: collaboration, endpoint: 'list' },
  { list: MovieCollection, endpoint: 'collection' },
  { list: feed, endpoint: 'history' },
] as const;

describe('list write confirmation', () => {
  let pinia: Pinia;
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    isAuthenticated.value = true;
    user.value = 'viewer';
    activeList.value = Watchlist;
    read.watchlist.mockResolvedValue(page());
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  describe.each(lists)('$list.type', ({ list, endpoint }) => {
    it.each([true, false])('only announces a confirmed response for remove=%s', async removeItem => {
      expect.assertions(5);
      const method = (removeItem ? remove : add)[endpoint];
      method.mockResolvedValueOnce(removeItem ? deleted : accepted);
      const store = useListStore();
      await expect(store.addToOrRemoveFromList({ ...movie, list, remove: removeItem })).resolves.toBe('confirmed');
      expect(method).toHaveBeenCalledTimes(1);
      expect(method.mock.calls[0][0]).toMatchObject({ movies: [{ ids: first }] });
      expect(notify.success).toHaveBeenCalledTimes(1);
      expect(notify.warning).not.toHaveBeenCalled();
    });
    it('never announces a rejected item as added', async () => {
      expect.assertions(3);
      add[endpoint].mockResolvedValueOnce(rejected);
      read[endpoint].mockResolvedValue(page());
      await expect(useListStore().addToOrRemoveFromList({ ...movie, list })).resolves.toBe('rejected');
      expect(notify.warning).toHaveBeenCalledWith('list_rejected');
      expect(notify.success).not.toHaveBeenCalled();
    });
  });

  it.each([Watchlist, Favorites])('recognizes $type totals and list metadata for both actions', async list => {
    expect.assertions(3);
    const store = useListStore();
    const counts = { movies: 1, shows: 0 };
    const notFound = { movies: [], shows: [] };
    const updated = '2026-01-01T10:00:00.000Z';
    add[list.type].mockResolvedValueOnce({
      added: counts,
      existing: { movies: 0, shows: 0 },
      not_found: notFound,
      list: { updated_at: updated, item_count: 1 },
    });
    remove[list.type].mockResolvedValueOnce({ deleted: counts, not_found: notFound, list: { updated_at: updated, item_count: 0 } });
    await expect(store.addToOrRemoveFromList({ ...movie, list })).resolves.toBe('confirmed');
    await expect(store.addToOrRemoveFromList({ ...movie, list, remove: true })).resolves.toBe('confirmed');
    expect(notify.success).toHaveBeenCalledTimes(2);
  });

  it('does not confirm an addition to a custom list that reports zero items', async () => {
    expect.assertions(3);
    add.list.mockResolvedValueOnce({ ...accepted, list: { item_count: 0 } });
    read.list.mockResolvedValueOnce(page());
    await expect(useListStore().addToOrRemoveFromList({ ...movie, list: personal })).resolves.toBe('unknown');
    expect(notify.warning).toHaveBeenCalledWith('list_unknown');
    expect(notify.success).not.toHaveBeenCalled();
  });

  it('cannot attribute deleted plays to the only requested title when that title was rejected', async () => {
    expect.assertions(3);
    remove.history.mockResolvedValueOnce({ ...deleted, not_found: rejected.not_found });
    await expect(useListStore().addToOrRemoveFromList({ ...movie, list: feed, remove: true })).resolves.toBe('unknown');
    expect(notify.warning).toHaveBeenCalledWith('list_unknown');
    expect(notify.success).not.toHaveBeenCalled();
  });

  it('keeps a confirmed edit across an incomplete first page until the complete list supersedes it', async () => {
    expect.assertions(3);
    const store = useListStore();
    await store.fetchListItems();
    add.watchlist.mockResolvedValueOnce(accepted);
    read.watchlist
      .mockResolvedValueOnce({ ...page(77), pagination: { page: 1, pageCount: 2 } })
      .mockResolvedValueOnce({ ...page(88), pagination: { page: 2, pageCount: 2 } });
    await store.addToOrRemoveFromList(action);
    expect(member(42)).toBeTruthy();
    expect(member(77)).toBeTruthy();
    await store.fetchListItems({ page: 2 });
    expect(member(42)).toBeFalsy();
  });

  it('trusts a fresh row over a confirmed removal even on a partial page', async () => {
    expect.assertions(2);
    const store = useListStore();
    read.watchlist.mockResolvedValueOnce(page(42)).mockResolvedValueOnce({ ...page(42), pagination: { page: 1, pageCount: 2 } });
    await store.fetchListItems();
    remove.watchlist.mockResolvedValueOnce(deleted);
    await expect(store.addToOrRemoveFromList({ ...action, remove: true })).resolves.toBe('confirmed');
    expect(member(42)).toBeTruthy();
  });

  it('stops a queued add after a peer edit even when the first lookup failed', async () => {
    expect.assertions(4);
    const peer = stubProfileEdits();
    const store = useListStore();
    await store.initListStore();
    read.watchlist.mockRejectedValueOnce(new Error('offline'));
    await store.refreshList({}, { updateState: false });
    const held = Promise.withResolvers<void>();
    const sent = vi.fn();
    add.watchlist.mockImplementationOnce(async (_query: unknown, current: () => boolean) => {
      await held.promise;
      if (!current()) throw new ProfileChanged();
      sent();
      return accepted;
    });
    const queued = store.addToOrRemoveFromList(action);
    peer.publish('watchlist', 'trakt-extension.edits.production.viewer');
    held.resolve();
    await expect(queued).resolves.toBeUndefined();
    expect(sent).not.toHaveBeenCalled();
    expect(notify.success).not.toHaveBeenCalled();
    expect(store.isListTypeLoading(ListType.Watchlist).value).toBeFalsy();
  });

  it('keeps the newer removal when a late add receipt is followed by a failed read', async () => {
    expect.assertions(6);
    const peer = stubProfileEdits();
    const store = useListStore();
    await store.initListStore();
    await store.fetchListItems();
    const held = Promise.withResolvers<unknown>();
    add.watchlist.mockReturnValueOnce(held.promise);
    const editing = store.addToOrRemoveFromList(action);
    peer.publish('watchlist', 'trakt-extension.edits.production.viewer');
    await vi.advanceTimersByTimeAsync(1);
    expect(member(42)).toBeFalsy();
    read.watchlist.mockRejectedValueOnce(new Error('offline'));
    held.resolve(accepted);
    await editing;
    expect(member(42)).toBeFalsy();
    expect(store.isListUnavailable(Watchlist)).toBeTruthy();
    expect(store.listFailure).toBeDefined();
    expect(notify.success).not.toHaveBeenCalled();
    expect(add.watchlist).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('#486 blocks an omitted member after a peer edit and releases it on account change (remove=%s)', async removing => {
    expect.assertions(6);
    const peer = stubProfileEdits();
    const store = useListStore();
    await store.initListStore();
    read.watchlist.mockResolvedValueOnce(page(42)).mockResolvedValueOnce({ ...page(77), pagination: { page: 1, pageCount: 2 } });
    await store.fetchListItems();
    peer.publish('watchlist', 'trakt-extension.edits.production.viewer');
    await vi.advanceTimersByTimeAsync(1);
    expect(member(42)).toBeUndefined();
    await store.addToOrRemoveFromList({ ...action, remove: removing });
    expect(add.watchlist).not.toHaveBeenCalled();
    expect(remove.watchlist).not.toHaveBeenCalled();
    expect(store.isListUnavailable(Watchlist, { type: 'movie', id: 42 })).toBeTruthy();
    expect(store.isListUnavailable(Favorites, { type: 'movie', id: 42 })).toBeFalsy();
    user.value = 'second';
    expect(store.isListUnavailable(Watchlist, { type: 'movie', id: 42 })).toBeFalsy();
  });

  it('warns when an opposite pending edit prevents adding the entire selection', async () => {
    expect.assertions(6);
    const held = Promise.withResolvers<unknown>();
    remove.watchlist.mockReturnValueOnce(held.promise);
    add.watchlist.mockResolvedValueOnce(accepted);
    const store = useListStore();
    const pending = store.addToOrRemoveFromList({ ...action, remove: true });
    await expect(store.addToOrRemoveFromList({ ...action, itemIds: [first, second] })).resolves.toBe('partial');
    expect(add.watchlist).toHaveBeenCalledWith({ movies: [{ ids: second }] }, expect.any(Function));
    expect(notify.warning).toHaveBeenCalledWith('list_busy');
    expect(notify.success).not.toHaveBeenCalled();
    held.resolve(deleted);
    await pending;
    expect(member(42)).toBeFalsy();
    expect(member(77)).toBeTruthy();
  });

  it('submits the unsent part of an overlapping selection', async () => {
    expect.assertions(5);
    const held = Promise.withResolvers<unknown>();
    add.watchlist.mockReturnValueOnce(held.promise).mockResolvedValueOnce(accepted);
    const store = useListStore();
    const pending = store.addToOrRemoveFromList(action);
    await store.addToOrRemoveFromList({ ...action, itemIds: [first, second] });
    expect(add.watchlist).toHaveBeenNthCalledWith(2, { movies: [{ ids: second }] }, expect.any(Function));
    expect(member(42)).toBeUndefined();
    expect(member(77)).toBeTruthy();
    await store.addToOrRemoveFromList(action);
    expect(add.watchlist).toHaveBeenCalledTimes(2);
    held.resolve(accepted);
    await pending;
    expect(member(42)).toBeTruthy();
  });

  it.each([
    { endpoint: 'history', refresh: progress, submit: () => useWatchedUpdates().addOrRemovePlayed(movie) },
    { endpoint: 'collection', refresh: collection, submit: () => useWatchedUpdates().addOrRemoveCollected(movie) },
  ] as const)('keeps a confirmed $endpoint write distinct from a failed progress read', async ({ endpoint, refresh, submit }) => {
    expect.assertions(5);
    add[endpoint].mockResolvedValueOnce(accepted);
    refresh.mockRejectedValueOnce(new Error('offline'));
    await submit();
    expect(add[endpoint]).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(notify.success).toHaveBeenCalledTimes(1);
    expect(notify.error).not.toHaveBeenCalled();
    expect(notify.warning).not.toHaveBeenCalled();
  });

  it('treats a preexisting item as present without claiming a new addition', async () => {
    expect.assertions(4);
    add.watchlist.mockResolvedValueOnce({ added: { movies: 0 }, existing: { movies: 1 }, not_found: {} });
    await expect(useListStore().addToOrRemoveFromList(action)).resolves.toBe('present');
    expect(member(42)).toBeTruthy();
    expect(notify.info).toHaveBeenCalledWith('list_present');
    expect(notify.success).not.toHaveBeenCalled();
  });

  it.each([true, false])('applies only the accepted IDs in a mixed batch for remove=%s', async removeItem => {
    expect.assertions(7);
    const endpoint = removeItem ? remove.watchlist : add.watchlist;
    endpoint.mockResolvedValueOnce({ [removeItem ? 'deleted' : 'added']: { movies: 1 }, not_found: { movies: [{ ids: second }] } });
    read.watchlist.mockRejectedValueOnce(new Error('offline'));
    const store = useListStore();
    const status = await store.addToOrRemoveFromList({ ...action, remove: removeItem, itemIds: [first, second, first] });
    expect(status).toBe('partial');
    expect(endpoint).toHaveBeenCalledWith({ movies: [{ ids: first }, { ids: second }] }, expect.any(Function));
    expect(read.watchlist).toHaveBeenCalledWith({ pagination: { page: 1, limit: 100 } }, true, expect.any(AbortSignal));
    expect(member(42)).toBe(!removeItem);
    expect(member(77)).toBeUndefined();
    expect(notify.warning).toHaveBeenCalledWith('list_partial');
    expect(notify.success).not.toHaveBeenCalled();
  });

  it.each([
    { added: { movies: 1 }, not_found: {} },
    { added: { movies: 1 }, not_found: { movies: [{ ids: { trakt: 11 } }] } },
    { added: { movies: 0 }, not_found: { movies: [{ ids: second }, { ids: second }] } },
    { added: { movies: 2, shows: 1 }, not_found: {} },
    { added: { movies: 2 }, deleted: { movies: 1 }, not_found: {} },
    { added: { movies: 2.5 }, not_found: {} },
    { added: { movies: 2 }, not_found: { episodes: [{ ids: second }] } },
    { added: { movies: 2 }, not_found: {}, errors: ['unavailable'] },
    { added: { movies: 2 } },
  ])('requires fresh membership for an ambiguous batch %j', async response => {
    expect.assertions(6);
    add.watchlist.mockResolvedValueOnce(response);
    read.watchlist.mockResolvedValueOnce(page(77));
    await expect(useListStore().addToOrRemoveFromList({ ...action, itemIds: [first, second] })).resolves.toBe('unknown');
    expect({ first: member(42), second: member(77) }).toStrictEqual({ first: false, second: true });
    expect(add.watchlist).toHaveBeenCalledTimes(1);
    expect(read.watchlist).toHaveBeenCalledTimes(1);
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.warning).toHaveBeenCalledWith('list_unknown');
  });

  it('never replays an uncertain removal and retires a stale page even when the new lookup fails', async () => {
    expect.assertions(7);
    const store = useListStore();
    const stale = Promise.withResolvers<unknown>();
    read.watchlist.mockResolvedValueOnce(page(42)).mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error('offline'));
    await store.fetchListItems();
    const delayed = store.fetchListItems({}, { force: true });
    remove.watchlist.mockRejectedValueOnce(new Error('lost response'));
    await expect(store.addToOrRemoveFromList({ ...action, remove: true })).resolves.toBe('unknown');
    stale.resolve(page(42));
    await delayed;
    expect(member(42)).toBeUndefined();
    expect(store.listLoading).toBeFalsy();
    expect(remove.watchlist).toHaveBeenCalledTimes(1);
    expect(read.watchlist).toHaveBeenCalledTimes(3);
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.warning).toHaveBeenCalledWith('list_unknown');
  });

  it.each(['logout', 'profile', 'reset', 'dispose'] as const)('drops a late reply on %s without changing the new state', async event => {
    expect.assertions(6);
    const store = useListStore();
    const held = Promise.withResolvers<unknown>();
    add.watchlist.mockReturnValueOnce(held.promise);
    const pending = store.addToOrRemoveFromList(action);
    await store.addToOrRemoveFromList(action);
    expect(add.watchlist).toHaveBeenCalledTimes(1);
    const change = {
      logout: () => {
        isAuthenticated.value = false;
        isAuthenticated.value = true;
      },
      profile: () => {
        user.value = 'second';
        user.value = 'viewer';
      },
      reset: () => store.clearState(),
      dispose: () => store.$dispose(),
    };
    change[event]();
    held.resolve(accepted);
    await expect(pending).resolves.toBeUndefined();
    expect(member(42)).toBeUndefined();
    expect(store.isListTypeLoading(ListType.Watchlist).value).toBeFalsy();
    expect(notify.success).not.toHaveBeenCalled();
    expect(read.watchlist).not.toHaveBeenCalled();
  });

  it('reconciles History and progress even after a rejected write', async () => {
    expect.assertions(4);
    add.history.mockResolvedValueOnce(rejected);
    await useWatchedUpdates().addOrRemovePlayed(movie);
    expect(progress).toHaveBeenCalledWith(true);
    expect(history).toHaveBeenCalledWith({ force: true });
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.warning).toHaveBeenCalledWith('list_rejected');
  });

  it('cannot attribute an episode total to a season', async () => {
    expect.assertions(3);
    add.collection.mockResolvedValueOnce({ added: { episodes: 3 }, updated: { episodes: 1 }, not_found: {} });
    await useWatchedUpdates().addOrRemoveCollected({ ...movie, itemType: 'season', showId: 83 });
    expect(collection).toHaveBeenCalledWith('83', { force: true });
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.warning).toHaveBeenCalledWith('list_unknown');
  });

  it('refreshes collection metadata for an updated entry', async () => {
    expect.assertions(3);
    add.collection.mockResolvedValueOnce({ added: { movies: 0 }, updated: { movies: 1 }, existing: { movies: 0 }, not_found: {} });
    await useWatchedUpdates().addOrRemoveCollected(movie);
    expect(collection).toHaveBeenCalledWith(true);
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.info).toHaveBeenCalledWith('list_present');
  });

  it('keeps duplicate clicks from starting overlapping writes or extra progress reads', async () => {
    expect.assertions(5);
    const held = Promise.withResolvers<unknown>();
    add.history.mockReturnValueOnce(held.promise);
    const updates = useWatchedUpdates();
    const pending = updates.addOrRemovePlayed(movie);
    await updates.addOrRemovePlayed(movie);
    expect(add.history).toHaveBeenCalledTimes(1);
    expect(progress).not.toHaveBeenCalled();
    user.value = 'second';
    held.resolve(accepted);
    await pending;
    expect(history).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
    expect(notify.success).not.toHaveBeenCalled();
  });
});
