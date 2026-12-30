import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import { catalogUrl } from '../../scripts/catalog';

import type { Mock } from 'vitest';

interface CacheEntry {
  url: string;
  revision: string | null;
}

interface WorkerRun {
  entries: CacheEntry[];
  dependencies: string[];
  skipWaiting: Mock;
  clientsClaim: Mock;
  createHandlerBoundToURL: Mock;
  registerRoute: Mock;
}

const scope = '/trakt-extension/';
const requiredAsset = /^(?:assets|chunks|styles|scripts)\/.+\.(?:js|css|html|ico|png|svg|webp|json|mp4)$/u;
const shellHandler = Symbol('cached shell');

/** Preserve the bound handler for the assertion on the route actually registered. */
class NavigationRoute {
  public readonly handler: symbol;

  public constructor(handler: symbol) {
    this.handler = handler;
  }
}

/** Exercise the generated worker against a recording Workbox adapter without parsing minified source. */
async function loadWorker(): Promise<WorkerRun> {
  const skipWaiting = vi.fn();
  const workbox = {
    clientsClaim: vi.fn(),
    precacheAndRoute: vi.fn<(entries: CacheEntry[]) => void>(),
    cleanupOutdatedCaches: vi.fn(),
    createHandlerBoundToURL: vi.fn().mockReturnValue(shellHandler),
    NavigationRoute,
    registerRoute: vi.fn(),
  };
  const dependencies: string[] = [];
  const define = (modules: string[], register: (adapter: typeof workbox) => void): void => {
    dependencies.push(...modules.map(id => path.normalize(`${id}.js`)));
    register(workbox);
  };
  const worker = await readFile('dist/sw.js', 'utf8');
  const self = Object.assign(new EventTarget(), { define, skipWaiting });
  runInNewContext(worker, { self, define }, { timeout: 1000 });
  const call = workbox.precacheAndRoute.mock.calls.at(0);
  if (!call) throw new Error('The generated worker did not precache the application');
  // Compare data in the test realm, independent of the worker's object prototypes.
  return { entries: structuredClone(call[0]), dependencies, ...workbox, skipWaiting };
}

/** Run the generated registration script at the same load event as the installed app. */
async function registerWorker(): Promise<Mock> {
  const register = vi.fn();
  const window = new EventTarget();
  const script = await readFile('dist/registerSW.js', 'utf8');
  runInNewContext(script, { navigator: { serviceWorker: { register } }, window }, { timeout: 1000 });
  window.dispatchEvent(new Event('load'));
  return register;
}

describe('built PWA', () => {
  it('registers the web manifest and service worker under the deployed base path', async () => {
    expect.assertions(3);
    const html = JSDOM.fragment(await readFile('dist/index.html', 'utf8'));
    expect(html.querySelector('link[rel="manifest"]')?.getAttribute('href')).toBe(`${scope}manifest.webmanifest`);
    const manifest: unknown = JSON.parse(await readFile('dist/manifest.webmanifest', 'utf8'));
    expect(manifest).toMatchObject({ scope, start_url: scope, display: 'standalone' });
    const register = await registerWorker();
    expect(register).toHaveBeenCalledWith(`${scope}sw.js`, { scope });
  });

  it('#501 defers service worker registration until after the app modules', async () => {
    expect.assertions(3);
    const html = JSDOM.fragment(await readFile('dist/index.html', 'utf8'));
    const scripts = [...html.querySelectorAll<HTMLScriptElement>('script[type="module"], script[src$="registerSW.js"]')];
    expect(scripts.length).toBeGreaterThan(1);
    expect(scripts.at(-1)?.getAttribute('src')).toBe(`${scope}registerSW.js`);
    expect(scripts.at(-1)?.defer).toBeTruthy();
  });

  it('#252 waits for existing clients to close before activating and claiming the cached shell', async () => {
    expect.assertions(4);
    const worker = await loadWorker();
    expect(worker.skipWaiting).not.toHaveBeenCalled();
    expect(worker.clientsClaim).toHaveBeenCalledExactlyOnceWith();
    expect(worker.createHandlerBoundToURL).toHaveBeenCalledWith('index.html');
    expect(worker.registerRoute).toHaveBeenCalledWith(new NavigationRoute(shellHandler));
  });

  it('#246 resolves the deployed catalog from every emitted app chunk', async () => {
    expect.assertions(2);
    const { entries } = await loadWorker();
    const base = new URL(scope, 'https://assets.example');
    const chunks = entries.filter(entry => entry.url.endsWith('.chunk.js'));
    const urls = chunks.map(entry => catalogUrl('en', new URL(entry.url, base).href).href);
    expect(chunks.length).toBeGreaterThan(0);
    expect(new Set(urls)).toStrictEqual(new Set(['https://assets.example/trakt-extension/_locales/en/messages.json']));
  });

  it('ships the Workbox runtime referenced by the generated worker', async () => {
    expect.assertions(2);
    const { dependencies } = await loadWorker();
    const files = await readdir('dist');
    expect(dependencies.length).toBeGreaterThan(0);
    expect(dependencies.filter(file => !files.includes(file))).toStrictEqual([]);
  });
});

describe('precached files', () => {
  it('precaches the shell and all emitted runtime assets (#251)', async () => {
    expect.assertions(3);
    const { entries } = await loadWorker();
    const urls = entries.map(entry => entry.url);
    const files = await readdir('dist', { recursive: true });
    const paths = new Set(files.map(file => file.replaceAll(path.sep, '/')));
    expect(urls).toStrictEqual(
      expect.arrayContaining([
        'index.html',
        'registerSW.js',
        'manifest.webmanifest',
        'icons/icon-512.png',
        'assets/logo.svg',
        '_locales/en/messages.json',
      ]),
    );
    expect(urls.filter(url => !paths.has(url))).toStrictEqual([]);
    const cached = new Set(urls);
    const missing = [...paths].filter(file => requiredAsset.test(file) && !cached.has(file));
    expect(missing).toStrictEqual([]);
  });

  it('gives stable asset URLs content revisions (#251)', async () => {
    expect.assertions(1);
    const { entries } = await loadWorker();
    const assets = entries.filter(entry => entry.url.startsWith('assets/'));
    // Workbox 7 uses the MD5 digest of the emitted bytes for a cache revision.
    const expected = await Promise.all(
      assets.map(async ({ url }) => {
        const contents = await readFile(path.join('dist', url));
        return { url, revision: createHash('md5').update(contents).digest('hex') };
      }),
    );
    expect(assets).toStrictEqual(expected);
  });

  it('includes each public URL only once (#251)', async () => {
    expect.assertions(1);
    const { entries } = await loadWorker();
    const urls = entries.map(entry => entry.url);
    expect(new Set(urls).size).toBe(urls.length);
  });
});
