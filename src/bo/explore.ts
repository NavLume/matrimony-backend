import { z } from 'zod';
import { DEGREES, DISTRICTS, PROFESSIONS, isCountryCode } from './dictionaries.js';

/**
 * "Explore by category" (December 2026): keyword boxes on the public home page. A keyword is a ready-made search on the
 * browse page: a profession, a degree, a district, "living abroad", or a university. The admin chooses which groups show,
 * which keywords are in each, and in what order. Only the admin's chosen showcase profiles are ever listed (see showcase.ts).
 *
 * A keyword carries a stable `id` the browse page can send back; a university keyword also carries the words matched
 * against the member's institution name, so the visitor never types free text into the search.
 */
const fail = (key: string) => ({ error: key });

export const EXPLORE_GROUPS = ['profession', 'education', 'place', 'university'] as const;
export type ExploreGroupKey = (typeof EXPLORE_GROUPS)[number];

export const MAX_KEYWORDS_PER_GROUP = 24;
export const MAX_UNIVERSITY_TERMS = 5;

const idPart = z
  .string(fail('invalid'))
  .trim()
  .min(1, fail('required'))
  .max(40, fail('tooLong'))
  .regex(/^[a-z0-9_-]+$/, fail('invalid'));

const label = z.string(fail('required')).trim().min(1, fail('required')).max(40, fail('tooLong'));
const term = z.string(fail('required')).trim().min(2, fail('required')).max(60, fail('tooLong'));

const profession = z
  .object({
    field: z.literal('profession'),
    value: z
      .string()
      .refine((v) => (PROFESSIONS as readonly string[]).includes(v), fail('invalidOption')),
  })
  .strict();
const degree = z
  .object({
    field: z.literal('degree'),
    value: z
      .string()
      .refine((v) => (DEGREES as readonly string[]).includes(v), fail('invalidOption')),
  })
  .strict();
const district = z
  .object({
    field: z.literal('district'),
    value: z
      .string()
      .refine((v) => (DISTRICTS as readonly string[]).includes(v), fail('invalidOption')),
  })
  .strict();
const country = z
  .object({
    field: z.literal('country'),
    value: z.string().refine(isCountryCode, fail('invalidOption')),
  })
  .strict();
const abroad = z.object({ field: z.literal('abroad') }).strict();
const university = z
  .object({
    field: z.literal('university'),
    id: idPart,
    labelBn: label,
    labelEn: label,
    terms: z.array(term).min(1, fail('required')).max(MAX_UNIVERSITY_TERMS, fail('tooMany')),
  })
  .strict();

export const exploreKeywordSchema = z.discriminatedUnion('field', [
  profession,
  degree,
  district,
  country,
  abroad,
  university,
]);
export type ExploreKeyword = z.output<typeof exploreKeywordSchema>;

/** The id a browse request uses for a keyword. */
export function keywordId(keyword: ExploreKeyword): string {
  if (keyword.field === 'abroad') return 'abroad';
  if (keyword.field === 'university') return `university:${keyword.id}`;
  return `${keyword.field}:${keyword.value}`;
}

const groupSchema = z
  .object({
    key: z.enum(EXPLORE_GROUPS, fail('invalidOption')),
    visible: z.boolean(fail('invalid')),
    keywords: z.array(exploreKeywordSchema).max(MAX_KEYWORDS_PER_GROUP, fail('tooMany')),
  })
  .strict();

const heading = z
  .string(fail('invalid'))
  .trim()
  .max(80, fail('tooLong'))
  .transform((v) => (v === '' ? undefined : v))
  .optional();

export const exploreSettingsSchema = z
  .object({
    enabled: z.boolean(fail('invalid')),
    titleBn: heading,
    titleEn: heading,
    groups: z.array(groupSchema).max(EXPLORE_GROUPS.length, fail('tooMany')),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [gi, group] of value.groups.entries()) {
      if (seen.has(group.key))
        ctx.addIssue({ code: 'custom', message: 'duplicate', path: ['groups', gi] });
      seen.add(group.key);
      const ids = new Set<string>();
      for (const [ki, keyword] of group.keywords.entries()) {
        const id = keywordId(keyword);
        if (ids.has(id))
          ctx.addIssue({
            code: 'custom',
            message: 'duplicate',
            path: ['groups', gi, 'keywords', ki],
          });
        ids.add(id);
        const fits =
          (group.key === 'profession' && keyword.field === 'profession') ||
          (group.key === 'education' && keyword.field === 'degree') ||
          (group.key === 'place' &&
            (keyword.field === 'district' ||
              keyword.field === 'country' ||
              keyword.field === 'abroad')) ||
          (group.key === 'university' && keyword.field === 'university');
        if (!fits)
          ctx.addIssue({
            code: 'custom',
            message: 'invalidOption',
            path: ['groups', gi, 'keywords', ki],
          });
      }
    }
  });

export interface ExploreSettings {
  enabled: boolean;
  titleBn?: string;
  titleEn?: string;
  groups: { key: ExploreGroupKey; visible: boolean; keywords: ExploreKeyword[] }[];
}

const uni = (id: string, labelBn: string, labelEn: string, terms: string[]): ExploreKeyword => ({
  field: 'university',
  id,
  labelBn,
  labelEn,
  terms,
});

/** What shows until the admin edits it: the searches people use most. */
export const DEFAULT_EXPLORE: ExploreSettings = {
  enabled: true,
  groups: [
    {
      key: 'profession',
      visible: true,
      keywords: [
        'doctor',
        'engineer',
        'teacher',
        'banker',
        'lawyer',
        'it_professional',
        'nurse',
        'civil_servant',
      ].map((value) => ({ field: 'profession' as const, value })),
    },
    {
      key: 'education',
      visible: true,
      keywords: ['phd', 'masters', 'medical', 'engineering', 'bachelors', 'diploma', 'hsc'].map(
        (value) => ({
          field: 'degree' as const,
          value,
        }),
      ),
    },
    {
      key: 'place',
      visible: true,
      keywords: [
        { field: 'abroad' },
        ...['dhaka', 'chattogram', 'sylhet', 'rajshahi', 'khulna', 'rangpur', 'barishal'].map(
          (value) => ({
            field: 'district' as const,
            value,
          }),
        ),
      ],
    },
    {
      key: 'university',
      visible: true,
      keywords: [
        uni('buet', 'বুয়েট', 'BUET', ['BUET', 'Bangladesh University of Engineering']),
        uni('du', 'ঢাকা বিশ্ববিদ্যালয়', 'Dhaka University', [
          'Dhaka University',
          'University of Dhaka',
        ]),
        uni('ru', 'রাজশাহী বিশ্ববিদ্যালয়', 'Rajshahi University', [
          'Rajshahi University',
          'University of Rajshahi',
        ]),
        uni('cu', 'চট্টগ্রাম বিশ্ববিদ্যালয়', 'Chittagong University', [
          'Chittagong University',
          'University of Chittagong',
        ]),
        uni('ju', 'জাহাঙ্গীরনগর বিশ্ববিদ্যালয়', 'Jahangirnagar University', [
          'Jahangirnagar University',
        ]),
        uni('sust', 'শাবিপ্রবি', 'SUST', ['SUST', 'Shahjalal University']),
      ],
    },
  ],
};

/** Reads the stored value; anything missing or broken becomes the default. */
export function parseExploreSettings(config: unknown): ExploreSettings {
  const raw =
    config && typeof config === 'object' && !Array.isArray(config)
      ? (config as Record<string, unknown>).explore
      : undefined;
  if (raw === undefined) return DEFAULT_EXPLORE;
  const parsed = exploreSettingsSchema.safeParse(raw);
  return parsed.success ? (parsed.data as ExploreSettings) : DEFAULT_EXPLORE;
}

/** What a browse request filters by, once a keyword id is resolved. */
export interface KeywordFilter {
  degree: string | null;
  abroad: boolean;
  /** Words matched (case-blind) against the institution name; null when it is not a university search. */
  institutionTerms: string[] | null;
}

/** The terms of a university keyword by its id (the part after `university:`), or null when the admin has no such keyword. */
export function universityTerms(settings: ExploreSettings, id: string): string[] | null {
  for (const group of settings.groups)
    for (const keyword of group.keywords)
      if (keyword.field === 'university' && keyword.id === id) return keyword.terms;
  return null;
}

/** The terms as an SQL ILIKE list, with `%` and `_` in the words themselves made literal. */
export const likePatterns = (terms: string[]): string[] =>
  terms.map((t) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
