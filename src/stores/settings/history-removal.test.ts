import { HttpError, RateLimit } from '@dvcol/trakt-http-client';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ref } from 'vue';
import { ZodError } from 'zod';

import { useAuthSettingsStore } from './auth.store';

import type { Pinia } from 'pinia';

import { removalOutcome } from '~/models/history-removal.model';
import { MOVIE, deferred } from '~/regression/fixtures';
import { ErrorService } from '~/services/error.service';
import { NotificationService } from '~/services/notification.service';
import { ProfileSnapshots, SnapshotInvalidated } from '~/services/trakt/profile-snapshots';
import { TraktService } from '~/services/trakt.service';
import { useHistoryRemoval } from '~/stores/composable/use-history-removal';
import { useActivityStore } from '~/stores/data/activity.store';
import { useProgressStore } from '~/stores/data/progress.store';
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
describe('single-viewing removal', () => {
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

  const receipt = { deleted: { movies: 1, episodes: 0 }, not_found: { ids: [] } };
  const remove = () => TraktService.remove.history({ ids: ['9007199254740993'] });
  const denied = () => Response.json({}, { status: 401 });
  const success = () => Response.json(receipt);

  it.each([[], [501, 502], [0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1]])('blocks malformed numeric IDs %j', async (...values) => {
    expect.assertions(2);
    await expect(TraktService.remove.history({ ids: values })).rejects.toBeInstanceOf(ZodError);
    expect(transport).not.toHaveBeenCalled();
  });
  it.each(['', '01', '0', '-1', '123 ', '1.0', '1e3', '1,2', '1],"movies":[],"ids":[2', '9223372036854775808'])(
    'blocks malformed decimal %j',
    async id => {
      expect.assertions(2);
      await expect(TraktService.remove.history({ ids: [id] })).rejects.toBeInstanceOf(ZodError);
      expect(transport).not.toHaveBeenCalled();
    },
  );
  it.each([{ ids: undefined }, { ids: [501] }])('never broadens a mixed request with ids $ids', async ({ ids }) => {
    expect.assertions(2);
    await expect(TraktService.remove.history({ ids, movies: [{ ids: MOVIE.ids }] })).rejects.toBeInstanceOf(ZodError);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(['reset', 'peer edit'] as const)('drops a queued single-play removal after a %s', async reason => {
    expect.assertions(6);
    const play = { type: 'movie', movie: MOVIE, id: '9007199254740993', watched_at: '2026-03-01T04:05:06Z' } as const;
    const history = ref([play]);
    const reload = vi.fn();
    const refresh = vi.fn();
    const view = useHistoryRemoval({ filtered: history, history, loading: ref(false), failed: ref(false), authenticated: ref(true), reload });
    const held = deferred<void>();
    const reserve = vi.spyOn(RateLimit.prototype, 'reserve').mockReturnValueOnce(held.promise);
    transport.mockResolvedValueOnce(success());
    const edit = view.removeViewing(play, refresh);
    try {
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(100);
      expect(view.removing.value).toBe(play.id);
      expect(reserve).toHaveBeenCalledTimes(1);
    } finally {
      const activity = useActivityStore();
      const interrupt = {
        reset: view.cancel,
        'peer edit': () => {
          activity.invalidateHistory();
          // The replacement page has already arrived by the time quota is available.
          activity.evicted.history = false;
        },
      };
      interrupt[reason]();
      held.resolve();
      await edit;
    }
    expect(transport).not.toHaveBeenCalled();
    expect(view.removing.value).toBeUndefined();
    expect(reload).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('notifies the initiating account even if its History cache cannot be cleared', async () => {
    expect.assertions(5);
    const opened = vi.fn();
    const sent = vi.fn();
    const closed = vi.fn();
    class Channel {
      constructor(name: string) {
        opened(name);
      }
      postMessage = sent;
      close = closed;
    }
    vi.stubGlobal('BroadcastChannel', Channel);
    vi.spyOn(ProfileSnapshots.prototype, 'clear').mockRejectedValueOnce(new Error('Unavailable storage'));
    transport.mockResolvedValueOnce(success());
    await expect(remove()).resolves.toStrictEqual(receipt);
    expect(opened).toHaveBeenCalledWith('trakt-extension.history.production.first');
    expect(sent).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    expect(closed).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('keeps an explicit whole-title operation separate', async () => {
    expect.assertions(2);
    transport.mockResolvedValueOnce(success());
    const movies = [{ ids: { trakt: MOVIE.ids.trakt } }];
    await TraktService.remove.history({ movies });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][1]?.body).toBe(JSON.stringify({ movies }));
  });

  it('sends an exact viewing ID with an older saved session', async () => {
    expect.assertions(3);
    await useAuthSettingsStore().setAuth({ trakt: { access_token: 'legacy', refresh_token: 'legacy', expires: Date.now() + 3600000 } });
    transport.mockResolvedValueOnce(denied());
    await expect(remove()).rejects.toBeInstanceOf(HttpError);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][1]?.body).toBe('{"ids":[9007199254740993]}');
  });

  describe('confirmed viewing identity', () => {
    it.each([
      { movies: '1', episodes: '0', rejected: '', outcome: 'confirmed' },
      { movies: '1.0000000000000001', episodes: '0', rejected: '', outcome: 'unknown' },
      { movies: '1', episodes: '1e-500', rejected: '', outcome: 'unknown' },
      { movies: '1', episodes: '-0', rejected: '', outcome: 'unknown' },
      { movies: '0', episodes: '0', rejected: '9007199254740993', outcome: 'rejected' },
      { movies: '0', episodes: '0', rejected: '9007199254740992', outcome: 'unknown' },
    ])('checks raw movie and episode counts $movies/$episodes with rejected ID $rejected', async ({ movies, episodes, rejected, outcome }) => {
      expect.assertions(2);
      const body = `{"deleted":{"movies":${movies},"episodes":${episodes}},"not_found":{"ids":[${rejected}]}}`;
      transport.mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': 'application/json' } }));
      const response = await remove();
      expect(removalOutcome({ id: '9007199254740993', type: 'movie', movie: MOVIE, watched_at: '2026-03-16T05:30:00Z' }, response)).toBe(outcome);
      expect(transport).toHaveBeenCalledTimes(1);
    });

    it.each([501, '502', '9007199254740992', '9007199254740993', '9223372036854775807'])('sends exactly one unrounded integer %s', async id => {
      expect.assertions(7);
      transport.mockResolvedValueOnce(success());
      await expect(TraktService.remove.history({ ids: [id] })).resolves.toStrictEqual(receipt);
      expect(transport).toHaveBeenCalledTimes(1);
      const [input, init] = transport.mock.calls[0];
      expect(new URL(String(input)).pathname).toBe('/sync/history/remove');
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer first');
      expect(init?.body).toBe(`{"ids":[${id}]}`);
    });
    it('captures the ID before any asynchronous work', async () => {
      expect.assertions(1);
      const ids = [501];
      transport.mockResolvedValueOnce(success());
      const pending = TraktService.remove.history({ ids });
      ids[0] = 502;
      await pending;
      expect(transport.mock.calls[0][1]?.body).toBe('{"ids":[501]}');
    });
    it.each([401, 429, 503])('does not renew, retry or change clients after HTTP %s', async status => {
      expect.assertions(3);
      const renew = vi.spyOn(TraktService, 'renewGrant');
      transport.mockResolvedValueOnce(Response.json({}, { status }));
      await expect(remove()).rejects.toBeInstanceOf(HttpError);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(renew).not.toHaveBeenCalled();
    });
    it('rotates an expired grant once before sending', async () => {
      expect.assertions(4);
      vi.setSystemTime(Date.now() + 43200000);
      const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport.mockResolvedValueOnce(denied());
      await expect(remove()).rejects.toBeInstanceOf(HttpError);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(new Headers(transport.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer renewed');
    });
    const interrupt = {
      switch: async () => TraktService.changeUser('second'),
      rotation: () => storage.sync.set(key, { trakt: grant('replacement') }),
      timeout: () => vi.advanceTimersByTimeAsync(15000),
      cleared: () => storage.sync.remove(key),
      unavailable: async () => vi.spyOn(storage.sync, 'get').mockRejectedValue(new Error('Storage unavailable')),
    };
    it.each(['rotation', 'cleared', 'unavailable'] as const)('blocks a write after the saved grant becomes %s', async state => {
      expect.assertions(2);
      await interrupt[state]();
      await expect(remove()).rejects.toMatchObject({ name: 'AbortError' });
      expect(transport).not.toHaveBeenCalled();
    });
    it.each(['switch', 'rotation', 'timeout'] as const)('rechecks the initiating grant after a quota wait interrupted by %s', async event => {
      expect.assertions(3);

      const gate = deferred<void>();
      const reserve = vi.spyOn(RateLimit.prototype, 'reserve').mockReturnValueOnce(gate.promise);
      const cancelled = remove().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      expect(reserve).toHaveBeenCalledWith(false, expect.any(AbortSignal));
      await interrupt[event]();
      gate.resolve();
      await expect(cancelled).resolves.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(100);
      expect(transport).not.toHaveBeenCalled();
    });
    it.each(['switch', 'timeout'] as const)('cancels a sent request on %s and never resends', async event => {
      expect.assertions(3);
      const pending = deferred<Response>();
      transport.mockReturnValueOnce(pending.promise);
      const cancelled = remove().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      await interrupt[event]();
      await expect(cancelled).resolves.toMatchObject({ name: 'AbortError' });
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      pending.resolve(success());
      await vi.advanceTimersByTimeAsync(100);
      expect(transport).toHaveBeenCalledTimes(1);
    });

    const nextEpisode = (episode: number) => ({
      show: { title: 'North', ids: { trakt: episode + 1000 } },
      progress: { next_episode: { ids: { trakt: episode }, title: 'Pilot', season: 0, number: 0 } },
    });
    const upNext = (episode: number) => Response.json([nextEpisode(episode)]);
    it.each(['eviction', 'switch'] as const)('handles intentional Up Next cancellation after %s without a failure notification', async event => {
      expect.assertions(5);
      const store = useProgressStore();
      const old = deferred<Response>();
      transport.mockReturnValueOnce(old.promise);
      const read = store.fetchProgress();
      await vi.advanceTimersByTimeAsync(1500);
      expect(store.loading).toBeTruthy();
      const stop = { eviction: TraktService.evict.progress.upNext, switch: interrupt.switch };
      await stop[event]();
      await expect(read).resolves.toBeUndefined();
      old.resolve(upNext(501));
      await vi.advanceTimersByTimeAsync(100);
      expect(store.progress).toStrictEqual([]);
      expect(store.loading).toBeFalsy();
      expect(NotificationService.error).not.toHaveBeenCalled();
    });

    it('never restores an older Up Next response after a removal', async () => {
      expect.assertions(5);
      const old = deferred<Response>();
      transport.mockReturnValueOnce(old.promise);
      const first = TraktService.progress.upNext().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      expect(transport).toHaveBeenCalledTimes(1);
      transport.mockResolvedValueOnce(success());
      await remove();
      await expect(first).resolves.toBeInstanceOf(SnapshotInvalidated);
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      old.resolve(upNext(501));
      await vi.advanceTimersByTimeAsync(100);
      transport.mockResolvedValueOnce(upNext(502));
      await expect(TraktService.progress.upNext()).resolves.toMatchObject([{ episodeId: 502 }]);
      expect(transport).toHaveBeenCalledTimes(3);
    });

    it('never caches incomplete Up Next responses', async () => {
      expect.assertions(3);
      transport.mockResolvedValueOnce(Response.json([{ progress: { next_episode: {} } }])).mockResolvedValueOnce(upNext(502));
      await expect(TraktService.progress.upNext()).rejects.toThrow('Invalid Up Next response');
      await expect(TraktService.progress.upNext()).resolves.toMatchObject([{ episodeId: 502 }]);
      expect(transport).toHaveBeenCalledTimes(2);
    });

    it.each([
      { event: 'rotation', result: 'confirmed' },
      { event: 'rotation', result: 'lost' },
      { event: 'switch', result: 'confirmed' },
      { event: 'switch', result: 'lost' },
    ] as const)('expires saved History and Up Next across a $event during a $result removal', async ({ event, result }) => {
      expect.assertions(7);
      const play = (id: number) => ({ id, type: 'movie', movie: MOVIE, watched_at: '2026-03-01T04:05:06Z' });
      const receiptDue = deferred<Response>();
      transport
        .mockResolvedValueOnce(Response.json([play(501), play(502)]))
        .mockResolvedValueOnce(upNext(501))
        .mockReturnValueOnce(receiptDue.promise);
      await TraktService.history({});
      await TraktService.progress.upNext();
      await expect(TraktService.progress.upNext()).resolves.toMatchObject([{ episodeId: 501 }]);
      expect(transport).toHaveBeenCalledTimes(2);
      const attempt = TraktService.remove.history({ ids: [501] }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      expect(transport.mock.calls[2][1]?.body).toBe('{"ids":[501]}');
      await interrupt[event]();
      const complete = {
        confirmed: () => receiptDue.resolve(success()),
        lost: () => receiptDue.reject(new TypeError('Connection dropped')),
      };
      complete[result]();
      await attempt;
      useAuthSettingsStore().destroyAuthStore();
      disposePinia(pinia);
      pinia = createPinia();
      setActivePinia(pinia);
      await useAuthSettingsStore().initAuthStore();
      transport.mockResolvedValueOnce(Response.json([play(502)])).mockResolvedValueOnce(upNext(502));
      const history = await TraktService.history({});
      expect(history.data.map(row => row.id)).toStrictEqual([502]);
      await expect(TraktService.progress.upNext()).resolves.toMatchObject([{ episodeId: 502 }]);
      await expect(TraktService.progress.upNext()).resolves.toMatchObject([{ episodeId: 502 }]);
      expect(transport).toHaveBeenCalledTimes(5);
    });

    it.each(['confirmed', 'lost'] as const)('invalidates History and watched snapshots after a %s response', async outcome => {
      expect.assertions(5);
      const play = (id: number) => ({ id, type: 'movie', movie: MOVIE, watched_at: '2026-03-01T04:05:06Z' });
      let rows = [play(501), play(502)];
      const response = {
        confirmed: async () => success(),
        lost: async () => {
          throw new TypeError('Connection dropped');
        },
      };
      transport.mockImplementation(async (input, init) => {
        if (init?.method === 'POST') {
          rows = [play(502)];
          return response[outcome]();
        }
        return Response.json(String(input).includes('history') ? rows : []);
      });
      const read = async () => Promise.all([TraktService.history({}), TraktService.progress.movie.watched()]);
      await read();
      await read();
      expect(transport).toHaveBeenCalledTimes(2);
      const expected = { confirmed: receipt, lost: new TypeError('Connection dropped') };
      const result = await TraktService.remove.history({ ids: [501] }).catch((error: unknown) => error);
      expect(result).toStrictEqual(expected[outcome]);
      const [history] = await read();
      expect(history.data.map(row => row.id)).toStrictEqual([502]);
      expect(transport).toHaveBeenCalledTimes(5);
      expect(transport.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    });
  });
});
