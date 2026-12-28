import { openPopup } from '@dvcol/web-extension-utils/chrome/action';
import { context } from '@dvcol/web-extension-utils/chrome/context';
import { runtime } from '@dvcol/web-extension-utils/chrome/runtime';
import { openPanel } from '@dvcol/web-extension-utils/chrome/side-panel';
import { createTab } from '@dvcol/web-extension-utils/chrome/tabs';

import type { ContextMenuOnClickedData, Tab } from '@dvcol/web-extension-utils/chrome/models';

import { ContextMenuConstants, ContextMenuId, type ContextMenuIds, ContextMenus } from '~/models/context/context-menu.model';
import { rememberSearches } from '~/services/search-history';
import { queueSelection } from '~/services/search-selection';
import { storage } from '~/utils/browser/browser-storage.utils';

/** Invoke the browser opener during the context-menu gesture, before any storage or routing work. */
async function openSelection(data: ContextMenuOnClickedData, tab?: Tab, panel = false) {
  const text = data.selectionText?.trim();
  const windowId = tab?.windowId;
  if (panel && openPanel && windowId !== undefined) {
    const opened = openPanel({ windowId });
    if (!text) return opened;
    return queueSelection({ surface: 'panel', windowId }, { text, opened });
  }
  if (openPopup) {
    const opened = openPopup(windowId === undefined ? {} : { windowId });
    if (!text) return opened;
    if (windowId === undefined) await opened;
    const id = windowId ?? (await chrome.windows.getCurrent()).id;
    if (id === undefined) throw new Error('Missing popup window');
    return queueSelection({ surface: 'popup', windowId: id }, { text, opened });
  }
  if (!runtime) throw new Error('Extension runtime unavailable');
  const opened = await createTab({ url: runtime.getURL('views/options/index.html'), windowId });
  if (!text) return;
  if (!('id' in opened) || opened.id === undefined) throw new Error('Missing options tab');
  await queueSelection({ surface: 'options', tabId: opened.id }, { text });
}

export const ContextMenusHooks: Record<ContextMenuIds, (data: ContextMenuOnClickedData, tab?: Tab) => void | Promise<void>> = {
  [ContextMenuId.OpenInSideTraktPanel]: (data, tab) => openSelection(data, tab, true),
  [ContextMenuId.OpenInSideTrakt]: (data, tab) => openSelection(data, tab),
  [ContextMenuId.AddToSearchHistory]: async data => {
    const value = data.selectionText?.trim();
    if (!value) return;
    try {
      await rememberSearches([{ value, at: Date.now() }], new AbortController().signal);
    } catch {
      console.error('Failed to add selected text to search history');
    }
  },
} as const;

export const installContextMenus = async (enabled?: Record<ContextMenuIds, boolean>) => {
  if (!context) return;
  if (!enabled) enabled = await storage.local.get<Record<ContextMenuIds, boolean>>(ContextMenuConstants.LocalEnabled);
  if (!enabled) return;

  await context.removeAll();

  return (Object.entries(enabled) as [ContextMenuIds, boolean][])
    .filter(([_, isEnabled]) => isEnabled)
    .map(([id]) => context!.create(ContextMenus[id]));
};
