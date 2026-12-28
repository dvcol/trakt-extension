import { afterEach, describe, expect, it, vi } from 'vitest';

import { rememberSearches, searchHistoryKey } from './search-history';

const { get, set } = vi.hoisted(() => ({ get: vi.fn(async () => ({})), set: vi.fn<() => Promise<void>>() }));
vi.mock('@dvcol/web-extension-utils/chrome/storage', async importOriginal => ({
  ...(await importOriginal<typeof import('@dvcol/web-extension-utils/chrome/storage')>()),
  localStorage: { get, set },
}));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn() } }));

describe('chrome recent searches', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it('#271 stores a title and its timestamp in one operation', async () => {
    expect.assertions(2);
    set.mockResolvedValue(undefined);
    await expect(rememberSearches([{ value: 'Moonrise', at: 10 }], new AbortController().signal)).resolves.toStrictEqual(['Moonrise']);
    expect(set).toHaveBeenCalledExactlyOnceWith({ [searchHistoryKey]: ['Moonrise'], [`${searchHistoryKey}.dates`]: [10] });
  });

  it('#271 falls back to saving the title if the timestamp will not fit', async () => {
    expect.assertions(3);
    set.mockRejectedValueOnce(new Error('quota')).mockResolvedValueOnce(undefined);
    await expect(rememberSearches([{ value: 'Moonrise', at: 10 }], new AbortController().signal)).resolves.toStrictEqual(['Moonrise']);
    expect(set).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenLastCalledWith({ [searchHistoryKey]: ['Moonrise'] });
  });

  it('#271 reports a failed title save even after a fallback', async () => {
    expect.assertions(2);
    set.mockRejectedValue(new Error('offline'));
    await expect(rememberSearches([{ value: 'Moonrise', at: 10 }], new AbortController().signal)).rejects.toThrow('offline');
    expect(set).toHaveBeenCalledTimes(2);
  });

  it('#271 cancels a late fallback after the original profile leaves', async () => {
    expect.assertions(2);
    const owner = new AbortController();
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    set.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const saved = rememberSearches([{ value: 'Moonrise', at: 10 }], owner.signal);
    await started.promise;
    owner.abort();
    pending.reject(new Error('quota'));
    await expect(saved).resolves.toBeUndefined();
    expect(set).toHaveBeenCalledTimes(1);
  });
});
