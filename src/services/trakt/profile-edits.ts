import type { ProfileClients } from './profile-clients';

import { Logger } from '~/services/logger.service';

type Viewer = Pick<ProfileClients, 'account' | 'isStaging'>;
let sender: string | undefined;

/** Send only a refresh hint. The recipient must read its own data from Trakt. */
function openChannel(viewer: Viewer) {
  if (!viewer.account || typeof BroadcastChannel === 'undefined') return;
  try {
    const environment = viewer.isStaging ? 'staging' : 'production';
    return new BroadcastChannel(`trakt-extension.edits.${environment}.${viewer.account}`);
  } catch {
    // Embedded views can deny messaging. The cache revision still protects subsequent reads.
    return undefined;
  }
}

/** The same owner and list can appear as personal or collaborative. Both use the same Trakt address. */
export function namedListTopic({ id, list_id }: { id: string; list_id: string }) {
  return JSON.stringify([id, list_id]);
}

/** A write can outlive its originating view or profile. Always address the original account. */
export function announceProfileEdit(viewer: Viewer, key: string) {
  const channel = openChannel(viewer);
  if (!channel) return;
  try {
    sender ??= crypto.randomUUID();
    channel.postMessage({ sender, key });
  } catch {
    Logger.warn('Unable to notify other profile views');
  } finally {
    channel.close();
  }
}

/** The writing document already has a reconciliation read in progress. */
export function observeProfileEdits(viewer: Viewer, changed: (key: string) => void) {
  const channel = openChannel(viewer);
  if (!channel) return;
  channel.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!data || typeof data !== 'object' || !('sender' in data) || !('key' in data)) return;
    if (typeof data.sender === 'string' && data.sender !== sender && typeof data.key === 'string') changed(data.key);
  };
  return () => {
    channel.onmessage = null;
    channel.close();
  };
}
