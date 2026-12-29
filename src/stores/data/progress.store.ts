import { CacheRetention } from '@dvcol/common-utils/common/cache';
import { defineStore, storeToRefs } from 'pinia';
import { onScopeDispose, ref, type Ref, watch } from 'vue';

import type { ListScrollItem, ListScrollItemMeta, ListScrollSourceItem } from '~/models/list-scroll.model';

import { getContentLink, getTags } from '~/components/common/list/use-list-scroll';
import { episodeIndex } from '~/models/media-summary.model';
import { type ProgressItem } from '~/models/progress.model';
import { NotificationService } from '~/services/notification.service';
import { ProfileChanged } from '~/services/trakt/profile-cache';
import { SnapshotInvalidated } from '~/services/trakt/profile-snapshots';
import { TraktService } from '~/services/trakt.service';
import { useActivityStore } from '~/stores/data/activity.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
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

export const progressToListItem = (progress: ProgressItem, index: number): ProgressListItem => {
  const { showTitle: series, episodeId, showId, poster } = progress;
  const title = progress.episodeTitle || series;
  const season = episodeIndex(progress.seasonNumber) ? progress.seasonNumber : undefined;
  const number = episodeIndex(progress.episodeNumber) ? progress.episodeNumber : undefined;

  const episode =
    episodeId && season !== undefined && number !== undefined
      ? {
          ids: { trakt: episodeId },
          title,
          season,
          number,
          episode_type: progress.episodeTypeLabel,
          first_aired: progress.firstAired,
          runtime: progress.runtime,
        }
      : undefined;
  const show = showId ? { ids: { trakt: showId }, title: series } : undefined;

  const id = episodeId ?? showId ?? series;
  const meta = {
    source: progress,
    episode,
    show,
    ids: {
      show: show?.ids,
      episode: episodeId ? { trakt: episodeId } : undefined,
    },
    number: { season, episode: number },
  };
  const type = 'episode';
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
  const items = await TraktService.progress.upNext();
  return items.map<ProgressListItem>(progressToListItem);
};

export const useProgressStore = defineStore('data.progress', () => {
  const loading = ref(false);
  const progress: Ref<ProgressListItem[]> = ref([]);
  const loadingPlaceholder = useLoadingPlaceholder<ProgressListItem>(ref(10));
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const { evicted } = useActivityStore();
  let pending: { clearLoading?: () => void } | undefined;

  const clearState = () => {
    pending?.clearLoading?.();
    pending = undefined;
    loading.value = false;
    progress.value = [];
  };
  watch([user, isAuthenticated], clearState, { flush: 'sync' });
  onScopeDispose(clearState);

  const fetchProgress = async () => {
    if (pending || !isAuthenticated.value) return;
    const request = progress.value.length ? {} : debounceLoading(progress, loadingPlaceholder, { clear: true });
    pending = request;
    loading.value = true;
    try {
      const rows = await fetchProgressData();
      if (pending !== request) return;
      progress.value = rows;
      evicted.progress = false;
    } catch (error) {
      if (pending !== request) return;
      if (pending.clearLoading || error instanceof ProfileChanged) progress.value = [];
      if (error instanceof ProfileChanged || error instanceof SnapshotInvalidated) return;
      NotificationService.error('Failed to fetch progress', new Error('Up Next is unavailable'));
    } finally {
      if (pending === request) {
        pending.clearLoading?.();
        pending = undefined;
        loading.value = false;
      }
    }
  };

  return { loading, progress, fetchProgress, clearState };
});

export const useProgressStoreRefs = () => storeToRefs(useProgressStore());
