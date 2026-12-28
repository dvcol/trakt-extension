<script lang="ts" setup>
import { toSnakeCase } from '@dvcol/common-utils/common/string';
import { NButton, NSelect, NSwitch } from 'naive-ui';

import { ref } from 'vue';

import SettingsFormItem from '~/components/views/settings/SettingsFormItem.vue';
import { PollingIntervals } from '~/models/polling.model';
import { useWatchingStore, useWatchingStoreRefs } from '~/stores/data/watching.store';
import { useI18n } from '~/utils/i18n.utils';

const i18n = useI18n('settings', 'watching');

const { polling, override, overrideSaveFailed } = useWatchingStoreRefs();
const { retryOverride } = useWatchingStore();

const options = Object.entries(PollingIntervals).map(([key, value]) => ({
  label: i18n(toSnakeCase(key), 'common', 'polling', 'interval'),
  value,
}));

const container = ref();
</script>

<template>
  <div ref="container" class="watching-container">
    <!--  Polling  -->
    <SettingsFormItem :label="i18n('label_polling_interval')">
      <NSelect
        v-model:value="polling"
        class="form-select"
        :to="container"
        :options="options"
      />
    </SettingsFormItem>

    <!--  Override  -->
    <SettingsFormItem :label="i18n('label_override')">
      <NSwitch v-model:value="override" class="form-switch">
        <template #checked>{{ i18n('on', 'common', 'button') }}</template>
        <template #unchecked>{{ i18n('off', 'common', 'button') }}</template>
      </NSwitch>
    </SettingsFormItem>
    <div v-if="overrideSaveFailed" role="alert">
      {{ i18n('override_failed') }}
      <NButton size="small" @click="retryOverride">{{ i18n('save_off') }}</NButton>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.watching-container {
  display: flex;
  flex-direction: column;
  gap: 1.5rem;
}

.form-select {
  min-width: 10rem;
}

.form-switch {
  display: flex;
  flex: 1 1 auto;
  justify-content: center;
  min-width: 5rem;
  padding: 0 0.5rem;
  font-size: 0.75rem;
}
</style>
