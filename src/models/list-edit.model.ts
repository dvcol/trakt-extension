import { z } from 'zod';

import { ListType, canFavorite, type AddOrRemoveListQuery } from './list.model';

const id = z.int().positive();
const rejected = z.looseObject({ ids: z.looseObject({ trakt: id }) });
const counts = z.record(z.string(), z.int().nonnegative());
const receipt = z.strictObject({
  added: counts.optional(),
  existing: counts.optional(),
  updated: counts.optional(),
  deleted: counts.optional(),
  not_found: z.record(z.string(), z.array(rejected)),
  list: z.object({ item_count: z.int().nonnegative() }).optional(),
});

/** Freeze the exact media IDs before any quota or session wait. The same title may appear several times in a selection. */
export function prepareListEdit({ list, itemType, itemIds, remove = false, date }: AddOrRemoveListQuery) {
  const targets = Array.isArray(itemIds) ? itemIds : [itemIds];
  const distinct = new Set(targets.map(ids => id.parse(ids.trakt)));
  if (!distinct.size) throw new Error('Empty list selection');
  if (list.type === ListType.Favorites && !canFavorite(itemType)) throw new Error('Invalid favorite type');
  const owner = list.owner?.username;
  if (list.type === ListType.List || list.type === ListType.Collaboration) {
    if (!owner?.trim() || !String(list.id ?? '').trim()) throw new Error('Missing list address');
  }
  const timestamp = date === undefined || remove ? undefined : new Date(date).toISOString();
  return {
    list: { ...list, owner: owner ? { username: owner } : undefined },
    itemType,
    targets: Array.from(distinct, trakt => ({ trakt })),
    remove,
    timestamp,
  };
}
export type ListEdit = ReturnType<typeof prepareListEdit>;
export type ListResult = {
  status: 'confirmed' | 'present' | 'partial' | 'rejected' | 'unknown';
  accepted: ListEdit['targets'];
};

/** Counts identify a subset only if every other requested ID is explicitly rejected. */
export function listResult({ list, itemType, targets, remove }: ListEdit, body: unknown): ListResult {
  const unknown: ListResult = { status: 'unknown', accepted: [] };
  const result = receipt.safeParse(body);
  if (!result.success) return unknown;
  const { added, deleted, updated, existing, not_found: missing } = result.data;
  if (remove ? added || existing || updated : deleted) return unknown;
  if (updated && list.type !== ListType.Collection) return unknown;
  if (existing && list.type === ListType.History) return unknown;
  const group = `${itemType}s`;
  if (Object.entries(missing).some(([kind, items]) => kind !== group && items.length)) return unknown;
  const unavailable = missing[group] ?? [];
  const excluded = new Set(unavailable.map(item => item.ids.trakt));
  const accepted = targets.filter(ids => !excluded.has(ids.trakt));
  if (excluded.size !== unavailable.length || accepted.length + excluded.size !== targets.length) return unknown;
  if (result.data.list) {
    if (list.type === ListType.History || list.type === ListType.Collection) return unknown;
    if (!remove && result.data.list.item_count < accepted.length) return unknown;
  }
  const totals = remove ? deleted : added;
  if (!totals) return unknown;
  if ([totals, existing, updated].some(values => values && Object.entries(values).some(([kind, count]) => kind !== group && count > 0))) {
    return unknown;
  }
  if (!accepted.length) {
    if (totals[group] || existing?.[group] || updated?.[group]) return unknown;
    return { status: 'rejected', accepted };
  }
  const count = totals[group];
  if (count === undefined) return unknown;
  /** Removing all plays of one title may delete multiple history rows. Episode counts cannot confirm a show or season. */
  if ((list.type === ListType.History || list.type === ListType.Collection) && (itemType === 'show' || itemType === 'season')) return unknown;
  const historyRemoval = list.type === ListType.History && remove;
  if (historyRemoval && accepted.length > 1) return unknown;
  const present = (existing?.[group] ?? 0) + (updated?.[group] ?? 0);
  if (historyRemoval ? count === 0 : count + present !== accepted.length) return unknown;
  if (excluded.size) return { status: 'partial', accepted };
  return { status: present ? 'present' : 'confirmed', accepted };
}
