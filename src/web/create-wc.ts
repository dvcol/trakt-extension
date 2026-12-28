import { createPinia, disposePinia, getActivePinia, setActivePinia } from 'pinia';
import { defineCustomElement, getCurrentInstance, h, onUnmounted } from 'vue';

import type { Component } from 'vue';
import type { DefineOption } from '~/web/define-component';

import { RouterService } from '~/services/router.service';
import { destroyServices, initServices } from '~/web/init-services';

type ElementOptions = DefineOption & { name: string };

/** Install the router on the app that mounts the element so routed views share its shadow root. */
export const createElementInstance = (component: Component, { name, ...options }: ElementOptions) => {
  return defineCustomElement({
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

      initServices(options.view, startup.signal).catch(error => console.error('Failed to initialize services.', error));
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
};
