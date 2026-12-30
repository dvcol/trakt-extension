import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

import { JSDOM } from 'jsdom';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { Mock } from 'vitest';

/** Run only the recovery script from the built page, with all external modules unavailable. */
async function openShell(): Promise<{ button: HTMLButtonElement; reload: Mock<() => void>; window: JSDOM['window'] }> {
  const { window } = new JSDOM(await readFile('dist/index.html', 'utf8'));
  const { document, customElements } = window;
  const reload = vi.fn<() => void>();
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
    window.close();
  });
  const button = document.querySelector<HTMLButtonElement>('#reload-shell');
  const script = document.querySelector('script#shell-recovery:not([src])')?.textContent ?? '';
  if (!button || !script) throw new Error('Missing recovery in the initial HTML');
  runInNewContext(script, { document, customElements, setTimeout, clearTimeout, window: { location: { reload } } }, { timeout: 1000 });
  return { button, reload, window };
}

describe('#499 PWA startup before the entry module runs', () => {
  it('offers a manual reload if the first download stalls', async () => {
    expect.assertions(4);
    const { button, reload } = await openShell();
    expect(button.hidden).toBeTruthy();
    vi.advanceTimersByTime(15_000);
    expect(button.hidden).toBeFalsy();
    expect(reload).not.toHaveBeenCalled();
    button.click();
    expect(reload).toHaveBeenCalledExactlyOnceWith();
  });

  it.each([0, 16_000])('retires the reload control when the app arrives after %i ms', async delay => {
    expect.assertions(3);
    const { button, reload, window } = await openShell();
    vi.advanceTimersByTime(delay);
    window.customElements.define('wc-trakt-extension', class extends window.HTMLElement {});
    await window.customElements.whenDefined('wc-trakt-extension');
    expect(button.isConnected).toBeFalsy();
    expect(vi.getTimerCount()).toBe(0);
    expect(reload).not.toHaveBeenCalled();
  });
});
