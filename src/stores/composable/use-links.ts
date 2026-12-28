import { createTab, tabs } from '@dvcol/web-extension-utils/chrome/tabs';

import { useLinksStore } from '~/stores/settings/links.store';

type OpenLinkOptions = { active?: boolean; current?: boolean };

/** Bind to the owning view at setup, then read its current preferences on each click. */
export function useOpenLink() {
  const links = useLinksStore();
  return (url?: string, { active = !links.openLinkInBackground, current = links.openLinkInActiveTab }: OpenLinkOptions = {}) => {
    if (!url) return;
    if (current && tabs?.update) return tabs.update({ url });
    return createTab({ url, active });
  };
}
