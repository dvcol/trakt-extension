import { mount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, storeToRefs, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick, ref, watch } from 'vue';

import CalendarNavbar from '~/components/views/calendar/CalendarNavbar.vue';
import HistoryNavbar from '~/components/views/history/HistoryNavbar.vue';
import SearchNavbar from '~/components/views/search/SearchNavbar.vue';
import WatchlistNavbar from '~/components/views/watchlist/WatchlistNavbar.vue';
import { useCalendarStore } from '~/stores/data/calendar.store';

const user = ref('first');
const isAuthenticated = ref(true);
const searchHistory = ref('');
const searchList = ref('');
const search = ref('');
const pageSize = ref(50);
const activeList = ref({ id: 1, type: 'watchlist' });

vi.mock('vue-router', () => ({ useRoute: () => ({ query: {} }) }));
vi.mock('~/services/trakt.service', () => ({ TraktService: {} }));
vi.mock('~/services/logger.service', () => ({ Logger: { error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { local: { set: vi.fn(async () => {}) } } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => ({ evicted: { calendar: false } }) }));
vi.mock('~/stores/data/history.store', () => ({
  useHistoryStore: () => ({ setHistoryRange: vi.fn() }),
  useHistoryStoreRefs: () => ({ searchHistory, historyStart: ref(), historyEnd: ref(), pageSize, loading: ref(false) }),
}));
vi.mock('~/stores/data/list.store', () => ({ useListStoreRefs: () => ({ pageSize, searchList, listLoading: ref(false) }) }));
vi.mock('~/stores/data/lists.store', () => ({
  useListsStore: () => ({ fetchLists: vi.fn(), clearState: vi.fn(), getIcon: vi.fn() }),
  useListsStoreRefs: () => ({ activeList, lists: ref([]), listsLoading: ref(false) }),
}));
vi.mock('~/stores/data/search.store', () => ({
  SupportedSearchType: ['movie'],
  useSearchStore: () => ({ fetchSearchResults: vi.fn(), addToHistory: vi.fn(), recordBlur: vi.fn() }),
  useSearchStoreRefs: () => ({
    search,
    selectionVersion: ref(0),
    types: ref(['movie']),
    query: ref(false),
    pageSize,
    loading: ref(false),
    history: ref(new Set()),
  }),
}));
vi.mock('~/settings/external.links', () => ({
  ResolveExternalLinks: { trakt: { calendar: () => '', history: () => '', watchlist: () => '', query: () => '' } },
}));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));

const fields = { calendar: CalendarNavbar, history: HistoryNavbar, lists: WatchlistNavbar, search: SearchNavbar };
const render = (view: keyof typeof fields) => {
  const values = { calendar: storeToRefs(useCalendarStore()).filter, history: searchHistory, lists: searchList, search };
  const wrapper = mount(fields[view], {
    global: {
      stubs: {
        NDatePicker: true,
        NSelect: true,
        NTooltip: defineComponent({ name: 'TooltipTrigger', setup: (_, context) => () => context.slots.trigger?.() }),
        NIcon: true,
        ButtonLinkExternal: true,
        NavbarPageSizeSelect: true,
      },
    },
  });
  const input = () => wrapper.get<HTMLInputElement>('.search-input input');
  return { input, wrapper, committed: values[view] };
};

describe('navbar search ownership', () => {
  let pinia: Pinia;
  beforeEach(() => {
    vi.useFakeTimers();
    pinia = createPinia();
    setActivePinia(pinia);
    user.value = 'first';
    isAuthenticated.value = true;
    searchHistory.value = '';
    searchList.value = '';
    search.value = '';
    activeList.value = { id: 1, type: 'watchlist' };
    pageSize.value = 50;
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.useRealTimers();
  });

  describe.each(['calendar', 'history', 'lists', 'search'] as const)('%s', view => {
    it.each(['profile', 'sign out', 'unmount', 'switch twice'])('discards a pending edit on %s', async reason => {
      expect.assertions(3);
      const { wrapper, input, committed } = render(view);
      try {
        await input().setValue('Moonrise');
        await vi.advanceTimersByTimeAsync(50);
        expect(committed.value).toBe('');
        if (reason === 'unmount') wrapper.unmount();
        else if (reason === 'sign out') isAuthenticated.value = false;
        else {
          user.value = 'second';
          if (reason === 'switch twice') user.value = 'first';
        }
        await vi.advanceTimersByTimeAsync(1200);
        expect(committed.value).toBe('');
        expect(wrapper.exists() ? input().element.value : undefined).toBe(reason === 'unmount' ? undefined : '');
      } finally {
        if (reason !== 'unmount') wrapper.unmount();
      }
    });

    it.each(['same tick', 'after render'])('ignores composition ending on the previous input %s', async timing => {
      expect.assertions(4);
      const { wrapper, input, committed } = render(view);
      try {
        const original = input();
        await original.trigger('compositionstart');
        original.element.value = '東';
        original.element.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: '東' }));
        await vi.advanceTimersByTimeAsync(50);
        expect(committed.value).toBe('');
        user.value = 'second';
        if (timing === 'after render') await nextTick();
        await original.trigger('compositionend');
        await vi.advanceTimersByTimeAsync(1100);
        expect(committed.value).toBe('');
        expect(input().element.value).toBe('');
        await input().setValue('東京');
        await vi.advanceTimersByTimeAsync(1100);
        expect(committed.value).toBe('東京');
      } finally {
        wrapper.unmount();
      }
    });

    it('commits only the last edit for the new user at the configured delay', async () => {
      expect.assertions(4);
      const { wrapper, input, committed } = render(view);
      const changed = vi.fn();
      const stop = watch(committed, changed);
      try {
        await input().setValue('old');
        user.value = 'second';
        await nextTick();
        await input().setValue('new');
        await vi.advanceTimersByTimeAsync(200);
        await input().setValue('new title');
        await vi.advanceTimersByTimeAsync((view === 'search' ? 1000 : 350) - 1);
        expect(changed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(changed).toHaveBeenCalledTimes(1);
        expect(committed.value).toBe('new title');
        expect(input().element.value).toBe('new title');
      } finally {
        stop();
        wrapper.unmount();
      }
    });
  });

  it.each(['calendar', 'history', 'lists', 'search'] as const)('replaces unapplied %s input with an external edit or reset', async view => {
    expect.assertions(2);
    const { wrapper, input, committed } = render(view);
    try {
      await input().setValue('old');
      if (view === 'calendar') useCalendarStore().clearState(undefined, false);
      if (view === 'history') pageSize.value = 100;
      if (view === 'lists') activeList.value = { id: 2, type: 'watchlist' };
      if (view === 'search') search.value = 'routed';
      await vi.advanceTimersByTimeAsync(1200);
      const expected = view === 'search' ? 'routed' : '';
      expect(committed.value).toBe(expected);
      expect(input().element.value).toBe(expected);
    } finally {
      wrapper.unmount();
    }
  });
});
