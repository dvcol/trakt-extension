import { z } from 'zod';

import { CustomLinkGenreMode, CustomLinkIconType, CustomLinkScope, CustomLinkView } from '~/models/link.model';
import { TagType } from '~/models/tag.model';

const requiredText = z.string().refine(value => value.trim().length > 0);
const link = z.object({
  label: requiredText,
  url: requiredText,
  scopes: z.array(z.enum(CustomLinkScope)).min(1),
  short: z.string().optional(),
  title: z.string().optional(),
  genres: z.array(z.string()).optional(),
  genreMode: z.enum(CustomLinkGenreMode).optional(),
  view: z.enum(CustomLinkView).optional(),
  type: z.enum(TagType).optional(),
  iconOnly: z.boolean().optional(),
  meta: z.boolean().optional(),
  round: z.boolean().optional(),
  bordered: z.boolean().optional(),
  iconType: z
    .enum(CustomLinkIconType)
    .nullish()
    .transform(value => value ?? undefined),
});

const batch = z.union([z.array(link), link.transform(entry => [entry]), z.record(z.string(), link).transform(entries => Object.values(entries))]);

/** Accept a single link, an exported list or a legacy dictionary only when every entry is usable. */
export function parseLinkImport(text: string) {
  if (!text.trim()) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  const result = batch.safeParse(parsed);
  if (result.success && result.data.length) return result.data;
}
