import { mount } from '@vue/test-utils';
import { NAutoComplete } from 'naive-ui';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { beforeEach, afterEach, describe, expect, it, vi, onTestFinished } from 'vitest';
import { defineComponent, nextTick, ref } from 'vue';

import SearchNavbar from './SearchNavbar.vue';

import { MOVIE } from '~/regression/fixtures';
import { searchHistoryKey } from '~/services/search-history';
import { useSearchStore } from '~/stores/data/search.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const user = ref('first');
const isAuthenticated = ref(true);
const { search, notify } = vi.hoisted(() => ({ search: vi.fn(), notify: vi.fn() }));
vi.mock('vue-router', () => ({ useRoute: () => ({ query: {} }) }));
vi.mock('~/services/trakt.service', () => ({ TraktService: { search } }));
vi.mock('~/services/logger.service', () => ({ Logger: { error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: notify } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));

const page = { data: [{ type: 'movie', movie: MOVIE }] };

function stubScroll() {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { value: vi.fn(), configurable: true });
  return () => {
    if (original) Object.defineProperty(HTMLElement.prototype, 'scrollTo', original);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
  };
}

function render() {
  const wrapper = mount(SearchNavbar, {
    attachTo: document.body,
    global: {
      stubs: {
        NSelect: true,
        NTooltip: defineComponent({ name: 'TooltipTrigger', setup: (_, context) => () => context.slots.trigger?.() }),
        NIcon: true,
        NavbarPageSizeSelect: { inheritAttrs: false, template: '<span />' },
      },
    },
  });
  const input = () => wrapper.get<HTMLInputElement>('.search-input input');
  const complete = () => wrapper.getComponent(NAutoComplete);
  const enter = () => input().trigger('keydown', { key: 'Enter', cancelable: true });
  const external = () => new URL(wrapper.get<HTMLAnchorElement>('a.anchor-link').element.href);
  return { wrapper, input, complete, enter, external };
}

// jsdom gives the virtual menu no height. Mount its real renderer with the first suggested option.
function firstLabel(view: ReturnType<typeof render>) {
  const group = view.complete().props('options')?.[0];
  const renderLabel = view.complete().props('renderLabel');
  if (typeof group !== 'object' || !Array.isArray(group.children) || !group.children.length || !renderLabel)
    throw new Error('Missing autocomplete suggestion');
  const first = group.children[0];
  return mount(() => renderLabel(first, false));
}

describe('search toolbar', () => {
  let pinia: Pinia;
  let store: ReturnType<typeof useSearchStore>;
  let view: ReturnType<typeof render>;
  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    user.value = 'first';
    isAuthenticated.value = true;
    search.mockResolvedValue(page);
    store = useSearchStore();
    await store.initSearchStore();
    view = render();
  });
  afterEach(() => {
    view.wrapper.unmount();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
    localStorage.clear();
    document.body.replaceChildren();
  });

  it('#270 submits immediately and retires a pending edit', async () => {
    expect.assertions(5);
    await view.input().setValue('Moonrise');
    await view.enter();
    expect(store.search).toBe('Moonrise');
    expect(search).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1200);
    expect(search).toHaveBeenCalledTimes(1);
    expect(store.history.has('Moonrise')).toBeTruthy();
    expect(store.searchResults[0].id).toBe(42);
  });

  it('#270 keeps a slow Enter request active without another submission', async () => {
    expect.assertions(4);
    const held = Promise.withResolvers<typeof page>();
    search.mockReturnValueOnce(held.promise);
    await view.input().setValue('Moonrise');
    await view.enter();
    await vi.advanceTimersByTimeAsync(1600);
    expect(store.loading).toBeTruthy();
    expect(search).toHaveBeenCalledTimes(1);
    held.resolve(page);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.searchResults[0].id).toBe(42);
    expect(store.loading).toBeFalsy();
  });

  it('#270 permits a deliberate retry for the same title after a failure', async () => {
    expect.assertions(6);
    search.mockRejectedValueOnce(new Error('offline'));
    await view.input().setValue('Moonrise');
    await view.enter();
    await vi.advanceTimersByTimeAsync(1200);
    expect(search).toHaveBeenCalledTimes(1);
    expect(store.failed).toBeTruthy();
    expect(notify).not.toHaveBeenCalled();
    await view.enter();
    await vi.advanceTimersByTimeAsync(1200);
    expect(search).toHaveBeenCalledTimes(2);
    expect(store.searchResults[0].id).toBe(42);
    expect(store.history.size).toBe(1);
  });

  it('#270 accepts the selected title before Naive UI updates the text', async () => {
    expect.assertions(4);
    await view.input().setValue('Moon');
    view.complete().vm.$emit('select', 'Moonrise');
    view.complete().vm.$emit('update:value', 'Moonrise');
    await vi.advanceTimersByTimeAsync(1200);
    expect(store.search).toBe('Moonrise');
    expect(view.input().element.value).toBe('Moonrise');
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][0].query).toBe('Moonrise');
  });

  it.each(['', '  ', 'it'])('#202 removes confirmed rows immediately after typing "%s"', async value => {
    expect.assertions(4);
    await view.input().setValue('Moonrise');
    await vi.advanceTimersByTimeAsync(1200);
    expect(store.searchResults[0].id).toBe(42);
    await view.input().setValue(value);
    expect(store.searchResults).toStrictEqual([]);
    await view.enter();
    await vi.advanceTimersByTimeAsync(1200);
    expect(search).toHaveBeenCalledTimes(1);
    await expect(storage.local.get('data.search.last')).resolves.toBeUndefined();
  });

  it('#202 accepts the null clear event from Naive UI', async () => {
    expect.assertions(3);
    await view.input().setValue('Moonrise');
    await vi.advanceTimersByTimeAsync(1100);
    view.complete().vm.$emit('update:value', null);
    await nextTick();
    expect(view.input().element.value).toBe('');
    expect(store.search).toBe('');
    expect(store.searchResults).toStrictEqual([]);
  });

  it.each([
    {
      name: 'change',
      reset: () => {
        user.value = 'second';
      },
    },
    {
      name: 'logout',
      reset: () => {
        isAuthenticated.value = false;
        isAuthenticated.value = true;
      },
    },
    {
      name: 'switch back',
      reset: () => {
        user.value = 'second';
        user.value = 'first';
      },
    },
  ])('#271 cancels a delayed blur on $name', async ({ reset }) => {
    expect.assertions(5);
    await view.input().setValue('Moonrise');
    await view.input().trigger('blur');
    await vi.advanceTimersByTimeAsync(50);
    reset();
    await nextTick();
    await view.input().setValue('Sunrise');
    await vi.advanceTimersByTimeAsync(4100);
    expect(store.search).toBe('Sunrise');
    expect(store.history.size).toBe(0);
    await expect(storage.local.get(searchHistoryKey)).resolves.toBeUndefined();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][0].query).toBe('Sunrise');
  });

  it('#271 records the blurred draft, even if typing resumes immediately', async () => {
    expect.assertions(3);
    await view.input().setValue('Moonrise');
    await view.input().trigger('blur');
    await view.input().setValue('Another');
    await vi.advanceTimersByTimeAsync(4100);
    expect(store.search).toBe('Another');
    expect([...store.history]).toStrictEqual(['Moonrise']);
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(['Moonrise']);
  });

  it.each([
    { name: 'empty', saved: [], expected: [] },
    { name: 'one', saved: ['Solar'], expected: ['Solar'] },
    { name: 'five', saved: ['One', 'Two', 'Three', 'Four', 'Five'], expected: ['One', 'Two', 'Three', 'Four', 'Five'] },
    { name: 'long', saved: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'], expected: ['One', 'Two', 'Three', 'Four', 'Five'] },
    { name: 'duplicates', saved: ['  ', 'Solar', 'solar', ' Sun ', 'sUN', 'MOON'], expected: ['Solar', 'Sun'] },
  ])('#258 offers only existing options in a $name history', async ({ saved, expected }) => {
    expect.assertions(1);
    store.history = new Set(saved);
    await view.input().setValue('moon');
    const options = view.complete().props('options');
    const values = options?.flatMap(group =>
      typeof group === 'object' && 'children' in group && Array.isArray(group.children) ? group.children.map(child => child.value) : [],
    );
    expect(values).toStrictEqual(expected);
  });

  it('#258 offers one highlighted match and two distinct recent searches', async () => {
    expect.assertions(2);
    store.history = new Set(['moonrise kingdom', 'solar', 'sunshine']);
    await view.input().setValue('moon');
    expect(view.complete().props('options')).toMatchObject([
      { key: 'match', children: [{ value: 'moonrise kingdom', highlight: '<mark>moon</mark>rise kingdom' }] },
      { key: 'recent', children: [{ value: 'solar' }, { value: 'sunshine' }] },
    ]);
    await view.input().setValue('');
    expect(view.complete().props('options')).toMatchObject([
      { key: 'recent', children: [{ value: 'moonrise kingdom' }, { value: 'solar' }, { value: 'sunshine' }] },
    ]);
  });

  it('#258 omits Recent when every suggestion matches and submits the highlighted option once', async () => {
    expect.assertions(5);
    onTestFinished(stubScroll());
    store.history = new Set(['Moonrise', 'Moonlight']);
    view.input().element.focus();
    await view.input().setValue('moonrise');
    await view.input().setValue('moon');
    await view.input().trigger('keydown', { key: 'Control', ctrlKey: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(view.complete().props('options')).toMatchObject([{ key: 'match', children: [{ value: 'Moonlight' }, { value: 'Moonrise' }] }]);
    expect(view.complete().props('options')).toMatchObject([
      { children: [{ highlight: '<mark>Moon</mark>light' }, { highlight: '<mark>Moon</mark>rise' }] },
    ]);
    await view.input().trigger('keydown', { key: 'ArrowDown' });
    await view.enter();
    await vi.advanceTimersByTimeAsync(1500);
    expect(search).toHaveBeenCalledTimes(1);
    expect(['Moonrise', 'Moonlight']).toContain(store.search);
    expect(search.mock.calls[0][0].query).toBe(store.search);
  });

  it('#271 records deliberate additions in order across views and after reload', async () => {
    expect.assertions(3);
    await storage.local.set(searchHistoryKey, ['Elsewhere']);
    await Promise.all([store.addToHistory('Moonrise'), store.addToHistory('Solar')]);
    await store.addToHistory(' MOONRISE ');
    const expected = ['MOONRISE', 'Solar', 'Elsewhere'];
    expect([...store.history]).toStrictEqual(expected);
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(expected);
    const saved = createPinia();
    try {
      const loaded = useSearchStore(saved);
      await loaded.initSearchStore();
      expect([...loaded.history]).toStrictEqual(expected);
    } finally {
      disposePinia(saved);
    }
  });

  it('#271 rejects a pending history read if the user switches twice', async () => {
    expect.assertions(3);
    const held = Promise.withResolvers<string[]>();
    const get = vi.spyOn(storage.local, 'get').mockReturnValueOnce(held.promise);
    const pending = store.addToHistory('Moonrise');
    await vi.advanceTimersByTimeAsync(1);
    expect(get).toHaveBeenCalledWith(searchHistoryKey);
    user.value = 'second';
    user.value = 'first';
    held.resolve([]);
    await pending;
    await expect(storage.local.get(searchHistoryKey)).resolves.toBeUndefined();
    expect(store.history.size).toBe(0);
  });
  it('#270 treats automatic key repeats as part of the original Enter press', async () => {
    expect.assertions(4);
    search.mockRejectedValue(new Error('offline'));
    await view.input().setValue('Moonrise');
    await view.enter();
    await vi.advanceTimersByTimeAsync(500);
    await view.input().trigger('keydown', { key: 'Enter', repeat: true, cancelable: true });
    await vi.advanceTimersByTimeAsync(120);
    await view.input().trigger('keydown', { key: 'Enter', repeat: true, cancelable: true });
    await vi.advanceTimersByTimeAsync(1200);
    expect(search).toHaveBeenCalledTimes(1);
    expect(store.failed).toBeTruthy();
    expect(notify).not.toHaveBeenCalled();
    await view.enter();
    expect(search).toHaveBeenCalledTimes(2);
  });

  it.each([
    { isComposing: true, keyCode: 13 },
    { isComposing: false, keyCode: 229 },
  ])('#270 ignores composition confirmation with key code $keyCode', async event => {
    expect.assertions(2);
    await view.input().setValue('Moonrise');
    await view.input().trigger('compositionstart');
    await view.input().trigger('keydown', { key: 'Enter', cancelable: true, ...event });
    await vi.advanceTimersByTimeAsync(10);
    expect(search).not.toHaveBeenCalled();
    expect(store.history.size).toBe(0);
  });

  it('#270 suppresses a held Enter before it can select or repeat a highlighted title', async () => {
    expect.assertions(3);
    onTestFinished(stubScroll());
    store.history = new Set(['Moonrise', 'Moonlight']);
    view.input().element.focus();
    await view.input().setValue('moon');
    await view.input().trigger('keydown', { key: 'Control', ctrlKey: true });
    await vi.advanceTimersByTimeAsync(50);
    await view.input().trigger('keydown', { key: 'Enter', repeat: true, cancelable: true });
    expect(search).not.toHaveBeenCalled();
    await view.enter();
    await vi.advanceTimersByTimeAsync(500);
    await view.input().trigger('keydown', { key: 'Enter', repeat: true, cancelable: true });
    await vi.advanceTimersByTimeAsync(1100);
    expect(search).toHaveBeenCalledTimes(1);
    expect(store.search).toBe('Moonlight');
  });

  it.each([
    { next: 'short blur', value: 'M', finish: () => view.input().trigger('blur'), expected: ['Moonrise'] },
    { next: 'second blur', value: 'Another', finish: () => view.input().trigger('blur'), expected: ['Another', 'Moonrise'] },
    { next: 'Enter', value: 'Another', finish: () => view.enter(), expected: ['Another', 'Moonrise'] },
  ])('#271 preserves a distinct blur before the next $next', async ({ value, finish, expected }) => {
    expect.assertions(2);
    await view.input().setValue('Moonrise');
    await view.input().trigger('blur');
    await vi.advanceTimersByTimeAsync(1100);
    await view.input().setValue(value);
    await finish();
    await vi.advanceTimersByTimeAsync(4500);
    expect([...store.history]).toStrictEqual(expected);
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(expected);
  });

  it('#271 keeps a later submission in another view ahead of a duplicate blur', async () => {
    expect.assertions(2);
    await view.input().setValue('Moonrise');
    await view.enter();
    await vi.advanceTimersByTimeAsync(50);
    await view.input().trigger('blur');
    await vi.advanceTimersByTimeAsync(500);
    const second = createPinia();
    try {
      const other = useSearchStore(second);
      await other.initSearchStore();
      expect([...other.history]).toStrictEqual(['Moonrise']);
      await other.addToHistory('Sunrise');
      await vi.advanceTimersByTimeAsync(4000);
      await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(['Sunrise', 'Moonrise']);
    } finally {
      disposePinia(second);
    }
  });

  it('#271 restores suggestions after an in-flight save by another view', async () => {
    expect.assertions(2);
    await storage.local.set(searchHistoryKey, ['Prior']);
    const held = Promise.withResolvers<void>();
    const { set } = storage.local;
    vi.spyOn(storage.local, 'set').mockImplementationOnce(async (key, value) => {
      await held.promise;
      return set(key, value);
    });
    const first = store.addToHistory('Moonrise');
    await vi.advanceTimersByTimeAsync(1);
    const second = createPinia();
    try {
      const other = useSearchStore(second);
      const refresh = other.initSearchStore();
      await vi.advanceTimersByTimeAsync(5);
      held.resolve();
      await Promise.all([first, refresh]);
      expect([...other.history]).toStrictEqual(['Moonrise', 'Prior']);
      expect(other.history).toStrictEqual(store.history);
    } finally {
      held.resolve();
      disposePinia(second);
    }
  });
  it('#271 records a later edit of a previously submitted title', async () => {
    expect.assertions(2);
    await view.input().setValue('Moonrise');
    await view.enter();
    await vi.advanceTimersByTimeAsync(500);
    const second = createPinia();
    try {
      const other = useSearchStore(second);
      await other.initSearchStore();
      await other.addToHistory('Sunrise');
      await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(['Sunrise', 'Moonrise']);
    } finally {
      disposePinia(second);
    }
    setActivePinia(pinia);
    await view.input().setValue('');
    await vi.advanceTimersByTimeAsync(100);
    await view.input().setValue('Moonrise');
    await view.input().trigger('blur');
    await vi.advanceTimersByTimeAsync(3100);
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(['Moonrise', 'Sunrise']);
  });

  it('#271 retries a failed submission save on blur', async () => {
    expect.assertions(2);
    await view.input().setValue('Moonrise');
    vi.spyOn(storage.local, 'get').mockRejectedValueOnce(new Error('offline'));
    await view.enter();
    await vi.advanceTimersByTimeAsync(1100);
    expect(store.history.size).toBe(0);
    await view.input().trigger('blur');
    await vi.advanceTimersByTimeAsync(3100);
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(['Moonrise']);
  });

  it('#271 orders two blurs around a submission from another view by the original action', async () => {
    expect.assertions(2);
    await view.input().setValue('North');
    await view.input().trigger('blur');
    await vi.advanceTimersByTimeAsync(1100);
    const second = createPinia();
    try {
      const other = useSearchStore(second);
      await other.initSearchStore();
      await other.addToHistory('South');
      await vi.advanceTimersByTimeAsync(500);
      setActivePinia(pinia);
      await view.input().setValue('West');
      await view.input().trigger('blur');
      await vi.advanceTimersByTimeAsync(3100);
      expect([...store.history]).toStrictEqual(['West', 'South', 'North']);
      await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(['West', 'South', 'North']);
    } finally {
      disposePinia(second);
    }
  });

  it('#271 keeps the latest hundred unique titles after reading legacy history', async () => {
    expect.assertions(4);
    const saved = Array.from({ length: 105 }, (_, i) => `Title ${i}`);
    await storage.local.set(searchHistoryKey, ['  ', 'TITLE 0', ...saved]);
    await storage.local.set(`${searchHistoryKey}.dates`, ['stale']);
    await store.addToHistory('New title');
    expect(store.history.size).toBe(100);
    expect([...store.history].slice(0, 3)).toStrictEqual(['New title', 'TITLE 0', 'Title 1']);
    expect([...store.history].at(-1)).toBe('Title 98');
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual([...store.history]);
  });
  it('#271 keeps confirmed titles when only saving optional dates fails', async () => {
    expect.assertions(2);
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function saveTitleOnly(this: Storage, key, value) {
      if (value.includes(`"${searchHistoryKey}.dates"`)) throw new Error('quota');
      write.call(this, key, value);
    });
    await store.addToHistory('Moonrise');
    expect([...store.history]).toStrictEqual(['Moonrise']);
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(['Moonrise']);
  });

  it.each([
    { mode: 'same field', after: () => nextTick(), expected: ['Moonrise'] },
    { mode: 'new draft', after: () => view.input().setValue('Sunrise'), expected: ['Moonrise'] },
    {
      mode: 'switch back',
      after: () => {
        user.value = 'second';
        user.value = 'first';
      },
      expected: undefined,
    },
  ])('#271 handles a save that fails after blur with $mode', async ({ after, expected }) => {
    expect.assertions(2);
    const held = Promise.withResolvers<string[]>();
    const get = vi.spyOn(storage.local, 'get').mockReturnValueOnce(held.promise);
    await view.input().setValue('Moonrise');
    await view.enter();
    await vi.advanceTimersByTimeAsync(50);
    expect(get).toHaveBeenCalledWith(searchHistoryKey);
    await view.input().trigger('blur');
    await after();
    held.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(3200);
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(expected);
  });

  it('#271 releases subsequent titles when the optional date read stalls', async () => {
    expect.assertions(3);
    await storage.local.set(searchHistoryKey, ['Prior']);
    const { get } = storage.local;
    const stalled = Promise.withResolvers<never>().promise;
    vi.spyOn(storage.local, 'get').mockImplementation(key => (key === `${searchHistoryKey}.dates` ? stalled : get(key)));
    const saved = Promise.all([store.addToHistory('Moonrise'), store.addToHistory('Sunrise')]);
    await vi.advanceTimersByTimeAsync(1600);
    expect([...store.history]).toStrictEqual(['Sunrise', 'Moonrise', 'Prior']);
    await expect(saved).resolves.toStrictEqual([true, true]);
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual([...store.history]);
  });

  it('#271 cannot overwrite a newer timestamp with an independent late storage write', async () => {
    expect.assertions(3);
    const held = Promise.withResolvers<void>();
    const { set } = storage.local;
    const orderKey = `${searchHistoryKey}.dates`;
    const calls = vi.spyOn(storage.local, 'set').mockImplementation(async (key, value) => {
      if (key === orderKey) await held.promise;
      return set(key, value);
    });
    const first = store.addToHistory('Moonrise');
    await vi.advanceTimersByTimeAsync(800);
    await first;
    await view.input().setValue('North');
    await view.input().trigger('blur');
    await vi.advanceTimersByTimeAsync(400);
    const other = createPinia();
    try {
      await useSearchStore(other).addToHistory('South');
      held.resolve();
      await vi.advanceTimersByTimeAsync(3200);
      expect(calls.mock.calls.map(([key]) => key)).not.toContain(orderKey);
      expect([...store.history]).toStrictEqual(['South', 'North', 'Moonrise']);
      await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual([...store.history]);
    } finally {
      held.resolve();
      disposePinia(other);
    }
  });

  it.each(['Moon <TV>', 'Moon &amp; Stars', '<Moon> & Stars', 'Moon <mark>Night</mark>'])(
    '#287 displays and submits the literal title %s',
    async title => {
      expect.assertions(5);
      onTestFinished(stubScroll());
      store.history = new Set([title]);
      view.input().element.focus();
      await view.input().setValue('moon');
      await view.input().trigger('keydown', { key: 'Control', ctrlKey: true });
      await vi.advanceTimersByTimeAsync(50);
      const label = firstLabel(view);
      onTestFinished(() => label.unmount());
      expect(label.text()).toBe(title);
      expect(label.findAll('mark').map(mark => mark.text())).toStrictEqual(['Moon']);
      await view.enter();
      await vi.advanceTimersByTimeAsync(1200);
      expect(view.input().element.value).toBe(title);
      expect(search).toHaveBeenCalledTimes(1);
      expect(search.mock.calls[0][0].query).toBe(title);
    },
  );

  it.each(['Tom & Jerry #2', 'C++', 'Part %20', 'Red?limit=2&show=1', '君の名は。 ✨', 'Moon &amp; Stars', ''])(
    '#288 keeps "%s" in one external search parameter while editing',
    async title => {
      expect.assertions(5);
      await view.input().setValue(title);
      const url = view.external();
      expect(url.origin).toBe('https://trakt.tv');
      expect(url.pathname).toBe('/search');
      expect([...url.searchParams]).toStrictEqual([['query', title]]);
      expect(url.hash).toBe('');
      expect(search).not.toHaveBeenCalled();
    },
  );

  it('#288 replaces the draft with the exact selected title in the external link', async () => {
    expect.assertions(5);
    onTestFinished(stubScroll());
    const title = 'Tom & Jerry #2';
    store.history = new Set([title]);
    view.input().element.focus();
    await view.input().setValue('tom');
    await view.input().trigger('keydown', { key: 'Control', ctrlKey: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(view.external().searchParams.get('query')).toBe('tom');
    await view.enter();
    await vi.advanceTimersByTimeAsync(1200);
    expect(view.external().searchParams.get('query')).toBe(title);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][0].query).toBe(title);
    await view.input().setValue('');
    expect([...view.external().searchParams]).toStrictEqual([['query', '']]);
  });
  it.each(['Later', 'X', ''])('#228 keeps focus when editing a selected title to "%s"', async value => {
    expect.assertions(3);
    onTestFinished(stubScroll());
    store.selectText('Arrival');
    await nextTick();
    const input = view.input().element;
    input.focus();
    await view.input().setValue(value);
    await vi.advanceTimersByTimeAsync(1100);
    expect(view.input().element.value).toBe(value);
    expect(store.search).toBe(value);
    expect(document.activeElement).toBe(input);
  });
  it('#228 retires an unfinished draft when the same title is selected again', async () => {
    expect.assertions(4);
    store.selectText('Arrival');
    await vi.advanceTimersByTimeAsync(10);
    await view.input().setValue('Draft');
    store.selectText('Arrival');
    await vi.advanceTimersByTimeAsync(1100);
    expect(view.input().element.value).toBe('Arrival');
    expect(store.search).toBe('Arrival');
    expect(search).toHaveBeenCalledTimes(2);
    expect([...store.history]).toStrictEqual(['Arrival']);
  });
});
