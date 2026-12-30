<script lang="ts" setup>
import FloatingButton from '~/components/common/buttons/FloatingButton.vue';
import CalendarStatus from '~/components/common/list/CalendarStatus.vue';
import ListButtons from '~/components/common/list/ListButtons.vue';
import ListScroll from '~/components/common/list/ListScroll.vue';
import { useListScroll } from '~/components/common/list/use-list-scroll';
import { usePanelItem } from '~/components/common/panel/use-panel-item';
import { isListItemType } from '~/models/list.model';
import { Route } from '~/models/router.model';
import { useAppStateStoreRefs } from '~/stores/app-state.store';
import { useCalendar, useCenterButton } from '~/stores/composable/use-calendar';
import { useCalendarRoute } from '~/stores/composable/use-calendar-route';
import { useCalendarStore, useCalendarStoreRefs } from '~/stores/data/calendar.store';
import { useExtensionSettingsStore } from '~/stores/settings/extension.store';
import { useI18n } from '~/utils/i18n.utils';

const i18n = useI18n('calendar');

const { footerOpen } = useAppStateStoreRefs();

const {
  loading,
  progress,
  failed,
  filter,
  center,
  today,
  replacing,
  filteredCalendar,
  invalidation,
  waitingForActivity,
} = useCalendarStoreRefs();
const { fetchCalendar, syncDay } = useCalendarStore();

const list = useListScroll(filteredCalendar, 'date');

const { centerItem, centerIsToday, scrolledOut, recenterIcon, onScrollIntoOutOfView } =
  useCenterButton({ list, center, today });

const { listRef, onClick, onScrollTop, onScrollBottom, reload, refresh, retry } =
  useCalendar({
    list,
    centerItem,
    fetchData: fetchCalendar,
    failed,
    filter,
    replacing,
  });

const { getImageSettings } = useExtensionSettingsStore();
const imageSettings = getImageSettings(Route.Calendar);

const { run, onPendingScroll } = useCalendarRoute({
  edges: { start: onScrollTop, end: onScrollBottom },
  center,
  syncDay,
  replacing,
  rows: filteredCalendar,
  filter,
  loading,
  failed,
  reload,
  refresh,
  invalidation,
  waitingForActivity,
  scrolledOut,
});

const { onItemClick } = usePanelItem();
</script>

<template>
  <div class="container">
    <CalendarStatus
      v-if="failed || progress"
      :failed="failed"
      :progress="progress"
      :loading="loading"
      :empty="!list.length || !!list[0]?.loading"
      :filtered="!!filter"
      @retry="run(retry, failed)"
    />
    <ListScroll
      v-if="!failed || list.length"
      ref="listRef"
      :items="list"
      :loading="loading"
      :backdrop="imageSettings.backdrop"
      :poster-type="imageSettings.type"
      show-played
      show-watching
      show-collected
      show-tag-loader
      overscroll="none"
      :scroll-into-view="centerItem ? [centerItem.key] : []"
      @on-item-click="onItemClick"
      @on-scroll-into-view="e => onScrollIntoOutOfView(false, e.ref)"
      @on-scroll-out-of-view="e => onScrollIntoOutOfView(true, e.ref)"
      @on-pending-scroll="onPendingScroll"
      @on-scroll-top="run(onScrollTop, 'start')"
      @on-scroll-bottom="run(onScrollBottom, 'end')"
    >
      <template #buttons="{ open, item, loading: itemLoading }">
        <ListButtons
          v-if="isListItemType(item?.type)"
          :disabled="!open"
          :loading="itemLoading"
          :item="item"
          :route="Route.Calendar"
        />
      </template>
    </ListScroll>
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
