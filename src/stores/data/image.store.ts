import { arrayMax, findClosestMatch } from '@dvcol/common-utils/common/math';
import { getShortLocale } from '@dvcol/common-utils/common/navigator';
import { defineStore, storeToRefs } from 'pinia';

import { computed, onScopeDispose, reactive, ref } from 'vue';

import type { TmdbConfiguration, TmdbImage } from '@dvcol/tmdb-http-client/models';

import type { ImagePayload } from '~/models/poster.model';

import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { TraktService } from '~/services/trakt.service';
import { setStorageWrapper, storage } from '~/utils/browser/browser-storage.utils';
import { CachePrefix } from '~/utils/cache.utils';
import { readWithDeadline } from '~/utils/read-deadline';
import { ErrorCount, type ErrorDictionary } from '~/utils/retry.utils';
import { clearProxy } from '~/utils/vue.utils';

type ImageStoreMedia = {
  poster?: string;
  backdrop?: string;
};

type ImageStore = {
  movie: Record<string, ImageStoreMedia>;
  show: Record<string, ImageStoreMedia>;
  season: Record<string, string>;
  episode: Record<string, string>;
  person: Record<string, string>;
};

type ImageStoreErrors = {
  movie: ErrorDictionary;
  show: ErrorDictionary;
  season: ErrorDictionary;
  episode: ErrorDictionary;
  person: ErrorDictionary;
};

const ImageStoreConstants = {
  Store: 'data.image',
  LocalMovie: `data.image-store.movie`,
  LocalShow: `data.image-store.show`,
  LocalSeason: `data.image-store.season`,
  LocalEpisode: `data.image-store.episode`,
  LocalPerson: `data.image-store.person`,
} as const;

export type ImageStoreTypes = keyof ImageStore;

export type ImageStoreMedias = ImageStoreMedia | string;

export type ImageQuery = {
  id: string | number;
  season?: number;
  episode?: number;
  type: ImageStoreTypes;
};

const configurationTimeout = 15000;
const posterCacheTimeout = 3000;
const POSTER_REQUEST_TIMEOUT = 15000;
const MISSING_POSTER_DELAY = 10000;

const emptyImageStore = (): ImageStore => ({
  movie: {},
  show: {},
  season: {},
  episode: {},
  person: {},
});

function validSizes(sizes: unknown) {
  return Array.isArray(sizes) && sizes.length > 0 && sizes.every(size => typeof size === 'string' && /^(?:original|[wh][1-9]\d*)$/u.test(size));
}

const localArrayMax = (
  array: Array<TmdbImage>,
  prop: keyof TmdbImage = 'vote_average',
  filter: (item: TmdbImage) => boolean = i => !!i.file_path,
) => {
  const lang = getShortLocale();

  const localArray = array.filter(i => i.iso_639_1 === lang);
  if (localArray.length) return arrayMax(localArray, prop, filter);

  if (lang !== 'en') {
    const enArray = array.filter(i => i.iso_639_1 === 'en');
    if (enArray.length) return arrayMax(enArray, prop, filter);
  }

  return arrayMax(array, prop, filter);
};

function requestPoster({ id, type, season, episode }: ImageQuery, signal: AbortSignal): Promise<ImagePayload> {
  const { posters } = TraktService;
  if (type === 'movie') return posters.movie(id, signal);
  if (type === 'person') return posters.person(id, signal);
  if (type === 'show') return posters.show(id, signal);
  if (type === 'season' && season !== undefined) return posters.season(id, season, signal);
  if (type === 'episode' && season !== undefined && episode !== undefined) return posters.episode(id, season, episode, signal);
  throw new Error('Unsupported type or missing parameters for fetchImageUrl');
}

export const useImageStore = defineStore(ImageStoreConstants.Store, () => {
  const tmdbConfig = ref<TmdbConfiguration>();
  const images = reactive<ImageStore>(emptyImageStore());

  const imageErrors = reactive<Partial<ImageStoreErrors>>({});
  ErrorService.registerDictionary('image', imageErrors);

  const persistImages = () =>
    Promise.all([
      setStorageWrapper(ImageStoreConstants.LocalMovie, images.movie, CachePrefix.Tmdb),
      setStorageWrapper(ImageStoreConstants.LocalShow, images.show, CachePrefix.Tmdb),
      setStorageWrapper(ImageStoreConstants.LocalSeason, images.season, CachePrefix.Tmdb),
      setStorageWrapper(ImageStoreConstants.LocalEpisode, images.episode, CachePrefix.Tmdb),
      setStorageWrapper(ImageStoreConstants.LocalPerson, images.person, CachePrefix.Tmdb),
    ]);
  let posterLifetime = new AbortController();
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  function saveState() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => persistImages().catch(err => Logger.error('Failed to save image store', err)), 1000);
  }

  const restoreState = async (signal: AbortSignal) => {
    const lifetime = posterLifetime.signal;
    const [movie, show, season, episode, person] = await Promise.all([
      storage.local.get<ImageStore['movie']>(ImageStoreConstants.LocalMovie),
      storage.local.get<ImageStore['show']>(ImageStoreConstants.LocalShow),
      storage.local.get<Record<string, string>>(ImageStoreConstants.LocalSeason),
      storage.local.get<Record<string, string>>(ImageStoreConstants.LocalEpisode),
      storage.local.get<Record<string, string>>(ImageStoreConstants.LocalPerson),
    ]);
    if (signal.aborted || lifetime.aborted) return;
    if (movie) Object.assign(images.movie, movie);
    if (show) Object.assign(images.show, show);
    if (season) Object.assign(images.season, season);
    if (episode) Object.assign(images.episode, episode);
    if (person) Object.assign(images.person, person);
  };

  const missing = new Map<string, ReturnType<typeof setTimeout>>();
  const queue = new Map<string, Promise<ImagePayload>>();
  function cancelPosters() {
    clearTimeout(saveTimer);
    posterLifetime.abort();
    posterLifetime = new AbortController();
    queue.clear();
    missing.forEach(timer => clearTimeout(timer));
    missing.clear();
  }

  const clearState = async () => {
    cancelPosters();
    clearProxy(images.movie);
    clearProxy(images.show);
    clearProxy(images.season);
    clearProxy(images.episode);
    clearProxy(images.person);
    clearProxy(imageErrors);
    return persistImages().catch(err => Logger.error('Failed to save image store', err));
  };

  const imagesReady = computed(() => !!tmdbConfig.value?.images?.secure_base_url);
  let stopConfiguration: (() => void) | undefined;

  const destroyImageStore = () => {
    stopConfiguration?.();
    stopConfiguration = undefined;
  };
  onScopeDispose(destroyImageStore);

  /** The route can display placeholders before either the local cache or TMDB is ready. */
  const initImageStore = async (config?: TmdbConfiguration, signal?: AbortSignal) => {
    destroyImageStore();
    if (signal?.aborted) return;

    let pending = new AbortController();
    function stop() {
      cancelPosters();
      tmdbConfig.value = undefined;
      stopConfiguration = undefined;
      signal?.removeEventListener('abort', stop);
      window.removeEventListener('offline', disconnected);
      window.removeEventListener('online', retry);
      pending.abort();
    }
    function disconnected() {
      pending.abort();
      window.addEventListener('online', retry, { once: true });
    }
    function retry() {
      pending.abort();
      pending = new AbortController();
      return load(pending.signal, true);
    }
    async function load(lifetime: AbortSignal, force = false) {
      try {
        const result = await readWithDeadline(
          request => (config && !force ? Promise.resolve(config) : TraktService.tmdbConfiguration(request, force)),
          lifetime,
          configurationTimeout,
        );
        if (lifetime.aborted) return;
        const settings = result?.images;
        if (
          typeof settings?.secure_base_url !== 'string' ||
          !settings.secure_base_url.endsWith('/') ||
          !validSizes(settings.poster_sizes) ||
          !validSizes(settings.still_sizes)
        ) {
          throw new Error('Invalid image configuration');
        }
        const base = new URL(settings.secure_base_url);
        if (!['http:', 'https:'].includes(base.protocol)) throw new Error('Invalid image host');
        window.removeEventListener('offline', disconnected);
        window.removeEventListener('online', retry);
        tmdbConfig.value = result;
      } catch {
        if (lifetime.aborted) return;
        Logger.warn('Image configuration unavailable. Retrying on reconnect.');
        window.addEventListener('online', retry, { once: true });
      }
    }

    stopConfiguration = stop;
    signal?.addEventListener('abort', stop, { once: true });
    await readWithDeadline(restoreState, pending.signal, posterCacheTimeout).catch(() => {
      if (!pending.signal.aborted) Logger.warn('Unable to restore the poster cache');
    });
    if (pending.signal.aborted) return;
    window.addEventListener('offline', disconnected);
    window.addEventListener('online', retry, { once: true });
    return load(pending.signal);
  };

  const imageSizes = computed(() => ({
    poster: tmdbConfig.value?.images?.poster_sizes,
    still: tmdbConfig.value?.images?.still_sizes,
  }));

  async function readPoster(key: string, query: ImageQuery, signal: AbortSignal): Promise<ImagePayload> {
    const { type } = query;
    try {
      const result = await readWithDeadline(request => requestPoster(query, request), signal, POSTER_REQUEST_TIMEOUT);
      if (!signal.aborted) delete imageErrors[type]?.[key];
      return result;
    } catch (error) {
      if (signal.aborted) return {};
      const status = error instanceof Response ? error.status : undefined;
      if (status === 404) {
        delete imageErrors[type]?.[key];
        missing.set(
          key,
          setTimeout(() => missing.delete(key), MISSING_POSTER_DELAY),
        );
        Logger.warn('No image found', { key, type });
        return {};
      }
      imageErrors[type] ??= {};
      const errors = imageErrors[type];
      errors[key] = ErrorCount.fromDictionary(errors, key, status ?? error);
      Logger.error('Failed to queue image request', { key, type });
      throw error;
    }
  }

  function queueRequest(key: string, query: ImageQuery, force?: boolean): Promise<ImagePayload> {
    const pending = queue.get(key);
    if (pending) return pending;

    const retry = missing.get(key);
    if (retry !== undefined) {
      if (!force) return Promise.resolve({});
      clearTimeout(retry);
      missing.delete(key);
    }

    const request = readPoster(key, query, posterLifetime.signal).finally(() => {
      if (queue.get(key) === request) queue.delete(key);
    });
    queue.set(key, request);
    return request;
  }

  const getKeyAndType = ({ id, season, episode, type }: ImageQuery): { key: string; type: ImageQuery['type'] } => {
    if (type === 'episode' && season !== undefined && episode !== undefined) return { key: `${type}-${id}-${season}-${episode}`, type };
    if (['episode', 'season'].includes(type) && season !== undefined) return { key: `${type}-${id}-${season}`, type: 'season' };
    if (['episode', 'season', 'show'].includes(type)) return { key: `${type}-${id}`, type: 'show' };
    return { key: `${type}-${id}`, type };
  };

  const fetchImageUrl = async (
    key: string,
    query: ImageQuery,
    force?: boolean,
  ): Promise<{ image: ImageStoreMedias; key: string; type: ImageQuery['type'] } | undefined> => {
    const { id, type } = query;
    const { signal } = posterLifetime;
    const payload = await queueRequest(key, query, force);
    if (signal.aborted) return;

    if ((type === 'episode' && !payload.stills?.length) || (type === 'season' && !payload.posters?.length)) {
      const sType = 'show';
      const sKey = `${sType}-${id}`;
      if (images[sType][sKey]) return { image: images[sType][sKey], key: sKey, type: sType };
      return fetchImageUrl(sKey, { id, type: sType }, force);
    }

    if (['movie', 'show'].includes(type)) {
      if (!payload.backdrops?.length && !payload.posters?.length) return;
      const image = {
        poster: localArrayMax(payload.posters ?? [], 'vote_average', i => !!i.file_path)?.file_path,
        backdrop: localArrayMax(payload.backdrops ?? [], 'vote_average', i => !!i.file_path)?.file_path,
      };
      if (!image.poster && !image.backdrop) return;
      images[type][key] = image;

      saveState();
      return { image, key, type };
    }

    if (type === 'person' && !payload.profiles?.length) return;
    if (type === 'season' && !payload.posters?.length) return;
    if (type === 'episode' && !payload.stills?.length) return;

    const fetchedImages = payload.profiles ?? payload.posters ?? payload.stills;

    if (!fetchedImages?.length) return;

    const image = arrayMax(fetchedImages, 'vote_average', i => !!i.file_path)?.file_path;
    if (!image) return;
    images[type][key] = image;
    saveState();
    return { image, key, type };
  };

  const getImageSize = (type: ImageQuery['type'], size: number | 'original') => {
    if (typeof size === 'string') return size;
    if (type === 'person') return findClosestMatch(size, imageSizes.value.poster);
    if (type === 'episode') return findClosestMatch(size, imageSizes.value.still);
    return findClosestMatch(size, imageSizes.value.poster);
  };

  const buildImageUrl = ({ url, baseUrl, type, size }: { url: string; baseUrl: string; type: ImageQuery['type']; size: number | 'original' }) =>
    `${baseUrl}${getImageSize(type, size)}${url}`;

  const getResponseValue = ({
    image,
    baseUrl,
    type,
    size,
  }: {
    image?: ImageStoreMedias;
    baseUrl?: string;
    type: ImageQuery['type'];
    size: number | 'original';
  }): ImageStoreMedias | undefined => {
    if (!baseUrl || !image) return undefined;
    if (typeof image === 'string') return buildImageUrl({ url: image, baseUrl, type, size });

    return {
      poster: image.poster ? buildImageUrl({ url: image.poster, baseUrl, type, size }) : undefined,
      backdrop: image.backdrop ? buildImageUrl({ url: image.backdrop, baseUrl, type, size }) : undefined,
    };
  };

  const getImageResponse = ({
    query,
    size = 300,
  }: {
    query: ImageQuery;
    size?: number | 'original';
  }): {
    key: string;
    type: ImageQuery['type'];
    image?: ImageStoreMedias;
    baseUrl?: string;
  } => {
    const { key, type } = getKeyAndType(query);
    const image = images[type][key];
    const baseUrl = tmdbConfig.value?.images?.secure_base_url;
    return { key, type, baseUrl, image: getResponseValue({ image, baseUrl, type, size }) };
  };

  const getImageUrl = async ({
    query,
    size = 300,
    fetch = true,
    force,
  }: {
    query: ImageQuery;
    size?: number | 'original';
    fetch?: boolean;
    force?: boolean;
  }) => {
    if (!tmdbConfig.value?.images?.secure_base_url) return;

    const { image, key, type, baseUrl = tmdbConfig.value.images.secure_base_url } = getImageResponse({ query, size });

    if (!force && (image || !fetch)) return image;

    const result = await fetchImageUrl(key, query, force);
    if (!result?.image) return undefined;
    return getResponseValue({ image: result.image, baseUrl, type, size });
  };

  return { initImageStore, destroyImageStore, imagesReady, getImageUrl, imageSizes, clearState, buildImageUrl };
});

export const useImageStoreRefs = () => storeToRefs(useImageStore());
