import { shallowMount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useImageStore } from './image.store';

import type { Pinia } from 'pinia';

import PosterComponent from '~/components/common/poster/PosterComponent.vue';

const { configuration, posters, read } = vi.hoisted(() => ({ configuration: vi.fn(), posters: vi.fn(), read: vi.fn() }));
vi.mock('~/services/trakt.service', () => ({ TraktService: { tmdbConfiguration: configuration, posters: { movie: posters } } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { local: { get: read } }, setStorageWrapper: vi.fn() }));
vi.mock('~/stores/settings/extension.store', () => ({ Brand: { New: 'new' }, useExtensionSettingsStoreRefs: () => ({ brand: { value: 'new' } }) }));

const valid = { images: { secure_base_url: 'https://images.example.test/', poster_sizes: ['w300'], still_sizes: ['w300'] } };
const query = { type: 'movie', id: 987 } as const;
const movie = { ...query, key: 'movie-987', getPosterQuery: () => query };
const reconnect = () => window.dispatchEvent(new Event('online'));

describe('optional image configuration', () => {
  let pinia: Pinia;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    configuration.mockResolvedValue(valid);
    posters.mockResolvedValue({ posters: [{ file_path: '/image.jpg', vote_average: 9 }] });
  });

  afterEach(() => {
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('#221 displays the poster on reconnect without remounting the view', async () => {
    expect.assertions(7);
    const images = useImageStore();
    configuration.mockRejectedValueOnce(new TypeError('offline'));
    await images.initImageStore();
    const card = shallowMount(PosterComponent, { props: { item: movie }, global: { plugins: [pinia] } });
    try {
      expect(images.imagesReady).toBeFalsy();
      expect(posters).not.toHaveBeenCalled();
      expect(card.findComponent({ name: 'Image' }).props('src')).toBeUndefined();
      reconnect();
      reconnect();
      await vi.advanceTimersByTimeAsync(1);
      expect(images.imagesReady).toBeTruthy();
      expect(configuration).toHaveBeenCalledTimes(2);
      expect(posters).toHaveBeenCalledTimes(1);
      expect(card.findComponent({ name: 'Image' }).props('src')).toBe('https://images.example.test/w300/image.jpg');
    } finally {
      card.unmount();
    }
  });

  it('#221 times out once and ignores the earlier response after recovery', async () => {
    expect.assertions(6);
    const images = useImageStore();
    const pending = Promise.withResolvers<typeof valid>();
    configuration.mockReturnValueOnce(pending.promise);
    const init = images.initImageStore();
    await vi.advanceTimersByTimeAsync(16000);
    await init;
    expect(configuration.mock.calls[0]?.[0].aborted).toBeTruthy();
    await expect(images.getImageUrl({ query })).resolves.toBeUndefined();
    expect(posters).not.toHaveBeenCalled();
    reconnect();
    await vi.advanceTimersByTimeAsync(1);
    expect(configuration).toHaveBeenCalledTimes(2);
    pending.resolve({ images: { ...valid.images, secure_base_url: 'https://old.example.test/' } });
    await vi.advanceTimersByTimeAsync(1);
    await expect(images.getImageUrl({ query })).resolves.toMatchObject({ poster: 'https://images.example.test/w300/image.jpg' });
    expect(posters).toHaveBeenCalledTimes(1);
  });

  it('#221 skips a late response and reconnect listener after teardown', async () => {
    expect.assertions(4);
    const images = useImageStore();
    const lifetime = new AbortController();
    const pending = Promise.withResolvers<typeof valid>();
    configuration.mockReturnValueOnce(pending.promise);
    const init = images.initImageStore(undefined, lifetime.signal);
    await vi.advanceTimersByTimeAsync(1);
    lifetime.abort();
    await init;
    pending.resolve(valid);
    reconnect();
    await vi.advanceTimersByTimeAsync(1);
    expect(configuration).toHaveBeenCalledTimes(1);
    expect(images.imagesReady).toBeFalsy();
    expect(configuration.mock.calls[0]?.[0].aborted).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('#221 discards failed configuration subscriptions when the store is destroyed', async () => {
    expect.assertions(2);
    const images = useImageStore();
    configuration.mockResolvedValueOnce({ images: {} });
    await images.initImageStore();
    images.destroyImageStore();
    reconnect();
    await vi.advanceTimersByTimeAsync(1);
    expect(configuration).toHaveBeenCalledTimes(1);
    expect(images.imagesReady).toBeFalsy();
  });

  it('#221 can start with an unreadable local poster cache', async () => {
    expect.assertions(2);
    read.mockRejectedValueOnce(new Error('cache disabled'));
    const images = useImageStore();
    await images.initImageStore();
    reconnect();
    expect(images.imagesReady).toBeTruthy();
    expect(configuration).toHaveBeenCalledTimes(1);
  });

  it('#221 replaces a stalled first request when the connection returns before its deadline', async () => {
    expect.assertions(4);
    const images = useImageStore();
    const held = Promise.withResolvers<typeof valid>();
    configuration.mockReturnValueOnce(held.promise);
    const initial = images.initImageStore();
    await vi.advanceTimersByTimeAsync(1);
    reconnect();
    reconnect();
    await initial;
    await vi.advanceTimersByTimeAsync(1);
    expect(configuration).toHaveBeenCalledTimes(2);
    expect(configuration.mock.calls[0]?.[0].aborted).toBeTruthy();
    expect(images.imagesReady).toBeTruthy();
    held.resolve({ ...valid, images: { ...valid.images, poster_sizes: ['w500'] } });
    await vi.advanceTimersByTimeAsync(1);
    expect(images.imageSizes.poster).toStrictEqual(['w300']);
  });

  it('#221 ignores a cache read that completes after its deadline', async () => {
    expect.assertions(3);
    const images = useImageStore();
    const held = Promise.withResolvers<Record<string, { poster: string }>>();
    read.mockReturnValueOnce(held.promise);
    const init = images.initImageStore();
    await vi.advanceTimersByTimeAsync(3100);
    await init;
    expect(images.imagesReady).toBeTruthy();
    held.resolve({ 'movie-987': { poster: '/old.jpg' } });
    await vi.advanceTimersByTimeAsync(1);
    await expect(images.getImageUrl({ query })).resolves.toMatchObject({ poster: 'https://images.example.test/w300/image.jpg' });
    expect(posters).toHaveBeenCalledTimes(1);
  });

  it.each([{ poster_sizes: [null] }, { still_sizes: ['w300', ''] }, { poster_sizes: 'w300' }, { secure_base_url: 'invalid/' }])(
    '#221 rejects malformed image configuration %j and retries on reconnect',
    async invalid => {
      expect.assertions(3);
      const images = useImageStore();
      configuration.mockResolvedValueOnce({ images: { ...valid.images, ...invalid } });
      await images.initImageStore();
      expect(images.imagesReady).toBeFalsy();
      reconnect();
      await vi.advanceTimersByTimeAsync(1);
      await expect(images.getImageUrl({ query })).resolves.toMatchObject({ poster: 'https://images.example.test/w300/image.jpg' });
      expect(configuration).toHaveBeenCalledTimes(2);
    },
  );

  it('#221 retries after a second disconnect while the previous attempt is stalled', async () => {
    expect.assertions(4);
    const images = useImageStore();
    const held = Promise.withResolvers<typeof valid>();
    configuration.mockRejectedValueOnce(new TypeError('offline')).mockReturnValueOnce(held.promise);
    await images.initImageStore();
    reconnect();
    await vi.advanceTimersByTimeAsync(2000);
    window.dispatchEvent(new Event('offline'));
    reconnect();
    reconnect();
    await vi.advanceTimersByTimeAsync(16000);
    expect(images.imagesReady).toBeTruthy();
    expect(configuration).toHaveBeenCalledTimes(3);
    expect(configuration.mock.calls[1]?.[0].aborted).toBeTruthy();
    held.resolve(valid);
    window.dispatchEvent(new Event('offline'));
    reconnect();
    await vi.advanceTimersByTimeAsync(1);
    expect(configuration).toHaveBeenCalledTimes(3);
  });
});
