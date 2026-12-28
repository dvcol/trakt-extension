import { CacheRetention } from '@dvcol/common-utils/common/cache';
import { defineStore, storeToRefs } from 'pinia';
import { ref, type Ref } from 'vue';

import type { ListScrollItem, ListScrollItemMeta, ListScrollSourceItem } from '~/models/list-scroll.model';

import { getContentLink, getTags } from '~/components/common/list/use-list-scroll';
import { episodeIndex } from '~/models/media-summary.model';
import { type ProgressItem } from '~/models/progress.model';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { ProfileChanged } from '~/services/trakt/profile-cache';
import { SnapshotInvalidated } from '~/services/trakt/profile-snapshots';
import { TraktService } from '~/services/trakt.service';
import { useActivityStore } from '~/stores/data/activity.store';
import { debounceLoading, useLoadingPlaceholder } from '~/utils/store.utils';

export type ProgressListItem = Omit<
  ListScrollItem<
    ListScrollItemMeta<{
      episode: ListScrollSourceItem['episode'];
      show: ListScrollSourceItem['show'];
    }>
  >,
  'posterRef' | 'progressRef'
>;

const titleRegex = /(.*)\s\d+x\d+\s"([^"]+)"/;

/** On Deck uses HTML attributes. Empty strings, exponents and fractions are not episode numbers. */
function decimal(value?: string) {
  const digits = value?.trim();
  if (!digits || !/^\d+$/u.test(digits)) return;
  const parsed = Number(digits);
  if (episodeIndex(parsed)) return parsed;
}

export const progressToListItem = (progress: ProgressItem, index: number): ProgressListItem => {
  const match = titleRegex.exec(progress.fullTitle);
  const title = match ? match[2] : progress.fullTitle;
  const series = match ? match[1] : progress.fullTitle;
  const season = decimal(progress.seasonNumber);
  const number = decimal(progress.episodeNumber);
  const episodeId = decimal(progress.episodeId) || undefined;
  const seasonId = decimal(progress.seasonId) || undefined;
  const showId = decimal(progress.showId) || undefined;

  const episode =
    episodeId && season !== undefined && number !== undefined
      ? {
          ids: { trakt: episodeId },
          title,
          season,
          number,
          episode_type: progress.episodeTypeLabel,
          first_aired: progress.firstAired,
          runtime: decimal(progress.runtime),
        }
      : undefined;
  const show = showId ? { ids: { trakt: showId }, title: series } : undefined;

  const poster = progress.fanart ?? progress.screenshot;
  const id = episodeId ?? seasonId ?? showId ?? progress.fullTitle;
  const meta = {
    source: progress,
    episode,
    show,
    ids: {
      show: show?.ids,
      season: seasonId ? { trakt: seasonId } : undefined,
      episode: episodeId ? { trakt: episodeId } : undefined,
    },
    number: { season, episode: number },
  };
  const { type } = progress;
  const aired = progress.firstAired ? new Date(progress.firstAired) : undefined;

  return {
    id,
    index,
    key: `${index}-${id}`,
    title,
    content: series,
    contentLink: getContentLink({ show, type }),
    poster,
    getProgressQuery: showId
      ? () => ({
          id: showId,
          cacheOptions: {
            retention: CacheRetention.Day,
          },
        })
      : undefined,
    date: aired && Number.isFinite(aired.getTime()) ? { current: aired } : undefined,
    type,
    meta,
    tags: getTags({ episode, show }, { type, title, content: series, meta }),
  };
};

export const fetchProgressData = async (): Promise<ProgressListItem[]> => {
  const items = await TraktService.progress.onDeck();
  return items.map<ProgressListItem>(progressToListItem);
};

export const useProgressStore = defineStore('data.progress', () => {
  const firstLoad = ref(true);
  const loading = ref(true);
  const progress: Ref<ProgressListItem[]> = ref([]);
  const loggedOut = ref(false);

  const clearState = () => {
    progress.value = [];
  };

  const loadingPlaceholder = useLoadingPlaceholder<ProgressListItem>(ref(10));

  const { evicted } = useActivityStore();
  const fetchProgress = async () => {
    if (!firstLoad.value && loading.value) {
      Logger.warn('Already fetching list');
      return;
    }
    if (firstLoad.value) firstLoad.value = false;

    Logger.debug('Fetching progress');
    loading.value = true;
    const placeholder = progress.value.length ? undefined : debounceLoading(progress, loadingPlaceholder, { clear: true });
    try {
      progress.value = await fetchProgressData();
      loggedOut.value = false;
      evicted.progress = false;
    } catch (error) {
      if (error instanceof ProfileChanged || error instanceof SnapshotInvalidated) {
        if (error instanceof ProfileChanged || placeholder) progress.value = [];
        return;
      }
      progress.value = [];

      if (error instanceof Response && error.status === 401) {
        Logger.warn('User is not logged in', error);
        loggedOut.value = true;
        return;
      }

      Logger.error(error);
      NotificationService.error('Failed to fetch progress', error);
      throw error;
    } finally {
      placeholder?.clearLoading();
      loading.value = false;
    }
  };

  return { loading, progress, fetchProgress, clearState, loggedOut };
});

export const useProgressStoreRefs = () => storeToRefs(useProgressStore());
