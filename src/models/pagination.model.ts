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

// The v1 SDK returns a zero limit when the header is missing.
export const optionalPagination = pageMetadata
  .extend({ limit: z.preprocess(value => (value === 0 ? undefined : value), pageMetadata.shape.limit) })
  .optional();

/** Unpaginated data forms one page. Never advance a cursor using another page's response. */
export function matchesPage(page: number) {
  return ({ pagination, data }: { pagination?: z.infer<typeof pageMetadata>; data: unknown[] }) => {
    if (!pagination) return page === 1;
    if (pagination.page !== page || (pagination.limit && data.length > pagination.limit)) return false;
    if (pagination.pageCount === 0) return page === 1 && data.length === 0;
    return page <= pagination.pageCount;
  };
}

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
