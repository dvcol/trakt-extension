import { computed, type Ref, shallowRef, toRaw } from 'vue';

import { historyId, type HistoryPlay } from '~/models/history-page.model';
import { removalOutcome } from '~/models/history-removal.model';
import { NotificationService } from '~/services/notification.service';
import { ProfileChanged } from '~/services/trakt/profile-cache';
import { TraktService } from '~/services/trakt.service';
import { useActivityStore } from '~/stores/data/activity.store';
import { useI18n } from '~/utils/i18n.utils';

type HistoryView = {
  filtered: Readonly<Ref<HistoryPlay[]>>;
  history: Ref<HistoryPlay[]>;
  loading: Ref<boolean>;
  failed: Ref<boolean>;
  authenticated: Ref<boolean>;
  reload: () => Promise<boolean | undefined>;
};

/** Keep a destructive action bound to the displayed play, even if a different account reuses its ID. */
export function useHistoryRemoval(view: HistoryView) {
  const activity = useActivityStore();
  const editing = shallowRef<{ play: HistoryPlay }>();
  const byId = computed(() => new Map(view.filtered.value.map(play => [play.id, play])));
  const canRemoveViewing = computed(
    () => view.authenticated.value && !view.loading.value && !view.failed.value && !activity.evicted.history && !editing.value,
  );

  function viewing(id: string | number, source: unknown) {
    const play = byId.value.get(id);
    if (!play || toRaw(play) !== toRaw(source) || !historyId.safeParse(id).success) return;
    return play;
  }

  function cancel() {
    editing.value = undefined;
  }

  async function removeViewing(play: HistoryPlay, refresh: () => Promise<boolean>) {
    if (!canRemoveViewing.value || !viewing(play.id, play)) return;
    const request = { play };
    editing.value = request;
    const current = () => editing.value === request;
    // A peer can replace the selected page while this removal waits for quota.
    const revision = activity.historyRevision;
    const canSubmit = () => current() && activity.historyRevision === revision;
    const i18n = useI18n('common', 'notification');
    try {
      let result: unknown;
      try {
        result = await TraktService.remove.history({ ids: [play.id] }, canSubmit);
      } catch (error) {
        if (error instanceof ProfileChanged) return;
        // A lost receipt leaves the result unconfirmed. Reconcile from the provider below.
      }
      if (!current()) return;
      const outcome = removalOutcome(play, result);
      activity.evicted.progress = true;
      // Do not infer success from a missing row. A new range or page may simply exclude the selected play.
      const [pages, progress] = await Promise.allSettled([view.reload(), refresh()]);
      if (!current()) return;
      const reloaded = pages.status === 'fulfilled' && pages.value !== undefined;
      if (outcome === 'rejected') {
        NotificationService.message.warning(i18n('viewing_not_found'));
      } else if (
        outcome !== 'confirmed' ||
        !reloaded ||
        progress.status === 'rejected' ||
        !progress.value ||
        view.history.value.some(row => row.id === play.id)
      ) {
        NotificationService.message.warning(i18n('viewing_unconfirmed'));
      } else {
        NotificationService.message.success(i18n('viewing_removed'));
      }
    } finally {
      if (current()) cancel();
    }
  }

  return { viewing, canRemoveViewing, removing: computed(() => editing.value?.play.id), removeViewing, cancel };
}
