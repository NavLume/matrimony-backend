import { z } from 'zod';
import { BRANCH_SLUG, MAX_BRANCHES, MAX_SLUG_LENGTH } from './branch-slug.js';
import {
  HOME_SECTION_IDS,
  IMAGE_FOCUS,
  MAX_COUNTER,
  MAX_GALLERY_IMAGES,
  MAX_HERO_SLIDES,
  SITE_IMAGE_SLOTS,
  THEME_IDS,
} from './public-config.js';
import { MAX_SOCIAL_URL, isSocialUrl, type SocialNetwork } from './social-links.js';

/** The address of a picture the platform stored for the agency (always one random id, always WebP). */
export const SITE_IMAGE_URL = /^\/api\/v1\/public\/branding\/img-[0-9a-f-]{36}\.webp$/;

export const siteImageSlotSchema = z.enum(SITE_IMAGE_SLOTS);
export type SiteImageSlot = z.output<typeof siteImageSlotSchema>;

/**
 * The words of an agency's public site that its admin edits from the dashboard (20 October 2026):
 * contact details, the home page's title and subtitle, the about text and the branches (up to twelve).
 * They are stored inside the agency's `public_config`; its name, colours and logo stay operator-set,
 * and the success stories come from the matched step (published ones are added when the site is
 * served, see SiteContentService). A field left empty is removed so the site falls back to its
 * default words.
 */
const fail = (key: string) => ({ error: key });

const clean = (max: number) =>
  z
    .string(fail('invalid'))
    .trim()
    .max(max, fail('tooLong'))
    .transform((value) => (value === '' ? undefined : value))
    .optional();

const localized = (max: number) =>
  z
    .object({ bn: clean(max), en: clean(max) })
    .strict()
    .optional()
    .transform((value) => (value && (value.bn || value.en) ? value : undefined));

const httpsUrl = z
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

const socialUrl = (network: SocialNetwork) =>
  clean(MAX_SOCIAL_URL).refine(
    (value) => value === undefined || isSocialUrl(network, value),
    fail('invalid'),
  );

const email = z
  .string(fail('invalid'))
  .trim()
  .max(200, fail('tooLong'))
  .transform((value) => (value === '' ? undefined : value))
  .refine(
    (value) => value === undefined || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
    fail('invalid'),
  )
  .optional();

export const gallerySchema = z
  .array(
    z
      .object({
        url: z.string(fail('invalid')).regex(SITE_IMAGE_URL, fail('invalid')),
        caption: localized(160),
      })
      .strict(),
  )
  .max(MAX_GALLERY_IMAGES, fail('tooMany'));

/** The order of the pictures that slide through the first screen. */
export const heroSlidesSchema = z
  .array(z.string(fail('invalid')).regex(SITE_IMAGE_URL, fail('invalid')))
  .max(MAX_HERO_SLIDES, fail('tooMany'));

const branch = z
  .object({
    /** The office page's address name; left empty, it is made from the English name when saved. */
    slug: z
      .string(fail('invalid'))
      .trim()
      .toLowerCase()
      .max(MAX_SLUG_LENGTH, fail('tooLong'))
      .transform((value) => (value === '' ? undefined : value))
      .refine((value) => value === undefined || BRANCH_SLUG.test(value), fail('invalid'))
      .optional(),
    name: localized(120),
    address: localized(300),
    hours: localized(160),
    phone: clean(40),
    mapUrl: httpsUrl,
  })
  .strict()
  .refine((value) => value.name !== undefined, fail('required'));

/** A whole number for the first screen's counters, or left out. */
const counter = z
  .number(fail('invalid'))
  .int(fail('invalid'))
  .min(0, fail('outOfRange'))
  .max(MAX_COUNTER, fail('outOfRange'))
  .optional();

const homeSectionInput = z
  .object({
    id: z.enum(HOME_SECTION_IDS),
    visible: z.boolean().optional(),
    title: localized(160),
    text: localized(400),
    items: z
      .array(z.object({ title: localized(160), text: localized(400) }).strict())
      .max(8, fail('tooMany'))
      .optional(),
  })
  .strict();

export const siteContentSchema = z
  .object({
    contact: z
      .object({ phone: clean(40), email, hours: localized(160) })
      .strict()
      .optional(),
    /** The footer's social links. Left out: kept as stored; an empty one is removed. */
    social: z
      .object({
        facebook: socialUrl('facebook'),
        instagram: socialUrl('instagram'),
        youtube: socialUrl('youtube'),
      })
      .strict()
      .optional(),
    home: z
      .object({
        title: localized(120),
        subtitle: localized(300),
        counters: z
          .object({
            show: z.boolean(fail('invalid')).optional(),
            members: counter,
            marriages: counter,
            countries: counter,
          })
          .strict()
          .optional(),
        sections: z
          .array(homeSectionInput)
          .max(HOME_SECTION_IDS.length, fail('tooMany'))
          .refine((list) => new Set(list.map((s) => s.id)).size === list.length, fail('duplicate'))
          .optional(),
      })
      .strict()
      .optional(),
    auth: z
      .object({ headline: localized(120), text: localized(300), scene: z.boolean().optional() })
      .strict()
      .optional(),
    about: localized(4000),
    branches: z
      .array(branch)
      .max(MAX_BRANCHES, fail('tooMany'))
      .refine((list) => {
        const slugs = list.flatMap((item) => (item.slug ? [item.slug] : []));
        return new Set(slugs).size === slugs.length;
      }, fail('duplicate'))
      .optional(),
    /** The gallery's order and captions; the pictures themselves are uploaded one by one. */
    gallery: gallerySchema.optional(),
    /** Which part of each single picture matters, so the looks' crops keep it in view. Left out: kept as stored. */
    imageFocus: z
      .object({
        hero: z.enum(IMAGE_FOCUS, fail('invalidOption')).optional(),
        about: z.enum(IMAGE_FOCUS, fail('invalidOption')).optional(),
        cta: z.enum(IMAGE_FOCUS, fail('invalidOption')).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type SiteContentInput = z.output<typeof siteContentSchema>;

/** What the dashboard edits: the same four parts, as stored. */
export interface SiteContent {
  contact: { phone?: string; email?: string; hours?: { bn?: string; en?: string } };
  /** Missing until the admin saves the social links for the first time. */
  social?: { facebook?: string; instagram?: string; youtube?: string };
  home: {
    title?: { bn?: string; en?: string };
    subtitle?: { bn?: string; en?: string };
    counters?: { show?: boolean; members?: number; marriages?: number; countries?: number };
    sections?: unknown[];
  };
  /** The words of the sign-in and registration pages' side panel, and whether the village scene shows. */
  auth: {
    headline?: { bn?: string; en?: string };
    text?: { bn?: string; en?: string };
    scene?: boolean;
  };
  about?: { bn?: string; en?: string };
  /** The home page's pictures: three single ones, the gallery and the first screen's sliding ones. */
  images: {
    hero?: string;
    about?: string;
    cta?: string;
    focus: {
      hero?: 'left' | 'center' | 'right';
      about?: 'left' | 'center' | 'right';
      cta?: 'left' | 'center' | 'right';
    };
    gallery: { url: string; caption?: { bn?: string; en?: string } }[];
    slides: string[];
  };
  branches: {
    /** Always present when served: the stored one, or the one made from the name. */
    slug: string;
    name?: { bn?: string; en?: string };
    address?: { bn?: string; en?: string };
    hours?: { bn?: string; en?: string };
    phone?: string;
    mapUrl?: string;
  }[];
  /** The agency's look as stored; the name falls back to the agency's own name. */
  branding: {
    name: string;
    primaryColor?: string;
    accentColor?: string;
    theme?: string;
    logoUrl?: string;
  };
  /** How many published success stories the site shows (they are published from Reports). */
  publishedStories: number;
}

/**
 * The agency's look, edited by its admin (20 October 2026): the name shown on the site, the main colour
 * and the logo. The colour reaches CSS and is used both as a background under white text and as text on
 * white, so it must be dark enough for white to be read on it (the usual 4.5 to 1 contrast); a pale colour
 * is refused with `tooLight`. An empty name or colour is removed, so the platform's own take over.
 */
const emptyToUndefined = (value: string) => (value.trim() === '' ? undefined : value.trim());

export const brandingSchema = z
  .object({
    name: z
      .string(fail('invalid'))
      .max(200, fail('tooLong'))
      .transform(emptyToUndefined)
      .optional(),
    primaryColor: z
      .string(fail('invalid'))
      .transform(emptyToUndefined)
      .refine((value) => value === undefined || /^#[0-9a-fA-F]{6}$/.test(value), fail('invalid'))
      .refine((value) => value === undefined || contrastOnWhite(value) >= 4.5, fail('tooLight'))
      .optional(),
    /** The second colour of the look (gold in the classic one). Dark text is put on it, so it must be light enough. */
    accentColor: z
      .string(fail('invalid'))
      .transform(emptyToUndefined)
      .refine((value) => value === undefined || /^#[0-9a-fA-F]{6}$/.test(value), fail('invalid'))
      .refine((value) => value === undefined || contrastOnDark(value) >= 4.5, fail('tooDark'))
      .optional(),
    theme: z.enum(THEME_IDS, fail('invalidOption')).optional(),
  })
  .strict();
export type BrandingInput = z.output<typeof brandingSchema>;

/** WCAG contrast of a `#RRGGBB` colour against near-black text (#111111). */
export function contrastOnDark(hex: string): number {
  return (relativeLuminance(hex) + 0.05) / 0.0556;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const channel = parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast of a `#RRGGBB` colour against white. */
export function contrastOnWhite(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const channel = parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (luminance + 0.05);
}

/** The name of a stored logo file: one random id, always WebP. */
export const LOGO_FILE =
  /^logo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/;
export const MAX_LOGO_BYTES = 2 * 1024 * 1024;

/** The name of a stored home-page picture: one random id, always WebP. */
export const SITE_IMAGE_FILE =
  /^img-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/;
export const MAX_SITE_IMAGE_BYTES = 5 * 1024 * 1024;

/** The name of a stored success-story photo: one random id, always WebP. */
export const STORY_PHOTO_FILE =
  /^story-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/;

/** A story's wedding date, as `YYYY-MM-DD`, or empty to clear it. */
export const weddingDateSchema = z
  .object({
    weddingDate: z
      .string(fail('invalid'))
      .regex(/^\d{4}-\d{2}-\d{2}$/, fail('invalid'))
      .refine((value) => {
        const date = new Date(`${value}T00:00:00Z`);
        return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
      }, fail('invalid'))
      .refine((value) => value >= '1900-01-01' && value <= '2100-12-31', fail('invalid'))
      .nullable(),
  })
  .strict();
