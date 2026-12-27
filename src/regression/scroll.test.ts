import { shallowMount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, effectScope, h, nextTick, ref, shallowRef } from 'vue';

import { expectedOutcome, MOVIE } from './fixtures';

import ListScroll from '~/components/common/list/ListScroll.vue';
import { computeNewArray } from '~/components/common/list/use-list-scroll';
import { getEmptyWeeks, useCalendar } from '~/stores/composable/use-calendar';

vi.mock('~/components/common/list/ListItem.vue', () => ({ default: { name: 'ListItem' } }));
vi.mock('~/components/common/list/ListEmpty.vue', () => ({ default: { name: 'ListEmpty' } }));
vi.mock('~/components/common/list/ListLoadMore.vue', () => ({ default: { name: 'ListLoadMore' } }));
vi.mock('~/stores/app-state.store', () => ({ useAppStateStoreRefs: () => ({ floating: ref(false), reverse: ref(false) }) }));
vi.mock('~/stores/data/watching.store', () => ({ useWatchingStoreRefs: () => ({ isWatching: ref(false) }) }));
vi.mock('~/components/common/panel/use-panel-item', () => ({}));
vi.mock('~/services/trakt.service', () => ({ TraktService: {} }));
vi.mock('~/services/router.service', () => ({}));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/settings/external.links', () => ({ ResolveExternalLinks: { search: () => '' } }));
vi.mock('~/stores/settings/links.store', () => ({ useLinksStore: () => ({ getLinks: () => [], getAlias: () => '' }) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));

/** Mount the list that chooses the row height. Replace only the drawing surface and record its requested offsets. */
function mountCalendar(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: width <= Number(query.match(/max-width: (\d+)px/)?.[1]),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const scrollTo = vi.fn<(options: { top: number }) => void>();
  const virtualList = defineComponent({
    name: 'VirtualListProbe',
    inheritAttrs: false,
    props: { itemSize: { type: Number, required: true } },
    setup(_props, { expose }) {
      expose({ scrollTo });
      return () => h('div');
    },
  });
  const days = getEmptyWeeks({ startDate: new Date(2026, 9, 11), days: 84 });
  const list = shallowRef(computeNewArray(days.slice(14), 'date'));
  const wrapper = shallowMount(ListScroll, {
    props: { items: list.value, loading: false },
    global: { stubs: { VirtualList: virtualList } },
  });
  const itemSize = wrapper.getComponent(virtualList).props('itemSize');
  const fetchData = vi.fn(async () => {
    list.value = computeNewArray(days, 'date');
    await wrapper.setProps({ items: list.value });
  });
  const calendar = useCalendar({ list, centerItem: shallowRef(list.value[63]), fetchData });
  const virtual = wrapper.vm.list;
  if (!virtual) throw new Error('Virtual list did not mount');
  calendar.listRef.value = { list: virtual };
  return { calendar, list, fetchData, scrollTo, itemSize, wrapper };
}

describe('calendar positioning', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 27, 12));
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([340, 350, 351, 390])('#194 uses the rendered row height for Today and prepend at %i px', async width => {
    expect.assertions(2);
    const { calendar, itemSize, scrollTo, wrapper } = mountCalendar(width);
    try {
      expect(itemSize).toBe(width <= 350 ? 130 : 145);
      calendar.onClick();
      await calendar.onScrollTop();
      expect(scrollTo.mock.calls.map(([options]) => options.top)).toStrictEqual(
        expectedOutcome({ baseline: [9135, 2030], target: [63 * itemSize, 14 * itemSize] }),
      );
    } finally {
      wrapper.unmount();
    }
  });

  it('#188 anchors the original occurrence when an earlier release has the same movie ID', async () => {
    expect.assertions(1);
    const { calendar, list, fetchData, scrollTo, wrapper } = mountCalendar(390);
    const current = { id: 42, movie: MOVIE, date: new Date(2026, 11, 27) };
    const earlier = { ...current, date: new Date(2026, 11, 20) };
    try {
      list.value = computeNewArray([current], 'date');
      await wrapper.setProps({ items: list.value });
      fetchData.mockImplementationOnce(async () => {
        list.value = computeNewArray([earlier, current], 'date');
        await wrapper.setProps({ items: list.value });
      });
      await calendar.onScrollTop();
      const days = list.value.map(row => row.date?.current.getDate());
      const offsets = scrollTo.mock.calls.map(([options]) => options.top);
      expect({ days, offsets }).toStrictEqual(
        expectedOutcome({ baseline: { days: [20], offsets: [0] }, target: { days: [20, 27], offsets: [145] } }),
      );
    } finally {
      wrapper.unmount();
    }
  });

  it('#188 avoids a negative scroll if filtering removes the anchor during prepend', async () => {
    expect.assertions(1);
    const { calendar, list, fetchData, scrollTo, wrapper } = mountCalendar(390);
    try {
      fetchData.mockImplementationOnce(async () => {
        list.value = [];
        await wrapper.setProps({ items: [] });
      });
      await calendar.onScrollTop();
      const negative = scrollTo.mock.calls.map(([options]) => options.top).filter(top => top < 0);
      expect(negative).toStrictEqual(expectedOutcome({ baseline: [-145], target: [] }));
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['onScrollTop', 'reload'] as const)('#195 cancels pending scrolls after a rejected %s', async operation => {
    expect.assertions(2);
    const { calendar, fetchData, list, scrollTo, wrapper } = mountCalendar(390);
    const scope = effectScope();
    try {
      fetchData.mockRejectedValueOnce(new Error('offline'));
      await expect(scope.run(() => calendar[operation]())).rejects.toThrow('offline');
      list.value = [...list.value];
      await nextTick();
      await vi.advanceTimersByTimeAsync(2000);
      expect(scrollTo.mock.calls.map(([options]) => options.top)).toStrictEqual(
        expectedOutcome({ baseline: operation === 'reload' ? [9135] : [145], target: [] }),
      );
    } finally {
      scope.stop();
      wrapper.unmount();
    }
  });
});
