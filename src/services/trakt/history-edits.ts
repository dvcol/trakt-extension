import type { ProfileClients } from './profile-clients';

import { Logger } from '~/services/logger.service';

type Viewer = Pick<ProfileClients, 'account' | 'isStaging'>;
let sender: string | undefined;

/** Send only a refresh hint. The recipient must read its own History from Trakt. */
function openChannel(viewer: Viewer) {
  if (!viewer.account || typeof BroadcastChannel === 'undefined') return;
  try {
    const environment = viewer.isStaging ? 'staging' : 'production';
    return new BroadcastChannel(`trakt-extension.history.${environment}.${viewer.account}`);
  } catch {
    // Embedded views can deny messaging. The cache revision still protects subsequent reads.
    return undefined;
  }
}

/** A write can outlive its originating view or profile. Always address the original account. */
export function announceHistoryEdit(viewer: Viewer) {
  const channel = openChannel(viewer);
  if (!channel) return;
  try {
    sender ??= crypto.randomUUID();
    channel.postMessage(sender);
  } catch {
    Logger.warn('Unable to notify other History views');
  } finally {
    channel.close();
  }
}

/** The writing document already has a reconciliation read in progress. */
export function observeHistoryEdits(viewer: Viewer, changed: () => void) {
  const channel = openChannel(viewer);
  if (!channel) return;
  channel.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (typeof data === 'string' && data !== sender) changed();
  };
  return () => {
    channel.onmessage = null;
    channel.close();
  };
}
