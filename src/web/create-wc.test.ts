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

/** A separate history makes a remount distinguishable from a move that keeps its current route. */
function createViewRouter() {
  const page = defineComponent(() => () => h('p', useRoute().path));
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: page },
      { path: '/history', component: page },
    ],
  });
}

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

  it('#492 retires the previous router before starting the last connected replacement', async () => {
    expect.assertions(10);
    const name = 'test-trakt-swap';
    const entry = defineComponent(() => () => h(RouterView));
    const routers: ReturnType<typeof createViewRouter>[] = [];
    let active: ReturnType<typeof createViewRouter> | undefined;
    vi.mocked(RouterService.init).mockImplementation(() => {
      if (active) return active;
      active = createViewRouter();
      routers.push(active);
      return active;
    });
    vi.mocked(destroyServices).mockImplementation(async () => {
      active = undefined;
    });
    customElements.define(name, createElementInstance(entry, { name }));
    const first = document.createElement(name);
    const transient = document.createElement(name);
    const last = document.createElement(name);
    try {
      document.body.append(first);
      await flushPromises();
      expect(active).toBeDefined();
      first.replaceWith(transient);
      transient.replaceWith(last);
      document.body.prepend(last);
      await flushPromises();
      expect(destroyServices).toHaveBeenCalledTimes(1);
      expect(initServices).toHaveBeenCalledTimes(2);
      expect(routers).toHaveLength(2);
      expect(active).toBe(routers[1]);
      await routers[1].push('/history');
      await flushPromises();
      expect(last.shadowRoot?.textContent).toBe('/history');
      last.after(first);
      last.remove();
      await flushPromises();
      expect(routers).toHaveLength(3);
      expect(first.shadowRoot?.textContent).toBe('/');
      expect(initServices).toHaveBeenCalledTimes(3);
    } finally {
      first.remove();
      transient.remove();
      last.remove();
      await flushPromises();
      vi.mocked(RouterService.init).mockReset();
      vi.mocked(destroyServices).mockReset();
    }
    expect(getActivePinia()).toBeUndefined();
  });

  it('#492 preserves the active view and route when the same element moves', async () => {
    expect.assertions(5);
    const name = 'test-trakt-move';
    const entry = defineComponent(() => () => h(RouterView));
    const router = createViewRouter();
    vi.mocked(RouterService.init).mockReturnValue(router);
    customElements.define(name, createElementInstance(entry, { name }));
    const element = document.createElement(name);
    const target = document.createElement('main');
    try {
      document.body.append(element, target);
      await router.isReady();
      await router.push('/history');
      const original = getActivePinia();
      target.append(element);
      await flushPromises();
      expect(initServices).toHaveBeenCalledTimes(1);
      expect(destroyServices).not.toHaveBeenCalled();
      expect(getActivePinia()).toBe(original);
      expect(element.shadowRoot?.textContent).toBe('/history');
    } finally {
      target.remove();
      element.remove();
      await flushPromises();
    }
    expect(destroyServices).toHaveBeenCalledTimes(1);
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
