import { sessionStorage as session } from '@dvcol/web-extension-utils/chrome/storage';
import { z } from 'zod';

import type { DefineOption } from '~/web/define-component';

import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { readWithDeadline } from '~/utils/read-deadline';

export const selectionRoute = Symbol('search-selection');

type Target = { surface: 'popup' | 'panel'; windowId: number } | { surface: 'options'; tabId: number };
const selection = z.object({ text: z.string().trim().min(1), opened: z.number().int(), context: z.string() });
const lifetime = 60000;
const openTimeout = 5000;

function keyFor(target: Target) {
  const id = target.surface === 'options' ? target.tabId : target.windowId;
  return `search.selection.${target.surface}.${id}`;
}

/** Chrome can report windowId -1 for popups and panels. A live document holds one lock for its actual window. */
function viewLock(target: Target) {
  if (target.surface !== 'options' && typeof navigator.locks?.query === 'function') return `${keyFor(target)}.view`;
}

/** The worker and view see the same lock owner, even after the worker restarts. */
async function currentContext(target: Target) {
  const lock = viewLock(target);
  if (lock) {
    const snapshot = await readWithDeadline(() => navigator.locks.query(), new AbortController().signal, 3000);
    return snapshot.held?.find(entry => entry.name === lock)?.clientId;
  }
  const { surface } = target;
  if (surface === 'options' && !chrome.runtime?.getContexts) return keyFor(target);
  const filter: chrome.runtime.ContextFilter = {};
  if (surface === 'options') {
    filter.tabIds = [target.tabId];
    filter.contextTypes = ['TAB'];
  } else {
    filter.windowIds = [target.windowId];
    filter.contextTypes = [surface === 'panel' ? 'SIDE_PANEL' : 'POPUP'];
  }
  const contexts = await readWithDeadline(() => chrome.runtime.getContexts(filter), new AbortController().signal, 3000);
  if (contexts.length === 1) return contexts[0].contextId;
}

/** A cold opening can resolve before Chrome has attached its document. */
async function openedContext(target: Target, signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw new DOMException('Opening cancelled', 'AbortError');
  const id = await currentContext(target);
  if (id) return id;
  await new Promise<void>(resolve => {
    setTimeout(resolve, 50);
  });
  return openedContext(target, signal);
}

/** Discard abandoned openings. The UI claims the selection before waiting for sign-in and store hydration. */
async function pending(area: chrome.storage.StorageArea, key: string, signal: AbortSignal) {
  const stored = await readWithDeadline(() => area.get(key), signal, 3000);
  const items = selection.array().safeParse(stored[key]);
  const now = Date.now();
  if (!items.success) return [];
  return items.data.filter(item => item.opened <= now && now - item.opened < lifetime);
}

/** Unknown window IDs cannot identify a destination, but a disappearing document can rule out a late replacement. */
async function unassignedViews(target: Target) {
  if (!viewLock(target) || !chrome.runtime.getContexts) return [];
  const contexts = await chrome.runtime.getContexts({ contextTypes: [target.surface === 'panel' ? 'SIDE_PANEL' : 'POPUP'] });
  return contexts.filter(entry => entry.windowId === -1).map(entry => entry.contextId);
}

/** A new view can register and disappear while the worker is still waiting for its first context lookup. */
async function firstDocument(area: chrome.storage.StorageArea, target: Target, signal: AbortSignal) {
  const marker = `${keyFor(target)}.view`;
  const registered = new Promise<string>(resolve => {
    const changed = (changes: Record<string, chrome.storage.StorageChange>) => {
      const id: unknown = changes[marker]?.newValue;
      if (typeof id === 'string' && id) resolve(id);
    };
    area.onChanged.addListener(changed);
    signal.addEventListener('abort', () => area.onChanged.removeListener(changed), { once: true });
  });
  // A positive snapshot at click time takes precedence over a later, faster registration.
  const [existing, opening] = await Promise.all([currentContext(target), unassignedViews(target)]);
  if (existing) return existing;
  const first = await Promise.race([registered, openedContext(target, signal)]);
  if (opening.length) {
    const current = await unassignedViews(target);
    if (opening.some(id => !current.includes(id))) return;
  }
  return first;
}

type Opening = { text: string; opened?: Promise<void> };

/** Reserve write order at click time, while Chrome can still finish opening views out of order. */
export async function queueSelection(target: Target, { text, opened }: Opening) {
  if (!session) {
    await opened;
    throw new Error('Extension session storage unavailable');
  }
  const key = keyFor(target);
  const area = session;
  const lookupLifetime = new AbortController();
  const lookup = readWithDeadline(
    async () => {
      // Capture the first document while the browser is opening. It may close before the opener acknowledges it.
      const [context] = await Promise.all([firstDocument(area, target, lookupLifetime.signal), opened]);
      return context;
    },
    lookupLifetime.signal,
    openTimeout,
  ).finally(() => lookupLifetime.abort());
  const opening = Promise.allSettled([lookup]);
  await withStorageLock(key, async () => {
    const [context] = await opening;
    if (context.status === 'rejected') throw context.reason;
    if (!context.value) return;
    const items = await pending(area, key, new AbortController().signal);
    if ((await currentContext(target)) !== context.value) return;
    await area.set({ [key]: [...items, { text, opened: Date.now(), context: context.value }] });
  });
}

async function currentTarget(view: DefineOption['view']): Promise<Target | undefined> {
  if (!view || view.web) return;
  if (view.popup || view.panel) {
    const { id } = await chrome.windows.getCurrent();
    if (id !== undefined) return { surface: view.panel ? 'panel' : 'popup', windowId: id };
  } else if (view.option) {
    const tab = await chrome.tabs.getCurrent();
    if (tab?.id !== undefined) return { surface: 'options', tabId: tab.id };
  }
}

/** Subscribe before reading to handle an already mounted view and a cold launch with the same claim. */
export async function observeSelections(
  { view, signal }: { view: DefineOption['view']; signal: AbortSignal },
  accept: (text: string) => Promise<void>,
) {
  if (!session || signal.aborted) return;
  const target = await currentTarget(view);
  if (!target || signal.aborted) return;
  const lock = viewLock(target);
  const area = session;
  const subscribe = () => subscribeToSelections({ area, target, signal }, accept);
  if (!lock) return subscribe();
  // Opening the popup or panel URL in a tab must not claim the toolbar's selection.
  if (await chrome.tabs.getCurrent()) return;
  await withStorageLock(
    lock,
    async () => {
      await subscribe();
      if (signal.aborted) return;
      await new Promise<void>(resolve => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
    signal,
  );
}

/** Claim queued items and new clicks only for this document. */
async function subscribeToSelections(
  { area, target, signal }: { area: chrome.storage.StorageArea; target: Target; signal: AbortSignal },
  accept: (text: string) => Promise<void>,
) {
  const context = await readWithDeadline(waiting => openedContext(target, waiting), signal, openTimeout);
  if (signal.aborted) return;
  const key = keyFor(target);
  const claim = () =>
    withStorageLock(
      key,
      async () => {
        const items = await pending(area, key, signal);
        if (signal.aborted) return [];
        // Only the active document may retire an abandoned launch for the same window.
        if (items.some(item => item.context !== context) && (await currentContext(target)) !== context) return [];
        if (signal.aborted) return [];
        await area.remove(key);
        return items.filter(item => item.context === context);
      },
      signal,
    );
  const report = () => {
    if (!signal.aborted) console.error('Failed to open the selected text.');
  };
  let delivery = Promise.resolve();
  function receive() {
    // Claim immediately even when an earlier navigation is waiting for app startup.
    claim()
      .then(items => {
        items.forEach(item => {
          delivery = delivery
            .then(async () => {
              if (!signal.aborted) await accept(item.text);
            })
            .catch(report);
        });
      })
      .catch(report);
  }
  function changed(changes: Record<string, chrome.storage.StorageChange>) {
    if (changes[key]?.newValue !== undefined) receive();
  }

  area.onChanged.addListener(changed);
  signal.addEventListener('abort', () => area.onChanged.removeListener(changed), { once: true });
  receive();

  // Announce the first document independently of the queue lock held during browser startup.
  const marker = `${key}.view`;
  try {
    await area.set({ [marker]: context });
    await area.remove(marker);
  } catch {
    // The worker can still discover the live view during its next lookup.
    if (!signal.aborted) console.error('Failed to announce the search destination.');
  }
}
