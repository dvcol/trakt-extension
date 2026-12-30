import { createPinia, disposePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useLinksStore } from './links.store';

import { deferred } from '~/regression/fixtures';
import { NotificationService } from '~/services/notification.service';

vi.mock('~/services/logger.service', () => ({ Logger: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));

describe('custom link exports', () => {
  let pinia: Pinia;
  let store: ReturnType<typeof useLinksStore>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:30:01Z'));
    pinia = createPinia();
    store = useLinksStore(pinia);
    store.linkDictionary.film = { id: 'film', label: 'Cinéma ①', url: 'https://example.test/{{trakt}}', scopes: ['movie'] };
  });

  afterEach(() => {
    disposePinia(pinia);
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('downloads the original links as a named JSON file without a picker', async () => {
    expect.assertions(6);
    const createObjectURL = vi.fn<(file: Blob) => string>().mockReturnValue('blob:links');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('showSaveFilePicker', undefined);
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await expect(store.exportLinks()).resolves.toBe('download');
    const [file] = createObjectURL.mock.calls[0];
    expect(file.type).toBe('application/json');
    expect(JSON.parse(await file.text())).toStrictEqual([store.linkDictionary.film]);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.contexts[0]).toMatchObject({ download: '2026-12-30_12-30-01_links.json' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:links');
  });

  it('saves the original links once even if they change while choosing a file', async () => {
    expect.assertions(6);
    const held = deferred<void>();
    const write = vi.fn();
    const close = vi.fn();
    const picker = vi.fn(async () => {
      await held.promise;
      return { createWritable: async () => ({ write, close }) };
    });
    vi.stubGlobal('showSaveFilePicker', picker);
    const expected = JSON.stringify(Object.values(store.linkDictionary), null, 2);
    const saving = store.exportLinks();
    store.linkDictionary.film.label = 'Edited';
    await expect(store.exportLinks()).resolves.toBeUndefined();
    expect(picker).toHaveBeenCalledTimes(1);
    held.resolve();
    await expect(saving).resolves.toBe('saved');
    expect(write).toHaveBeenCalledExactlyOnceWith(expected);
    expect(close).toHaveBeenCalledTimes(1);
    expect(store.exporting).toBeFalsy();
  });

  it('silently accepts a dismissed picker', async () => {
    expect.assertions(3);
    vi.stubGlobal('showSaveFilePicker', vi.fn().mockRejectedValue(new DOMException('Dismissed', 'AbortError')));
    await expect(store.exportLinks()).resolves.toBeUndefined();
    expect(NotificationService.error).not.toHaveBeenCalled();
    expect(store.exporting).toBeFalsy();
  });

  it('aborts a failed write and reports the error without closing the file', async () => {
    expect.assertions(5);
    const error = new Error('Disk full');
    const write = vi.fn().mockRejectedValue(error);
    const abort = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn();
    vi.stubGlobal('showSaveFilePicker', async () => ({ createWritable: async () => ({ write, close, abort }) }));
    await expect(store.exportLinks()).resolves.toBeUndefined();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(NotificationService.error).toHaveBeenCalledExactlyOnceWith('Failed to export links', error);
    expect(store.exporting).toBeFalsy();
  });
});
