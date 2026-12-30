import { mount } from '@vue/test-utils';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { markRaw } from 'vue';

import TagLink from './TagLink.vue';

import IconDownload from '~/components/icons/IconDownload.vue';
import IconSearch from '~/components/icons/IconSearch.vue';

const tag = {
  label: 'Download movie',
  short: 'Download',
  url: 'https://example.com/film',
  icon: markRaw(IconDownload),
  iconImgProps: { disabled: true },
};

describe('custom link names and feedback', () => {
  it('uses the full name for icon-only links and keeps a single activation target', async () => {
    expect.assertions(7);
    const follow = vi.fn();
    const view = mount(TagLink, { props: { short: true, tag: { ...tag, iconOnly: true }, onOnClick: follow } });
    onTestFinished(() => view.unmount());
    const anchor = view.get('a');
    expect(anchor.attributes('aria-label')).toBe(tag.label);
    expect(anchor.attributes('title')).toBe(tag.url);
    expect(anchor.text()).toBe('');
    expect(view.get('svg').attributes('aria-hidden')).toBe('true');
    expect(view.get('svg').attributes('focusable')).toBe('false');
    await anchor.trigger('click');
    expect(follow).toHaveBeenCalledExactlyOnceWith(tag.url);
    await view.setProps({ tag });
    expect(anchor.attributes('aria-label')).toBeUndefined();
  });

  it('keeps the feedback while either pointer or keyboard is still on the link', async () => {
    expect.assertions(6);
    const view = mount(TagLink, { props: { tag } });
    onTestFinished(() => view.unmount());
    const anchor = view.get('a');
    expect(anchor.text()).toBe(tag.label);
    expect(view.find('animate').exists()).toBeFalsy();
    await anchor.trigger('focus');
    expect(view.find('animate').exists()).toBeTruthy();
    await anchor.trigger('pointerenter');
    await anchor.trigger('blur');
    expect(view.find('animate').exists()).toBeTruthy();
    await anchor.trigger('focus');
    await anchor.trigger('pointerleave');
    expect(view.find('animate').exists()).toBeTruthy();
    await anchor.trigger('blur');
    expect(view.find('animate').exists()).toBeFalsy();
  });

  it('leaves other disabled list icons static', async () => {
    expect.assertions(2);
    const search = { ...tag, icon: markRaw(IconSearch) };
    const view = mount(TagLink, { props: { tag: search } });
    onTestFinished(() => view.unmount());
    await view.get('a').trigger('focus');
    expect(view.find('animate').exists()).toBeFalsy();
    await view.get('a').trigger('pointerenter');
    expect(view.find('animate').exists()).toBeFalsy();
  });

  it('keeps the standalone animation and the panel freeze setting', async () => {
    expect.assertions(2);
    const icon = mount(IconDownload);
    onTestFinished(() => icon.unmount());
    const animation = icon.get('animate[attributeName="d"]');
    expect(animation.attributes('repeatCount')).toBe('indefinite');
    await icon.setProps({ freeze: true });
    expect(animation.attributes('repeatCount')).toBe('0');
  });
});
