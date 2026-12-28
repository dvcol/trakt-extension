import { CacheRetention } from '@dvcol/common-utils/common/cache';
import { defineStore, storeToRefs } from 'pinia';
import { ref, type Ref } from 'vue';

import type { ListScrollItem, ListScrollItemMeta, ListScrollSourceItem } from '~/models/list-scroll.model';

import { getContent, getContentLink, getTags, getTitle } from '~/components/common/list/use-list-scroll';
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

export const progressToListItem = (progress: ProgressItem, index: number): ProgressListItem => {
  const match = titleRegex.exec(progress.fullTitle);

  const episode: ListScrollSourceItem['episode'] = {
    ids: {
      trakt: Number(progress.episodeId),
    },
    title: match ? match[2] : progress.fullTitle,
    season: Number(progress.seasonNumber),
    number: Number(progress.episodeNumber),
    episode_type: progress.episodeTypeLabel,
    first_aired: progress.firstAired,
    runtime: Number(progress.runtime),
  };

  const show: ListScrollSourceItem['show'] = {
    ids: {
      trakt: Number(progress.showId),
    },
    title: match ? match[1] : progress.fullTitle,
  };

  const poster = progress.fanart ?? progress.screenshot;

  const id = Number(progress.episodeId ?? progress.seasonId ?? progress.showId);
  const title = getTitle({ show, episode });
  const meta = {
    source: progress,
    episode,
    show,
    ids: {
      show: { trakt: progress.showId ? Number(progress.showId) : undefined },
      season: { trakt: progress.seasonId ? Number(progress.seasonId) : undefined },
      episode: { trakt: progress.episodeId ? Number(progress.episodeId) : undefined },
    },
    number: {
      season: progress.seasonNumber?.trim() ? episode.season : undefined,
      episode: progress.episodeNumber?.trim() ? episode.number : undefined,
    },
  };
  const { type } = progress;
  const aired = progress.firstAired ? new Date(progress.firstAired) : undefined;

  return {
    id,
    index,
    key: `${index}-${id}`,
    title,
    content: getContent({ show, episode }),
    contentLink: getContentLink({ show, type }),
    poster,
    getProgressQuery: () => ({
      id: show?.ids?.trakt,
      cacheOptions: {
        retention: CacheRetention.Day,
      },
    }),
    date: aired && Number.isFinite(aired.getTime()) ? { current: aired } : undefined,
    type,
    meta,
    tags: getTags({ episode, show }, { id, type, title, meta }),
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
