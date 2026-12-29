import { DateUtils, dayOfTheWeek } from '@dvcol/common-utils/common/date';
import { defineStore, storeToRefs } from 'pinia';
import { computed, onScopeDispose, ref, watch } from 'vue';

import type { CalendarItem } from '~/stores/composable/use-calendar';
import type { ProgressListItem } from '~/stores/data/progress.store';

import { dayKey } from '~/models/calendar-day.model';
import { ListScrollItemType } from '~/models/list-scroll.model';
import { episodeIndex } from '~/models/media-summary.model';
import { type BadgeUpdatePayload, MessageType } from '~/models/message/message-type.model';

import { claimBadge, ownsBadge } from '~/services/badge-request';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { spaceDate } from '~/stores/composable/use-calendar';
import { fetchCalendarData } from '~/stores/data/calendar.store';
import { fetchProgressData } from '~/stores/data/progress.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useExtensionSettingsStoreRefs } from '~/stores/settings/extension.store';
import { BrandColors, Colors } from '~/styles/colors.style';
import { sendMessage } from '~/utils/browser/browser-message.utils';
import { storage } from '~/utils/browser/browser-storage.utils';
import { readWithDeadline } from '~/utils/read-deadline';

const EMPTY_BADGE = { text: '', title: '' };
const BADGE_TIMEOUT = 15000;

const getBadgeText = (items?: CalendarItem[] | ProgressListItem[]) => {
  const _items = items?.filter(item => item.type !== ListScrollItemType.Placeholder);
  if (!_items?.length) return '';
  if (_items.length > 99) return '99+';
  return _items.length.toString();
};

const getSeasonEpisode = (item?: { season?: number; number?: number }) => {
  if (!episodeIndex(item?.season) || !episodeIndex(item?.number)) return;
  const season = item.season.toString().padStart(2, '0');
  const episode = item.number.toString().padStart(2, '0');
  return `s${season}e${episode}`;
};

const getEpisodeLine = (item: { show?: { title: string }; episode?: { season?: number; number?: number; title?: string } }) => {
  if (!item.show?.title) return;
  const seasonEpisode = getSeasonEpisode(item.episode);
  let text = `show  |  ${item.show.title}`;
  if (seasonEpisode) text += ` - ${seasonEpisode}`;
  if (item.episode?.title) text += ` - ${item.episode.title}`;
  return text;
};

const calendarBadge = async (startDate = DateUtils.previous(1), days = 8) => {
  const items: CalendarItem[] = await fetchCalendarData({ start_date: dayKey(startDate), days });

  if (!items?.length) return EMPTY_BADGE;
  const spaced = spaceDate(items, { startDate, endDate: DateUtils.next(days - 1, startDate), days });

  // reduce to week record indexed by day of the week
  const week = spaced.reduce(
    (acc, item) => {
      const day = dayKey(item.date);
      if (!acc[day]) acc[day] = [];
      acc[day].push(item);
      return acc;
    },
    {} as Record<string, CalendarItem[]>,
  );

  const today = dayKey(new Date());
  const text = getBadgeText(week[today]);
  const title = [
    'Calendar',
    ...Object.entries(week).map(([_day, _items]) =>
      [
        `${_day} - ${today === _day ? 'Today' : dayOfTheWeek(_items[0].date)}\n`,
        ..._items
          .map(item => {
            if (item.type === ListScrollItemType.Placeholder) return '—';
            if ('show' in item && item.show) return getEpisodeLine(item);
            if ('movie' in item && item.movie) return `movie |  ${item.movie.title}`;
            return undefined;
          })
          .filter(Boolean),
      ].join('\n'),
    ),
  ];
  return { text, title: title.join('\n\n'), color: Colors.white, backgroundColor: BrandColors.traktDark };
};

const progressBadge = async () => {
  const items = await fetchProgressData();
  if (!items?.length) return EMPTY_BADGE;
  const text = getBadgeText(items);
  const title = [
    'Progress',
    items
      .map(item => {
        if (item.type === ListScrollItemType.Placeholder) return '—';
        if (item.type === 'episode' && item.meta)
          return getEpisodeLine({
            show: { title: item.content ?? item.meta.show?.title ?? item.title ?? '' },
            episode: { season: item.meta.number?.season, number: item.meta.number?.episode },
          });
        if (item.type === 'show') return `show  |  ${item.title}`;
        if (item.type === 'movie') return `movie |  ${item.title}`;
        return undefined;
      })
      .filter(Boolean)
      .join('\n'),
  ];

  return { text, title: title.join('\n\n'), color: Colors.white, backgroundColor: BrandColors.traktDark };
};

export const BadgeMode = {
  Calendar: 'calendar',
  Progress: 'progress',
} as const;

type BadgeStoreState = {
  enableBadge: boolean;
  badgeMode: BadgeModes;
};
export type BadgeModes = (typeof BadgeMode)[keyof typeof BadgeMode];

const BadgeStoreConstants = {
  Store: 'settings.badge',
} as const;

export const useBadgeStore = defineStore(BadgeStoreConstants.Store, () => {
  const enableBadge = ref(false);
  const badgeMode = ref<BadgeModes>(BadgeMode.Calendar);

  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const { isProgressEnabled } = useExtensionSettingsStoreRefs();

  const saveState = () =>
    storage.sync.set<BadgeStoreState>(BadgeStoreConstants.Store, {
      enableBadge: enableBadge.value,
      badgeMode: badgeMode.value,
    });

  let lifetime: AbortController | undefined;
  let revision = 0;
  function applySettings(settings?: BadgeStoreState) {
    revision += 1;
    enableBadge.value = settings?.enableBadge === true;
    badgeMode.value = settings?.badgeMode === BadgeMode.Progress && isProgressEnabled.value ? BadgeMode.Progress : BadgeMode.Calendar;
  }

  async function restoreState(signal?: AbortSignal) {
    const started = revision;
    const restored = await storage.sync.get<BadgeStoreState>(BadgeStoreConstants.Store);
    if (!signal?.aborted && started === revision) applySettings(restored);
  }

  async function updateBadge(signal: AbortSignal, changed: boolean) {
    const enabled = enableBadge.value && isAuthenticated.value;
    const scope = JSON.stringify([user.value, badgeMode.value]);
    // A disable or logout must clear the toolbar even if its popup closes immediately.
    const claim = claimBadge(enabled ? { scope, signal } : undefined);
    const reservation = claim && (await claim);
    const requestId = reservation?.requestId;
    async function publish(payload: BadgeUpdatePayload, id = requestId) {
      if (id && !(await ownsBadge(id))) return;
      if (id === requestId && enabled && signal.aborted) return;
      await sendMessage({ type: MessageType.BadgeUpdate, payload: { ...payload, requestId: id } });
    }
    if (!enabled) return publish(EMPTY_BADGE);
    if (reservation?.clearId || (!reservation && changed)) await publish(EMPTY_BADGE, reservation?.clearId);
    if (signal.aborted) return;
    const read = badgeMode.value === BadgeMode.Progress ? progressBadge : calendarBadge;
    try {
      const payload = await readWithDeadline(() => read(), signal, BADGE_TIMEOUT);
      await publish(payload);
    } catch (error) {
      if (signal.aborted || (requestId && !(await ownsBadge(requestId)))) return;
      await publish(EMPTY_BADGE);
      if (!signal.aborted) NotificationService.error('Failed to get badge data', error);
    }
  }

  onScopeDispose(() => lifetime?.abort());

  async function initBadgeStore(signal?: AbortSignal) {
    lifetime?.abort();
    if (signal?.aborted) return;
    const active = new AbortController();
    lifetime = active;
    const stop = () => active.abort();
    signal?.addEventListener('abort', stop, { once: true });
    active.signal.addEventListener('abort', () => signal?.removeEventListener('abort', stop), { once: true });
    const stopSettings = storage.sync.listen<BadgeStoreState>(changes => {
      const change = changes[BadgeStoreConstants.Store];
      if (change && !active.signal.aborted) applySettings(change.newValue);
    });
    active.signal.addEventListener('abort', stopSettings, { once: true });
    try {
      await restoreState(active.signal);
    } catch (error) {
      stop();
      throw error;
    }
    if (active.signal.aborted) return;

    const stopMode = watch(
      isProgressEnabled,
      enabled => {
        if (enabled || badgeMode.value !== BadgeMode.Progress) return;
        badgeMode.value = BadgeMode.Calendar;
        saveState().catch(err => Logger.error('Failed to save badge mode extension settings', { value: badgeMode.value, err }));
      },
      { flush: 'sync' },
    );

    const stopUpdate = watch(
      [user, isAuthenticated, enableBadge, badgeMode],
      (_current, previous, cleanup) => {
        const request = new AbortController();
        cleanup(() => request.abort());
        updateBadge(request.signal, previous.length > 0).catch(error => {
          if (!request.signal.aborted) Logger.error('Failed to update the toolbar badge', error);
        });
      },
      { immediate: true, flush: 'sync' },
    );

    active.signal.addEventListener(
      'abort',
      () => {
        stopUpdate();
        stopMode();
      },
      { once: true },
    );
  }

  return {
    saveState,
    restoreState,
    initBadgeStore,
    enableBadge: computed({
      get: () => enableBadge.value,
      set: (value: boolean) => {
        revision += 1;
        enableBadge.value = value;
        saveState().catch(err => Logger.error('Failed to save enable badge extension settings', { value, err }));
      },
    }),
    badgeMode: computed({
      get: () => badgeMode.value,
      set: (value: BadgeModes) => {
        revision += 1;
        badgeMode.value = value === BadgeMode.Progress && isProgressEnabled.value ? value : BadgeMode.Calendar;
        saveState().catch(err => Logger.error('Failed to save badge mode extension settings', { value, err }));
      },
    }),
  };
});

export const useBadgeStoreRefs = () => storeToRefs(useBadgeStore());
