import { createPinia, disposePinia, getActivePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18nTearDown, initLocalI18n, useI18n } from './i18n.utils';

import { useI18nStore } from '~/stores/i18n.store';

const native = vi.hoisted(() => ({ enabled: false, translate: vi.fn() }));

vi.mock('~/utils/browser/browser-i18n.utils', () => ({
  get chromeI18n() {
    return native.enabled;
  },
  useI18nTranslate: () => native.translate,
}));

const catalog = { route__calendar: { message: 'Calendar' }, other__calendar: { message: 'Schedule' } };

describe('local translations', () => {
  beforeEach(() => {
    vi.stubEnv('DEV', false);
    setActivePinia(createPinia());
  });

  afterEach(() => {
    i18nTearDown();
    const pinia = getActivePinia();
    if (pinia) disposePinia(pinia);
    setActivePinia(undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    native.enabled = false;
    native.translate.mockReset();
  });

  it('shares one catalog beside the script directory across translators and startup', async () => {
    expect.assertions(5);
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(catalog));
    const translate = useI18n('route');
    const promise = initLocalI18n();
    expect(initLocalI18n()).toBe(promise);
    await promise;
    expect(String(request.mock.calls[0][0])).toMatch(/\/_locales\/en\/messages\.json$/u);
    expect(translate('calendar')).toBe('Calendar');
    expect(useI18n('route')('calendar', 'other')).toBe('Schedule');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('leaves translation to Chrome without a web request', async () => {
    expect.assertions(3);
    native.enabled = true;
    native.translate.mockReturnValue('Chrome Calendar');
    const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
    await initLocalI18n();
    expect(useI18n('route')('calendar')).toBe('Chrome Calendar');
    expect(native.translate).toHaveBeenCalledWith('calendar');
    expect(request).not.toHaveBeenCalled();
  });

  it('retries a transient failure once before showing the translated page', async () => {
    expect.assertions(3);
    const cancel = vi.fn();
    const stream = new ReadableStream({ cancel });
    const request = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(stream, { status: 503 }))
      .mockResolvedValueOnce(Response.json(catalog));
    await initLocalI18n();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(useI18n('route')('calendar')).toBe('Calendar');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not retry per component when the service stays unavailable', async () => {
    expect.assertions(4);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
    await initLocalI18n();
    expect(useI18n('route')('calendar')).toBe('route__calendar');
    expect(useI18n('route')('history')).toBe('route__history');
    expect(useI18n('route')('search')).toBe('route__search');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    { reason: 'server backoff', response: () => Response.json(catalog, { status: 503, headers: { 'Retry-After': '60' } }) },
    { reason: 'invalid JSON', response: () => new Response('<html>') },
    { reason: 'invalid message', response: () => Response.json({ route__calendar: { message: 4 } }) },
  ])('allows another initialization to retry after $reason', async ({ response }) => {
    expect.assertions(4);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response()).mockResolvedValueOnce(Response.json(catalog));
    const translate = useI18n('route');
    await initLocalI18n();
    expect(translate('calendar')).toBe('route__calendar');
    expect(error).toHaveBeenCalledExactlyOnceWith("Failed to fetch locale 'en'", expect.any(Error));
    await initLocalI18n();
    expect(translate('calendar')).toBe('Calendar');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('discards a failed HTTP response without parsing it', async () => {
    expect.assertions(3);
    const response = Response.json(catalog, { status: 404 });
    const parse = vi.spyOn(response, 'json');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await initLocalI18n();
    expect(parse).not.toHaveBeenCalled();
    expect(response.bodyUsed).toBeTruthy();
    expect(error).toHaveBeenCalledWith("Failed to fetch locale 'en'", expect.objectContaining({ message: 'Locale request failed with HTTP 404' }));
  });

  it('releases startup if the server never completes the body', async () => {
    expect.assertions(3);
    vi.useFakeTimers();
    const body = Promise.withResolvers<unknown>();
    const response = Response.json(catalog);
    vi.spyOn(response, 'json').mockReturnValue(body.promise);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response).mockResolvedValueOnce(Response.json(catalog));
    const store = useI18nStore();
    const promise = initLocalI18n();
    await vi.advanceTimersByTimeAsync(5000);
    await promise;
    expect(store.locale).toBeUndefined();
    await initLocalI18n();
    expect(store.locale).toStrictEqual(catalog);
    body.resolve({ route__calendar: { message: 'Late' } });
    await vi.runAllTimersAsync();
    expect(store.i18n('route__calendar')).toBe('Calendar');
  });

  it('keeps a disposed view from publishing into the next request', async () => {
    expect.assertions(4);
    const first = Promise.withResolvers<Response>();
    const next = Promise.withResolvers<Response>();
    const request = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    const old = initLocalI18n();
    i18nTearDown();
    const current = initLocalI18n();
    const store = useI18nStore();
    first.resolve(Response.json({ route__calendar: { message: 'Old' } }));
    await old;
    expect(request.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
    expect(store.locale).toBeUndefined();
    expect(initLocalI18n()).toBe(current);
    next.resolve(Response.json(catalog));
    await current;
    expect(store.locale).toStrictEqual(catalog);
  });
});
