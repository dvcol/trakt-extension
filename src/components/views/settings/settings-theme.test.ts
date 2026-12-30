import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, disposePinia, type Pinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import SettingsTheme from './SettingsTheme.vue';

import buttons from '~/i18n/en/common/button.json';
import theme from '~/i18n/en/settings/settings-theme.json';
import { useI18nStore } from '~/stores/i18n.store';

const fields = ['Background Color', 'Primary Color', 'Secondary Color', 'Tertiary Color'];
const colors = ['#112233', '#224466', '#334455', '#445566'];

/** Use local refs so testing the real form and buttons never writes preferences. */
function preferences() {
  return {
    brand: ref('new'),
    themeColorBackground: ref(colors[0]),
    themeColorMain: ref(colors[1]),
    themeColorDark: ref(colors[2]),
    themeColorDarker: ref(colors[3]),
  };
}

let settings: ReturnType<typeof preferences>;
vi.mock('~/stores/settings/extension.store', () => ({
  Brand: { New: 'new', Old: 'old' },
  useExtensionSettingsStoreRefs: () => settings,
}));

describe('#257 theme color controls', () => {
  let pinia: Pinia;
  let view: VueWrapper;

  beforeEach(() => {
    settings = preferences();
    pinia = setActivePinia(createPinia());
    useI18nStore().setLocale({ ...theme, ...buttons });
    view = mount(SettingsTheme, { attachTo: document.body, global: { plugins: [pinia] } });
  });

  afterEach(() => {
    view.unmount();
    disposePinia(pinia);
    setActivePinia(undefined);
    vi.restoreAllMocks();
  });

  it('associates each color well with its visible label and names all eight buttons', () => {
    expect.assertions(3);
    const wells = view.findAll<HTMLInputElement>('input[type=color]').map(input => input.element);
    expect(wells.map(input => input.value)).toStrictEqual(colors);
    expect(wells.map(input => input.labels?.item(0)?.textContent?.trim())).toStrictEqual(fields);
    const names = view.findAll('button[aria-label]').map(button => button.attributes('aria-label'));
    expect(names).toStrictEqual(fields.flatMap(field => [`Picker for ${field}`, `Reset ${field}`]));
  });

  it('opens the selected well and only resets that color', async () => {
    expect.assertions(3);
    const input = view.findAll<HTMLInputElement>('input[type=color]')[1].element;
    const open = vi.spyOn(input, 'click');
    await view.get('button[aria-label="Picker for Primary Color"]').trigger('click');
    expect(document.activeElement).toBe(input);
    expect(open).toHaveBeenCalledTimes(1);
    await view.get('button[aria-label="Reset Primary Color"]').trigger('click');
    expect([
      settings.themeColorBackground.value,
      settings.themeColorMain.value,
      settings.themeColorDark.value,
      settings.themeColorDarker.value,
    ]).toStrictEqual([colors[0], undefined, colors[2], colors[3]]);
  });

  it('resets the background to transparent and leaves the primary color alone', async () => {
    expect.assertions(2);
    await view.get('button[aria-label="Reset Background Color"]').trigger('click');
    expect(settings.themeColorBackground.value).toBe('transparent');
    expect(settings.themeColorMain.value).toBe(colors[1]);
  });
});
