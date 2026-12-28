import { mount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, type EffectScope } from 'vue';

import { useCancelWatching, type CheckinQuery } from './use-watching';

import type { Watching } from '~/models/watching.model';

import ListButtonCheckin from '~/components/common/list/ListButtonCheckin.vue';
import CheckinComponent from '~/components/views/checkin/CheckinComponent.vue';
import { progressToListItem } from '~/stores/data/progress.store';
import { useWatchingStore } from '~/stores/data/watching.store';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';

type Prompt = {
  title: string;
  onPositiveClick: () => void;
  onNegativeClick: () => void;
  onEsc: () => void;
  onAfterLeave: () => void;
  onMaskClick: () => void;
};
const { open, close, success, failure, shows, movies, transport, details, compact } = vi.hoisted(() => {
  const destroy = vi.fn();
  const showDialog = vi.fn((_options: Prompt) => ({ destroy }));
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return {
    open: showDialog,
    close: destroy,
    success: vi.fn(),
    failure: vi.fn(),
    shows: vi.fn(),
    movies: vi.fn(),
    transport: request,
    details: vi.fn(),
    compact: { value: false },
  };
});
vi.mock('~/components/common/panel/use-panel-item', () => ({ usePanelItem: () => ({ onItemClick: details }) }));
vi.mock('~/utils/window.utils', async importOriginal => ({
  ...(await importOriginal<typeof import('~/utils/window.utils')>()),
  watchMedia: () => compact,
}));
vi.mock('naive-ui', async importOriginal => ({ ...(await importOriginal<typeof import('naive-ui')>()), useDialog: () => ({ error: open }) }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: failure, message: { success } } }));
vi.mock('~/services/logger.service', () => ({ Logger: { error: vi.fn(), debug: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('~/stores/data/movie.store', () => ({ useMovieStore: () => ({ fetchMovieWatched: movies }) }));
vi.mock('~/stores/data/show.store', () => ({ useShowStore: () => ({ fetchShowProgress: shows }) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));

const windowTimes = { started_at: '2026-03-16T11:58:00Z', expires_at: '2026-03-16T13:00:00Z', action: 'checkin' } as const;
const movie = (): Watching => ({ ...windowTimes, type: 'movie', movie: { title: 'Moonrise', ids: { trakt: 42 } } });
const episode = (): Extract<Watching, { type: 'episode' }> => ({
  ...windowTimes,
  type: 'episode',
  episode: { title: 'Pilot', ids: { trakt: 42 }, season: 1, number: 1 },
  show: { title: 'North', ids: { trakt: 31 } },
});
const movieQuery: CheckinQuery = { type: 'movie', ids: { trakt: 42 } };

describe('#283 confirmation belongs to the displayed check-in', () => {
  let pinia: Pinia;
  let scope: EffectScope;
  let cancel: ReturnType<typeof useCancelWatching>['cancel'];
  let store: ReturnType<typeof useWatchingStore>;
  let auth: ReturnType<typeof useAuthSettingsStore>;

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-16T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await storage.sync.set('settings.last-user', 'first');
    await Promise.all(
      ['first', 'second'].map(name =>
        storage.sync.set(`settings.auth.${name}`, {
          trakt: {
            access_token: name,
            refresh_token: name,
            created: Date.now(),
            expires: Date.now() + 3600000,
            created_at: Date.now() / 1000,
            expires_in: 3600,
            token_type: 'bearer',
            scope: 'public',
          },
        }),
      ),
    );
    auth = useAuthSettingsStore();
    await auth.initAuthStore();
    store = useWatchingStore();
    store.watching = movie();
    scope = effectScope();
    scope.run(() => {
      cancel = useCancelWatching().cancel;
    });
  });

  afterEach(() => {
    compact.value = false;
    scope.stop();
    auth.destroyAuthStore();
    disposePinia(pinia);
    localStorage.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    transport.mockReset();
  });

  /** Capture the actual callbacks supplied to the dialog provider. */
  function buttons(index = 0) {
    return open.mock.calls[index][0];
  }
  /** Normalize the Request and URL forms used by the two transports. */
  function methods() {
    return transport.mock.calls.map(([url, options]) => (url instanceof Request ? url.method : options?.method));
  }

  it('cancels the unchanged movie only once and refreshes the original profile', async () => {
    expect.assertions(5);
    transport
      .mockResolvedValueOnce(Response.json(movie()))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const result = cancel(movieQuery);
    buttons().onPositiveClick();
    buttons().onPositiveClick();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeTruthy();
    expect(methods()).toStrictEqual(['GET', 'DELETE', 'GET']);
    expect(movies).toHaveBeenCalledExactlyOnceWith(true);
    expect(success).toHaveBeenCalledExactlyOnceWith('cancel_checkin_success');
    expect(store.watching).toBeUndefined();
  });

  it.each([
    [
      'clear',
      () => {
        store.watching = undefined;
      },
    ],
    [
      'other movie',
      () => {
        store.watching = { ...movie(), type: 'movie', movie: { title: 'Another', ids: { trakt: 43 } } };
      },
    ],
    [
      'other type',
      () => {
        store.watching = episode();
      },
    ],
    [
      'next play',
      () => {
        store.watching = { ...movie(), started_at: '2026-03-16T11:58:00.0001Z' };
      },
    ],
    [
      'expiry changed',
      () => {
        store.watching = { ...movie(), expires_at: '2026-03-16T14:00:00Z' };
      },
    ],
    [
      'action changed',
      () => {
        store.watching = { ...movie(), action: 'scrobble' };
      },
    ],
    [
      'mutation',
      () => {
        if (store.watching?.type === 'movie') store.watching.movie.ids.trakt = 9;
      },
    ],
    ['timeout', () => vi.advanceTimersByTimeAsync(3600000)],
    ['unmount', () => scope.stop()],
    [
      'profile',
      async () => {
        await auth.setCurrentUser('second');
        await auth.setCurrentUser('first');
      },
    ],
    [
      'sign out',
      async () => {
        const saved = auth.auth;
        await auth.setAuth();
        await auth.setAuth(saved);
      },
    ],
    [
      'away and back',
      () => {
        store.watching = episode();
        store.watching = movie();
      },
    ],
  ] as const)('withdraws a prompt after %s, even if its old button is invoked later', async (_, change) => {
    expect.assertions(5);
    const result = cancel(movieQuery);
    await change();
    expect(close).toHaveBeenCalledExactlyOnceWith();
    await expect(result).resolves.toBeFalsy();
    buttons().onPositiveClick();
    await vi.advanceTimersByTimeAsync(1);
    expect(transport).not.toHaveBeenCalled();
    expect(movies).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it.each(['onNegativeClick', 'onEsc', 'onMaskClick', 'onAfterLeave'] as const)('settles a dismissed dialog on %s', async event => {
    expect.assertions(2);
    const result = cancel(movieQuery);
    buttons()[event]();
    buttons().onPositiveClick();
    await expect(result).resolves.toBeFalsy();
    expect(transport).not.toHaveBeenCalled();
  });

  it('checks wall time before accepting a prompt when timers were suspended', async () => {
    expect.assertions(3);
    const result = cancel(movieQuery);
    vi.setSystemTime(new Date(windowTimes.expires_at));
    buttons().onPositiveClick();
    await expect(result).resolves.toBeFalsy();
    expect(transport).not.toHaveBeenCalled();
    expect(movies).not.toHaveBeenCalled();
  });
  it('rejects mismatched and missing row IDs before opening a dialog', async () => {
    expect.assertions(4);
    await expect(cancel({ type: 'episode', ids: { trakt: 42 } })).resolves.toBeFalsy();
    await expect(cancel({ type: 'movie', ids: { trakt: 1 } })).resolves.toBeFalsy();
    await expect(cancel({ type: 'movie' })).resolves.toBeFalsy();
    expect(open).not.toHaveBeenCalled();
  });
  it.each([{ showId: 99 }, { seasonNumber: 0 }, { episodeNumber: 2 }])('refuses a conflicting episode row %j', async mismatch => {
    expect.assertions(3);
    store.watching = episode();
    await expect(cancel({ type: 'episode', ids: { trakt: 42 }, showId: '31', seasonNumber: 1, episodeNumber: 1, ...mismatch })).resolves.toBeFalsy();
    expect(open).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([{ season: 2 }, { number: 2 }])('refuses conflicting episode coordinates from the provider %j', async mismatch => {
    expect.assertions(4);
    const play = episode();
    store.watching = play;
    const updated = { ...play, episode: { ...play.episode, ...mismatch } };
    transport.mockResolvedValueOnce(Response.json(updated)).mockResolvedValueOnce(Response.json(updated));
    const result = cancel({ type: 'episode', ids: { trakt: 42 }, showId: '31', seasonNumber: 1, episodeNumber: 1 });
    buttons().onPositiveClick();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeFalsy();
    expect(methods()).toStrictEqual(['GET', 'GET']);
    expect(store.watching).toStrictEqual(updated);
    expect(shows).not.toHaveBeenCalled();
  });

  it.each(['"trakt":42', '"trakt":31', '"season":1', '"number":1'])('rejects a rounded identity field %s before cancelling', async token => {
    expect.assertions(4);
    const play = episode();
    store.watching = play;
    const rounded = JSON.stringify(play).replace(token, `${token}.0000000000000001`);
    transport
      .mockResolvedValueOnce(new Response(rounded, { headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(Response.json(play));
    const result = cancel({ type: 'episode', ids: { trakt: 42 }, showId: 31 }).catch((error: unknown) => error);
    buttons().onPositiveClick();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeInstanceOf(Error);
    expect(methods()).toStrictEqual(['GET', 'GET']);
    expect(success).not.toHaveBeenCalled();
    expect(shows).not.toHaveBeenCalled();
  });

  it('finishes after DELETE even if progress cache cleanup stalls', async () => {
    expect.assertions(5);
    const held = Promise.withResolvers<void>();
    const remove = vi.spyOn(storage.local, 'removeAll').mockImplementationOnce(() => held.promise);
    transport
      .mockResolvedValueOnce(Response.json(movie()))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    try {
      const result = cancel(movieQuery);
      buttons().onPositiveClick();
      await vi.advanceTimersByTimeAsync(3500);
      expect(remove).toHaveBeenCalledWith(expect.stringContaining('trakt-profile:first:'));
      expect(store.loading).toBeFalsy();
      expect(methods()).toStrictEqual(['GET', 'DELETE', 'GET']);
      await expect(result).resolves.toBeTruthy();
      expect(movies).toHaveBeenCalledExactlyOnceWith(true);
    } finally {
      held.resolve();
    }
  });

  it('keeps an equivalent poll and reads progress for the original show after confirmation', async () => {
    expect.assertions(6);
    const play = { ...episode(), action: 'scrobble' } as const;
    store.watching = play;
    transport
      .mockResolvedValueOnce(Response.json(play))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const query: CheckinQuery = { type: 'episode', ids: { trakt: 42 }, showId: 31 };
    const result = cancel(query);
    query.showId = 99;
    store.watching = { ...play, started_at: '2026-03-16T12:58:00.000+01:00' };
    expect(close).not.toHaveBeenCalled();
    expect(buttons().title).toBe('dialog_cancel_scrobble');
    buttons().onPositiveClick();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeTruthy();
    expect(methods()).toStrictEqual(['GET', 'DELETE', 'GET']);
    expect(shows).toHaveBeenCalledExactlyOnceWith('31', { force: true });
    expect(success).toHaveBeenCalledExactlyOnceWith('cancel_scrobble_success');
  });
  it.each([
    ['ended', undefined],
    ['another episode', episode()],
    ['new start', { ...movie(), started_at: '2026-03-16T11:59:00Z' }],
  ] as const)('rechecks Trakt when a poll missed a change to %s', async (_, updated) => {
    expect.assertions(5);
    const response = () => (updated ? Response.json(updated) : new Response(null, { status: 204 }));
    transport.mockResolvedValueOnce(response()).mockResolvedValueOnce(response());
    const result = cancel(movieQuery);
    buttons().onPositiveClick();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeFalsy();
    expect(methods()).toStrictEqual(['GET', 'GET']);
    expect(store.watching).toStrictEqual(updated);
    expect(movies).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });
  it('rechecks the local record after a delayed preflight, including a change back', async () => {
    expect.assertions(3);
    const held = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(Response.json(movie()));
    const result = cancel(movieQuery);
    buttons().onPositiveClick();
    await vi.advanceTimersByTimeAsync(1);
    store.watching = episode();
    store.watching = movie();
    held.resolve(Response.json(movie()));
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeFalsy();
    expect(methods()).toStrictEqual(['GET', 'GET']);
    expect(success).not.toHaveBeenCalled();
  });
  it('keeps a late DELETE response out of the next profile', async () => {
    expect.assertions(6);
    const held = Promise.withResolvers<Response>();
    transport.mockResolvedValueOnce(Response.json(movie())).mockReturnValueOnce(held.promise);
    const result = cancel(movieQuery);
    buttons().onPositiveClick();
    await vi.advanceTimersByTimeAsync(1);
    expect(methods()).toStrictEqual(['GET', 'DELETE']);
    await auth.setCurrentUser('second');
    held.resolve(new Response(null, { status: 204 }));
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeFalsy();
    expect(methods()).toStrictEqual(['GET', 'DELETE']);
    expect(movies).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
  });
  it('reports the rejected request to the caller without leaving a live prompt', async () => {
    expect.assertions(4);
    transport
      .mockResolvedValueOnce(Response.json(movie()))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json(movie()));
    const result = cancel(movieQuery);
    const rejected = result.catch((error: unknown) => error);
    buttons().onPositiveClick();
    await vi.advanceTimersByTimeAsync(1);
    await expect(rejected).resolves.toBeInstanceOf(Error);
    expect(methods()).toStrictEqual(['GET', 'DELETE', 'GET']);
    expect(success).not.toHaveBeenCalled();
    expect(movies).not.toHaveBeenCalled();
  });

  it.each([{ showId: '99' }, { seasonNumber: '0' }, { episodeNumber: '2' }])('hides the badge and both actions on conflicting row %j', mismatch => {
    expect.assertions(3);
    store.watching = episode();
    const item = progressToListItem(
      { fullTitle: 'North', type: 'episode', episodeId: '42', showId: '31', seasonNumber: '1', episodeNumber: '1', ...mismatch },
      0,
    );
    const row = mount(ListButtonCheckin, { props: { item } });
    try {
      expect(store.isWatchingListItem(item)).toBeFalsy();
      expect(row.findAll('button')).toHaveLength(0);
      expect(transport).not.toHaveBeenCalled();
    } finally {
      row.unmount();
    }
  });
  it.each([{}, { seasonNumber: '1' }, { episodeNumber: '1' }])('allows a matching On Deck row with partial coordinates %j', async coordinates => {
    expect.assertions(4);
    store.watching = episode();
    const item = progressToListItem({ fullTitle: 'North', type: 'episode', episodeId: '42', showId: '31', ...coordinates }, 0);
    const row = mount(ListButtonCheckin, { props: { item } });
    try {
      expect(row.get('button').text()).toContain('cancel');
      await row.get('button').trigger('click');
      expect(open.mock.calls).toHaveLength(1);
      buttons().onNegativeClick();
      expect(transport).not.toHaveBeenCalled();
      expect(shows).not.toHaveBeenCalled();
    } finally {
      row.unmount();
    }
  });

  it('#256 keeps the full accessible name on a compact display', () => {
    expect.assertions(2);
    compact.value = true;
    store.watching = episode();
    const bar = mount(CheckinComponent);
    try {
      expect(bar.get('button.details').attributes('aria-label')).toBe('Pilot — North — season 1 episode 1');
      expect(bar.get('.primary').text()).toBe('North');
    } finally {
      bar.unmount();
    }
  });
  it('#256 names untitled specials and removes both buttons on expiry', async () => {
    expect.assertions(3);
    const special = episode();
    store.watching = { ...special, episode: { ...special.episode, title: null, season: 0, number: 0 } };
    const bar = mount(CheckinComponent);
    try {
      expect(bar.get('button.details').attributes('aria-label')).toBe('North — season 0 episode 0');
      await vi.advanceTimersByTimeAsync(3600000);
      expect(bar.findAll('button')).toHaveLength(0);
      expect(transport).not.toHaveBeenCalled();
    } finally {
      bar.unmount();
    }
  });
  it.each(['movie', 'episode'])('#256 keeps the named %s details action separate from cancellation', async kind => {
    expect.assertions(7);
    store.watching = kind === 'movie' ? movie() : episode();
    const bar = mount(CheckinComponent);
    try {
      const buttonsInBar = bar.findAll('button');
      expect(buttonsInBar).toHaveLength(2);
      expect(buttonsInBar[0].attributes('aria-label')).toContain(kind === 'movie' ? 'Moonrise' : 'Pilot');
      expect(buttonsInBar[1].attributes('aria-label')).toBe('cancel');
      await buttonsInBar[0].trigger('click', { shiftKey: true });
      expect(details).toHaveBeenCalledExactlyOnceWith(
        kind === 'movie' ? { type: kind, id: 42, force: true } : { type: kind, id: 42, force: true, showId: 31, seasonNumber: 1, episodeNumber: 1 },
      );
      expect(open).not.toHaveBeenCalled();
      await buttonsInBar[1].trigger('click');
      expect(open.mock.calls).toHaveLength(1);
      buttons().onNegativeClick();
      expect(details.mock.calls).toHaveLength(1);
    } finally {
      bar.unmount();
    }
  });
});
