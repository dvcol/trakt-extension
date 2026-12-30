export const baseUrl = 'trakt-extension' as const;

/** Module loaded from the hosted web component entry. */
export type TraktExtension = typeof import('./web/define-component.js');
export type { DefineComponent, WebComponents } from './web/define-component.js';

declare global {
  interface Window {
    trakt: Record<string, unknown>;
  }
}
