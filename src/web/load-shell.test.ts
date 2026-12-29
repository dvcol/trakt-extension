import { flushPromises } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadShell } from './load-shell';

describe('#252 recover the PWA shell', () => {
  afterEach(() => {
    document.getElementById('retry-shell')?.remove();
    vi.restoreAllMocks();
  });

  it('only retries a missing component on demand, including after a second failure', async () => {
    expect.assertions(7);
    const button = document.createElement('button');
    button.id = 'retry-shell';
    button.hidden = true;
    document.body.appendChild(button);
    const error = new TypeError('Failed to fetch dynamically imported module: /app.js');
    const load = vi.fn().mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockResolvedValue('ready');
    const app = loadShell(load);
    await flushPromises();
    expect(button.hidden).toBeFalsy();
    expect(load).toHaveBeenCalledTimes(1);
    button.click();
    await flushPromises();
    expect(button.hidden).toBeFalsy();
    expect(load).toHaveBeenCalledTimes(2);
    button.click();
    await expect(app).resolves.toBe('ready');
    expect(button.hidden).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('leaves a host without the PWA retry button in charge of error handling', async () => {
    expect.assertions(1);
    const error = new TypeError('Importing a module script failed.');
    await expect(
      loadShell(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });

  it('surfaces unrelated errors without waiting for input', async () => {
    expect.assertions(2);
    const button = document.createElement('button');
    button.id = 'retry-shell';
    button.hidden = true;
    document.body.appendChild(button);
    const error = new TypeError('Invalid component state');
    await expect(
      loadShell(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(button.hidden).toBeTruthy();
  });
});
