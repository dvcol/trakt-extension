import { useDialog } from 'naive-ui';

import { computed, onActivated, onBeforeMount, onDeactivated, onScopeDispose, ref, watch } from 'vue';

import type { Ref } from 'vue';
import type { Watching, CheckinIds } from '~/models/watching.model';

import { isEpisodeOrMovie } from '~/models/list-scroll.model';
import { matchesViewing, viewingMatch, viewingTarget } from '~/models/watching.model';
import { NotificationService } from '~/services/notification.service';
import { useMovieStore } from '~/stores/data/movie.store';
import { useShowStore } from '~/stores/data/show.store';
import { useWatchingStore } from '~/stores/data/watching.store';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { useI18n } from '~/utils/i18n.utils';

export const isWatchingMovie = (watching: Watching): watching is Extract<Watching, { type: 'movie' }> => watching.type === 'movie';
export const isWatchingShow = (watching: Watching): watching is Extract<Watching, { type: 'episode' }> => watching.type === 'episode';

export const useWatchingProgress = (watching: Ref<Watching | undefined>) => {
  const active = ref(false);
  const now = ref(Date.now());
  const start = computed(() => watching.value && Date.parse(watching.value.started_at));
  const end = computed(() => watching.value && Date.parse(watching.value.expires_at));
  const duration = computed(() => {
    if (start.value === undefined || end.value === undefined) return 0;
    const seconds = (end.value - start.value) / 1000;
    return seconds > 0 ? seconds : 0;
  });
  const elapsed = computed(() => {
    if (!duration.value || start.value === undefined) return 0;
    return Math.min(duration.value, Math.max(0, (now.value - start.value) / 1000));
  });
  const progress = computed(() => (duration.value ? (elapsed.value / duration.value) * 100 : 0));

  function activate() {
    active.value = true;
  }
  onBeforeMount(activate);
  onActivated(activate);
  onDeactivated(() => {
    active.value = false;
  });

  // Polls can replace the record without changing its window. Only a visible panel needs a clock.
  watch(
    [active, start, end],
    ([mounted, from, until], _, onCleanup) => {
      if (!mounted || from === undefined || until === undefined || !(until > from)) return;
      let interval: ReturnType<typeof setInterval> | undefined;
      const tick = () => {
        now.value = Date.now();
        if (now.value >= until) clearInterval(interval);
      };
      const sync = () => {
        clearInterval(interval);
        if (document.hidden) return;
        tick();
        if (now.value < until) interval = setInterval(tick, 1000);
      };

      document.addEventListener('visibilitychange', sync);
      window.addEventListener('focus', sync);
      window.addEventListener('pageshow', sync);
      onCleanup(() => {
        clearInterval(interval);
        document.removeEventListener('visibilitychange', sync);
        window.removeEventListener('focus', sync);
        window.removeEventListener('pageshow', sync);
      });
      sync();
    },
    { flush: 'sync' },
  );

  return { elapsed, duration, progress };
};

export type CheckinQuery<T extends 'episode' | 'movie' = 'episode' | 'movie'> = {
  ids?: CheckinIds;
  type: T;
  showId?: string | number;
  seasonNumber?: number;
  episodeNumber?: number;
};

export const isEpisodeQuery = (query: CheckinQuery<'episode' | 'movie'>): query is CheckinQuery<'episode'> => query.type === 'episode';
export const isMovieQuery = (query: CheckinQuery<'episode' | 'movie'>): query is CheckinQuery<'movie'> => query.type === 'movie';

export const useCancelWatching = () => {
  const store = useWatchingStore();
  const auth = useAuthSettingsStore();
  const { fetchShowProgress } = useShowStore();
  const { fetchMovieWatched } = useMovieStore();

  const refreshProgress = async <T extends 'episode' | 'movie'>({ type, ids, showId }: CheckinQuery<T>) => {
    if (!isEpisodeOrMovie(type)) return;
    if (type === 'episode' && showId) return fetchShowProgress(showId.toString(), { force: true });
    if (type === 'movie' && ids?.trakt) return fetchMovieWatched(true);
  };

  const i18n = useI18n('watching');
  const dialog = useDialog();
  let dismiss: (() => void) | undefined;
  onScopeDispose(() => dismiss?.());

  /** Keep the guard active through any wait between a positive click and the actual DELETE. */
  const onCancel = async (query: CheckinQuery) => {
    if (!store.watching || !auth.isAuthenticated || store.loading || store.stale) return false;
    if (viewingMatch(store.watching, query) !== 'current') return false;
    const target = viewingTarget(store.watching);
    const account = auth.user;
    const owner = auth.sessionOwner();
    const ownsSession = () => owner() && auth.isAuthenticated;
    let stale = false;
    const current = () => !stale && ownsSession() && matchesViewing(target, store.watching);
    if (!current()) return false;
    dismiss?.();

    let close: (() => void) | undefined;
    function invalidate() {
      stale = true;
      close?.();
    }
    dismiss = invalidate;
    const stop = watch(current, invalidate, { flush: 'sync' });
    try {
      const confirmed = await new Promise<boolean>(resolve => {
        const prompt = dialog.error({
          title: i18n(`dialog_cancel_${target.action}`),
          content: i18n('dialog_cancel_content'),
          positiveText: i18n('yes', 'common', 'button'),
          negativeText: i18n('no', 'common', 'button'),
          bordered: false,
          style: {
            width: '20rem',
            background: 'var(--bg-black-80)',
            backdropFilter: 'blur(var(--bg-blur-4))',
            whiteSpace: 'pre-line',
          },
          positiveButtonProps: {
            quaternary: true,
            type: 'success',
            ghost: false,
            bordered: false,
          },
          negativeButtonProps: {
            quaternary: true,
            type: 'error',
            ghost: false,
            bordered: false,
          },
          closable: false,
          onPositiveClick: () => resolve(true),
          onNegativeClick: () => resolve(false),
          onMaskClick: () => resolve(false),
          onEsc: () => resolve(false),
          onAfterLeave: () => resolve(false),
        });
        close = () => {
          resolve(false);
          prompt.destroy();
        };
      });
      close = undefined;
      if (!confirmed || !current() || store.loading || store.stale) return false;
      const cancelled = await store.cancel({ account, target, ownsSession, current }, () =>
        refreshProgress({ type: target.type, ids: { trakt: target.id }, showId: target.showId }),
      );
      return cancelled && ownsSession();
    } finally {
      stop();
      if (dismiss === invalidate) dismiss = undefined;
    }
  };

  const onCheckin = async <T extends 'episode' | 'movie'>(query: CheckinQuery<T>, before?: () => void) => {
    if (!auth.isAuthenticated || store.loading || store.stale || viewingMatch(store.watching, query) === 'conflict') return false;
    if (!query.ids) return NotificationService.error(i18n('checkin_failed', 'watching'), new Error(`Missing ${query.type} id`));
    const current = auth.sessionOwner();
    const ids = { ...query.ids };
    const selected = { ...query, ids };
    before?.();
    if (!current()) return false;
    const saved = await store.checkin(selected.type === 'movie' ? { movie: { ids } } : { episode: { ids } }, undefined, () =>
      current() ? refreshProgress(selected) : Promise.resolve(),
    );
    return saved && current();
  };
  return { cancel: onCancel, checkin: onCheckin };
};
