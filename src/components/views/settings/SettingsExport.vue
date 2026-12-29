<script lang="ts" setup>
import { NButton, NIcon, NProgress } from 'naive-ui';
import { computed, onDeactivated, onScopeDispose, reactive, watch } from 'vue';

import IconDownload from '~/components/icons/IconDownload.vue';
import IconLoadingDots from '~/components/icons/IconLoadingDots.vue';
import SettingsFormItem from '~/components/views/settings/SettingsFormItem.vue';
import {
  DefaultListId,
  isDefaultList,
  isNamedList,
  listKey,
  listLabel,
  type ListEntity,
  ListType,
} from '~/models/list.model';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useListsStoreRefs } from '~/stores/data/lists.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useI18n } from '~/utils/i18n.utils';

const i18n = useI18n('settings', 'export');
const { user, isAuthenticated } = useAuthSettingsStoreRefs();
const { lists } = useListsStoreRefs();
const history: ListEntity = {
  id: DefaultListId.History,
  type: ListType.History,
  name: 'history',
};

type ExportScope = { key: string; list: ListEntity; name: string; label: string };
type ExportJob = {
  controller: AbortController;
  phase: 'reading' | 'cancelling' | 'saving';
  progress?: { page: number; pageCount: number };
};

const jobs = reactive(new Map<string, ExportJob>());
const scopes = computed<ExportScope[]>(() => [
  {
    key: listKey(history),
    list: history,
    name: i18n('export_history_name'),
    label: i18n('export_history'),
  },
  ...lists.value.map(list => {
    const name = listLabel(list) ?? i18n(list.name, 'list');
    return { key: listKey(list), list, name, label: `${i18n('export_list')} ${name}` };
  }),
]);

/** A refresh can reorder lists, replace the viewer or revoke a collaboration while the file is open. */
function detach(key: string) {
  jobs.get(key)?.controller.abort();
  jobs.delete(key);
}

function stopAll() {
  jobs.forEach((_, key) => detach(key));
}

watch([user, isAuthenticated], stopAll, { flush: 'sync' });
watch(
  scopes,
  available => {
    const keys = new Set(available.map(scope => scope.key));
    jobs.forEach((_, key) => {
      if (!keys.has(key)) detach(key);
    });
  },
  { flush: 'sync' },
);
onDeactivated(stopAll);
onScopeDispose(stopAll);

const invalidName = /[\\/:*?"<>|\s]+/gu;

/** Include the list owner in shared file names. Titles, usernames and timestamps may contain path separators. */
function fileName({ list, name }: ExportScope) {
  const label = isDefaultList(list) ? list.name : list.type;
  let title = i18n(`export_${label}_name`);
  if (isNamedList(list)) title = `${title}_${name}`;
  const time = new Date()
    .toISOString()
    .slice(0, 19)
    .replace('T', '_')
    .replaceAll(':', '-');
  return `${title}_${user.value}_${time}.json`.replace(invalidName, '_').toLowerCase();
}

/** One handler owns each completion. Cancelling never starts a second wait or a success notification. */
async function toggle(scope: ExportScope) {
  const { key, list, name } = scope;
  const running = jobs.get(key);
  if (running) {
    if (running.phase !== 'reading') return;
    running.phase = 'cancelling';
    running.controller.abort();
    return;
  }
  const job = reactive<ExportJob>({
    controller: new AbortController(),
    phase: 'reading',
  });
  jobs.set(key, job);
  try {
    const result = await TraktService.export(list, {
      name: fileName(scope),
      signal: job.controller.signal,
      progress(page, pageCount) {
        job.progress = { page, pageCount };
      },
      committing() {
        job.phase = 'saving';
      },
    });
    if (jobs.get(key) !== job) return;
    if (result === 'cancelled') {
      NotificationService.message.warning(`${name} ${i18n('export_aborted')}`);
    } else {
      const keyName = result === 'download' ? 'export_download' : 'export_success';
      NotificationService.message.success(`${name} ${i18n(keyName)}`);
    }
  } catch (error) {
    if (jobs.get(key) !== job) return;
    if (job.controller.signal.aborted) {
      NotificationService.message.warning(`${name} ${i18n('export_aborted')}`);
    } else {
      NotificationService.error(`${name} ${i18n('export_failure')}`, error);
    }
  } finally {
    if (jobs.get(key) === job) jobs.delete(key);
  }
}

const rows = computed(() =>
  scopes.value.map(scope => {
    const job = jobs.get(scope.key);
    const progress = job?.progress;
    if (!progress?.pageCount) return { scope, job };
    const warning = [
      i18n('export_progress_1'),
      progress.page,
      i18n('export_progress_2'),
      progress.pageCount,
    ].join(' ');
    return {
      scope,
      job,
      warning,
      percentage: (progress.page / progress.pageCount) * 100,
    };
  }),
);
</script>

<template>
  <div class="cache-container">
    <SettingsFormItem
      v-for="{ scope, job, warning, percentage } in rows"
      :key="scope.key"
      :label="scope.label"
      :warning="warning"
      show-warning
    >
      <NButton
        class="export-button"
        :type="job ? 'error' : 'info'"
        secondary
        :disabled="!isAuthenticated || (job && job.phase !== 'reading')"
        @click="toggle(scope)"
      >
        <span>{{
          i18n(job ? 'export_cancel' : 'export_my_data', 'common', 'button')
        }}</span>
        <template #icon>
          <NIcon :component="job ? IconLoadingDots : IconDownload" />
        </template>
      </NButton>
      <NProgress
        v-if="percentage !== undefined"
        class="export-line"
        type="line"
        status="warning"
        :percentage="percentage"
        :show-indicator="false"
        :theme-overrides="{
          railHeight: 'var(--rail-height)',
        }"
      />
    </SettingsFormItem>
  </div>
</template>

<style lang="scss" scoped>
.cache-container {
  display: flex;
  flex-direction: column;
  gap: 1.5rem;
}

.export-button {
  i {
    margin-left: calc(0% - var(--n-icon-margin));
  }
}

.export-line {
  --rail-height: 2px;

  position: absolute;
  bottom: calc(var(--rail-height) * -1);
  border-radius: 0;
}
</style>
