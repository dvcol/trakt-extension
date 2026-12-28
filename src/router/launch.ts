import { chromeRuntimeId } from '@dvcol/web-extension-utils/chrome/runtime';
import { z } from 'zod';

import { savedRoute } from './saved-route';

import type { Router } from 'vue-router';
import type { DefineOption } from '~/web/define-component';

import { Route, RouterStorageKey } from '~/models/router.model';

function surface(view: DefineOption['view']) {
  if (view?.web) return 'web';
  if (view?.panel) return 'panel';
  if (view?.popup) return 'popup';
  if (view?.option) return 'options';
  return 'web';
}

/** The old global location has no owner. Keep it intact for rollback and start new saves per view and account. */
export function routeKey(account: string, { view, baseUrl, baseName }: DefineOption) {
  const identity = [surface(view), baseUrl ?? '', baseName ?? '', account];
  return `${RouterStorageKey.LastRoute}.v2.${encodeURIComponent(JSON.stringify(identity))}`;
}

export function routeAvailable(name: string) {
  return !!chromeRuntimeId || name.split('-')[0] !== Route.Progress;
}

/** Keep only destinations the current application can render. Never follow a login or catch-all redirect. */
export function loginDestination(router: Router, path: unknown) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return;
  try {
    const resolved = router.resolve(path);
    const destination = savedRoute(resolved);
    if (!destination || !routeAvailable(destination.name)) return;
    const query = { ...destination.query };
    const { day } = resolved.query;
    return router.resolve({
      ...destination,
      query: typeof day === 'string' && destination.name.split('-')[0] === Route.Calendar ? { ...query, day } : query,
    }).fullPath;
  } catch {
    // Broken URL encoding cannot be resumed after sign-in.
  }
}

const redirectLifetime = 15 * 60 * 1000;
const intent = z.object({ destination: z.string(), created: z.number().int() });
const redirectKey = (router: Router) => `trakt.login.destination.${router.options.history.base}`;

/** Keep the destination across a same-tab provider round trip, separate from ordinary route restoration. */
export function rememberLogin(router: Router, path?: unknown) {
  const key = redirectKey(router);
  const destination = loginDestination(router, path);
  try {
    if (!destination) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify({ destination, created: Date.now() }));
  } catch {
    // A blocked session store must not prevent sign-in.
  }
}

export function resumeLogin(router: Router, callback: boolean) {
  const key = redirectKey(router);
  try {
    const entry = sessionStorage.getItem(key);
    if (!entry) return;
    sessionStorage.removeItem(key);
    if (!callback) return;
    const saved = intent.safeParse(JSON.parse(entry));
    if (!saved.success) return;
    const age = Date.now() - saved.data.created;
    if (age >= 0 && age < redirectLifetime) return loginDestination(router, saved.data.destination);
  } catch {
    // Missing or malformed optional navigation falls back to the normal launch path.
  }
}
