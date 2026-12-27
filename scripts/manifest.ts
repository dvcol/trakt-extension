import { Config as SimklConfig } from '@dvcol/simkl-http-client/config';
import { Config as TmdbConfig } from '@dvcol/tmdb-http-client/config';
import { Config as TraktConfig } from '@dvcol/trakt-http-client/config';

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
  dev: `http://localhost`,
} as const;

export const getExtensionPages = (_dev: boolean, _port: number) => {
  if (_dev) return `script-src 'self' http://localhost:${_port}; object-src 'self' http://localhost:${_port}`;
  return "script-src 'self'; object-src 'self'";
};

export const getHostPermissions = (_dev: boolean, _port: number) => {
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
  if (_dev) permissions.push(`${Endpoints.dev}:${_port}/*`);
  return permissions;
};
export type WebManifest = Manifest.WebExtensionManifest & {
  side_panel: Record<string, string>;
};

export const extensionIcon = 'icons/icon-512.png';

export const manifest: WebManifest = {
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
  host_permissions: getHostPermissions(isDev, port),
  content_security_policy: {
    // Adds localhost for vite hot reload
    extension_pages: getExtensionPages(isDev, port),
  },
};
