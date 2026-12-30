import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';

import SettingsExport from './SettingsExport.vue';

import { DefaultLists, ListType, type ListEntity } from '~/models/list.model';
import { deferred, MOVIE, requestProfile } from '~/regression/fixtures';
import { ErrorService } from '~/services/error.service';
import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const { transport, success, failure, warning } = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return { transport: request, success: vi.fn(), failure: vi.fn(), warning: vi.fn() };
});
const lists = ref<ListEntity[]>([]);
vi.mock('~/stores/data/lists.store', () => ({ useListsStoreRefs: () => ({ lists }) }));
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStore: () => ({}) }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: failure, message: { success, warning } } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));

const account = 'first';
const token = (name: string) => ({ access_token: name, refresh_token: name, expires: Date.now() + 3600000 });
const shared: ListEntity = { type: ListType.Collaboration, id: 42, name: 'Cinema', owner: { username: 'Alice', ids: { slug: 'alice-smith' } } };
const listed = { id: 20, type: 'movie', movie: MOVIE, listed_at: '2026-03-01T04:05:06Z' };
const play = { id: 1, type: 'movie', movie: MOVIE, watched_at: '2026-03-01T04:05:06Z', action: 'watch', extra: 'unmapped' };
const form = defineComponent({
  name: 'ExportForm',
  props: { label: String, warning: String },
  setup:
    (props, { slots }) =>
    () =>
      h('div', [props.label, props.warning, slots.default?.()]),
});
const button = { template: '<button><slot /></button>' };

/** One page per response with a provider-selected limit, independent of the requested maximum. */
function page(number: number, id: string) {
  const headers = { 'X-Pagination-Page': String(number), 'X-Pagination-Page-Count': '2', 'X-Pagination-Limit': '1', 'X-Pagination-Item-Count': '2' };
  const raw = JSON.stringify([play]).replace('"id":1', `"id":${id}`);
  return new Response(raw, { headers });
}

describe('settings exports', () => {
  let pinia: Pinia;
  let wrapper: VueWrapper;
  const picker = vi.fn();
  const close = vi.fn<() => Promise<void>>();
  const abort = vi.fn<() => Promise<void>>();
  const write = vi.fn<(text: string) => Promise<void>>();
  const contents = () => write.mock.calls.map(([text]) => text).join('');
  const click = async (index = 0) => {
    await wrapper.findAll('button')[index].trigger('click');
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1);
  };

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    vi.stubGlobal('showSaveFilePicker', picker);
    write.mockResolvedValue(undefined);
    close.mockResolvedValue(undefined);
    abort.mockResolvedValue(undefined);
    picker.mockResolvedValue({ createWritable: async () => ({ write, close, abort }) });
    await storage.sync.set('settings.last-user', account);
    await storage.sync.set('settings.auth.first', { trakt: token(account) });
    await useAuthSettingsStore().initAuthStore();
    lists.value = [shared];
    wrapper = mount(SettingsExport, {
      global: { plugins: [pinia], stubs: { SettingsFormItem: form, NButton: button, NIcon: true, NProgress: true } },
    });
  });
  afterEach(() => {
    if (wrapper.exists()) wrapper.unmount();
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    localStorage.clear();
    ErrorService.clear();
  });

  it('saves one JSON array with exact neighboring play IDs and extended fields', async () => {
    expect.assertions(6);
    transport.mockResolvedValueOnce(page(1, '9007199254740992')).mockResolvedValueOnce(page(2, '9007199254740993'));
    await click();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(JSON.parse(contents())).toMatchObject([{ extra: 'unmapped' }, { extra: 'unmapped' }]);
    expect(contents()).toContain('9007199254740992');
    expect(contents()).toContain('9007199254740993');
    expect(close).toHaveBeenCalledTimes(1);
    expect(success).toHaveBeenCalledTimes(1);
  });

  it('preserves a 64-bit play ID in a single page', async () => {
    expect.assertions(2);
    const raw = JSON.stringify([play]).replace('"id":1', '"id":9007199254740993');
    transport.mockResolvedValueOnce(
      new Response(raw, {
        headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '1', 'X-Pagination-Limit': '1', 'X-Pagination-Item-Count': '1' },
      }),
    );
    await click();
    expect(contents()).toContain('9007199254740993');
    expect(success).toHaveBeenCalledTimes(1);
  });

  it('starts no request when the picker is dismissed', async () => {
    expect.assertions(3);
    transport.mockResolvedValueOnce(Response.json([]));
    picker.mockRejectedValueOnce(new DOMException('Dismissed', 'AbortError'));
    await click();
    expect(transport).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
  });

  it('releases the row while a cancelled picker is still open', async () => {
    expect.assertions(5);
    const held = deferred<void>();
    const createWritable = vi.fn();
    picker.mockImplementationOnce(async () => {
      await held.promise;
      return { createWritable };
    });
    await click();
    await click();
    expect(wrapper.find('button').text()).toBe('export_my_data');
    held.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(createWritable).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledTimes(1);
    expect(failure).not.toHaveBeenCalled();
  });

  it('discards a late stream without displacing a retry on the same row', async () => {
    expect.assertions(9);
    const opening = deferred<void>();
    const reading = deferred<Response>();
    const discard = vi.fn().mockResolvedValue(undefined);
    picker.mockResolvedValueOnce({
      async createWritable() {
        await opening.promise;
        return { write, close, abort: discard };
      },
    });
    transport.mockReturnValueOnce(reading.promise).mockResolvedValueOnce(page(2, '2'));
    await click();
    await click();
    expect(wrapper.find('button').text()).toBe('export_my_data');
    await click();
    opening.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(wrapper.find('button').text()).toBe('export_cancel');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    reading.resolve(page(1, '1'));
    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(success).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(failure).not.toHaveBeenCalled();
  });

  it('keeps an existing file intact after a later page fails', async () => {
    expect.assertions(5);
    abort.mockRejectedValueOnce(new Error('Already closed'));
    transport.mockResolvedValueOnce(page(1, '1')).mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await click();
    expect(close).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledTimes(1);
    expect(failure.mock.calls[0][1]).toMatchObject({ response: { status: 503 } });
    expect(success).not.toHaveBeenCalled();
  });

  it('cancels the in-flight request without saving or reporting success', async () => {
    expect.assertions(5);
    const held = deferred<Response>();
    transport.mockReturnValueOnce(held.promise);
    await click();
    await click();
    held.resolve(Response.json([play]));
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
    expect(close).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(success).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it('exports a collaboration through its owner slug', async () => {
    expect.assertions(3);
    transport.mockResolvedValueOnce(Response.json([listed]));
    await click(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(new URL(String(transport.mock.calls[0][0])).pathname).toBe('/users/alice-smith/lists/42/items');
    expect(JSON.parse(contents())).toStrictEqual([listed]);
  });

  it('updates the controls when the catalog loads after mount', async () => {
    expect.assertions(1);
    lists.value = [shared, DefaultLists.Watchlist];
    await vi.advanceTimersByTimeAsync(1);
    expect(wrapper.findAll('button')).toHaveLength(3);
  });

  it('uses the server limit on the next page of a filtered History export', async () => {
    expect.assertions(5);
    const start = '2026-03-01T00:00:00Z';
    const progress = vi.fn();
    transport.mockResolvedValueOnce(page(1, '10')).mockResolvedValueOnce(page(2, '11'));
    const result = await TraktService.export(
      { type: 'history', filter: { type: 'movies', start_at: start } },
      { name: 'movies.json', signal: new AbortController().signal, progress, committing: vi.fn() },
    );
    const urls = transport.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls.map(url => url.pathname)).toStrictEqual(['/sync/history/movies', '/sync/history/movies']);
    expect(Object.fromEntries(urls[0].searchParams)).toMatchObject({ page: '1', limit: '1000', start_at: start, extended: 'full' });
    expect(Object.fromEntries(urls[1].searchParams)).toMatchObject({ page: '2', limit: '1', start_at: start });
    expect(progress.mock.calls).toStrictEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(result).toBe('saved');
  });

  it('saves an empty History as a JSON array', async () => {
    expect.assertions(3);
    transport.mockResolvedValueOnce(
      new Response(' []\n', {
        headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '0', 'X-Pagination-Limit': '100', 'X-Pagination-Item-Count': '0' },
      }),
    );
    await click();
    expect(new URL(String(transport.mock.calls[0][0])).pathname).toBe('/sync/history');
    expect(contents()).toBe('[]');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    { reason: 'duplicate play', next: () => page(2, '1') },
    { reason: 'repeated cursor', next: () => page(1, '2') },
    { reason: 'noncanonical ID', next: () => page(2, '2e1') },
    { reason: 'missing cursor', next: () => Response.json([{ ...play, id: 2 }]) },
    { reason: 'partial response', next: () => Response.json([], { status: 206 }) },
    { reason: 'truncated body', next: () => new Response('[{') },
    {
      reason: 'changed count',
      next: () => {
        const response = page(2, '2');
        response.headers.set('X-Pagination-Item-Count', '3');
        response.headers.set('X-Pagination-Page-Count', '3');
        return response;
      },
    },
  ])('discards the file on a $reason', async ({ next }) => {
    expect.assertions(5);
    transport.mockResolvedValueOnce(page(1, '1')).mockResolvedValueOnce(next());
    await click();
    expect(write).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not wait for a stalled file write or abort to release the button', async () => {
    expect.assertions(6);
    const held = deferred<void>();
    transport.mockResolvedValueOnce(page(1, '1'));
    write.mockReturnValueOnce(held.promise);
    abort.mockReturnValueOnce(held.promise);
    await click();
    expect(write).toHaveBeenCalledTimes(1);
    await click();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(wrapper.find('button').text()).toBe('export_my_data');
    held.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it('reports the original write failure even if the stream also rejects abort', async () => {
    expect.assertions(3);
    const disk = new Error('No space');
    write.mockRejectedValueOnce(disk);
    abort.mockRejectedValueOnce(new Error('Already closed'));
    transport.mockResolvedValueOnce(page(1, '1'));
    await click();
    expect(failure).toHaveBeenCalledWith(expect.stringContaining('export_failure'), disk);
    expect(close).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it('aborts on a transport timeout even if the transport ignores cancellation', async () => {
    expect.assertions(4);
    const held = deferred<Response>();
    transport.mockReturnValueOnce(held.promise);
    await click();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledTimes(1);
    held.resolve(page(1, '1'));
    await vi.advanceTimersByTimeAsync(1);
    expect(write).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('cancels the previous account on a profile switch', async () => {
    expect.assertions(4);
    const held = deferred<Response>();
    transport.mockReturnValueOnce(held.promise);
    await storage.sync.set('settings.auth.second', { trakt: token('second') });
    await click();
    await useAuthSettingsStore().setCurrentUser('second');
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
    expect(abort).toHaveBeenCalledTimes(1);
    held.resolve(page(1, '1'));
    await vi.advanceTimersByTimeAsync(1);
    expect(close).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it('uses a replacement saved by another view while selecting the destination', async () => {
    expect.assertions(3);
    picker.mockImplementationOnce(async () => {
      await storage.sync.set('settings.auth.first', { trakt: token('second') });
      return { createWritable: async () => ({ write, close, abort }) };
    });
    transport.mockResolvedValueOnce(Response.json([listed]));
    await click(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(requestProfile(transport.mock.calls[0])).toBe('second');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('checks for sign-out in another view before closing a file', async () => {
    expect.assertions(3);
    transport.mockResolvedValueOnce(Response.json([listed]));
    write.mockImplementationOnce(async () => {
      await storage.sync.remove('settings.auth.first');
    });
    await click(1);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it('aborts on unmount and discards a late response', async () => {
    expect.assertions(3);
    const held = deferred<Response>();
    transport.mockReturnValueOnce(held.promise);
    await click();
    wrapper.unmount();
    held.resolve(page(1, '1'));
    await vi.advanceTimersByTimeAsync(1);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
  });

  it('keeps progress with the right owner across reordering and stops on removal', async () => {
    expect.assertions(6);
    const held = deferred<Response>();
    const other = { ...shared, owner: { username: 'Bob', ids: { slug: 'bob' } } };
    transport.mockReturnValueOnce(held.promise);
    await click(1);
    lists.value = [other, shared];
    await vi.advanceTimersByTimeAsync(1);
    expect(wrapper.findAll('button')[1].text()).toBe('export_my_data');
    expect(wrapper.findAll('button')[2].text()).toBe('export_cancel');
    expect(abort).not.toHaveBeenCalled();
    lists.value = [other];
    await vi.advanceTimersByTimeAsync(1);
    expect(abort).toHaveBeenCalledTimes(1);
    held.resolve(Response.json([listed]));
    await vi.advanceTimersByTimeAsync(1);
    expect(close).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it.each([
    { list: DefaultLists.Watchlist, path: '/sync/watchlist', row: listed },
    { list: DefaultLists.Favorites, path: '/sync/favorites', row: listed },
    { list: DefaultLists.MovieCollection, path: '/sync/collection/movies', row: { movie: MOVIE } },
    { list: DefaultLists.ShowCollection, path: '/sync/collection/shows', row: { show: { title: 'Specials', ids: { trakt: 8 } } } },
    { list: { ...shared, type: ListType.List }, path: '/users/alice-smith/lists/42/items', row: listed },
  ])('exports $path with the extended fields intact', async ({ list, path, row }) => {
    expect.assertions(4);
    lists.value = [list];
    await vi.advanceTimersByTimeAsync(1);
    transport.mockResolvedValueOnce(Response.json([row]));
    await click(1);
    const url = new URL(String(transport.mock.calls[0][0]));
    expect(url.pathname).toBe(path);
    expect(url.searchParams.get('extended')).toBe('full');
    expect(JSON.parse(contents())).toStrictEqual([row]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('only offers a complete download without a picker and later releases its URL', async () => {
    expect.assertions(7);
    const create = vi.fn(() => 'blob:export');
    const revoke = vi.fn();
    vi.stubGlobal('showSaveFilePicker', undefined);
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = create;
        static override revokeObjectURL = revoke;
      },
    );
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    transport.mockResolvedValueOnce(page(1, '1')).mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await click();
    expect(create).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    transport.mockResolvedValueOnce(Response.json([listed]));
    await click(1);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'application/json', size: JSON.stringify([listed]).length }));
    expect(download).toHaveBeenCalledTimes(1);
    expect(success).toHaveBeenCalledWith(expect.stringContaining('export_download'));
    expect(revoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(revoke).toHaveBeenCalledWith('blob:export');
  });

  it('only retries the page that received a 401 and never duplicates earlier records', async () => {
    expect.assertions(5);
    const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(token('second'));
    transport
      .mockResolvedValueOnce(page(1, '1'))
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(page(2, '2'));
    await click();
    expect(renew).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('page'))).toStrictEqual(['1', '2', '2']);
    expect(transport.mock.calls.map(requestProfile)).toStrictEqual(['first', 'first', 'second']);
    expect(JSON.parse(contents())).toStrictEqual([play, { ...play, id: 2 }]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('preserves the account when a private owner denies access', async () => {
    expect.assertions(4);
    const renew = vi.spyOn(TraktService, 'renewGrant');
    transport.mockResolvedValueOnce(Response.json({}, { status: 401, headers: { 'X-Private-User': 'true' } }));
    await click(1);
    expect(renew).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
  });

  it('does not announce success when the destination rejects close', async () => {
    expect.assertions(3);
    const disk = new Error('Unable to close');
    close.mockRejectedValueOnce(disk);
    transport.mockResolvedValueOnce(Response.json([listed]));
    await click(1);
    expect(failure).toHaveBeenCalledWith(expect.stringContaining('export_failure'), disk);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(success).not.toHaveBeenCalled();
  });
});
