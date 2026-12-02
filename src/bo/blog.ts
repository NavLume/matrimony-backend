import { z } from 'zod';

/**
 * The agency's blog (1 December 2026, Shammo Bhai's request). The admin writes posts in Bangla and/or English; the
 * public site lists the published ones and shows each at /blog/<slug>.
 *
 * Rules:
 * - A post needs a title in at least one language to be saved; to be published it needs a title and a body in the
 *   same language, and a cover picture.
 * - The page address (slug) is made from the English title when left empty, is unique in the agency, and never
 *   changes once the post has first been published (shared links keep working).
 * - Only published posts whose date has come are public; a draft, an unpublished post or a future date is a 404.
 * - Bodies are plain structured text (see `imageRefs`); the site never renders them as markup.
 */
const fail = (key: string) => ({ error: key });

export const BLOG_CATEGORIES = ['tips', 'family', 'wedding', 'success', 'news'] as const;
export type BlogCategory = (typeof BLOG_CATEGORIES)[number];

export const MAX_TITLE = 160;
export const MAX_SUMMARY = 200;
export const MAX_BODY = 40000;
export const MAX_SLUG = 80;
export const MAX_IMAGES_PER_POST = 30;
/** The largest upload accepted, like the other site pictures. */
export const MAX_BLOG_IMAGE_BYTES = 5 * 1024 * 1024;
export const PUBLIC_PAGE_SIZE = 12;

/** A post picture's file name in storage and in its public address: one random id, always WebP. */
export const BLOG_IMAGE_FILE =
  /^blog-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.webp$/;
export const BLOG_IMAGE_PATH = '/api/v1/public/blog-images/';
export const blogImageFile = (id: string) => `blog-${id}.webp`;
export const blogImageUrl = (id: string) => `${BLOG_IMAGE_PATH}${blogImageFile(id)}`;

/**
 * Keep picture references even when surrounded by prose. The public renderer only displays standalone picture lines,
 * but editing around a picture marker should not cause its uploaded file to be deleted.
 */
export function imageRefs(body: string | null | undefined): string[] {
  if (!body) return [];
  const ids = new Set<string>();
  const imageRef = /!\[[^\]\n]*\]\(([0-9a-f-]{36})(?:\s+"[^"\n]*")?\)/g;
  for (const line of body.split(/\r\n?|\n/)) {
    for (const match of line.matchAll(imageRef)) ids.add(match[1]!);
  }
  return [...ids];
}

/**
 * A page address from a title: lower-case Latin letters and digits joined by dashes. A Bangla title gives an empty
 * slug; the caller then makes one from "post" and a short random part.
 */
export function slugify(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG - 6)
    .replace(/-+$/g, '');
}

/** Minutes to read a body, at about 200 words a minute (at least one). */
export function readingMinutes(body: string | null | undefined): number {
  if (!body) return 0;
  const words = body
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, ' ')
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
  return Math.max(1, Math.round(words / 200));
}

const optionalText = (max: number) =>
  z
    .string(fail('invalid'))
    .trim()
    .max(max, fail('tooLong'))
    .transform((value) => (value === '' ? null : value))
    .nullable()
    .optional()
    .transform((value) => value ?? null);

/** Body text: kept as typed except for line endings and trailing space (indentation can matter to nobody here). */
const bodyText = z
  .string(fail('invalid'))
  .max(MAX_BODY, fail('tooLong'))
  .transform((value) => value.replace(/\r\n?/g, '\n').trim())
  .transform((value) => (value === '' ? null : value))
  .nullable()
  .optional()
  .transform((value) => value ?? null);

const localText = (max: number) =>
  z
    .object({ bn: optionalText(max), en: optionalText(max) })
    .strict()
    .default({ bn: null, en: null });

export const blogPostInputSchema = z
  .object({
    title: localText(MAX_TITLE),
    /** Empty: made from the English title (or "post-xxxx"). Fixed once the post has been published. */
    slug: z
      .string(fail('invalid'))
      .trim()
      .toLowerCase()
      .max(MAX_SLUG, fail('tooLong'))
      .refine((value) => value === '' || /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value), fail('invalid'))
      .optional()
      .transform((value) => value || null),
    summary: localText(MAX_SUMMARY),
    body: z.object({ bn: bodyText, en: bodyText }).strict().default({ bn: null, en: null }),
    category: z.enum(BLOG_CATEGORIES, fail('invalidOption')),
    authorName: optionalText(80),
    coverImageId: z
      .uuid(fail('invalid'))
      .nullable()
      .optional()
      .transform((value) => value ?? null),
    coverAlt: localText(200),
    /** The date shown on the post (`YYYY-MM-DD`); empty means the day it is published. */
    publishedOn: z
      .string(fail('invalid'))
      .regex(/^\d{4}-\d{2}-\d{2}$/, fail('invalidDate'))
      .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), fail('invalidDate'))
      .nullable()
      .optional()
      .transform((value) => value ?? null),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.title.bn && !value.title.en)
      ctx.addIssue({ code: 'custom', path: ['title', 'bn'], message: 'required' });
  });
export type BlogPostInput = z.output<typeof blogPostInputSchema>;

export const adminBlogQuerySchema = z
  .object({
    q: z.string(fail('invalid')).trim().max(80, fail('tooLong')).optional(),
    status: z.enum(['draft', 'published'], fail('invalidOption')).optional(),
  })
  .strict();
export type AdminBlogQuery = z.output<typeof adminBlogQuerySchema>;

export const publicBlogQuerySchema = z
  .object({
    category: z.enum(BLOG_CATEGORIES, fail('invalidOption')).optional(),
    page: z.coerce.number(fail('invalid')).int().min(1, fail('outOfRange')).max(500).default(1),
  })
  .strict();
export type PublicBlogQuery = z.output<typeof publicBlogQuerySchema>;

export interface LocalText {
  bn: string | null;
  en: string | null;
}

export interface BlogImage {
  id: string;
  url: string;
  width: number;
  height: number;
}

/** What the publish rule needs to know about a post (see `publishProblems`). */
export interface PublishableFields {
  title: LocalText;
  body: LocalText;
  coverImageId: string | null;
  coverAlt: LocalText;
}

/** Why a post cannot be published yet, as stable codes; empty when it can. */
export function publishProblems(post: PublishableFields): string[] {
  const problems: string[] = [];
  const complete = (['bn', 'en'] as const).some((lang) => post.title[lang] && post.body[lang]);
  if (!complete) problems.push('TITLE_AND_BODY_REQUIRED');
  if (!post.coverImageId) problems.push('COVER_REQUIRED');
  else if (!post.coverAlt.bn && !post.coverAlt.en) problems.push('COVER_ALT_REQUIRED');
  return problems;
}

/** A post as the admin edits it. */
export interface AdminBlogPost {
  id: string;
  slug: string;
  /** True once the post has been published at least once: the slug can no longer change. */
  slugLocked: boolean;
  title: LocalText;
  summary: LocalText;
  body: LocalText;
  category: BlogCategory;
  authorName: string | null;
  coverImageId: string | null;
  coverAlt: LocalText;
  status: 'draft' | 'published';
  /** `YYYY-MM-DD` (Asia/Dhaka) or null. */
  publishedOn: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
  /** The post's pictures; `url` is the public address, which answers only once the post is public. */
  images: BlogImage[];
}

/** `YYYY-MM-DD` as the start of that day in Bangladesh (UTC+6, no daylight saving). */
export const dhakaDayStart = (day: string) => new Date(`${day}T00:00:00+06:00`);

/** The Bangladesh calendar day of a moment, as `YYYY-MM-DD`. */
export const dhakaDay = (moment: Date) =>
  new Date(moment.getTime() + 6 * 3600 * 1000).toISOString().slice(0, 10);

/** A row of the admin's list. */
export interface AdminBlogListItem {
  id: string;
  slug: string;
  title: LocalText;
  category: BlogCategory;
  status: 'draft' | 'published';
  publishedAt: string | null;
  updatedAt: string;
  coverImageId: string | null;
}

/** A post as a card on the public list and under "related". */
export interface PublicBlogCard {
  slug: string;
  title: LocalText;
  summary: LocalText;
  category: BlogCategory;
  authorName: string | null;
  publishedAt: string;
  cover: { url: string; width: number; height: number; alt: LocalText };
  readingMinutes: { bn: number; en: number };
}

export interface PublicBlogPost extends PublicBlogCard {
  body: LocalText;
  updatedAt: string;
  images: BlogImage[];
  related: PublicBlogCard[];
}

export interface PublicBlogList {
  posts: PublicBlogCard[];
  total: number;
  page: number;
  pageSize: number;
  /** Published posts per category (only categories that have any), for the chips. */
  categories: { category: BlogCategory; count: number }[];
}
