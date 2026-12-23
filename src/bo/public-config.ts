import { z } from 'zod';
import { MAX_BRANCHES, MAX_SLUG_LENGTH, assignSlugs, isBranchSlug } from './branch-slug.js';
import { MAX_SOCIAL_URL, isSocialUrl, type SocialNetwork } from './social-links.js';

/**
 * An agency's `public_config`: the non-secret content of its public site. See PublicConfig
 * in docs/api/openapi.yaml for the contract.
 *
 * An operator types it into the database by hand and the database only checks that it is a
 * JSON object, so this is where its shape is enforced before it can be served. It is lenient
 * on purpose: one bad field is dropped and the rest is kept, so a typo cannot take an agency's
 * site down. Unknown fields are removed so nothing unplanned becomes public. It is strict
 * about anything that reaches CSS or a link.
 */
const text = z.string().max(2000);

const localizedText = z
  .object({ bn: text.optional().catch(undefined), en: text.optional().catch(undefined) })
  .catch({});

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);

// An absolute https address, or a path on the site. Never http:, javascript:, data: or //host.
const httpsUrl = z
  .string()
  .max(2000)
  .refine((value) => {
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  });
const assetUrl = z.union([
  httpsUrl,
  z
    .string()
    .max(2000)
    .regex(/^\/(?!\/)/),
]);

const phone = z.string().max(40);

const branch = z.object({
  /** The last part of the office page's address; a branch without one is given it from its name (see branch-slug.ts). */
  slug: z.string().max(MAX_SLUG_LENGTH).refine(isBranchSlug).optional().catch(undefined),
  name: localizedText,
  address: localizedText.optional(),
  /** When the office is open, as the admin writes it (for example Sat to Thu, 10am to 6pm). */
  hours: localizedText.optional(),
  phone: phone.optional().catch(undefined),
  mapUrl: httpsUrl.optional().catch(undefined),
});

const successStory = z.object({
  names: localizedText,
  story: localizedText.optional(),
  year: z.number().int().min(1900).max(2100).optional().catch(undefined),
  /** The couple's photo, served only while the story is published. */
  photoUrl: z
    .string()
    .regex(/^\/api\/v1\/public\/story-photos\/story-[0-9a-f-]{36}\.webp$/)
    .optional()
    .catch(undefined),
  weddingDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .catch(undefined),
});

/** Keeps the valid items (up to `max`) and drops the rest instead of rejecting the list. */
function lenientList<T extends z.ZodType>(item: T, max: number) {
  return z
    .array(z.unknown())
    .optional()
    .catch(undefined)
    .transform((items): z.output<T>[] =>
      (items ?? [])
        .flatMap((value) => {
          const result = item.safeParse(value);
          return result.success ? [result.data] : [];
        })
        .slice(0, max),
    );
}

/** The complete looks an agency can choose from (their colours, fonts and shapes live in the frontend's stylesheet). */
export const THEME_IDS = ['classic', 'modern', 'warm', 'royal'] as const;

/** The parts of the home page below the first screen, in their default order. The first screen always comes first. */
export const HOME_SECTION_IDS = [
  'stories',
  'gallery',
  'members',
  'village',
  'stats',
  'how',
  'about',
  'why',
  'trust',
  'offices',
  'agency',
  'final',
] as const;

/** The single pictures an admin can upload for the home page (the gallery holds many). */
/** Where the subject of a picture is, so a crop keeps it in view. Centre when not set. */
export const IMAGE_FOCUS = ['left', 'center', 'right'] as const;
export type ImageFocus = (typeof IMAGE_FOCUS)[number];

export const SITE_IMAGE_SLOTS = ['hero', 'about', 'cta'] as const;
export const MAX_GALLERY_IMAGES = 24;
/** The tall pictures that slide through the first screen. */
export const MAX_HERO_SLIDES = 12;

/** A picture the platform stored for this agency (see SiteContentService), as the public site addresses it. */
const siteImageUrl = z.string().regex(/^\/api\/v1\/public\/branding\/img-[0-9a-f-]{36}\.webp$/);

/** A whole number the admin states (never rounded or made up by the platform). */
export const MAX_COUNTER = 99_999_999;
const counterValue = z.number().int().min(0).max(MAX_COUNTER);

const sectionItem = z.object({
  title: localizedText.optional(),
  text: localizedText.optional(),
});

/** One part of the home page: where it stands, whether it shows, and the words that replace its defaults. */
const homeSection = z.object({
  id: z.enum(HOME_SECTION_IDS),
  visible: z.boolean().optional().catch(undefined),
  title: localizedText.optional(),
  text: localizedText.optional(),
  items: lenientList(sectionItem, 8),
});

const socialUrl = (network: SocialNetwork) =>
  z
    .string()
    .max(MAX_SOCIAL_URL)
    .refine((value) => isSocialUrl(network, value))
    .optional()
    .catch(undefined);

const publicConfigSchema = z
  .object({
    name: z.string().max(200).optional().catch(undefined),
    branding: z
      .object({
        logoUrl: assetUrl.optional().catch(undefined),
        primaryColor: color.optional().catch(undefined),
        accentColor: color.optional().catch(undefined),
        theme: z.enum(THEME_IDS).optional().catch(undefined),
      })
      .optional()
      .catch(undefined),
    contact: z
      .object({
        phone: phone.optional().catch(undefined),
        email: z.string().max(200).optional().catch(undefined),
        /** When the agency answers the phone, as the admin writes it; shown in a member's Call sheet. */
        hours: localizedText.optional(),
      })
      .optional()
      .catch(undefined),
    /** The agency's social pages. Missing: never set by the admin; empty: the admin wants none. */
    social: z
      .object({
        facebook: socialUrl('facebook'),
        instagram: socialUrl('instagram'),
        youtube: socialUrl('youtube'),
      })
      .optional()
      .catch(undefined),
    home: z
      .object({
        title: localizedText.optional(),
        subtitle: localizedText.optional(),
        /** The exact numbers counted up on the first screen (December 2026). A number left out is not shown. */
        counters: z
          .object({
            show: z.boolean().optional().catch(undefined),
            members: counterValue.optional().catch(undefined),
            marriages: counterValue.optional().catch(undefined),
            countries: counterValue.optional().catch(undefined),
          })
          .optional()
          .catch(undefined),
        sections: lenientList(homeSection, HOME_SECTION_IDS.length),
      })
      .optional()
      .catch(undefined),
    auth: z
      .object({
        headline: localizedText.optional(),
        text: localizedText.optional(),
        scene: z.boolean().optional().catch(undefined),
      })
      .optional()
      .catch(undefined),
    about: localizedText.optional(),
    images: z
      .object({
        hero: siteImageUrl.optional().catch(undefined),
        about: siteImageUrl.optional().catch(undefined),
        cta: siteImageUrl.optional().catch(undefined),
        /**
         * Which part of each single picture matters (24 November 2026): the looks crop pictures into ovals, arches and
         * slanted panels, so a couple standing at one side of a wide photo must stay in view.
         */
        focus: z
          .object({
            hero: z.enum(IMAGE_FOCUS).optional().catch(undefined),
            about: z.enum(IMAGE_FOCUS).optional().catch(undefined),
            cta: z.enum(IMAGE_FOCUS).optional().catch(undefined),
          })
          .optional()
          .catch(undefined),
        gallery: lenientList(
          z.object({ url: siteImageUrl, caption: localizedText.optional() }),
          MAX_GALLERY_IMAGES,
        ),
        /** The tall pictures that slide through the first screen, in their order. */
        slides: lenientList(siteImageUrl, MAX_HERO_SLIDES),
      })
      .optional()
      .catch(undefined),
    branches: lenientList(branch, MAX_BRANCHES).transform((list) => assignSlugs(list)),
    successStories: lenientList(successStory, 6),
    /** Only whether the achievements page is on, so the site can link to it (the page is read on its own). */
    achievements: z
      .object({ enabled: z.boolean().catch(false) })
      .optional()
      .catch(undefined),
  })
  // Anything that is not an object at all becomes an empty config.
  .catch({ branches: [], successStories: [] });

export type PublicConfig = z.output<typeof publicConfigSchema>;

export function parsePublicConfig(value: unknown): PublicConfig {
  return publicConfigSchema.parse(value);
}
