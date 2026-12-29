import { mount } from '@vue/test-utils';
import { NTimeline } from 'naive-ui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref, type PropType, type SetupContext } from 'vue';

import ListButton from './ListButton.vue';
import ListScroll from './ListScroll.vue';

import type { ListScrollItem } from '~/models/list-scroll.model';

import TagLink from '~/components/common/buttons/TagLink.vue';

vi.mock('~/stores/app-state.store', () => ({ useAppStateStoreRefs: () => ({ root: ref(), floating: ref(false), reverse: ref(false) }) }));
vi.mock('~/stores/data/watching.store', () => ({ useWatchingStoreRefs: () => ({ isWatching: ref(false) }) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));
vi.mock('~/utils/window.utils', () => ({ watchMedia: () => ref(false) }));
vi.mock('~/components/common/list/ListItemPanel.vue', () => ({
  default: (_props: unknown, { slots }: SetupContext) => slots.default?.(),
}));
vi.mock('~/components/common/poster/PosterComponent.vue', () => ({ default: () => null }));
vi.mock('~/components/common/list/ListEmpty.vue', () => ({ default: () => null }));
vi.mock('~/components/common/list/ListLoadMore.vue', () => ({ default: () => null }));

/** Render the visible window without depending on layout measurements in jsdom. */
const viewport = defineComponent({
  name: 'RowViewport',
  inheritAttrs: false,
  props: { items: { type: Array as PropType<ListScrollItem[]>, required: true } },
  setup(props, { slots }) {
    return () => h(NTimeline, null, { default: () => props.items.flatMap(item => slots.default?.({ item }) ?? []) });
  },
});

const episode = { id: 49, index: 0, key: 'first', title: 'The Bridge', date: { current: new Date(2026, 11, 28) } };
const next = { id: 51, index: 1, key: 'next', title: 'Sunrise', date: { current: new Date(2026, 11, 29) } };
const url = 'https://trakt.tv/search/trakt/49?id_type=episode';

/** Exercise the real timeline, episode link and quick action inside a shared row. */
function calendar() {
  const follow = vi.fn();
  const act = vi.fn();
  const wrapper = mount(ListScroll, {
    props: { items: [episode, next], loading: false, hidePoster: true },
    global: { stubs: { VirtualList: viewport } },
    slots: {
      default: () => h(TagLink, { tag: { label: 'S02 E01', url }, onOnClick: follow }),
      buttons: () => h(ListButton, { onOnClick: act }, { default: () => 'Watch' }),
    },
  });
  const first = wrapper.get('[data-key="first"]');
  const second = wrapper.get('[data-key="next"]');
  return { wrapper, first, second, follow, act };
}

describe('#463 Calendar row input', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 27, 12));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lets the episode link handle Enter without opening the details panel', async () => {
    expect.assertions(3);
    const { wrapper, first, follow } = calendar();
    try {
      const link = first.get('a');
      await link.trigger('keydown', { key: 'Enter' });
      await link.trigger('click');
      expect(follow).toHaveBeenCalledExactlyOnceWith(url);
      expect(wrapper.emitted('onItemClick')).toBeUndefined();
      await first.trigger('keydown', { key: 'Enter', shiftKey: true });
      expect(wrapper.emitted('onItemClick')).toStrictEqual([[{ item: episode, force: true }]]);
    } finally {
      wrapper.unmount();
    }
  });

  it('accepts the first native link activation and cancels repeated Enter before another tab can open', () => {
    expect.assertions(3);
    const { wrapper, first } = calendar();
    try {
      const link = first.get('a').element;
      const enter = { key: 'Enter', bubbles: true, cancelable: true };
      expect(link.dispatchEvent(new KeyboardEvent('keydown', enter))).toBeTruthy();
      expect(link.dispatchEvent(new KeyboardEvent('keydown', { ...enter, repeat: true }))).toBeFalsy();
      expect(wrapper.emitted('onItemClick')).toBeUndefined();
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps quick actions separate and ignores repeated row keys', async () => {
    expect.assertions(5);
    const { wrapper, first, act } = calendar();
    try {
      const button = first.get('button');
      await button.trigger('keydown', { key: 'Enter' });
      expect(act).toHaveBeenCalledTimes(1);
      await button.trigger('keydown', { key: 'c', ctrlKey: true });
      expect(first.get('.tile-buttons').classes()).not.toContain('open');
      await first.trigger('keydown', { key: 'Control', ctrlKey: true });
      await first.trigger('keydown', { key: 'Control', ctrlKey: true, repeat: true });
      expect(first.get('.tile-buttons').classes()).toContain('open');
      await first.trigger('keydown', { key: 'Enter', repeat: true });
      expect(wrapper.emitted('onItemClick')).toBeUndefined();
      await first.trigger('click');
      expect(wrapper.emitted('onItemClick')).toStrictEqual([[{ item: episode, force: false }]]);
    } finally {
      wrapper.unmount();
    }
  });

  it('cancels the edge reveal when the pointer leaves and releases the timer on unmount', async () => {
    expect.assertions(3);
    const { wrapper, first } = calendar();
    const edge = { clientX: window.innerWidth - 5 };
    try {
      await first.trigger('mouseenter', edge);
      await first.trigger('mouseleave');
      await vi.advanceTimersByTimeAsync(150);
      expect(first.get('.tile-buttons').classes()).not.toContain('open');
      await first.trigger('mouseenter', edge);
      await vi.advanceTimersByTimeAsync(150);
      expect(first.get('.tile-buttons').classes()).toContain('open');
      await first.trigger('mouseleave');
      await first.trigger('mouseenter', edge);
    } finally {
      wrapper.unmount();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the correct date highlighted when a refresh moves the same play', async () => {
    expect.assertions(3);
    const { wrapper, first, second } = calendar();
    try {
      await first.trigger('focusin');
      expect(first.get('.header').classes()).toContain('hover');
      await wrapper.setProps({ items: [{ ...episode, date: next.date }, next] });
      await nextTick();
      expect(first.get('.header').classes()).toContain('hover');
      expect(second.get('.header').classes()).toContain('hover');
    } finally {
      wrapper.unmount();
    }
  });

  it('highlights the focused date above the pointer and releases it on blur and recycling', async () => {
    expect.assertions(5);
    const { wrapper, first, second } = calendar();
    try {
      await second.trigger('mouseenter');
      expect(second.get('.header').classes()).toContain('hover');
      await first.get('a').trigger('focusin');
      expect(first.get('.header').classes()).toContain('hover');
      expect(second.get('.header').classes()).not.toContain('hover');
      await first.get('a').trigger('focusout');
      expect(second.get('.header').classes()).toContain('hover');
      await first.trigger('focusin');
      await wrapper.setProps({ items: [next] });
      await nextTick();
      expect(second.get('.header').classes()).toContain('hover');
    } finally {
      wrapper.unmount();
    }
  });
});
