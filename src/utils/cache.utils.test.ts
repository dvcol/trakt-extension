import { afterEach, describe, expect, it } from 'vitest';

import { TraktChromeCacheStore } from './cache.utils';

describe('browser response cache', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('distinguishes a miss from a cached response across store instances', async () => {
    expect.assertions(6);
    const key = 'history';
    const cache = new TraktChromeCacheStore<Response>({ prefix: 'first' });
    await expect(cache.get(key)).resolves.toBeUndefined();
    const response = Response.json([{ id: 501 }], { headers: { 'X-Pagination-Page': '2' } });
    await cache.set(key, { key, value: response, cachedAt: Date.now() });

    const reopened = new TraktChromeCacheStore<Response>({ prefix: 'first' });
    const restored = await reopened.get(key);
    expect(restored.value.headers.get('X-Pagination-Page')).toBe('2');
    await expect(restored.value.clone().json()).resolves.toStrictEqual([{ id: 501 }]);
    await expect(restored.value.json()).resolves.toStrictEqual([{ id: 501 }]);
    const separate = new TraktChromeCacheStore<Response>({ prefix: 'second' });
    await expect(separate.get(key)).resolves.toBeUndefined();
    await reopened.delete(key);
    await expect(cache.get(key)).resolves.toBeUndefined();
  });
});
