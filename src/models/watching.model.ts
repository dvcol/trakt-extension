import { z } from 'zod';

const timestamp = z.iso.datetime({ offset: true });
const session = {
  action: z.enum(['checkin', 'scrobble']),
  started_at: timestamp,
  expires_at: timestamp,
};
const ids = z.looseObject({ trakt: z.int().positive() });
const title = z.looseObject({ ids, title: z.string().refine(value => value.trim().length > 0), year: z.int().nullish() });
const episode = z.looseObject({
  ids,
  season: z.int().nonnegative(),
  number: z.int().nonnegative(),
  title: z.string().nullish(),
});

/** Validate the fields used for display, navigation and cancellation while preserving extended details. */
const watchingSnapshot = z
  .discriminatedUnion('type', [
    z.looseObject({ ...session, type: z.literal('movie'), movie: title }),
    z.looseObject({ ...session, type: z.literal('episode'), show: title, episode }),
  ])
  .refine(value => Date.parse(value.expires_at) > Date.parse(value.started_at), 'Watching must have a positive duration');

type Watching = z.infer<typeof watchingSnapshot>;
export { watchingSnapshot, type Watching };
