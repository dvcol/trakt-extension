import { baseUrl, type DefineComponent, type TraktExtension, type WebComponents } from '@dvcol/trakt-extension';

import type * as Hosted from '@dvcol/trakt-extension/dist/lib/web/define-component.js';

export function register(hosted: typeof Hosted) {
  const extension: TraktExtension = hosted;
  const name: WebComponents = extension.WebComponents.TraktExtension;
  const define: DefineComponent = extension.defineComponent;
  return define({ baseUrl, view: { web: true } }, name);
}

if (baseUrl !== 'trakt-extension') throw new Error('Unexpected public base URL');
