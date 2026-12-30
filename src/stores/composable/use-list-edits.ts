import { shallowReactive, type Ref } from 'vue';

import { prepareListEdit, listResult, type ListEdit, type ListResult } from '~/models/list-edit.model';
import {
  listKey,
  listLabel,
  listAddress,
  ListType,
  type ListTypes,
  type ListEntity,
  type ListItemTypes,
  type ListTarget,
  type AddOrRemoveListQuery,
} from '~/models/list.model';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { ProfileChanged } from '~/services/trakt/profile-cache';
import { TraktService } from '~/services/trakt.service';
import { useI18n } from '~/utils/i18n.utils';

type Source = {
  isAuthenticated: Ref<boolean>;
  isListUnavailable: (list: ListEntity, target?: ListTarget) => boolean;
  apply: (edit: ListEdit, result: ListResult) => void;
  reconcile: (list: ListEntity, reason: 'confirmed' | 'unconfirmed' | 'stale') => Promise<void>;
};

function submit({ list, itemType, targets, remove, timestamp }: ListEdit, current: () => boolean) {
  const service = remove ? TraktService.remove : TraktService.add;
  const group = `${itemType}s`;
  const entries = targets.map(ids => ({ ids }));
  const request = { [group]: entries };
  switch (list.type) {
    case ListType.Watchlist:
      return service.watchlist(request, current);
    case ListType.Favorites:
      return service.favorites(request, current);
    case ListType.List:
    case ListType.Collaboration:
      return service.list({ ...listAddress(list), ...request }, current);
    case ListType.History:
      if (remove) return TraktService.remove.history(request, current);
      return TraktService.add.history({ [group]: entries.map(entry => ({ ...entry, watched_at: timestamp })) }, current);
    case ListType.Collection:
      if (remove) return TraktService.remove.collection(request, current);
      return TraktService.add.collection({ [group]: entries.map(entry => ({ ...entry, collected_at: timestamp })) }, current);
    default:
      throw new Error('Unsupported list type');
  }
}

type PendingEdit = ListEdit & { stale?: boolean };

/** A reset detaches all in-flight results, even if the same account signs back in. */
export function useListEdits({ isAuthenticated, isListUnavailable, apply, reconcile }: Source) {
  const pending = shallowReactive(new Set<PendingEdit>());
  const i18n = useI18n('common', 'notification');
  const pendingEdit = ({
    listType,
    listId,
    itemType,
    itemId,
  }: {
    listType: ListTypes;
    listId?: ListEntity['id'];
    itemType: ListItemTypes;
    itemId: string | number;
  }) =>
    Array.from(pending).find(
      edit =>
        edit.list.type === listType &&
        (listId === undefined || listKey(edit.list) === String(listId)) &&
        edit.itemType === itemType &&
        edit.targets.some(ids => String(ids.trakt) === String(itemId)),
    );
  const isItemListLoading = (query: Parameters<typeof pendingEdit>[0]) => Boolean(pendingEdit(query));
  const writingType = (type: ListTypes) => Array.from(pending).some(edit => edit.list.type === type);
  let disposed = false;

  function announce({ list, remove, itemType }: ListEdit, { status }: ListResult) {
    if (status === 'present') return NotificationService.message.info(i18n('list_present'));
    if (status !== 'confirmed') return NotificationService.message.warning(i18n(`list_${status}`));
    const media = i18n(itemType, 'common', 'media', 'type');
    const verb = i18n(remove ? 'removed_from' : 'added_to');
    const name = i18n(list.type, 'common', 'list').toLowerCase();
    const title = listLabel(list);
    return NotificationService.message.success([media, verb, name, title].filter(Boolean).join(' '));
  }

  async function addToOrRemoveFromList(query: AddOrRemoveListQuery) {
    if (disposed || !isAuthenticated.value || isListUnavailable(query.list)) return;
    let edit: PendingEdit;
    try {
      edit = prepareListEdit(query);
    } catch {
      NotificationService.message.warning(i18n('list_invalid'));
      return;
    }
    const { list, itemType, targets } = edit;
    const unavailable = ({ trakt }: { trakt: number }) => isListUnavailable(list, { type: itemType, id: trakt });
    let conflict: 'list_busy' | 'list_unresolved' | undefined;
    edit.targets = targets.filter(ids => {
      if (unavailable(ids)) {
        conflict = 'list_unresolved';
        return false;
      }
      const current = pendingEdit({ listType: list.type, listId: listKey(list), itemType, itemId: ids.trakt });
      if (current && current.remove !== edit.remove) conflict ??= 'list_busy';
      return !current;
    });
    if (!edit.targets.length) {
      if (conflict) NotificationService.message.warning(i18n(conflict));
      return;
    }
    const skipped = edit.targets.length !== targets.length;
    pending.add(edit);
    try {
      let body: unknown;
      try {
        // The payload is fixed. Cancel it if a partial reload made any target uncertain during the quota wait.
        body = await submit(edit, () => pending.has(edit) && !edit.stale && !edit.targets.some(unavailable));
      } catch (error) {
        if (error instanceof ProfileChanged) return;
        if (pending.has(edit)) Logger.warn('Trakt did not confirm the list change');
      }
      if (!pending.has(edit)) return;
      // A receipt that crossed a peer edit cannot establish the latest membership.
      if (edit.stale) {
        await reconcile(list, 'stale');
        return;
      }
      const result = listResult(edit, body);
      apply(edit, result);
      const confirmed = result.status === 'confirmed' || result.status === 'present';
      if (skipped) NotificationService.message.warning(i18n(conflict ?? 'list_busy'));
      if (!skipped || !confirmed) announce(edit, result);
      if (list.type !== ListType.History) await reconcile(list, confirmed ? 'confirmed' : 'unconfirmed');
      if (pending.has(edit)) return skipped && confirmed ? 'partial' : result.status;
    } finally {
      pending.delete(edit);
    }
  }
  /** Skip queued writes but keep waiting for a receipt if the request has already left the browser. */
  function markStale(affected: (list: ListEntity) => boolean) {
    pending.forEach(edit => {
      if (affected(edit.list)) edit.stale = true;
    });
  }
  function forget(list: ListEntity) {
    pending.forEach(edit => {
      if (listKey(edit.list) === listKey(list)) pending.delete(edit);
    });
  }
  function reset() {
    pending.clear();
  }
  function dispose() {
    disposed = true;
    reset();
  }
  return { reset, dispose, markStale, forget, isItemListLoading, writingType, addToOrRemoveFromList };
}
