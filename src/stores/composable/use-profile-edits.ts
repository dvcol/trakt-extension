import { watch, type Ref } from 'vue';

import { observeProfileEdits } from '~/services/trakt/profile-edits';
import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';

/** A listener belongs to the current signed-in account and must stop with its store. */
export function useProfileEdits(ready: Ref<boolean>, changed: (key: string) => void) {
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  watch(
    [user, isAuthenticated, ready],
    ([account, signedIn, initialized], _previous, onCleanup) => {
      if (!initialized || !signedIn) return;
      const stop = observeProfileEdits({ account, isStaging: TraktService.isStaging }, changed);
      if (stop) onCleanup(stop);
    },
    { flush: 'sync' },
  );
}
