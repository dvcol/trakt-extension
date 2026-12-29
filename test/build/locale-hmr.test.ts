import path from 'node:path';

import { createPinia, disposePinia, getActivePinia, setActivePinia } from 'pinia';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { validateMessages } from '../../scripts/catalog';
import { createCatalogPublisher } from '../../scripts/locale-hmr';
import { useI18nStore } from '../../src/stores/i18n.store';

import type { NormalizedHotChannelClient } from 'vite';
import type { Mock } from 'vitest';

type Publisher = ReturnType<typeof createCatalogPublisher>;
interface Receiver {
  send: Mock<() => void>;
}

const read = vi.hoisted(() => vi.fn<() => Promise<string>>());
vi.mock('node:fs/promises', () => ({ readFile: read }));

const file = path.resolve('dist/_locales/en/messages.json');
const sibling = { filter: { message: 'Filter' } };
const initial = { ...sibling, calendar: { message: 'Calendar' }, history: { message: 'History' } };
const edited = { ...sibling, history: { message: 'Updated History' } };

/** Deliver snapshots through the application store and look up the same labels after each update. */
function translations(): { client: NormalizedHotChannelClient; labels: () => string[]; catalog: Publisher } {
  setActivePinia(createPinia());
  const store = useI18nStore();
  const client = {
    send(_event: unknown, locale?: unknown): void {
      validateMessages(locale);
      store.setLocale(locale, 'en');
    },
  };
  const labels = (): string[] => ['calendar', 'history', 'filter'].map(key => store.i18n(key));
  return { client, labels, catalog: createCatalogPublisher(file, client) };
}

describe('#250 development catalogs', () => {
  afterEach(() => {
    read.mockReset();
    const pinia = getActivePinia();
    if (pinia) disposePinia(pinia);
    setActivePinia(undefined);
  });

  it('replaces edited and deleted files while preserving translations from siblings', async () => {
    expect.assertions(3);
    const { client, catalog, labels } = translations();
    read.mockResolvedValueOnce(JSON.stringify(initial)).mockResolvedValueOnce(JSON.stringify(edited)).mockResolvedValueOnce(JSON.stringify(sibling));
    await catalog.send(client);
    expect(labels()).toStrictEqual(['Calendar', 'History', 'Filter']);
    await catalog.publish(file);
    expect(labels()).toStrictEqual(['calendar', 'Updated History', 'Filter']);
    await catalog.publish(file);
    expect(labels()).toStrictEqual(['calendar', 'history', 'Filter']);
  });

  it.each([
    { invalid: '{', problem: SyntaxError },
    { invalid: '{"history":{"message":17}}', problem: 'Invalid English message for history' },
  ])('skips malformed data and resumes on the next publication ($invalid)', async ({ invalid, problem }) => {
    expect.assertions(3);
    const send = vi.fn<() => void>();
    const catalog = createCatalogPublisher(file, { send });
    read.mockResolvedValueOnce(invalid).mockResolvedValueOnce(JSON.stringify(edited));
    await expect(catalog.publish(file)).rejects.toThrow(problem);
    expect(send).not.toHaveBeenCalled();
    await catalog.publish(file);
    expect(send).toHaveBeenCalledExactlyOnceWith('update:i18n', edited);
  });
});

/** Record private replies separately from broadcasts to all open pages. */
function clients(): { channel: Receiver; client: Receiver; catalog: Publisher } {
  const channel = { send: vi.fn<() => void>() };
  const client = { send: vi.fn<() => void>() };
  return { channel, client, catalog: createCatalogPublisher(file, channel) };
}

describe('#250 publication ordering', () => {
  afterEach(() => {
    read.mockReset();
  });

  it('discards late initial replies and older broadcasts', async () => {
    expect.assertions(2);
    const { channel, client, catalog } = clients();
    const held = Promise.withResolvers<string>();
    read.mockReturnValueOnce(held.promise).mockReturnValueOnce(held.promise).mockResolvedValueOnce(JSON.stringify(sibling));
    const pending = Promise.all([catalog.send(client), catalog.publish(file)]);
    await catalog.publish(file);
    held.resolve(JSON.stringify(initial));
    await pending;
    expect(client.send).not.toHaveBeenCalled();
    expect(channel.send).toHaveBeenCalledExactlyOnceWith('update:i18n', sibling);
  });

  it('keeps initial replies private and ignores temporary preparation files', async () => {
    expect.assertions(3);
    const { channel, client, catalog } = clients();
    read.mockResolvedValueOnce(JSON.stringify(initial));
    const startup = catalog.send(client);
    await catalog.publish(`${file}.tmp`);
    await startup;
    expect(client.send).toHaveBeenCalledExactlyOnceWith('update:i18n', initial);
    expect(channel.send).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledExactlyOnceWith(file, 'utf8');
  });
});
