import { computed, shallowRef, watch } from 'vue';

import type { Ref } from 'vue';

import {
  checkinConflict,
  matchesViewing,
  viewingTarget,
  type PlaybackCommand,
  type Watching,
  type Cancellation,
  type CheckinPayload,
  type RefreshProgress,
} from '~/models/watching.model';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { ProfileChanged } from '~/services/trakt/profile-cache';
import { snapshotRequest } from '~/services/trakt/profile-trakt-client';
import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { compareInstants } from '~/utils/date.utils';
import { useI18n } from '~/utils/i18n.utils';
import { equalJson } from '~/utils/json-equal';
import { readWithDeadline } from '~/utils/read-deadline';

type Replacement = Required<Pick<Cancellation, 'current' | 'withReplacement'>>;
type Checkin = { action: 'checkin'; query: CheckinPayload; override: boolean };
type Intent = Checkin | { action: 'cancel'; target?: Cancellation['target'] };
type Command = { intent: Intent; task: Promise<boolean>; controller: AbortController };

/** A 409 alone does not identify a viewing. The expiry and a fresh Watching result must both agree. */
async function start(intent: Checkin, scope: PlaybackCommand, confirmation?: Cancellation) {
  const { checkin, cancel } = TraktService.checkin;
  const conflict = await checkin(intent.query, scope);
  if (!conflict || !confirmation?.current()) return conflict;

  const body: unknown = await readWithDeadline(() => conflict.json(), scope.signal, 3000).catch(() => undefined);
  const parsed = checkinConflict.safeParse(body);
  if (!parsed.success || compareInstants(confirmation.target.expires_at, parsed.data.expires_at) !== 0 || !confirmation.current()) return conflict;
  if (!(await cancel(confirmation, scope)) || !confirmation.ownsSession()) return conflict;
  return checkin(intent.query, scope);
}

/** Every action in the current view shares one pending write and its subsequent reads. */
export function useWatchingCommands(watching: Ref<Watching | undefined>, reconcile: () => Promise<void>) {
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const i18n = useI18n('watching');
  const pending = shallowRef<Command>();

  function reset() {
    const command = pending.value;
    pending.value = undefined;
    command?.controller.abort();
  }
  watch([user, isAuthenticated], reset, { flush: 'sync' });

  function submit(intent: Intent, refresh?: RefreshProgress, confirmation?: Cancellation) {
    if (!isAuthenticated.value || !user.value || (confirmation && !confirmation.current())) return Promise.resolve(false);
    const profile = TraktService.checkin.lifetime(user.value);
    if (!profile || profile.aborted) return Promise.resolve(false);
    const previous = pending.value;
    if (previous) return equalJson(previous.intent, intent) ? previous.task : Promise.resolve(false);

    const message = intent.action === 'cancel' ? `cancel_${intent.target?.action ?? 'checkin'}` : 'checkin';
    const controller = new AbortController();
    const scope = { account: user.value, signal: controller.signal };
    const current = () => !profile.aborted && !scope.signal.aborted && (!confirmation || confirmation.ownsSession());
    let changed = false;
    const stop =
      intent.action === 'checkin' && confirmation
        ? watch(
            confirmation.current,
            valid => {
              if (!valid) changed = true;
            },
            { flush: 'sync' },
          )
        : undefined;

    async function run() {
      if (!current() || (confirmation && !confirmation.current())) return false;
      let acknowledged = false;
      let shouldRead = true;
      try {
        if (intent.action === 'checkin') {
          const replacement = confirmation && {
            ...confirmation,
            ownsSession: current,
            current: () => !changed && current() && confirmation.current(),
          };
          const conflict = await start(intent, scope, replacement);
          if (conflict) {
            if (current()) NotificationService.error(i18n('checkin_in_progress'), conflict);
            return false;
          }
        } else {
          const result = await TraktService.checkin.cancel(confirmation, scope);
          if (result === false || (confirmation && !result)) return false;
        }
        if (!current()) return false;
        acknowledged = true;
        NotificationService.message.success(i18n(`${message}_success`));
        return true;
      } catch (error) {
        if (!current()) return false;
        if (error instanceof ProfileChanged) shouldRead = false;
        NotificationService.error(i18n(`${message}_failed`), error);
        throw error;
      } finally {
        if (shouldRead && current()) await reconcile().catch(() => Logger.warn('Unable to refresh playback after the change'));
        if (acknowledged && refresh && current()) {
          await readWithDeadline(refresh, scope.signal, 15000).catch(() => Logger.warn('Unable to refresh progress after the change'));
        }
      }
    }

    // Install the owner before dispatch, including synchronous calls from loading watchers.
    const task = Promise.resolve()
      .then(run)
      .finally(() => {
        stop?.();
        if (pending.value?.intent === intent) reset();
      });
    pending.value = { intent, task, controller };
    return task;
  }

  function cancel(confirmation?: Cancellation, refresh?: RefreshProgress) {
    const target = confirmation?.target ?? (watching.value && viewingTarget(watching.value));
    const account = user.value;
    const ownsSession = () => isAuthenticated.value && user.value === account;
    const selected =
      confirmation ?? (target && { account, target, ownsSession, current: () => ownsSession() && matchesViewing(target, watching.value) });
    return submit({ action: 'cancel', target }, refresh, selected);
  }
  function checkin(query: CheckinPayload, replacement?: Replacement, refresh?: RefreshProgress) {
    const intent: Checkin = { action: 'checkin', query: snapshotRequest(query), override: !!replacement };
    const active = watching.value;
    if (!replacement || active?.action !== 'checkin') return submit(intent, refresh);
    const type = 'movie' in query ? 'movie' : 'episode';
    const id = 'movie' in query ? query.movie.ids.trakt : query.episode.ids?.trakt;
    const target = viewingTarget(active);
    if (!id || !Number.isSafeInteger(id) || id < 1 || (target.type === type && target.id === id)) return submit(intent, refresh);
    const account = user.value;
    const ownsSession = () => isAuthenticated.value && user.value === account;
    return submit(intent, refresh, {
      account,
      target,
      ownsSession,
      withReplacement: replacement.withReplacement,
      current: () => ownsSession() && replacement.current() && matchesViewing(target, watching.value),
    });
  }

  return {
    reset,
    cancel,
    checkin,
    cancelling: computed(() => pending.value?.intent.action === 'cancel'),
    checkingIn: computed(() => pending.value?.intent.action === 'checkin'),
    loading: computed(() => !!pending.value),
  };
}
