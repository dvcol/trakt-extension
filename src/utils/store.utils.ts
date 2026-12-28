import { computed, onActivated, onDeactivated, onMounted, ref, type Ref, type WatchSource, watch } from 'vue';

import type { ListScrollSourceItemWithDate } from '~/components/common/list/use-list-scroll';

import type { StorePagination } from '~/models/pagination.model';

import { ListScrollItemType } from '~/models/list-scroll.model';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';

const codesRegex = /[sS]?\d+([eExX])\d+/g;
const getCodeRegex = (season: number, episode: number) => new RegExp(`^[sS]?0*${season}([eExX])0*${episode}$`);

export const useSearchFilter = <D extends string, T extends ListScrollSourceItemWithDate<D>>(
  data: Ref<T[]>,
  search: Ref<string>,
  date?: D | ((item: T) => ListScrollSourceItemWithDate<D>[D]),
) =>
  computed(() => {
    if (!search.value) return data.value;
    const _searchRaw = search.value.toLowerCase().trim();
    const _searchCode = _searchRaw.match(codesRegex);
    const _search = _searchRaw.replace(codesRegex, '').trim();
    return data.value.filter((item: T) => {
      if (item.episode) {
        const codeRegex = getCodeRegex(item.episode.season, item.episode.number);
        const matchCode = _searchCode?.some(_code => codeRegex.test(_code));
        if (_search && item.episode?.title?.toLowerCase().includes(_search)) return _searchCode ? matchCode : true;
        if (_search && item.show?.title?.toLowerCase().includes(_search)) return _searchCode ? matchCode : true;
        if (codeRegex.test(_searchRaw)) return true;
      }
      if (!_search) return false;
      if (item.show?.title?.toLowerCase().includes(_search)) return true;
      if (item.movie?.title?.toLowerCase().includes(_search)) return true;
      if (item.person?.name?.toLowerCase().includes(_search)) return true;
      if (!date) return false;
      const _date = typeof date === 'function' ? date(item) : item[date];
      if (!_date) return false;
      return new Date(_date).toLocaleString().toLowerCase().includes(_search);
    });
  });

export const useBelowThreshold = (threshold: Ref<number>, pagination: Ref<StorePagination>) =>
  computed(
    () =>
      !!(
        pagination.value?.page &&
        pagination.value?.pageCount &&
        pagination.value.page !== pagination.value.pageCount &&
        pagination.value.page < threshold.value
      ),
  );

export const useBelowThreshold2 = (threshold: Ref<number>, pagination: StorePagination) =>
  computed(() => !!(pagination?.page && pagination?.pageCount && pagination.page !== pagination.pageCount && pagination.page < threshold.value));

export const useLoadingPlaceholder = <T>(pageSize: Ref<number> = ref(50)) =>
  computed<T[]>(() =>
    Array(pageSize.value)
      .fill({ id: -1, type: ListScrollItemType.Loading, loading: true })
      .map((_, i) => ({ ..._, id: -1 * (i + 1) }) as T),
  );

export const watchUserChange = ({
  fetch,
  clear,
  mounted,
  activated,
  deactivated,
  userChange,
}: {
  fetch?: () => Promise<void>;
  clear?: () => void | Promise<void>;
  mounted?: () => void | Promise<void>;
  activated?: (changed?: boolean) => void | Promise<void>;
  deactivated?: () => void | Promise<void>;
  userChange?: ({ active, user, authenticated }: { active: boolean; user: string; authenticated: boolean }) => void | Promise<void>;
}) => {
  const { isAuthenticated, user } = useAuthSettingsStoreRefs();

  const active = ref(false);
  const changed = ref(false);

  onActivated(async () => {
    active.value = true;
    if (activated) return activated(changed.value);
    await fetch?.();
  });

  onDeactivated(() => {
    active.value = false;
    changed.value = false;
    deactivated?.();
  });

  onMounted(() => {
    mounted?.();
    watch(
      user,

      async _user => {
        if (!active.value) changed.value = true;

        if (userChange) return userChange({ active: active.value, user: _user, authenticated: isAuthenticated.value });
        if (active.value && isAuthenticated.value) await fetch?.();
        else clear?.();
      },
    );
  });

  return { active, user, isAuthenticated };
};

/** Invalidate uncommitted input when the underlying view or its owner changes. */
export const useDebouncedSearch = (
  search: Ref<string>,
  { reset, delay = 350, minimum = 0 }: { reset: WatchSource[]; delay?: number; minimum?: number },
) => {
  const draft = ref(search.value);
  const revision = ref(0);
  const invalidate = () => {
    revision.value += 1;
    draft.value = search.value;
  };
  watch(reset, invalidate, { flush: 'sync' });
  watch(
    search,
    value => {
      if (draft.value !== value) invalidate();
    },
    { flush: 'sync' },
  );

  // An input method can hold text in the native field until compositionend.
  // Remount that field on reset and reject its late event before Vue repaints.
  const input = computed(() => {
    const key = revision.value;
    return {
      key,
      value: draft.value,
      'onUpdate:value': (value: string | null) => {
        if (key === revision.value) draft.value = value ?? '';
      },
    };
  });

  const commit = (value = draft.value) => {
    draft.value = value;
    if (search.value === value) return false;
    search.value = value;
    return true;
  };

  watch(
    [draft, search],
    ([value], _previous, cleanup) => {
      if (value === search.value) return;
      if (value.trim().length < minimum) {
        search.value = value;
        return;
      }
      const timer = setTimeout(() => commit(value), delay);
      cleanup(() => clearTimeout(timer));
    },
    { flush: 'sync' },
  );

  return { draft, input, commit };
};

export const defaultDebounceLoadingDelay = 250;
export type DebounceLoadingOptions<T> = { clear?: boolean; time?: number; splice?: (_data: T[], _placeholder: T[]) => T[] };
export const debounceLoading = <T>(
  data: Ref<T[]>,
  placeholder: Ref<T[]>,
  {
    clear,
    time = defaultDebounceLoadingDelay,
    splice = (_data: T[], _placeholder: T[]) => [..._data, ..._placeholder],
  }: DebounceLoadingOptions<T> = {},
) => {
  const timeout = setTimeout(() => {
    data.value = clear ? placeholder.value : splice(data.value, placeholder.value);
  }, time);
  return {
    timeout,
    clearLoading: () => clearTimeout(timeout),
  };
};

export const useWaitReady = () => {
  let resolve: (value: boolean) => void;
  const isReady = ref(false);
  const waitReady = ref<Promise<boolean>>(
    new Promise(_resolve => {
      resolve = _resolve;
    }),
  );

  const setReady = (ready = true) => {
    resolve(ready);
    waitReady.value = Promise.resolve(ready);
    isReady.value = ready;
  };

  const resetReady = () => {
    if (!isReady.value) return;
    isReady.value = false;
    waitReady.value = new Promise(_resolve => {
      resolve = _resolve;
    });
  };

  return { waitReady, setReady, resetReady, isReady };
};

export const useDocumentVisible = ({
  onHidden,
  onVisible,
  onVisibilityChange,
}: {
  onHidden?: () => void;
  onVisible?: () => void;
  onVisibilityChange?: (visible: boolean) => void;
} = {}) => {
  const listener = () => {
    const isVisible = !document.hidden;
    onVisibilityChange?.(isVisible);
    if (!isVisible) return onHidden?.();
    onVisible?.();
  };

  document.addEventListener('visibilitychange', listener);

  return () => document.removeEventListener('visibilitychange', listener);
};

export const useActiveAndDocumentVisible = ({
  visible = ref(!document.hidden),
  onHidden,
  onVisible,
  onVisibilityChange,
}: {
  visible?: Ref<boolean>;
  onHidden?: () => void;
  onVisible?: () => void;
  onVisibilityChange?: (visible: boolean) => void;
} = {}) => {
  const listener = () => {
    visible.value = !document.hidden;
  };
  const sub = ref<() => void>();
  onActivated(() => {
    document.addEventListener('visibilitychange', listener);
    sub.value = watch(visible, _visible => {
      onVisibilityChange?.(_visible);
      if (!visible.value) return onHidden?.();
      onVisible?.();
    });
  });
  onDeactivated(() => {
    document.removeEventListener('visibilitychange', listener);
    sub.value?.();
  });
  return visible;
};
