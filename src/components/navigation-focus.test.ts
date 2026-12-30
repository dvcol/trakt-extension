import { mount, shallowMount } from '@vue/test-utils';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { defineComponent, nextTick, ref } from 'vue';

import AppComponent from './AppComponent.vue';
import NavbarSettingsDropdown from './common/navbar/NavbarSettingsDopdown.vue';

import { Route } from '~/models/router.model';
import { NavbarService } from '~/services/navbar.service';

const push = vi.fn();
const reverse = ref(false);
const footerOpen = ref(false);
const isWatching = ref(true);
const stale = ref(false);
const auths = ref({});
const loading = ref(false);
vi.mock('vue-router', () => ({
  useRouter: () => ({ currentRoute: ref({}), push }),
  RouterView: defineComponent({
    name: 'RouterView',
    inheritAttrs: false,
    setup:
      (_, { slots }) =>
      () =>
        slots.default?.({}),
  }),
}));
vi.mock('~/stores/app-state.store', () => ({
  useAppStateStoreRefs: () => ({ appRef: ref(), mainRef: ref(), footerOpen, reverse, floating: ref(false), panelOpen: ref(false), footerRef: ref() }),
}));
vi.mock('~/stores/settings/auth.store', () => ({
  useAuthSettingsStoreRefs: () => ({ auths, user: ref('current'), isAuthenticated: ref(true) }),
}));
vi.mock('~/stores/settings/user.store', () => ({
  defaultUser: 'default',
  useUserSettingsStoreRefs: () => ({ userSetting: ref(), userSettings: ref({}), userSettingLoading: loading }),
}));
vi.mock('~/stores/settings/extension.store', () => ({ useExtensionSettingsStoreRefs: () => ({ enabledRoutes: ref([Route.Search]) }) }));
vi.mock('~/stores/settings/use-logout', () => ({ useLogout: () => ({}) }));
vi.mock('~/stores/data/watching.store', () => ({ useWatchingStoreRefs: () => ({ isWatching, stale }) }));
vi.mock('~/services/trakt.service', () => ({ TraktService: {} }));
vi.mock('~/services/notification.service', () => ({ NotificationService: {} }));
vi.mock('~/services/logger.service', () => ({ Logger: { error: vi.fn() } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));
vi.mock('~/components/common/debug/DebugProvider.vue', () => ({ default: {} }));
vi.mock('~/components/common/navbar/NavbarComponent.vue', () => ({ default: {} }));
vi.mock('~/components/common/panel/PanelContent.vue', () => ({ default: {} }));
vi.mock('~/components/views/checkin/CheckinComponent.vue', () => ({ default: { name: 'CheckinComponent' } }));

/** Mount the real dropdown, including its menu teleported into the nav. */
function mountMenu() {
  const parentElement = document.createElement('nav');
  document.body.append(parentElement);
  const wrapper = mount(NavbarSettingsDropdown, { attachTo: parentElement, props: { compact: true, routes: [Route.Search], parentElement } });
  onTestFinished(() => {
    wrapper.unmount();
    parentElement.remove();
  });
  const button = wrapper.get('button');
  button.element.focus();
  return button;
}

/** Send keys to the element that actually received focus. */
async function press(key: string, repeat = false) {
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, repeat }));
  await nextTick();
}

describe('navigation menu', () => {
  afterEach(() => {
    push.mockClear();
    reverse.value = false;
    auths.value = {};
    loading.value = false;
    NavbarService.destroy();
  });

  it('navigates to a compact route once and returns focus to the trigger', async () => {
    expect.assertions(7);
    const button = mountMenu();
    expect(button.attributes('aria-label')).toBe('settings');
    await press('Enter');
    expect(button.attributes('aria-expanded')).toBe('true');
    expect(document.activeElement?.textContent).toBe('search');
    await press('Enter', true);
    expect(push).not.toHaveBeenCalled();
    await press('Enter');
    expect(push.mock.calls).toStrictEqual([[{ name: Route.Search }]]);
    expect(button.attributes('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(button.element);
  });

  it.each(['Escape', 'Tab'])('dismisses the hovered menu from the trigger with %s', async key => {
    expect.assertions(3);
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const button = mountMenu();
    await button.trigger('mouseenter');
    await vi.advanceTimersByTimeAsync(150);
    expect(button.attributes('aria-expanded')).toBe('true');
    await press(key);
    expect(button.attributes('aria-expanded')).toBe('false');
    expect(push).not.toHaveBeenCalled();
  });

  it('keeps a pending hover from reopening a dismissed menu', async () => {
    expect.assertions(2);
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const button = mountMenu();
    await button.trigger('mouseenter');
    await press('Enter');
    await press('Escape');
    expect(button.attributes('aria-expanded')).toBe('false');
    await vi.advanceTimersByTimeAsync(150);
    expect(button.attributes('aria-expanded')).toBe('false');
  });

  it('moves past disabled profiles on the bottom bar and dismisses without navigation', async () => {
    expect.assertions(8);
    reverse.value = true;
    auths.value = { another: { trakt: { access_token: 'fixture' } } };
    loading.value = true;
    const button = mountMenu();
    await press(' ');
    expect(document.activeElement?.textContent).toBe('search');
    await press('ArrowUp');
    expect(document.activeElement?.textContent).toBe('settings');
    await press('ArrowDown');
    expect(document.activeElement?.textContent).toBe('search');
    await press('Escape');
    expect(document.activeElement).toBe(button.element);
    await press('ArrowUp');
    expect(button.attributes('aria-expanded')).toBe('true');
    expect(document.activeElement?.textContent).toBe('search');
    await press('Tab');
    expect(button.attributes('aria-expanded')).toBe('false');
    expect(push).not.toHaveBeenCalled();
  });
});

/** Keep the app shell and footer listeners while isolating the check-in transport. */
function mountFooter() {
  const app = shallowMount(AppComponent, {
    attachTo: document.body,
    global: {
      stubs: {
        DialogProvider: { inheritAttrs: false, template: '<slot />' },
        RouterView: false,
        CheckinComponent: { template: '<div><button>Details</button><button>Cancel</button></div>' },
      },
    },
  });
  onTestFinished(() => app.unmount());
  return app.get('footer');
}

describe('check-in footer', () => {
  afterEach(() => {
    isWatching.value = true;
    stale.value = false;
    footerOpen.value = false;
  });

  it('stays open until keyboard focus and the pointer have both left', async () => {
    expect.assertions(4);
    const footer = mountFooter();
    const button = footer.get('button').element;
    button.focus();
    await nextTick();
    expect(footerOpen.value).toBeTruthy();
    await footer.trigger('pointerenter');
    await footer.trigger('pointerleave');
    expect(footerOpen.value).toBeTruthy();
    await footer.trigger('pointerenter');
    button.blur();
    await nextTick();
    expect(footerOpen.value).toBeTruthy();
    await footer.trigger('pointerleave');
    expect(footerOpen.value).toBeFalsy();
  });

  it('keeps the footer open between focusout and focusin on adjacent buttons', async () => {
    expect.assertions(2);
    const footer = mountFooter();
    const [details, cancel] = footer.findAll('button');
    details.element.focus();
    await nextTick();
    expect(footerOpen.value).toBeTruthy();
    await details.trigger('focusout', { relatedTarget: cancel.element });
    expect(footerOpen.value).toBeTruthy();
  });

  it('releases the floating button when the last retry control disappears', async () => {
    expect.assertions(2);
    const footer = mountFooter();
    await footer.trigger('pointerenter');
    stale.value = true;
    isWatching.value = false;
    await nextTick();
    expect(footerOpen.value).toBeTruthy();
    stale.value = false;
    await nextTick();
    expect(footerOpen.value).toBeFalsy();
  });
});
