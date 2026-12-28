import { watch } from 'vue';

import type { TraktRatingTypes } from '@dvcol/trakt-http-client/models';
import type { RatingQuery } from '~/models/public-rating.model';

import { Logger } from '~/services/logger.service';
import { useRatingsStore } from '~/stores/data/ratings.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';

type PanelTarget = { type: TraktRatingTypes; query: RatingQuery };

/** A mounted panel may have lost its first read when the previous profile stopped. */
export function usePublicRating(target: () => PanelTarget | undefined) {
  const store = useRatingsStore();
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  function load(item?: PanelTarget) {
    if (!item) return;
    store.fetchRating(item.type, item.query).catch(() => Logger.debug('Public rating unavailable'));
  }
  watch(target, load, { immediate: true });
  watch([user, isAuthenticated], () => {
    if (!isAuthenticated.value) return;
    const item = target();
    if (item && !store.getRating(item.type, item.query)) load(item);
  });
}
