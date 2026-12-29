import { CancellablePromise } from '@dvcol/common-utils/http/fetch';
import { TraktClient } from '@dvcol/trakt-http-client';
import { TraktApiResponseError } from '@dvcol/trakt-http-client/models';
import { getActivePinia, type Pinia } from 'pinia';

import { readWriteReceipt } from './write-receipt';

import type { ListPost, SubmitOnce } from './profile-write';
import type { BaseInit, BaseTemplate, BaseTemplateOptions } from '@dvcol/base-http-client';
import type { RecursiveRecord } from '@dvcol/common-utils';
import type { TraktApiParams, TraktApiRequest, TraktApiTemplate } from '@dvcol/trakt-http-client/models';
import type { RateLimit } from '@dvcol/trakt-v2';

import type { CheckinPayload } from '~/models/watching.model';

import { historyId, type HistoryId } from '~/models/history-page.model';

export const MANAGED_CHECKIN = Symbol('check-in');

export function isCheckinConflict(error: unknown): error is TraktApiResponseError {
  return error instanceof TraktApiResponseError && error.response.status === 409;
}

// Reselecting a profile must not reset its quota. Keep no reference to old clients or credentials.
const quotas = new WeakMap<Pinia, Map<string, RateLimit>>();
type Owner = { signal: AbortSignal; account: string };

/** Trakt parameters may contain reactive objects, dates and explicit undefined overrides. */
export function snapshotRequest<Value>(value: Value): Value;
export function snapshotRequest(value: unknown): unknown {
  if (value instanceof Date) return new Date(value);
  if (Array.isArray(value)) return value.map(snapshotRequest);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, snapshotRequest(item)]));
}

/** During the transition both transports spend the selected profile's quota. Cache hits bypass _call. */
export class ProfileTraktClient extends TraktClient {
  private budget?: RateLimit;
  private readonly scope?: Pinia;
  private readonly owner: Owner;

  constructor(owner: Owner, ...args: ConstructorParameters<typeof TraktClient>) {
    super(...args);
    this.owner = { signal: owner.signal, account: owner.account };
    // A snapshot can miss after the user has mounted another view.
    if (owner.account) this.scope = getActivePinia();
  }

  async limits() {
    if (this.budget) return this.budget;
    const { scope } = this;
    const { RateLimit } = await import('@dvcol/trakt-v2');
    if (scope) {
      const byAccount = quotas.get(scope) ?? new Map<string, RateLimit>();
      this.budget = byAccount.get(this.owner.account) ?? new RateLimit();
      byAccount.set(this.owner.account, this.budget);
      quotas.set(scope, byAccount);
    } else this.budget ??= new RateLimit();
    return this.budget;
  }

  get sharedQuota() {
    const enabled =
      import.meta.env.VITE_TRAKT_V2_ACTIVITY === 'true' ||
      import.meta.env.VITE_TRAKT_V2_WATCHING === 'true' ||
      import.meta.env.VITE_TRAKT_V2_CALENDAR === 'true' ||
      import.meta.env.VITE_TRAKT_V2_HISTORY === 'true';
    return enabled && !this.isStaging;
  }

  /** Reserve before the final profile check and keep cancellation active until the receipt is parsed. */
  async postList({ resource, operation, payload }: ListPost, signal: AbortSignal, submit: SubmitOnce) {
    if (this.sharedQuota) await (await this.limits()).reserve(false, signal);
    const endpoint = resource === 'list' ? this.users.list.items : this.sync[resource];
    const { method, url, opts, body } = endpoint[operation];
    return submit(async () => {
      const request = super._call({ method, url, opts, body }, payload, { cache: 'no-store', redirect: 'error' });
      const cancel = () => request.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const response = await request;
        if (response.status !== 200 && !(operation === 'add' && response.status === 201)) throw new Error('Unexpected Trakt list status');
        return await readWriteReceipt(response);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    });
  }

  /** The v1 SDK accepts only number[]. Use its authenticated route and serialize one validated integer without rounding it. */
  async removeViewing(id: HistoryId, signal: AbortSignal, submit: SubmitOnce): Promise<unknown> {
    const body = `{"ids":[${historyId.parse(id)}]}`;
    if (this.sharedQuota) await (await this.limits()).reserve(false, signal);
    const { method, url, opts } = this.sync.history.remove;
    return submit(async () => {
      const request = super._call({ method, url, opts }, {}, { body, cache: 'no-store', redirect: 'error' });
      const cancel = () => request.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const response = await request;
        if (response.status !== 200) throw new Error('Unexpected Trakt removal status');
        return await readWriteReceipt(response);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    });
  }

  /** A 201 acknowledges the write. A subsequent body or polling failure must never prompt a second POST. */
  async startViewing(query: CheckinPayload, signal: AbortSignal, submit: SubmitOnce) {
    if (this.sharedQuota) await (await this.limits()).reserve(false, signal);
    return submit(async () => {
      const { method, url, opts, body } = this.checkin.add;
      const options = { cache: 'no-store', redirect: 'error', [MANAGED_CHECKIN]: true } as const;
      const request = super._call({ method, url, opts, body }, query, options);
      const cancel = () => request.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const response = await request;
        if (response.status !== 201) throw new Error('Unexpected Trakt check-in status');
      } catch (error) {
        if (isCheckinConflict(error)) return error.response;
        throw error;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    });
  }

  /** DELETE /checkin has no viewing ID. Confirm the provider still has the same play after any quota wait. */
  async cancelViewing(signal: AbortSignal, submit: (send: () => Promise<Response>) => Promise<Response | undefined>) {
    if (this.sharedQuota) await (await this.limits()).reserve(false, signal);
    return submit(async () => {
      const { method, url, opts } = this.checkin.delete;
      const request = super._call({ method, url, opts }, {}, { cache: 'no-store', redirect: 'error' });
      const cancel = () => request.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const response = await request;
        if (response.status !== 204) throw new Error('Unexpected Trakt cancellation status');
        return response;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    });
  }

  protected override _call<P extends RecursiveRecord, O extends BaseTemplateOptions>(template: BaseTemplate<P, O>, params?: P, init?: BaseInit) {
    if (!this.sharedQuota) return super._call(template, params, init);

    const input = snapshotRequest(params);
    const options = init && { ...init, headers: init.headers ? { ...init.headers } : undefined };
    const view = new AbortController();
    const close = () => view.abort();
    const { signal } = view;
    const dispatch = async () => {
      const limits = await this.limits();
      await limits.reserve(template.method === 'GET' || template.method === 'HEAD', signal);
      if (signal.aborted) throw new DOMException('Request cancelled', 'AbortError');
      const request = super._call(template, input, options);
      // The response resolves at headers. Callers must still be able to cancel a slow body.
      if (signal.aborted) request.cancel();
      else signal.addEventListener('abort', () => request.cancel(), { once: true });
      return request;
    };
    if (this.owner.signal.aborted) close();
    else this.owner.signal.addEventListener('abort', close, { once: true });
    const pending = CancellablePromise.from(dispatch().finally(() => this.owner.signal.removeEventListener('abort', close)));
    pending.signal.addEventListener('abort', close, { once: true });
    return pending;
  }

  protected override _parseResponse<P extends TraktApiParams>(response: Response, request?: TraktApiRequest, template?: TraktApiTemplate<P>) {
    this.budget?.observe(response, 0);
    return super._parseResponse(response, request, template);
  }
}
