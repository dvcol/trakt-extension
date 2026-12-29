<script lang="ts" setup>
import { onActivated, onDeactivated, ref, watch } from 'vue';

import FloatingButton from '~/components/common/buttons/FloatingButton.vue';
import { useBackToTop } from '~/components/common/buttons/use-back-to-top';
import ListButtons from '~/components/common/list/ListButtons.vue';
import ListScroll from '~/components/common/list/ListScroll.vue';
import { usePanelItem } from '~/components/common/panel/use-panel-item';
import { isListItemType } from '~/models/list.model';
import { Route } from '~/models/router.model';
import { useAppStateStoreRefs } from '~/stores/app-state.store';
import { usePlaybackRefresh } from '~/stores/composable/use-playback-refresh';
import { useActivityStore } from '~/stores/data/activity.store';
import { useProgressStore, useProgressStoreRefs } from '~/stores/data/progress.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useExtensionSettingsStore } from '~/stores/settings/extension.store';
import { useI18n } from '~/utils/i18n.utils';

const i18n = useI18n('progress');

const { footerOpen, panelOpen, panelDirty } = useAppStateStoreRefs();

const { progress, loading } = useProgressStoreRefs();
const { fetchProgress } = useProgressStore();

const { scrolled, listRef, onClick } = useBackToTop();
const { onItemClick } = usePanelItem();

const { getImageSettings } = useExtensionSettingsStore();
const imageSettings = getImageSettings(Route.Progress);
const { getEvicted } = useActivityStore();
const { isAuthenticated, user } = useAuthSettingsStoreRefs();
const active = ref(true);

onActivated(() => {
  active.value = true;
});
onDeactivated(() => {
  active.value = false;
});

// A profile switch selects the account before its saved session is ready.
watch(
  [active, isAuthenticated, user],
  ([visible, signedIn]) => {
    if (visible && signedIn) return fetchProgress();
  },
  { immediate: true },
);

watch(panelOpen, open => {
  if (active.value && !open && panelDirty.value) return fetchProgress();
});
watch(getEvicted(Route.Progress), evicted => {
  if (active.value && evicted && !scrolled.value) return fetchProgress();
});

usePlaybackRefresh({ refresh: fetchProgress, scrolled, panelOpen });
</script>

<template>
  <div class="container">
    <ListScroll
      ref="listRef"
      :loading="loading"
      :items="progress"
      :backdrop="imageSettings.backdrop"
      :poster-type="imageSettings.type"
      hide-date
      show-progress
      show-watching
      show-collected
      show-tag-loader
      @on-scroll="scrolled = true"
      @on-scroll-top="scrolled = false"
      @on-item-click="onItemClick"
    >
      <template #buttons="{ open, item, loading: itemLoading }">
        <ListButtons
          v-if="isListItemType(item?.type)"
          :disabled="!open"
          :loading="itemLoading"
          :item="item"
          :route="Route.Progress"
        />
      </template>
    </ListScroll>

    <FloatingButton :show="!footerOpen && scrolled" @on-click="onClick">
      {{ i18n('back_to_top', 'common', 'button') }}
    </FloatingButton>
  </div>
</template>

<style lang="scss" scoped>
.container {
  width: 100%;
  height: 100%;
}
</style>
