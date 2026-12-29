import { defineStore, storeToRefs } from 'pinia';
import { computed } from 'vue';

import { ErrorService } from '~/services/error.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useResourceSnapshots } from '~/stores/composable/use-resource-snapshots';

export const usePersonStore = defineStore('data.person', () => {
  const people = useResourceSnapshots({
    label: 'person',
    read: (id, options, signal) => TraktService.person(id, options.force, signal),
    notify: (error, id) => NotificationService.error(`Failed to fetch person '${id}'.`, error),
  });
  people.init();
  ErrorService.registerDictionary('person', people.errors);

  const fetchPerson = (id: string | number, force?: boolean) => people.load(String(id), { force });
  const getPersonLoading = (id: string | number) => computed(() => people.loading(String(id)));
  const getPerson = (id: string | number) => computed(() => people.get(String(id)));

  return {
    clearState: people.clear,
    fetchPerson,
    getPerson,
    getPersonLoading,
  };
});

export const usePersonStoreRefs = () => storeToRefs(usePersonStore());
