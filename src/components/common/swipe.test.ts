import { shallowMount } from '@vue/test-utils';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';

import NavbarComponent from './navbar/NavbarComponent.vue';
import PanelContent from './panel/PanelContent.vue';
import PanelTrailers from './panel/PanelTrailers.vue';

import { NavbarService } from '~/services/navbar.service';

const push = vi.hoisted(() => vi.fn());
vi.mock('vue-router', () => ({ useRoute: () => ({ name: 'calendar' }), useRouter: () => ({ push }) }));
vi.mock('~/components/common/navbar/NavbarSettingsDopdown.vue', () => ({ default: { name: 'NavbarSettingsDropdown' } }));
vi.mock('~/components/common/video/YoutubePlayer.vue', () => ({ default: { name: 'YoutubePlayer' } }));
vi.mock('~/stores/settings/extension.store', () => ({
  useExtensionSettingsStoreRefs: () => ({ enabledRoutes: ref(['history', 'calendar', 'search']), iconOnly: ref(false) }),
}));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn() } }));
vi.mock('~/utils/window.utils', async importOriginal => ({
  ...(await importOriginal<typeof import('~/utils/window.utils')>()),
  watchMedia: () => ref(false),
}));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));

/** Send the two halves of a gesture through the component's real DOM listeners. */
function swipe(surface: Element, deltaX: number, deltaY = 0) {
  const start = new Event('touchstart');
  const end = new Event('touchend');
  Object.defineProperty(start, 'targetTouches', { value: [{ clientX: 250, clientY: 20 }] });
  Object.defineProperty(end, 'changedTouches', { value: [{ clientX: 250 + deltaX, clientY: 20 + deltaY }] });
  surface.dispatchEvent(start);
  surface.dispatchEvent(end);
}

describe('touch navigation', () => {
  afterEach(() => {
    push.mockClear();
    NavbarService.destroy();
  });

  it('changes tabs in both directions while a short downward swipe opens the drawer', async () => {
    expect.assertions(2);
    const navbar = shallowMount(NavbarComponent, { slots: { drawer: '<div />' } });
    onTestFinished(() => navbar.unmount());
    swipe(navbar.element, -225);
    swipe(navbar.element, 225);
    swipe(navbar.element, 0, 10);
    await nextTick();
    expect(push.mock.calls).toStrictEqual([[{ name: 'search' }], [{ name: 'history' }]]);
    expect(navbar.classes()).toContain('drawer');
  });

  it('dismisses the focused drawer control on an outside touch and resets on unmount', async () => {
    expect.assertions(6);
    const navbar = shallowMount(NavbarComponent, { attachTo: document.body, slots: { drawer: '<button>Filter</button>' } });
    try {
      const control = navbar.get('button').element;
      control.focus();
      await navbar.trigger('pointerenter', { pointerType: 'mouse' });
      expect(navbar.classes()).toContain('drawer');
      NavbarService.hideDrawer();
      await nextTick();
      expect(control.matches(':focus')).toBeFalsy();
      expect(navbar.classes()).not.toContain('drawer');
      await navbar.trigger('pointerenter', { pointerType: 'touch' });
      expect(navbar.classes()).not.toContain('drawer');
      await navbar.trigger('pointerenter', { pointerType: 'pen' });
      expect(NavbarService.open.value).toBeTruthy();
    } finally {
      navbar.unmount();
    }
    expect(NavbarService.open.value).toBeFalsy();
  });

  it('only closes the details panel on a long rightward swipe without vertical scrolling', () => {
    expect.assertions(2);
    const panel = shallowMount(PanelContent);
    onTestFinished(() => panel.unmount());
    swipe(panel.element, -450);
    swipe(panel.element, 100);
    swipe(panel.element, 450, 350);
    expect(panel.emitted('onClose')).toBeUndefined();
    swipe(panel.element, 450);
    expect(panel.emitted('onClose')).toHaveLength(1);
  });

  it('moves the trailer carousel one step in each direction', () => {
    expect.assertions(1);
    const moves: string[] = [];
    const carousel = defineComponent({
      name: 'TrailerCarousel',
      setup(_, { expose }) {
        expose({ prev: () => moves.push('previous'), next: () => moves.push('next') });
        return () => h('section');
      },
    });
    const panel = shallowMount(PanelTrailers, {
      props: { trailers: [{ id: 'preview', title: 'Preview' }] },
      global: { stubs: { Carousel: carousel } },
    });
    onTestFinished(() => panel.unmount());
    swipe(panel.element, 120);
    swipe(panel.element, -120);
    expect(moves).toStrictEqual(['next', 'previous']);
  });
});
