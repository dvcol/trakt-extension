import { shallowMount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, effectScope, h, isRef, nextTick, ref, shallowRef } from 'vue';

import { MOVIE } from './fixtures';

import type { PropType } from 'vue';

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
    props: {
      itemSize: { type: Number, required: true },
      onScroll: { type: Function as PropType<(event: Event) => void>, required: true },
    },
    setup(props, { expose }) {
      const viewport = ref<HTMLDivElement>();
      expose({ scrollTo, getScrollContainer: () => viewport.value });
      return () => h('div', { ref: viewport, onScroll: props.onScroll });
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

  it('keeps the same live list reference in scroll and update events', async () => {
    expect.assertions(10);
    const { wrapper, scrollTo } = mountCalendar(390);
    try {
      const surface = wrapper.get('div');
      Object.defineProperties(surface.element, { scrollHeight: { value: 1000 }, clientHeight: { value: 200 } });
      await surface.trigger('scroll');
      const handle = wrapper.emitted('onScrollTop')?.[0]?.[0];
      expect(isRef(handle)).toBeTruthy();
      expect(isRef(handle) && handle.value).toBe(wrapper.vm.list);
      surface.element.scrollTop = 800;
      await surface.trigger('scroll');
      await wrapper.setProps({ pageSize: 10 });
      expect(wrapper.emitted('onScroll')?.[0]?.[0]).toBe(handle);
      expect(wrapper.emitted('onScrollBottom')?.[0]?.[0]).toBe(handle);
      expect(wrapper.emitted('onUpdated')?.[0]?.[0]).toBe(handle);
      await wrapper.setProps({ loading: true });
      surface.element.scrollTop = 799.75;
      await surface.trigger('scroll');
      surface.element.scrollTop = 240;
      await surface.trigger('scroll');
      surface.element.scrollTop = 0;
      await surface.trigger('scroll');
      expect(wrapper.emitted('onPendingScroll')).toStrictEqual([['end'], [], ['start']]);
      expect(wrapper.emitted('onScrollTop')).toHaveLength(1);
      expect(wrapper.emitted('onScrollBottom')).toHaveLength(1);
      await wrapper.setProps({ loading: false });
      scrollTo.mockImplementationOnce(({ top }) => {
        surface.element.scrollTop = top;
      });
      wrapper.vm.scrollToAnchor(800);
      await vi.advanceTimersByTimeAsync(16);
      await surface.trigger('scroll');
      const adjusted = wrapper.emitted('onScrollBottom')?.length;
      surface.element.scrollTop = 400;
      await surface.trigger('scroll');
      surface.element.scrollTop = 800;
      await surface.trigger('scroll');
      expect([adjusted, wrapper.emitted('onScrollBottom')?.length]).toStrictEqual([1, 2]);
      await wrapper.setProps({ items: [], loading: false });
      expect(handle).toMatchObject({ value: null });
    } finally {
      wrapper.unmount();
    }
  });

  it.each([340, 350, 351, 390])('#194 uses the rendered row height for Today and prepend at %i px', async width => {
    expect.assertions(2);
    const { calendar, itemSize, scrollTo, wrapper } = mountCalendar(width);
    try {
      expect(itemSize).toBe(width <= 350 ? 130 : 145);
      calendar.onClick();
      await calendar.onScrollTop();
      expect(scrollTo.mock.calls.map(([options]) => options.top)).toStrictEqual([63 * itemSize, 14 * itemSize]);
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
      expect({ days, offsets }).toStrictEqual({ days: [20, 27], offsets: [145] });
    } finally {
      wrapper.unmount();
    }
  });

  it('#188 avoids a negative scroll if filtering removes the anchor during prepend', async () => {
    expect.assertions(2);
    const { calendar, list, fetchData, scrollTo, wrapper } = mountCalendar(390);
    try {
      fetchData.mockImplementationOnce(async () => {
        list.value = [];
        await wrapper.setProps({ items: [] });
      });
      await calendar.onScrollTop();
      expect(scrollTo).not.toHaveBeenCalled();

      const dates = getEmptyWeeks({ startDate: new Date(2026, 11, 14), days: 20 });
      list.value = computeNewArray(dates.slice(10), 'date');
      await wrapper.setProps({ items: list.value });
      fetchData.mockImplementationOnce(async () => {
        // Only the 14th, 25th and 30th survive the filter. The 25th is closest to the 24th.
        list.value = computeNewArray([dates[0], dates[11], dates[16]], 'date');
        await wrapper.setProps({ items: list.value });
      });
      await calendar.onScrollTop();
      expect(scrollTo.mock.calls.map(([options]) => options.top)).toStrictEqual([145]);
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
      expect(scrollTo.mock.calls.map(([options]) => options.top)).toStrictEqual([]);
    } finally {
      scope.stop();
      wrapper.unmount();
    }
  });
});
