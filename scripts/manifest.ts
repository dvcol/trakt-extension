import { Config as SimklConfig } from '@dvcol/simkl-http-client/config';
import { Config as TmdbConfig } from '@dvcol/tmdb-http-client/config';
import { Config as TraktConfig } from '@dvcol/trakt-http-client/config';

// oxlint-disable-next-line import/no-relative-parent-imports -- The package manifest supplies the published title and version.
import pkg from '../package.json';

import { isDev, port } from './utils';

import type { Manifest } from 'webextension-polyfill';

const Endpoints = {
  Trakt: {
    Domain: TraktConfig.Website.Production,
    StagingDomain: TraktConfig.Website.Staging,
    SubDomain: 'https://*.trakt.tv',
    Api: TraktConfig.Endpoint.Production,
    StagingApi: TraktConfig.Endpoint.Staging,
  },
  Tmdb: {
    Api: TmdbConfig.Endpoint,
    Domain: TmdbConfig.Website,
  },
  Simkl: {
    Api: SimklConfig.Endpoint,
    Data: SimklConfig.Data,
    Domain: SimklConfig.Website,
  },
} as const;

const devOrigin = `http://localhost:${port}`;
const extensionPages = isDev ? `script-src 'self' ${devOrigin}; object-src 'self' ${devOrigin}` : "script-src 'self'; object-src 'self'";

/** Only unpacked development builds may load scripts from the local Vite server. */
function getHostPermissions(): Manifest.Permission[] {
  const permissions: Manifest.Permission[] = [
    `${Endpoints.Trakt.Domain}/*`,
    `${Endpoints.Trakt.SubDomain}/*`,
    `${Endpoints.Trakt.Api}/*`,
    `${Endpoints.Trakt.StagingApi}/*`,
    `${Endpoints.Tmdb.Api}/*`,
    `${Endpoints.Tmdb.Domain}/*`,
    `${Endpoints.Simkl.Api}/*`,
    `${Endpoints.Simkl.Data}/*`,
    `${Endpoints.Simkl.Domain}/*`,
  ];
  if (isDev) permissions.push(`${devOrigin}/*`);
  return permissions;
}

type WebManifest = Manifest.WebExtensionManifest & {
  side_panel: Record<string, string>;
};

const extensionIcon = 'icons/icon-512.png';

const manifest: WebManifest = {
  manifest_version: 3,
  name: pkg.title || pkg.name,
  version: pkg.version,
  description: pkg.description,
  default_locale: 'en',
  icons: {
    16: extensionIcon,
    48: extensionIcon,
    128: extensionIcon,
  },
  options_ui: {
    page: 'views/options/index.html',
    open_in_tab: true,
  },
  action: {
    default_title: pkg.title || pkg.name,
    default_icon: extensionIcon,
    default_popup: 'views/popup/index.html',
  },
  side_panel: {
    default_path: 'views/panel/index.html',
  },
  background: {
    service_worker: 'scripts/background.js',
    type: 'module',
  },
  permissions: ['storage', 'tabs', 'contextMenus', 'cookies', 'sidePanel'],
  web_accessible_resources: [
    {
      resources: ['/views/options/index.html'],
      matches: [
        `${Endpoints.Trakt.Api}/*`,
        `${Endpoints.Trakt.StagingApi}/*`,
        `${Endpoints.Trakt.Domain}/*`,
        `${Endpoints.Trakt.StagingDomain}/*`,
        `${Endpoints.Tmdb.Domain}/*`,
        `${Endpoints.Simkl.Domain}/*`,
      ],
    },
  ],
  host_permissions: getHostPermissions(),
  content_security_policy: {
    extension_pages: extensionPages,
  },
};

export { devOrigin, extensionIcon, manifest };
