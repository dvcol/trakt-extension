import { mount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AnchorLink from './AnchorLink.vue';

import { useOpenLink } from '~/stores/composable/use-links';
import { useLinksStore } from '~/stores/settings/links.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const { create, update, api } = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), api: { enabled: true } }));
vi.mock('@dvcol/web-extension-utils/chrome/tabs', () => ({
  createTab: create,
  get tabs() {
    return api.enabled ? { update } : undefined;
  },
}));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/services/logger.service', () => ({ Logger: { error: vi.fn(), debug: vi.fn() } }));

const url = 'https://example.test/first';
const replacement = 'https://example.test/second';
const current = { activeLink: true, backgroundLink: false };
const background = { activeLink: false, backgroundLink: true };

async function initialize(settings: typeof current) {
  const pinia = createPinia();
  setActivePinia(pinia);
  await storage.sync.set('settings.links', settings);
  const links = useLinksStore(pinia);
  await links.initLinksStore();
  return { pinia, links };
}

function anchor(pinia: Pinia, href = url) {
  return mount(AnchorLink, { props: { href, text: true, label: 'Title' }, slots: { default: 'Title' }, global: { plugins: [pinia] } });
}

describe('link preferences', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    api.enabled = true;
  });
  afterEach(() => {
    setActivePinia(undefined);
    vi.resetAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
    localStorage.clear();
  });

  it.each([
    { name: 'new background tab', first: current, next: background, updated: url, created: replacement },
    { name: 'current tab', first: background, next: current, updated: replacement, created: url },
  ])('#274 restores the replacement view’s $name preference in the same document', async ({ first, next, updated, created }) => {
    expect.assertions(2);
    const old = await initialize(first);
    const original = anchor(old.pinia);
    try {
      await original.get('a').trigger('click');
    } finally {
      original.unmount();
      disposePinia(old.pinia);
    }
    const second = await initialize(next);
    const view = anchor(second.pinia, replacement);
    try {
      await view.get('a').trigger('click');
      expect(update).toHaveBeenCalledExactlyOnceWith({ url: updated });
      expect(create).toHaveBeenCalledExactlyOnceWith({ url: created, active: false });
    } finally {
      view.unmount();
      disposePinia(second.pinia);
    }
  });

  it('#274 keeps two live owners independent while preferences and href change', async () => {
    expect.assertions(5);
    const first = await initialize(current);
    const one = anchor(first.pinia);
    const second = await initialize(background);
    const two = anchor(second.pinia, replacement);
    try {
      await one.get('a').trigger('click');
      expect(update).toHaveBeenCalledExactlyOnceWith({ url });
      setActivePinia(first.pinia);
      await two.get('a').trigger('click');
      expect(create).toHaveBeenCalledExactlyOnceWith({ url: replacement, active: false });
      first.links.openLinkInActiveTab = false;
      first.links.openLinkInBackground = false;
      await one.setProps({ href: replacement });
      expect(one.get('a').attributes('href')).toBe(replacement);
      await one.get('a').trigger('click');
      expect(create).toHaveBeenLastCalledWith({ url: replacement, active: true });
      await two.get('a').trigger('click');
      expect(create).toHaveBeenLastCalledWith({ url: replacement, active: false });
    } finally {
      one.unmount();
      two.unmount();
      disposePinia(first.pinia);
      disposePinia(second.pinia);
    }
  });

  it('#274 keeps explicit tab options, missing URLs and the web fallback', async () => {
    expect.assertions(4);
    const { pinia } = await initialize(current);
    try {
      const open = useOpenLink();
      open();
      open('');
      open(url, { active: false, current: false });
      expect(create).toHaveBeenCalledExactlyOnceWith({ url, active: false });
      open(replacement, { active: false, current: true });
      expect(update).toHaveBeenCalledExactlyOnceWith({ url: replacement });
      api.enabled = false;
      open(replacement);
      expect(create).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenLastCalledWith({ url: replacement, active: true });
    } finally {
      disposePinia(pinia);
    }
  });

  it.each([
    { target: 'button', href: undefined, shiftKey: false },
    { target: 'button', href: undefined, shiftKey: true },
    { target: 'a', href: url, shiftKey: false },
    { target: 'a', href: url, shiftKey: true },
  ])('keeps Enter on the focused $target without cancelling native activation (shift=$shiftKey)', async ({ target, href, shiftKey }) => {
    expect.assertions(5);
    const { pinia } = await initialize(current);
    const row = document.createElement('div');
    document.body.append(row);
    const onRowKeydown = vi.fn();
    row.addEventListener('keydown', onRowKeydown);
    const onClick = vi.fn((event: MouseEvent) => event.preventDefault());
    const view = mount(AnchorLink, {
      attachTo: row,
      props: { text: true, href, onClick },
      slots: { default: 'Title' },
      global: { plugins: [pinia] },
    });
    try {
      const control = view.get<HTMLElement>(target).element;
      control.focus();
      expect(document.activeElement).toBe(control);
      const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true });
      expect(control.dispatchEvent(event)).toBeTruthy();
      expect(onRowKeydown).not.toHaveBeenCalled();
      expect(onClick).not.toHaveBeenCalled();
      control.click();
      expect(onClick).toHaveBeenCalledExactlyOnceWith(expect.any(MouseEvent), { url: href, label: undefined });
    } finally {
      view.unmount();
      row.remove();
      disposePinia(pinia);
    }
  });

  it('#274 uses a native button for an internal action and respects custom click handling', async () => {
    expect.assertions(6);
    const { pinia } = await initialize(current);
    const onClick = vi.fn((event: MouseEvent) => event.preventDefault());
    const view = mount(AnchorLink, { props: { text: true, onClick, label: 'Details' }, slots: { default: 'Details' }, global: { plugins: [pinia] } });
    try {
      expect(view.get('button').attributes('type')).toBe('button');
      await view.get('button').trigger('click');
      expect(onClick).toHaveBeenCalledExactlyOnceWith(expect.any(MouseEvent), { url: undefined, label: 'Details' });
      await view.setProps({ href: url });
      expect(view.get('a').attributes('href')).toBe(url);
      await view.get('a').trigger('click');
      expect(onClick).toHaveBeenLastCalledWith(expect.any(MouseEvent), { url, label: 'Details' });
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      disposePinia(pinia);
    }
  });
});
