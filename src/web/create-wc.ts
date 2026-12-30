import { createPinia, disposePinia, getActivePinia, setActivePinia } from 'pinia';
import { defineCustomElement, getCurrentInstance, h, nextTick, onUnmounted } from 'vue';

import type { Component, VueElementConstructor } from 'vue';
import type { DefineOption } from '~/web/define-component';

import { RouterService } from '~/services/router.service';
import { destroyServices, initServices } from '~/web/init-services';

type ElementOptions = DefineOption & { name: string };

/** Install the router on the app that mounts the element so routed views share its shadow root. */
export const createElementInstance = (component: Component, { name, ...options }: ElementOptions): VueElementConstructor => {
  const TraktElement = defineCustomElement({
    name,
    setup(props) {
      const instance = getCurrentInstance();
      if (!instance) throw new Error('Cannot initialize Side Trakt outside element setup.');

      /** Store initialization registers lifecycle hooks and must run during setup. */
      const { app } = instance.appContext;
      const pinia = createPinia();
      const startup = new AbortController();
      app.use(pinia);
      app.use(RouterService.init({ ...options, signal: startup.signal }));

      initServices(options.view, startup.signal).catch(() => console.error('Failed to initialize services.'));
      onUnmounted(async () => {
        startup.abort();
        try {
          await destroyServices();
        } finally {
          disposePinia(pinia);
          if (getActivePinia() === pinia) setActivePinia(undefined);
        }
      });

      return () => h(component, props);
    },
  });

  return class extends TraktElement {
    private mounted = false;

    override async connectedCallback() {
      // A move reconnects immediately so Vue keeps the existing app and route.
      if (this.mounted) return super.connectedCallback();
      // Let the host finish its DOM changes before waiting for Vue to release the previous router.
      await Promise.resolve();
      await nextTick();
      if (this.mounted || !this.isConnected) return;
      this.mounted = true;
      super.connectedCallback();
    }

    override disconnectedCallback() {
      if (!this.mounted) return;
      super.disconnectedCallback();
      nextTick(() => {
        if (!this.isConnected) this.mounted = false;
      });
    }
  };
};
