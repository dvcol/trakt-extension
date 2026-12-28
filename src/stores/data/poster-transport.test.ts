import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useImageStore } from './image.store';

import type { Pinia } from 'pinia';

import { ErrorService } from '~/services/error.service';

const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));

const image = (name: string) => Response.json({ posters: [{ file_path: `/${name}.jpg`, vote_average: 9 }] });
const expected = { poster: 'https://images.example.test/w342/new.jpg' };

describe('poster transport', () => {
  let pinia: Pinia;

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await useImageStore().initImageStore({
      change_keys: [],
      images: {
        base_url: 'https://images.example.test/',
        logo_sizes: [],
        profile_sizes: [],
        backdrop_sizes: [],
        secure_base_url: 'https://images.example.test/',
        poster_sizes: ['w342'],
        still_sizes: ['w300'],
      },
    });
  });

  afterEach(() => {
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    transport.mockReset();
    localStorage.clear();
    ErrorService.clear();
  });

  async function abandon(phase: string) {
    if (phase === 'clear') return useImageStore().clearState();
    await vi.advanceTimersByTimeAsync(15001);
  }

  it.each(['clear', 'timeout'])('#234 keeps abandoned responses out of subsequent lookups after %s', async phase => {
    expect.assertions(6);
    const images = useImageStore();
    const query = { type: 'movie', id: phase === 'clear' ? 712 : 713 } as const;
    const held = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(image('new')).mockResolvedValueOnce(image('latest'));
    const original = images.getImageUrl({ query }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport).toHaveBeenCalledTimes(1);
    await abandon(phase);
    await expect(images.getImageUrl({ query, force: true })).resolves.toMatchObject(expected);
    held.resolve(image('old'));
    await original;
    await vi.advanceTimersByTimeAsync(1200);
    await expect(images.getImageUrl({ query })).resolves.toMatchObject(expected);
    expect(transport).toHaveBeenCalledTimes(2);
    await images.clearState();
    await expect(images.getImageUrl({ query })).resolves.toMatchObject({ poster: 'https://images.example.test/w342/latest.jpg' });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('#234 fetches again after a real HTTP 404 response', async () => {
    expect.assertions(3);
    const images = useImageStore();
    const query = { type: 'movie', id: 714 } as const;
    transport.mockResolvedValueOnce(Response.json({}, { status: 404 })).mockResolvedValueOnce(image('new'));
    await expect(images.getImageUrl({ query })).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(10001);
    await expect(images.getImageUrl({ query })).resolves.toMatchObject(expected);
    expect(transport).toHaveBeenCalledTimes(2);
  });
});
