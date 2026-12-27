import type { DefineComponent, WebComponents } from './web/define-component.js';
import type { Component } from 'vue';

export const baseUrl = 'trakt-extension' as const;

type TraktExtension = {
  component: Component;
  WebComponents: WebComponents;
  defineComponent: DefineComponent;
  default: DefineComponent;
};

export type { TraktExtension, DefineComponent, WebComponents };

declare global {
  interface Window {
    trakt: Record<string, unknown>;
  }
}
