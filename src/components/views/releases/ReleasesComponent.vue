<script lang="ts" setup>
import { onDeactivated, onScopeDispose, watch } from 'vue';

import type { ListScrollItem } from '~/models/list-scroll.model';

import FloatingButton from '~/components/common/buttons/FloatingButton.vue';
import CalendarStatus from '~/components/common/list/CalendarStatus.vue';
import ListScroll from '~/components/common/list/ListScroll.vue';
import { useListScroll } from '~/components/common/list/use-list-scroll';

import { usePanelItem } from '~/components/common/panel/use-panel-item';
import { Route } from '~/models/router.model';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useAppStateStoreRefs } from '~/stores/app-state.store';
import { useCalendar, useCenterButton } from '~/stores/composable/use-calendar';
import { useCalendarRoute } from '~/stores/composable/use-calendar-route';
import { useReleasesStore, useReleasesStoreRefs } from '~/stores/data/releases.store';
import { useExtensionSettingsStore } from '~/stores/settings/extension.store';
import { useI18n } from '~/utils/i18n.utils';
import { readWithDeadline } from '~/utils/read-deadline';

const i18n = useI18n('releases');

const { footerOpen } = useAppStateStoreRefs();

const { releases, loading, progress, failed, center, today, replacing } =
  useReleasesStoreRefs();
const { fetchReleases, syncDay } = useReleasesStore();

const list = useListScroll(releases, 'date');

const { getImageSettings } = useExtensionSettingsStore();
const imageSettings = getImageSettings(Route.Releases);

const { centerItem, centerIsToday, scrolledOut, recenterIcon, onScrollIntoOutOfView } =
  useCenterButton({ list, center, today });

const { listRef, onClick, onScrollTop, onScrollBottom, reload, refresh, retry } =
  useCalendar({
    list,
    centerItem,
    fetchData: fetchReleases,
    failed,
    replacing,
  });

const { run, onPendingScroll } = useCalendarRoute({
  edges: { start: onScrollTop, end: onScrollBottom },
  center,
  syncDay,
  replacing,
  rows: releases,
  loading,
  failed,
  reload,
  refresh,
});

const { onItemClick, currentRoute } = usePanelItem();
let selection: AbortController | undefined;

/** A delayed match must never open a panel for an obsolete click or route. */
function cancelLookup() {
  selection?.abort();
  selection = undefined;
}

// A new date, region or type changes the center. Old rows stay clickable until replacement finishes.
watch([currentRoute, center, replacing], cancelLookup, { flush: 'sync' });
onDeactivated(cancelLookup);
onScopeDispose(cancelLookup);

const onMovieClick = async ({
  item,
  force,
}: {
  item: ListScrollItem;
  force?: boolean;
}) => {
  cancelLookup();
  const controller = new AbortController();
  selection = controller;
  try {
    const id = await readWithDeadline(
      signal => TraktService.lookupMovie(item.id, force, signal),
      controller.signal,
      15000,
    );
    if (selection !== controller || id === undefined) return;
    await onItemClick({ item, id, force });
  } catch (error) {
    if (selection !== controller) return;
    NotificationService.error('Failed to find the movie on Trakt', error);
  } finally {
    if (selection === controller) selection = undefined;
  }
};
</script>

<template>
  <div class="container">
    <CalendarStatus
      v-if="failed || progress"
      :failed="failed"
      :progress="progress"
      :loading="loading"
      :empty="!list.length || !!list[0]?.loading"
      @retry="run(retry, failed)"
    />
    <ListScroll
      v-if="!failed || list.length"
      ref="listRef"
      :items="list"
      :loading="loading"
      :content-height="3"
      :backdrop="imageSettings.backdrop"
      :poster-type="imageSettings.type"
      hide-time
      overscroll="none"
      :scroll-into-view="centerItem ? [centerItem.key] : []"
      @on-item-click="onMovieClick"
      @on-scroll-into-view="e => onScrollIntoOutOfView(false, e.ref)"
      @on-scroll-out-of-view="e => onScrollIntoOutOfView(true, e.ref)"
      @on-pending-scroll="onPendingScroll"
      @on-scroll-top="run(onScrollTop, 'start')"
      @on-scroll-bottom="run(onScrollBottom, 'end')"
    />
    <FloatingButton
      :show="!footerOpen && scrolledOut && !!centerItem"
      :width="centerIsToday ? '2.5rem' : '3.5rem'"
      :icon="recenterIcon"
      @on-click="onClick"
    >
      {{ i18n(centerIsToday ? 'today' : 'recenter', 'common', 'button') }}
    </FloatingButton>
  </div>
</template>

<style lang="scss" scoped>
.container {
  position: relative;
  width: 100%;
  height: 100%;
}
</style>
