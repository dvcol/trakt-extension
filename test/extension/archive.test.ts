import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { env } from 'node:process';
import { pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import manifest from '../../package.json';

import { run } from '../command';

import { inventory, readView } from './bundle';

import type { Bundle } from './bundle';

const archive = 'dist/trakt-extension.zip';
const worker = 'scripts/background.js';
const icon = 'icons/icon-512.png';
const catalog = '_locales/en/messages.json';
const views = ['options', 'panel', 'popup'];
const fixedFiles = new Set(['manifest.json', worker, icon, catalog, 'screenshot.png', 'chrome-store.png', 'chrome-store.svg']);
const outputPatterns = [
  /^views\/(?:options|panel|popup)\/index\.html$/u,
  /^scripts\/(?:options|panel|popup)-[\w-]+\.js$/u,
  /^chunks\/[\w.-]+\.chunk\.js$/u,
  /^assets\/[\w-]+\.(?:png|webp)$/u,
  /^styles\/[\w.-]+\.css$/u,
];

const productionManifest = {
  manifest_version: 3,
  name: manifest.title,
  description: manifest.description,
  version: manifest.version,
  default_locale: 'en',
  icons: { 16: icon, 48: icon, 128: icon },
  action: { default_title: manifest.title, default_popup: 'views/popup/index.html', default_icon: icon },
  options_ui: { page: 'views/options/index.html', open_in_tab: true },
  side_panel: { default_path: 'views/panel/index.html' },
  background: { service_worker: worker, type: 'module' },
  permissions: ['storage', 'tabs', 'contextMenus', 'sidePanel'],
  web_accessible_resources: [
    {
      resources: ['/views/options/index.html'],
      matches: [
        'https://auth.trakt.tv/*',
        'https://api.trakt.tv/*',
        'https://api-staging.trakt.tv/*',
        'https://trakt.tv/*',
        'https://staging.trakt.tv/*',
        'https://www.themoviedb.org/*',
        'https://simkl.com/*',
      ],
    },
  ],
  host_permissions: [
    'https://trakt.tv/*',
    'https://*.trakt.tv/*',
    'https://api.trakt.tv/*',
    'https://api-staging.trakt.tv/*',
    'https://api.themoviedb.org/*',
    'https://www.themoviedb.org/*',
    'https://api.simkl.com/*',
    'https://data.simkl.in/*',
    'https://simkl.com/*',
  ],
  content_security_policy: { extension_pages: "script-src 'self'; object-src 'self'" },
};

/** Reject unrecognized paths before extracting a freshly built archive. */
async function unpack(directory: string): Promise<Bundle> {
  const { stdout } = await run('unzip', ['-Z1', archive]);
  const entries = stdout.trimEnd().split('\n');
  const unexpected = entries.filter(file => !fixedFiles.has(file) && !outputPatterns.some(pattern => pattern.test(file)));
  if (unexpected.length > 0) throw new Error(`Unexpected extension files: ${unexpected.join(', ')}`);
  const files = new Set(entries);
  if (files.size !== entries.length) throw new Error('Duplicate extension files');
  await run('unzip', ['-q', archive, '-d', directory]);
  const pages = await Promise.all(views.map(async view => [view, await readView(directory, view)] as const));
  return { directory, files, views: new Map(pages) };
}

interface Handlers {
  installs: number;
  menus: number;
  messages: number;
  badges: unknown[][];
}

const requestId = 'current';

type SessionValues = Record<string, unknown>;

function badgeSession(): { get: (key: string) => SessionValues; set: (changes: SessionValues) => void } {
  const values: SessionValues = {
    'badge.request': { requests: [{ id: requestId, expires: Date.now() + 60_000 }] },
  };
  return {
    get: (key: string): SessionValues => ({ [key]: values[key] }),
    set: (changes: SessionValues): void => {
      Object.assign(values, changes);
    },
  };
}

/** Start the packaged worker in a DOM-free environment with Chrome's event APIs. */
async function startWorker(directory: string): Promise<Handlers> {
  const onInstalled = { addListener: vi.fn() };
  const onClicked = { addListener: vi.fn() };
  const setBadgeText = vi.fn();
  const listeners = new Set<(message: unknown) => Promise<void> | undefined>();
  const onMessage = { addListener: listeners.add.bind(listeners) };
  const storage = { local: {}, sync: {}, session: badgeSession() };
  vi.stubGlobal('chrome', { runtime: { id: 'test', onInstalled, onMessage }, contextMenus: { onClicked }, storage, action: { setBadgeText } });
  await import(pathToFileURL(path.join(directory, worker)).href);
  await Promise.all(
    [...listeners].map(async listener => {
      await listener({ type: 'other', payload: { text: 'wrong', requestId } });
      await listener({ type: 'badge-update', payload: { text: 'unclaimed' } });
      await listener({ type: 'badge-update', payload: { text: 'stale', requestId: 'old' } });
      await listener({ type: 'badge-update', payload: { text: '7', requestId } });
      await listener({ type: 'badge-update', payload: { text: 'replay', requestId } });
    }),
  );
  return {
    installs: onInstalled.addListener.mock.calls.length,
    menus: onClicked.addListener.mock.calls.length,
    messages: listeners.size,
    badges: setBadgeText.mock.calls,
  };
}

describe('packed Chrome extension', () => {
  let directory: string;
  let bundle: Bundle;
  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'trakt-extension-'));
    bundle = await unpack(directory);
  });
  afterAll(async () => {
    if (directory) await rm(directory, { force: true, recursive: true });
  });

  it('ships the release manifest, required files and production permissions at the root', async () => {
    expect.assertions(5);
    const packed: unknown = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
    expect(packed).toStrictEqual(productionManifest);
    expect([undefined, `refs/tags/v${manifest.version}`]).toContain(env.RELEASE_REF);
    expect([...fixedFiles].filter(file => !bundle.files.has(file))).toStrictEqual([]);
    const image = await readFile(path.join(directory, icon));
    expect(image.length).toBeGreaterThan(0);
    const locales: unknown = JSON.parse(await readFile(path.join(directory, catalog), 'utf8'));
    expect(locales).toMatchObject({ global__app_name: { message: 'Side Trakt' } });
  });

  it.each(views)('loads the correct module in the %s view', view => {
    expect.assertions(1);
    const source: unknown = expect.stringMatching(`^scripts/${view}-[a-zA-Z0-9_-]+\\.js$`);
    expect(bundle.views.get(view)?.scripts).toStrictEqual([{ type: 'module', source }]);
  });

  it('ships only the referenced modules, images, lazy styles and public files', async () => {
    expect.assertions(1);
    await expect(inventory(bundle, fixedFiles)).resolves.toStrictEqual({ missing: [], unexpected: [] });
  });

  it('registers Chrome handlers without a DOM and routes only a matching badge update', async () => {
    expect.assertions(1);
    try {
      await expect(startWorker(directory)).resolves.toStrictEqual({ installs: 2, menus: 1, messages: 4, badges: [[{ text: '7' }]] });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
