import { baseUrl, type DefineComponent, type TraktExtension, type WebComponents } from '@dvcol/trakt-extension';

export function register(extension: TraktExtension, name: WebComponents) {
  const define: DefineComponent = extension.defineComponent;
  return define({ baseUrl, view: { web: true } }, name);
}

if (baseUrl !== 'trakt-extension') throw new Error('Unexpected public base URL');
