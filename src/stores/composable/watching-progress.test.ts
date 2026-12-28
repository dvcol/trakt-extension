import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h, KeepAlive, nextTick, ref } from 'vue';

import { useWatchingProgress } from './use-watching';

import type { Watching } from '~/models/watching.model';

import { MOVIE } from '~/regression/fixtures';

const start = Date.parse('2026-12-27T12:00:00Z');
function viewing(offset = 0): Watching {
  return {
    type: 'movie',
    movie: MOVIE,
    action: 'checkin',
    started_at: new Date(start + offset).toISOString(),
    expires_at: new Date(start + offset + 60000).toISOString(),
  };
}

function mountedProgress() {
  const watching = ref<Watching | undefined>(viewing());
  const open = ref(true);
  const panel = {
    name: 'ProgressPanel',
    setup() {
      const { elapsed, duration, progress } = useWatchingProgress(watching);
      return () => h('span', [elapsed.value, duration.value, Math.round(progress.value)].join('/'));
    },
  };
  const wrapper = mount({
    name: 'ProgressHost',
    setup: () => () => h(KeepAlive, () => (open.value ? h(panel) : null)),
  });
  return { wrapper, watching, open };
}

describe('viewing progress', () => {
  let hidden: boolean;
  function visible(value: boolean) {
    hidden = !value;
    document.dispatchEvent(new Event('visibilitychange'));
  }
  beforeEach(() => {
    hidden = false;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps one clock through repeated polls and releases it on clear and every unmount', async () => {
    expect.assertions(10);
    async function checkLifetime(offset: number) {
      const { wrapper, watching } = mountedProgress();
      try {
        for (let poll = 0; poll < 20; poll += 1) watching.value = viewing(offset + poll);
        await nextTick();
        expect(vi.getTimerCount()).toBe(1);
        watching.value = undefined;
        await nextTick();
        expect(wrapper.text()).toBe('0/0/0');
        expect(vi.getTimerCount()).toBe(0);
        watching.value = viewing();
        expect(vi.getTimerCount()).toBe(1);
      } finally {
        wrapper.unmount();
      }
      visible(true);
      window.dispatchEvent(new Event('pageshow'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(vi.getTimerCount()).toBe(0);
    }
    await checkLifetime(0);
    await checkLifetime(1000);
  });

  it('pauses while hidden, catches up from wall time and stops after expiry', async () => {
    expect.assertions(8);
    const { wrapper } = mountedProgress();
    try {
      await vi.advanceTimersByTimeAsync(3000);
      expect(wrapper.text()).toBe('3/60/5');
      visible(false);
      expect(vi.getTimerCount()).toBe(0);
      vi.setSystemTime(start + 30000);
      visible(true);
      await nextTick();
      expect(wrapper.text()).toBe('30/60/50');
      expect(vi.getTimerCount()).toBe(1);
      vi.setSystemTime(start + 45000);
      window.dispatchEvent(new Event('pageshow'));
      await nextTick();
      expect(wrapper.text()).toBe('45/60/75');
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(16000);
      expect(wrapper.text()).toBe('60/60/100');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      wrapper.unmount();
    }
  });

  it('catches up on focus when visibilitychange is missing after sleep', async () => {
    expect.assertions(2);
    const { wrapper } = mountedProgress();
    try {
      visible(false);
      vi.setSystemTime(start + 30000);
      hidden = false;
      window.dispatchEvent(new Event('focus'));
      await nextTick();
      expect(wrapper.text()).toBe('30/60/50');
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      wrapper.unmount();
    }
  });

  it('stays paused when a cached panel receives a replacement and restarts on activation', async () => {
    expect.assertions(5);
    const { wrapper, open, watching } = mountedProgress();
    try {
      open.value = false;
      await nextTick();
      expect(vi.getTimerCount()).toBe(0);
      watching.value = viewing(10000);
      visible(true);
      vi.setSystemTime(start + 25000);
      expect(vi.getTimerCount()).toBe(0);
      open.value = true;
      await nextTick();
      expect(wrapper.text()).toBe('15/60/25');
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(3000);
      expect(wrapper.text()).toBe('18/60/30');
    } finally {
      wrapper.unmount();
    }
  });

  it('uses the replacement window and clamps the displayed percentage at either end', async () => {
    expect.assertions(6);
    const { wrapper, watching } = mountedProgress();
    try {
      watching.value = viewing(3000);
      await nextTick();
      expect(wrapper.text()).toBe('0/60/0');
      await vi.advanceTimersByTimeAsync(6000);
      expect(wrapper.text()).toBe('3/60/5');
      watching.value = viewing(-90000);
      await nextTick();
      expect(wrapper.text()).toBe('60/60/100');
      expect(vi.getTimerCount()).toBe(0);
      watching.value = viewing(6000);
      await nextTick();
      expect(wrapper.text()).toBe('0/60/0');
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      wrapper.unmount();
    }
  });
});
