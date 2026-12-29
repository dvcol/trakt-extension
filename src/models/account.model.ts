import { z } from 'zod';

const defaultUser = 'default';

/** Account names become both object keys and encoded storage keys. */
function isAccount(account: unknown): account is string {
  if (typeof account !== 'string' || !account.length || account.trim() !== account || account === defaultUser || account in Object.prototype) {
    return false;
  }
  try {
    encodeURIComponent(account);
    return true;
  } catch {
    return false;
  }
}

const text = z.string().optional().catch(undefined);
const flag = z.boolean().optional().catch(undefined);
const count = z.int().nonnegative().optional().catch(undefined);
const limit = z.object({ item_count: count }).optional().catch(undefined);

const user = z.looseObject({
  username: z.string().refine(isAccount),
  name: text,
  private: flag,
  vip: flag,
  joined_at: z.iso.datetime({ offset: true }).optional().catch(undefined),
  location: text,
  about: text,
  images: z
    .object({ avatar: z.object({ full: text }).optional() })
    .optional()
    .catch(undefined),
});

const limits = z
  .object({
    list: z.object({ count, item_count: count }).optional().catch(undefined),
    favorites: limit,
    watchlist: limit,
    recommendations: limit,
  })
  .optional()
  .catch(undefined);

const accountProfile = z.looseObject({ user, limits });

type AccountProfile = z.infer<typeof accountProfile>;

export { accountProfile, defaultUser, isAccount, type AccountProfile };
