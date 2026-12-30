/** Module failures vary by browser. Keep exceptions from the component itself on the usual error path. */
export function missingChunk(error: unknown) {
  if (error instanceof TypeError) {
    return /^(?:Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module)/iu.test(
      error.message,
    );
  }
  return error instanceof Error && error.message.startsWith('Unable to preload CSS for ');
}

/** The PWA owns a retry control outside the custom element so even its first import can recover in place. */
export async function loadShell<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    const button = globalThis.document?.getElementById('retry-shell');
    if (!button || !missingChunk(error)) throw error;
    button.hidden = false;
    await new Promise<void>(resolve => {
      button.addEventListener('click', () => resolve(), { once: true });
    });
    button.hidden = true;
    return loadShell(load);
  }
}
