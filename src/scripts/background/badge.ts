import { setBadgeBackgroundColor, setBadgeText, setBadgeTextColor, setTitle } from '@dvcol/web-extension-utils/chrome/action';

import type { BadgeUpdatePayload } from '~/models/message/message-type.model';

import { ownsBadge } from '~/services/badge-request';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';

// Keep Chrome's separate title and text writes in the same order, even if an earlier call rejects.
export function applyBadge({ requestId, title, text, color, backgroundColor }: BadgeUpdatePayload) {
  return withStorageLock('badge.action', async () => {
    if (!(await ownsBadge(requestId, true))) return;
    const writes = await Promise.allSettled([
      title === undefined ? undefined : setTitle?.({ title }),
      text === undefined ? undefined : setBadgeText?.({ text }),
      color === undefined ? undefined : setBadgeTextColor?.({ color }),
      backgroundColor === undefined ? undefined : setBadgeBackgroundColor?.({ color: backgroundColor }),
    ]);
    const failure = writes.find(write => write.status === 'rejected');
    if (failure) throw failure.reason;
  });
}
