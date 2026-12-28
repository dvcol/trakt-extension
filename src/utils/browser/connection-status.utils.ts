/** A suspended page can miss network events. Trust a changed browser reading on return. */
export function createConnectionStatus() {
  let reported = navigator.onLine;
  let online = reported !== false;

  function update(value: boolean) {
    reported = navigator.onLine;
    online = value;
  }

  function recheck() {
    // An unchanged reading must not undo an explicit disconnect.
    if (navigator.onLine !== reported) update(navigator.onLine !== false);
    return online;
  }

  return {
    update,
    recheck,
    get online() {
      return online;
    },
  };
}
