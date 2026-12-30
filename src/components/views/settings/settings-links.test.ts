import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { defineComponent, h, KeepAlive, nextTick, ref } from 'vue';

import SettingsLinks from './SettingsLinks.vue';
import { parseLinkImport } from './link-import';

import type { CustomLink } from '~/models/link.model';

const dictionary = ref<Record<string, CustomLink>>({});
const addLink = vi.fn((link: CustomLink) => {
  dictionary.value[link.id] = link;
});
const success = vi.hoisted(() => vi.fn());

vi.mock('~/stores/settings/links.store', () => ({
  useLinksStore: () => ({ addLink }),
  useLinksStoreRefs: () => ({
    linkDictionary: dictionary,
    aliasEnabled: ref(false),
    openLinkInActiveTab: ref(false),
    openLinkInBackground: ref(false),
    exporting: ref(false),
  }),
}));
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStoreRefs: () => ({ simklEnabled: ref(false) }) }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { message: { success } } }));
vi.mock('~/services/logger.service', () => ({ Logger: { error: vi.fn() } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));

const movie = { label: 'Film', url: 'https://example.com/{title}', scopes: ['movie'], iconType: 'download', genres: ['Comedy'] };
const series = { ...movie, label: 'Show', scopes: ['show'], view: 'list' };

/** jsdom exposes the element but does not implement native dialog methods. */
function mountEditor() {
  const active = ref(true);
  const host = defineComponent({
    name: 'LinkEditorHost',
    setup: () => () => h(KeepAlive, null, { default: () => active.value && h(SettingsLinks) }),
  });
  const view = mount(host, { attachTo: document.body, global: { stubs: { Select: true, Popconfirm: true } } });
  onTestFinished(() => view.unmount());
  const dialog = view.get('dialog');
  const close = vi.fn();
  const showModal = vi.fn();
  Object.defineProperties(dialog.element, { close: { value: close }, showModal: { value: showModal } });
  const trigger = view.get('button[aria-haspopup="dialog"]');
  return { view, active, dialog, close, showModal, trigger };
}

describe('custom link imports', () => {
  afterEach(() => {
    dictionary.value = {};
    addLink.mockClear();
    success.mockClear();
  });

  it('accepts single links, exported arrays and dictionaries with a cleared icon', () => {
    expect.assertions(3);
    expect(parseLinkImport(JSON.stringify(movie))).toStrictEqual([movie]);
    expect(parseLinkImport(JSON.stringify([movie, series]))).toStrictEqual([movie, series]);
    expect(parseLinkImport(JSON.stringify({ 0: { ...series, iconType: null } }))).toStrictEqual([{ ...series, iconType: undefined }]);
  });

  it.each(['', '{', '[]', '{}', 'null', 'true', '"movie"'])('rejects empty or malformed input %j', text => {
    expect.assertions(1);
    expect(parseLinkImport(text)).toBeUndefined();
  });

  it.each([{ label: '  ' }, { url: 3 }, { scopes: [] }, { scopes: ['unknown'] }, { genres: 'Comedy' }, { view: 'missing' }])(
    'rejects the whole batch when one link contains %j',
    invalid => {
      expect.assertions(2);
      const broken = { ...series, ...invalid };
      expect(parseLinkImport(JSON.stringify([movie, broken]))).toBeUndefined();
      expect(parseLinkImport(JSON.stringify({ first: movie, second: broken }))).toBeUndefined();
    },
  );

  it('keeps supported presentation settings and strips component properties', () => {
    expect.assertions(1);
    const styled = { ...movie, round: true, bordered: false };
    const data = { ...styled, iconProps: { size: 50 }, icon: 'ignored' };
    expect(parseLinkImport(JSON.stringify(data))).toStrictEqual([styled]);
  });

  it('closes on cancellation or deactivation without changing stored links', async () => {
    expect.assertions(5);
    const { trigger, dialog, close, showModal, active } = mountEditor();
    await trigger.trigger('click');
    expect(showModal).toHaveBeenCalledExactlyOnceWith();
    await dialog.get('textarea').setValue(JSON.stringify(movie));
    await dialog.get('button').trigger('click');
    expect(close).toHaveBeenCalledExactlyOnceWith();
    await trigger.trigger('click');
    active.value = false;
    await nextTick();
    expect(close).toHaveBeenCalledTimes(2);
    expect(addLink).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it('enables export only once there are links to import again', async () => {
    expect.assertions(3);
    const { view, trigger, dialog } = mountEditor();
    const download = view.get('button.export-button:not([aria-haspopup])');
    expect(download.attributes('disabled')).toBeDefined();
    expect(trigger.attributes('disabled')).toBeUndefined();
    await trigger.trigger('click');
    await dialog.get('textarea').setValue(JSON.stringify(movie));
    await dialog.findAll('button')[1].trigger('click');
    expect(download.attributes('disabled')).toBeUndefined();
  });

  it('uses the restored view defaults and preserves unsaved edits on another link', async () => {
    expect.assertions(3);
    dictionary.value = { old: { id: 'old', label: 'Before', url: movie.url, scopes: ['movie'] } };
    const { view, trigger, dialog } = mountEditor();
    await view.get('.link-card input').setValue('Edit in progress');
    await trigger.trigger('click');
    await dialog.get('textarea').setValue(JSON.stringify(movie));
    await dialog.findAll('button')[1].trigger('click');
    const imported = Object.values(dictionary.value).find(link => link.label === movie.label);
    expect(imported).toMatchObject({ view: 'panel', bordered: true, genreMode: 'some', type: 'default' });
    expect(dictionary.value.old.label).toBe('Before');
    expect(view.get<HTMLInputElement>('.link-card input').element.value).toBe('Edit in progress');
  });

  it('blocks invalid saves and renders corrected entries immediately with independent IDs', async () => {
    expect.assertions(10);
    const { view, trigger, dialog, close } = mountEditor();
    await trigger.trigger('click');
    expect(dialog.attributes('aria-label')).toBe('import_links');
    const input = dialog.get('textarea');
    expect(input.attributes('aria-label')).toBe('import_links_modal_label');
    const save = dialog.findAll('button')[1];
    await input.setValue(JSON.stringify([movie, { ...series, scopes: [] }]));
    expect(input.attributes('aria-invalid')).toBe('true');
    expect(save.attributes('disabled')).toBeDefined();
    await save.trigger('click');
    expect(addLink).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
    await input.setValue(
      JSON.stringify([
        { ...movie, id: 1 },
        { ...series, id: 1 },
      ]),
    );
    await save.trigger('click');
    expect(Object.values(dictionary.value).map(link => link.label)).toStrictEqual(['Film', 'Show']);
    expect(view.findAll('.link-card')).toHaveLength(2);
    expect(close).toHaveBeenCalledExactlyOnceWith();
    expect(input.element.value).toBe('');
  });
});
