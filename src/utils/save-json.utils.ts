import { getNewFileHandle } from '@dvcol/common-utils/common/save';

import { Logger } from '~/services/logger.service';

type Destination = {
  write: (chunk: string) => Promise<void>;
  commit: () => Promise<'saved' | 'download'>;
  abort: () => void;
};

/** Browsers without a save picker can download one completed blob. Keep only the encoded chunks between pages. */
function download(name: string): Destination {
  const parts: Blob[] = [];
  return {
    async write(chunk) {
      parts.push(new Blob([chunk]));
    },
    async commit() {
      const link = document.createElement('a');
      link.download = name;
      const url = URL.createObjectURL(new Blob(parts, { type: 'application/json' }));
      try {
        link.href = url;
        link.click();
        return 'download';
      } finally {
        // Give the browser time to claim the download before releasing the object URL.
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
    },
    abort() {
      parts.length = 0;
    },
  };
}

/** Invoke the picker in the click task. Only closing a complete write may replace an existing file. */
export async function openExport(name: string, signal?: AbortSignal): Promise<Destination | undefined> {
  if (!('showSaveFilePicker' in window) || typeof window.showSaveFilePicker !== 'function') return download(name);
  const handle = await getNewFileHandle({ suggestedName: name }).catch((error: unknown) => {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    throw error;
  });
  if (!handle || signal?.aborted) return;
  const file = await handle.createWritable();
  return {
    write: chunk => file.write(chunk),
    async commit() {
      await file.close();
      return 'saved';
    },
    abort() {
      // Abort can itself wait on a stalled disk write. Never wait for cleanup or mask the original failure.
      file.abort().catch(() => Logger.warn('Unable to abort the failed export'));
    },
  };
}

/** Snapshot a complete document before the picker opens and commit only a successful write. */
export async function saveJson(name: string, contents: unknown[]) {
  const json = JSON.stringify(contents, null, 2);
  const file = await openExport(name);
  if (!file) return;
  try {
    await file.write(json);
    return await file.commit();
  } catch (error) {
    file.abort();
    throw error;
  }
}
