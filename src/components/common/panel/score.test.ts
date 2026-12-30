import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import PanelScore from './PanelScore.vue';

vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));
vi.mock('~/stores/composable/use-links', () => ({ useOpenLink: () => vi.fn() }));

/** Exercise the same percentage and score conversion the panel displays. */
function mountScore(score?: number) {
  const panel = mount(PanelScore, { props: { score } });
  onTestFinished(() => panel.unmount());
  const dial = panel.get('.progress.editable');
  const press = (key: string, repeat = false) => dial.trigger('keydown', { key, repeat });
  return { panel, dial, press, value: () => dial.attributes('aria-valuenow') };
}

describe('personal rating input', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('stops at the maximum and still accepts the next valid change', async () => {
    expect.assertions(4);
    const { panel, press, value } = mountScore(10);
    await press('ArrowUp');
    await press('ArrowUp', true);
    expect(value()).toBe('100');
    await press('Enter');
    expect(panel.emitted('onEdit')).toBeUndefined();
    await press('ArrowDown');
    expect(value()).toBe('90');
    await press('Enter');
    expect(panel.emitted('onEdit')).toStrictEqual([[9]]);
  });

  it('discards the preview after submission even when rejection leaves focus in place', async () => {
    expect.assertions(4);
    const { panel, press, value } = mountScore(8);
    await press('Enter');
    await press('ArrowDown');
    expect(value()).toBe('70');
    await press('Enter');
    await panel.setProps({ loading: true });
    await panel.setProps({ loading: false });
    expect(value()).toBe('80');
    await press('Enter');
    expect(panel.emitted('onEdit')).toStrictEqual([[7]]);
    await panel.setProps({ score: 4 });
    expect(value()).toBe('40');
  });

  it('lets the keyboard take over the pointer preview before submitting', async () => {
    expect.assertions(4);
    const { dial, panel, press, value } = mountScore(8);
    await dial.trigger('click', { clientX: 0, clientY: -10 });
    expect(value()).toBe('50');
    await press('ArrowDown');
    await vi.advanceTimersByTimeAsync(120);
    expect(value()).toBe('40');
    await press('Enter');
    expect(panel.emitted('onEdit')).toStrictEqual([[4]]);
    expect(value()).toBe('80');
  });

  it('commits two quick clicks once without leaving the preview on screen', async () => {
    expect.assertions(3);
    const { dial, panel, value } = mountScore(8);
    await dial.trigger('click', { clientX: 0, clientY: -10 });
    await dial.trigger('click', { clientX: 0, clientY: -10 });
    expect(panel.emitted('onEdit')).toStrictEqual([[5]]);
    await vi.advanceTimersByTimeAsync(120);
    expect(value()).toBe('80');
    expect(dial.classes()).not.toContain('editing');
  });

  it('uses the tapped position instead of submitting a keyboard removal or the previous tap', async () => {
    expect.assertions(4);
    const { dial, panel, press, value } = mountScore(1);
    await press('ArrowDown');
    const tap = async (clientX: number, clientY: number) => {
      const point = { clientX, clientY };
      await dial.trigger('touchstart', { touches: [point] });
      await dial.trigger('touchend', { touches: [], changedTouches: [point] });
      await dial.trigger('click', point);
    };
    await tap(0, -10);
    expect(panel.emitted('onEdit')).toBeUndefined();
    expect(value()).toBe('50');
    await tap(-10, 0);
    expect(panel.emitted('onEdit')).toStrictEqual([[3]]);
    expect(value()).toBe('10');
  });

  it('uses the release position when a drag moves away from zero', async () => {
    expect.assertions(3);
    const { dial, panel, value } = mountScore(8);
    await dial.trigger('touchmove', { cancelable: true, touches: [{ clientX: 0, clientY: 10 }] });
    expect(value()).toBe('0');
    await dial.trigger('touchend', { cancelable: true, touches: [], changedTouches: [{ clientX: 0, clientY: -10 }] });
    expect(panel.emitted('onEdit')).toStrictEqual([[5]]);
    expect(value()).toBe('80');
  });

  it('drops a cancelled touch before it can overwrite a later score', async () => {
    expect.assertions(3);
    const { dial, panel, value } = mountScore(8);
    await dial.trigger('touchmove', { cancelable: true, touches: [{ clientX: 0, clientY: -10 }] });
    await dial.trigger('touchcancel');
    await dial.trigger('click', { clientX: -10, clientY: 0 });
    await vi.advanceTimersByTimeAsync(120);
    expect(value()).toBe('25');
    await panel.setProps({ loading: true });
    await panel.setProps({ loading: false });
    expect(value()).toBe('80');
    expect(panel.emitted('onEdit')).toBeUndefined();
  });

  it('clears an existing rating only on a deliberate Enter', async () => {
    expect.assertions(4);
    const { panel, press, value } = mountScore(1);
    await press('ArrowDown');
    await press('ArrowDown', true);
    expect(value()).toBe('0');
    await press('Enter', true);
    expect(panel.emitted('onEdit')).toBeUndefined();
    await press('Escape');
    expect(value()).toBe('10');
    await press('ArrowDown');
    await press('Enter');
    expect(panel.emitted('onEdit')).toStrictEqual([[0]]);
  });
});
