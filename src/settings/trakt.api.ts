import { chromeRuntimeId } from '@dvcol/web-extension-utils/chrome/runtime';

import { WebConfig } from '~/settings/web.config';

export const productionOrigin = 'https://api.trakt.tv';

/** Keep the extension callback and the installed PWA path aligned with their registered redirects. */
function redirectUri() {
  if (chromeRuntimeId) return `chrome-extension://${chromeRuntimeId}/views/options/index.html`;
  return new URL(window.location.pathname, window.location.origin).href.replace(/\/$/u, '');
}

export const traktClientSettings = {
  client_id: import.meta.env.VITE_TRAKT_PRODUCTION_ID,
  redirect_uri: redirectUri(),
  endpoint: productionOrigin,
  corsProxy: chromeRuntimeId ? undefined : WebConfig.CorsProxy,
  corsPrefix: chromeRuntimeId ? undefined : WebConfig.CorsPrefix.ApiTrakt,
};
