import { z } from 'zod';

import type { TraktClientPagination } from '@dvcol/trakt-http-client/models';

const pageNumber = z.int().positive();
const count = z.int().nonnegative();
export const pageMetadata = z.object({
  page: pageNumber,
  pageCount: count,
  // The legacy client fills in nulls when the service omits pagination headers.
  itemCount: count.nullish().transform(value => value ?? undefined),
  limit: pageNumber.nullish().transform(value => value ?? undefined),
});

export type StorePagination = Partial<TraktClientPagination>;

export const pageLoaded = (pagination?: StorePagination) => {
  if (!pagination) return false;
  const { page, pageCount: total } = pagination;
  if (page === undefined || total === undefined) return false;
  if (total === 0) return true;
  return page >= total;
};

export const pageNotLoaded = (pagination?: StorePagination) => {
  return !pageLoaded(pagination);
};
