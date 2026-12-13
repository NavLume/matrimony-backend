import { z } from 'zod';
import { SITE_IMAGE_URL } from './site-content.js';

/**
 * The agency's achievements page (owner request, 13 December 2026, from the Marriage Solution BD CEO: "a page of the
 * CEO's and the agency's achievements, so real users trust the agency"). Everything on it is typed and uploaded by the
 * agency admin; nothing is made up by the platform, and a part with nothing in it is not shown. Stored in
 * `public_config.achievements`, so it needs no migration. Every text is in Bangla and/or English.
 */

export const MAX_FIGURES = 6;
export const MAX_MILESTONES = 24;
export const MAX_RECOGNITIONS = 30;
export const MAX_TEAM = 16;
export const MAX_PHOTOS = 12;
export const MAX_GLANCE = 12;
export const MAX_COUPLES = 24;

export const RECOGNITION_KINDS = ['award', 'media', 'certificate', 'community', 'other'] as const;
export type RecognitionKind = (typeof RECOGNITION_KINDS)[number];

const fail = (key: string) => ({ error: key });

/** A trimmed text; empty becomes "not given". */
const clean = (max: number) =>
  z
    .string(fail('invalid'))
    .trim()
    .max(max, fail('tooLong'))
    .transform((value) => (value === '' ? undefined : value))
    .optional();

/** One text in both languages; nothing in either is "not given". */
const localized = (max: number) =>
  z
    .object({ bn: clean(max), en: clean(max) })
    .strict()
    .optional()
    .transform((value) => (value && (value.bn || value.en) ? value : undefined));

/** A picture this platform stored (an admin upload); a foreign address is refused. */
const photo = z
  .string(fail('invalid'))
  .regex(SITE_IMAGE_URL, fail('invalid'))
  .nullable()
  .optional()
  .transform((value) => value ?? undefined);

/** An outside link (a news article, a video): https only. */
const link = z
  .string(fail('invalid'))
  .trim()
  .max(2000, fail('tooLong'))
  .transform((value) => (value === '' ? undefined : value))
  .refine((value) => {
    if (value === undefined) return true;
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }, fail('invalid'))
  .optional();

/** A year or a short date as the admin writes it ("2012", "12.12.2012", "২০২৪"). */
const when = clean(20);

export const achievementsSchema = z
  .object({
    /** Off: the page and its menu link are not shown. */
    enabled: z.boolean(fail('invalid')),
    /** The page's heading and opening words. */
    title: localized(120),
    intro: localized(600),
    /** Who the agency is, told in a few paragraphs, with one line worth quoting (13 December 2026). */
    story: z
      .object({ title: localized(120), text: localized(4000), quote: localized(300) })
      .strict()
      .optional(),
    /** The agency at a glance: short facts such as aim, scope, since, branches. */
    glance: z
      .array(z.object({ label: localized(60), value: localized(300) }).strict())
      .max(MAX_GLANCE, fail('tooMany'))
      .default([])
      .transform((items) => items.filter((item) => item.label && item.value)),
    /** Names of couples the agency matched who agreed to be named (for example "Nowrin & Faruki"). */
    couples: z
      .array(localized(120))
      .max(MAX_COUPLES, fail('tooMany'))
      .default([])
      .transform((items) =>
        items.filter((item): item is NonNullable<typeof item> => Boolean(item)),
      ),
    /** The person who leads the agency: their portrait, name, role and own words. */
    leader: z
      .object({
        name: localized(80),
        role: localized(160),
        message: localized(2000),
        since: when,
        photo,
      })
      .strict()
      .optional(),
    /** Big figures: the value as written ("2012", "5", "হাজারো") and what it counts. */
    figures: z
      .array(z.object({ value: clean(24), label: localized(80) }).strict())
      .max(MAX_FIGURES, fail('tooMany'))
      .default([])
      .transform((items) => items.filter((item) => item.value && item.label)),
    /** The story so far, in order. */
    milestones: z
      .array(z.object({ year: when, title: localized(160), text: localized(600) }).strict())
      .max(MAX_MILESTONES, fail('tooMany'))
      .default([])
      .transform((items) => items.filter((item) => item.title)),
    /** Awards, press, certificates and the like, each with who gave it and an optional link and picture. */
    recognitions: z
      .array(
        z
          .object({
            kind: z.enum(RECOGNITION_KINDS, fail('invalidOption')),
            title: localized(200),
            by: localized(160),
            year: when,
            text: localized(800),
            link,
            photo,
          })
          .strict(),
      )
      .max(MAX_RECOGNITIONS, fail('tooMany'))
      .default([])
      .transform((items) => items.filter((item) => item.title)),
    /** The people who lead the work. */
    team: z
      .array(z.object({ name: localized(80), role: localized(120), photo }).strict())
      .max(MAX_TEAM, fail('tooMany'))
      .default([])
      .transform((items) => items.filter((item) => item.name)),
    /** Moments worth showing: events, the office, ceremonies. */
    photos: z
      .array(
        z
          .object({
            url: z.string(fail('invalid')).regex(SITE_IMAGE_URL, fail('invalid')),
            caption: localized(160),
          })
          .strict(),
      )
      .max(MAX_PHOTOS, fail('tooMany'))
      .default([]),
  })
  .strict();

export type Achievements = z.output<typeof achievementsSchema>;

export const EMPTY_ACHIEVEMENTS: Achievements = {
  enabled: false,
  title: undefined,
  intro: undefined,
  glance: [],
  couples: [],
  figures: [],
  milestones: [],
  recognitions: [],
  team: [],
  photos: [],
};

/** What is stored, read leniently: anything that no longer passes the rules reads as an empty, switched-off page. */
export function parseAchievements(config: Record<string, unknown>): Achievements {
  const parsed = achievementsSchema.safeParse(config.achievements);
  return parsed.success ? parsed.data : EMPTY_ACHIEVEMENTS;
}

/** Every picture address the page uses, so a save can delete the ones it no longer needs. */
export function achievementPhotos(page: Achievements): string[] {
  return [
    page.leader?.photo,
    ...page.recognitions.map((item) => item.photo),
    ...page.team.map((item) => item.photo),
    ...page.photos.map((item) => item.url),
  ].filter((url): url is string => Boolean(url));
}
