import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, KeepAlive, nextTick, type PropType, ref } from 'vue';

import HistoryNavbar from './HistoryNavbar.vue';

const { setHistoryRange, report } = vi.hoisted(() => ({ setHistoryRange: vi.fn(), report: vi.fn() }));
const user = ref('first');
const isAuthenticated = ref(true);

vi.mock('~/services/logger.service', () => ({ Logger: { error: report } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/data/history.store', () => ({
  useHistoryStore: () => ({ setHistoryRange }),
  useHistoryStoreRefs: () => ({ searchHistory: ref(''), historyStart: ref(), historyEnd: ref(), pageSize: ref(50), loading: ref(false) }),
}));
vi.mock('~/settings/external.links', () => ({ ResolveExternalLinks: { trakt: { history: () => '' } } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));
vi.mock('~/components/common/navbar/NavbarPageSizeSelect.vue', () => ({ default: () => null }));
vi.mock('~/components/common/buttons/ButtonLinkExternal.vue', () => ({ default: () => null }));

const RangePicker = defineComponent({
  name: 'DatePicker',
  props: {
    onConfirm: { type: Function as PropType<(value: [number, number]) => void>, required: true },
    onClear: { type: Function as PropType<() => void>, required: true },
  },
  setup: () => () => h('div'),
});

const options = { global: { stubs: { NDatePicker: RangePicker, NIcon: true } } };

describe('history date picker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setHistoryRange.mockReset().mockResolvedValue(undefined);
    report.mockClear();
    user.value = 'first';
    isAuthenticated.value = true;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const dates: [number, number] = [Date.UTC(2026, 1, 1), Date.UTC(2026, 1, 15)];
  const changed: [number, number] = [Date.UTC(2026, 2, 1), Date.UTC(2026, 2, 18)];
  const picker = (wrapper: VueWrapper) => {
    const { onConfirm, onClear } = wrapper.getComponent<typeof RangePicker>('.date-picker').props();
    return { onConfirm, onClear };
  };

  it.each(['confirm', 'clear'] as const)('drops a pending %s on route deactivation and accepts fresh dates on return', async action => {
    expect.assertions(3);
    const visible = ref(true);
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => (visible.value ? h(HistoryNavbar) : h('div')) }) }, options);
    try {
      const previous = picker(wrapper);
      if (action === 'confirm') previous.onConfirm(dates);
      else previous.onClear();
      await vi.advanceTimersByTimeAsync(50);
      visible.value = false;
      await nextTick();
      await vi.advanceTimersByTimeAsync(500);
      expect(setHistoryRange).not.toHaveBeenCalled();
      visible.value = true;
      await nextTick();
      picker(wrapper).onConfirm(changed);
      previous.onClear();
      await vi.advanceTimersByTimeAsync(360);
      expect(setHistoryRange).toHaveBeenCalledTimes(1);
      expect(setHistoryRange).toHaveBeenCalledWith({ start: new Date(changed[0]), end: new Date(changed[1]) });
    } finally {
      wrapper.unmount();
    }
  });

  describe.each(['confirm', 'clear'] as const)('%s', action => {
    it.each(['profile', 'sign out', 'unmount', 'switch twice'])('discards the delayed range after %s', async reason => {
      expect.assertions(2);
      const wrapper = mount(HistoryNavbar, options);
      try {
        const previous = picker(wrapper);
        if (action === 'confirm') previous.onConfirm(dates);
        else previous.onClear();
        await vi.advanceTimersByTimeAsync(50);
        expect(setHistoryRange).not.toHaveBeenCalled();
        if (reason === 'unmount') wrapper.unmount();
        else if (reason === 'sign out') isAuthenticated.value = false;
        else {
          user.value = 'second';
          if (reason === 'switch twice') user.value = 'first';
        }
        previous.onConfirm(dates);
        await vi.advanceTimersByTimeAsync(500);
        expect(setHistoryRange).not.toHaveBeenCalled();
      } finally {
        if (reason !== 'unmount') wrapper.unmount();
      }
    });

    it('keeps only the final choice for the current viewer', async () => {
      expect.assertions(3);
      const wrapper = mount(HistoryNavbar, options);
      try {
        const control = picker(wrapper);
        control.onConfirm(dates);
        await vi.advanceTimersByTimeAsync(200);
        if (action === 'confirm') control.onConfirm(changed);
        else control.onClear();
        await vi.advanceTimersByTimeAsync(349);
        expect(setHistoryRange).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(setHistoryRange).toHaveBeenCalledTimes(1);
        expect(setHistoryRange).toHaveBeenCalledWith(action === 'clear' ? undefined : { start: new Date(changed[0]), end: new Date(changed[1]) });
      } finally {
        wrapper.unmount();
      }
    });
  });

  it('handles a failed range read and accepts the next confirmation', async () => {
    expect.assertions(2);
    const wrapper = mount(HistoryNavbar, options);
    try {
      const error = new Error('offline');
      setHistoryRange.mockRejectedValueOnce(error);
      const control = picker(wrapper);
      control.onConfirm(dates);
      await vi.advanceTimersByTimeAsync(500);
      expect(report).toHaveBeenCalledWith('Failed to apply history dates', error);
      control.onConfirm(changed);
      await vi.advanceTimersByTimeAsync(500);
      expect(setHistoryRange).toHaveBeenCalledTimes(2);
    } finally {
      wrapper.unmount();
    }
  });
});
