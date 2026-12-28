import { getActivePinia, setActivePinia } from 'pinia';

/** Pinia actions activate their own store. Keep the current view active when calling an earlier view's action. */
export function keepActiveView<Result>(action: () => Result) {
  const active = getActivePinia();
  try {
    return action();
  } finally {
    setActivePinia(active);
  }
}
