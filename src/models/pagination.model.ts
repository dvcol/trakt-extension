import { z } from 'zod';

import type { TraktClientPagination } from '@dvcol/trakt-http-client/models';

const pageNumber = z.int().positive();
const count = z.int().nonnegative();
export const pageMetadata = z.object({
  page: pageNumber,
  pageCount: count,
  itemCount: count.nullish().transform(value => value ?? undefined),
  limit: pageNumber.nullish().transform(value => value ?? undefined),
});

export const optionalPagination = pageMetadata.optional();

type PageCounts = { page: number; limit: number; pageCount: number; itemCount: number };
type PagePosition = { page: number; limit?: number; total?: number; received: number };

/** A complete feed must contain exactly the promised rows, with a stable page size and total throughout. */
export function matchesBatch(info: PageCounts, expected: PagePosition) {
  const { page, pageCount, limit, itemCount } = info;
  return (
    Number.isSafeInteger(itemCount) &&
    Number.isSafeInteger(limit) &&
    limit > 0 &&
    page === expected.page &&
    (expected.limit === undefined || limit === expected.limit) &&
    (expected.total === undefined || itemCount === expected.total) &&
    (pageCount === Math.ceil(itemCount / limit) || (itemCount === 0 && pageCount === 1)) &&
    expected.received === Math.min(limit, itemCount - (page - 1) * limit)
  );
}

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
