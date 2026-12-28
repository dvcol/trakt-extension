import type { Router } from 'vue-router';
import type { RouterOptions } from '~/router';

import { createRouter } from '~/router';

export class RouterService {
  private static instance?: Router;

  static get router() {
    if (!this.instance) throw new Error('Router not initialized');
    return this.instance;
  }

  static init(options: RouterOptions): Router {
    if (this.instance) return this.instance;
    this.instance = createRouter(options);

    return this.instance;
  }

  static destroy() {
    this.instance = undefined;
  }
}
