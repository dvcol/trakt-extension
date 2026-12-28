import { flushPromises } from '@vue/test-utils';
import { createPinia, defineStore, disposePinia, getActivePinia, setActivePinia } from 'pinia';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, onScopeDispose } from 'vue';
import { createMemoryHistory, createRouter, RouterView, useRoute } from 'vue-router';
import { onRouteRendered } from 'vue-router/experimental';

import { RouterService } from '~/services/router.service';
import { createElementInstance } from '~/web/create-wc';
import { destroyServices, initServices } from '~/web/init-services';

vi.mock('~/services/router.service', () => ({ RouterService: { init: vi.fn() } }));
vi.mock('~/web/init-services', () => ({ initServices: vi.fn(async () => {}), destroyServices: vi.fn(async () => {}) }));

describe('routed web component', () => {
  afterEach(() => {
    const pinia = getActivePinia();
    if (pinia) disposePinia(pinia);
    setActivePinia(undefined);
    vi.clearAllMocks();
  });

  it('settles navigation inside the mounted shadow root and tears down on removal', async () => {
    expect.assertions(8);
    const rendered: string[] = [];
    const disposed = vi.fn();
    const usePanel = defineStore('panel', () => {
      onScopeDispose(disposed);
      return {};
    });
    const panel = defineComponent({
      name: 'MoviePanel',
      setup() {
        usePanel();
        const route = useRoute();
        onRouteRendered(to => rendered.push(to.path));
        return () => h('p', route.path);
      },
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: panel },
        { path: '/movie/:id', component: panel },
      ],
    });
    vi.mocked(RouterService.init).mockReturnValue(router);
    const name = 'test-trakt-router';
    const view = { web: true };
    const entry = defineComponent(() => () => h(RouterView));
    customElements.define(name, createElementInstance(entry, { name, view }));
    const element = document.createElement(name);

    try {
      document.body.appendChild(element);
      await router.isReady();
      await flushPromises();
      expect(initServices).toHaveBeenCalledWith(view, expect.objectContaining({ aborted: false }));
      expect(element.shadowRoot?.textContent).toBe('/');

      await router.push('/movie/42');
      await flushPromises();
      expect(element.shadowRoot?.textContent).toBe('/movie/42');
      expect(rendered).toStrictEqual(['/', '/movie/42']);
    } finally {
      element.remove();
      await flushPromises();
    }
    expect(destroyServices).toHaveBeenCalledExactlyOnceWith();
    expect(vi.mocked(initServices).mock.calls[0][1]?.aborted).toBeTruthy();
    expect(disposed).toHaveBeenCalledExactlyOnceWith();
    expect(getActivePinia()).toBeUndefined();
  });

  it('keeps the active store of a replacement mounted during teardown', async () => {
    expect.assertions(1);
    const replacement = createPinia();
    vi.mocked(destroyServices).mockImplementationOnce(async () => {
      setActivePinia(replacement);
    });
    const entry = defineComponent(() => () => null);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: entry }] });
    vi.mocked(RouterService.init).mockReturnValue(router);
    const name = 'test-trakt-replacement';
    customElements.define(name, createElementInstance(entry, { name }));
    const element = document.createElement(name);
    try {
      document.body.appendChild(element);
      await router.isReady();
    } finally {
      element.remove();
      await flushPromises();
    }
    expect(getActivePinia()).toBe(replacement);
  });
});
