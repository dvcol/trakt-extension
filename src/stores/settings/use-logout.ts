import { useRouter } from 'vue-router';

import { Route } from '~/models/router.model';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStore, useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';

import { useI18n } from '~/utils/i18n.utils';

export const useLogout = () => {
  const i18n = useI18n('navbar', 'settings');
  const router = useRouter();
  const { loading, user } = useAuthSettingsStoreRefs();
  const { setCurrentUser } = useAuthSettingsStore();

  const loadUser = async (account: string) => {
    if (loading.value) {
      NotificationService.message.warning(i18n('loading'));
      return;
    }
    try {
      await setCurrentUser(account);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      NotificationService.message.error(i18n('selection_failed'));
    }
  };

  const logout = async (account: string = user.value) => {
    try {
      await TraktService.logout(account);
      await TraktService.simkl.logout(account);
      await setCurrentUser();
    } catch {
      NotificationService.message.error(i18n('logout_failed'));
      return;
    }
    return router.push(Route.Login);
  };

  return { logout, loadUser };
};
