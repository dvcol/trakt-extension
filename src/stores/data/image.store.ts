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
import { debounce } from '~/utils/debounce.utils';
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

export const useImageStore = defineStore(ImageStoreConstants.Store, () => {
  const tmdbConfig = ref<TmdbConfiguration>();
  const images = reactive<ImageStore>(emptyImageStore());

  const imageErrors = reactive<Partial<ImageStoreErrors>>({});
  ErrorService.registerDictionary('image', imageErrors);

  const saveState = debounce(
    (_images = images) =>
      Promise.all([
        setStorageWrapper(ImageStoreConstants.LocalMovie, _images.movie, CachePrefix.Tmdb),
        setStorageWrapper(ImageStoreConstants.LocalShow, _images.show, CachePrefix.Tmdb),
        setStorageWrapper(ImageStoreConstants.LocalSeason, _images.season, CachePrefix.Tmdb),
        setStorageWrapper(ImageStoreConstants.LocalEpisode, _images.episode, CachePrefix.Tmdb),
        setStorageWrapper(ImageStoreConstants.LocalPerson, _images.person, CachePrefix.Tmdb),
      ]),
    1000,
  );

  const restoreState = async (signal: AbortSignal) => {
    const [movie, show, season, episode, person] = await Promise.all([
      storage.local.get<ImageStore['movie']>(ImageStoreConstants.LocalMovie),
      storage.local.get<ImageStore['show']>(ImageStoreConstants.LocalShow),
      storage.local.get<Record<string, string>>(ImageStoreConstants.LocalSeason),
      storage.local.get<Record<string, string>>(ImageStoreConstants.LocalEpisode),
      storage.local.get<Record<string, string>>(ImageStoreConstants.LocalPerson),
    ]);
    if (signal.aborted) return;
    if (movie) Object.assign(images.movie, movie);
    if (show) Object.assign(images.show, show);
    if (season) Object.assign(images.season, season);
    if (episode) Object.assign(images.episode, episode);
    if (person) Object.assign(images.person, person);
  };

  const clearState = async () => {
    clearProxy(images.movie);
    clearProxy(images.show);
    clearProxy(images.season);
    clearProxy(images.episode);
    clearProxy(images.person);
    clearProxy(imageErrors);
    return saveState().catch(err => Logger.error('Failed to save image store', err));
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

  const queue: Record<string, Promise<ImagePayload>> = {};

  const queueRequest = async ({ key, type }: { key: string; type: ImageQuery['type'] }, request: () => Promise<ImagePayload>) => {
    try {
      if (!(key in queue)) queue[key] = request();
      const response = await queue[key];
      delete imageErrors[type]?.[key];
      delete queue[key];
      return response;
    } catch (error) {
      if (error instanceof Response && error.status === 404) {
        Logger.warn('No image found', { key, type });
        return {};
      }
      Logger.error('Failed to queue image request', { key, type });
      if (!imageErrors[type]) imageErrors[type] = {};
      imageErrors[type]![key] = ErrorCount.fromDictionary(imageErrors[type]!, key, error);
      throw error;
    }
  };

  const getKeyAndType = ({ id, season, episode, type }: ImageQuery): { key: string; type: ImageQuery['type'] } => {
    if (type === 'episode' && season !== undefined && episode !== undefined) return { key: `${type}-${id}-${season}-${episode}`, type };
    if (['episode', 'season'].includes(type) && season !== undefined) return { key: `${type}-${id}-${season}`, type: 'season' };
    if (['episode', 'season', 'show'].includes(type)) return { key: `${type}-${id}`, type: 'show' };
    return { key: `${type}-${id}`, type };
  };

  const fetchImageUrl = async (
    key: string,
    { id, season, episode, type }: ImageQuery,
    force?: boolean,
  ): Promise<{ image: ImageStoreMedias; key: string; type: ImageQuery['type'] } | undefined> => {
    let payload: ImagePayload;
    if (type === 'movie') {
      payload = await queueRequest({ key, type }, () => TraktService.posters.movie(id, force));
    } else if (type === 'person') {
      payload = await queueRequest({ key, type }, () => TraktService.posters.person(id, force));
    } else if (type === 'episode' && season !== undefined && episode !== undefined) {
      payload = await queueRequest({ key, type }, () => TraktService.posters.episode(id, season, episode, force));
    } else if (type === 'season' && season !== undefined) {
      payload = await queueRequest({ key, type }, () => TraktService.posters.season(id, season, force));
    } else if (type === 'show') {
      payload = await queueRequest({ key, type }, () => TraktService.posters.show(id, force));
    } else {
      Logger.error('Unsupported type or missing parameters for fetchImageUrl', { key, id, season, episode, type });
      throw new Error('Unsupported type or missing parameters for fetchImageUrl');
    }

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

      saveState().catch(err => Logger.error('Failed to save image store', err));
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
    saveState().catch(err => Logger.error('Failed to save image store', err));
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
