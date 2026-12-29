import type { TraktApiIds } from '@dvcol/trakt-http-client/models';

import type { ListScrollItemType } from '~/models/list-scroll.model';
import type { PersonalListItem } from '~/models/personal-page.model';

export type AnyList = PersonalListItem | { id: string | number; type: typeof ListScrollItemType.Loading };

export const ListType = {
  List: 'list',
  Collaboration: 'collaboration',
  Collection: 'collection',
  Watchlist: 'watchlist',
  Favorites: 'favorites',
  History: 'history',
} as const;

export type ListTypes = (typeof ListType)[keyof typeof ListType];

export type ListEntity = {
  type: ListTypes;
  id: number | string | DefaultListIds;
  name: string;
  owner?: { username: string; ids?: { slug: string } };
  scope?: 'movies' | 'shows';
};

export const isNamedList = (list: ListEntity) => list.type === ListType.List || list.type === ListType.Collaboration;

/** Older preferences and snapshots may only contain a username. */
const ownerId = (list: ListEntity) => list.owner?.ids?.slug ?? list.owner?.username;

/** The signed-in viewer authorizes the request. The list owner supplies the API address. */
export function listAddress(list: ListEntity) {
  const id = ownerId(list);
  const listId = String(list.id ?? '');
  if (!isNamedList(list) || !id?.trim() || !listId.trim()) throw new Error('Missing list address');
  return { id, list_id: listId };
}

export function listKey(list: ListEntity) {
  if (!isNamedList(list)) return String(list.id);
  return JSON.stringify([list.type, ownerId(list), String(list.id)]);
}

/** Older personal-list preferences were saved before the catalog retained owner slugs. */
export function matchesListPreference(preference: ListEntity, list: ListEntity) {
  if (listKey(preference) === listKey(list)) return true;
  return (
    !preference.owner?.ids &&
    preference.owner?.username === list.owner?.username &&
    preference.type === list.type &&
    String(preference.id) === String(list.id)
  );
}

export function listLabel(list: ListEntity) {
  if (list.type === ListType.Collaboration) return `${list.name} (@${list.owner?.username})`;
  if (list.type === ListType.List) return list.name;
}

export type AnyListDateTypes = 'listed_at' | 'last_collected_at' | 'collected_at';

export const DefaultListId = {
  Watchlist: 'watchlist',
  Favorites: 'favorites',
  MovieCollection: 'movie-collection',
  ShowCollection: 'show-collection',
  History: 'history',
} as const;

export type DefaultListIds = (typeof DefaultListId)[keyof typeof DefaultListId];

export const isCollectionList = (list?: ListEntity) =>
  !!list && [DefaultListId.MovieCollection, DefaultListId.ShowCollection].map(String).includes(list.id?.toString());

export const DefaultLists = {
  Watchlist: { type: ListType.Watchlist, id: DefaultListId.Watchlist, name: 'list_type__watchlist' },
  Favorites: { type: ListType.Favorites, id: DefaultListId.Favorites, name: 'list_type__favorites' },
  MovieCollection: { type: ListType.Collection, id: DefaultListId.MovieCollection, scope: 'movies', name: 'list_type__collection_movie' },
  ShowCollection: { type: ListType.Collection, id: DefaultListId.ShowCollection, scope: 'shows', name: 'list_type__collection_show' },
} as const satisfies Record<string, ListEntity>;

export const DefaultListsMap = Object.values(DefaultLists).reduce(
  (acc, list) => ({ ...acc, [list.id]: list }),
  {} as Record<DefaultListIds, ListEntity>,
);

export const DefaultListsTypes: ListTypes[] = Object.values(DefaultLists).map(l => l.type);

export const isDefaultList = (list: ListEntity | ListTypes) => DefaultListsTypes.includes(typeof list === 'string' ? list : list.type);

export type ListItemTypes = 'show' | 'season' | 'episode' | 'movie';
export const isListItemType = (type?: string): type is ListItemTypes => !!type && ['show', 'season', 'episode', 'movie'].includes(type);
export const canFavorite = (type?: string) => type === 'show' || type === 'movie';

export type AddOrRemoveIds = Pick<TraktApiIds, 'trakt'> | Pick<TraktApiIds, 'trakt'>[];

export type AddOrRemoveListQuery = {
  list: ListEntity;
  itemType: ListItemTypes;
  itemIds: AddOrRemoveIds;
  date?: Date | string | number;
  remove?: boolean;
};
