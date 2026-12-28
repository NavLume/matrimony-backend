import { z } from 'zod';
import { DISTRICTS, RELIGIONS } from './dictionaries.js';
import type { FitCount } from './fit-count.js';
import { MAX_AGE, MIN_AGE } from './profile.js';
import { REGISTRATION_LOCALES } from './registration.js';
import type { TrialDetails } from './trial.js';

/**
 * Match links (owner, 28 December 2026): a private page staff send to one person who is looking for a bride or groom.
 *
 * - An agent or admin makes a link for one person. It works for a few days and can be closed at any time.
 * - The person picks whom they look for, their age, the wanted age, religion and district, and at once sees up to
 *   three clients who fit: the facts of a public card, no name, and always a blurred photo. Further fits are only
 *   counted (never a handful exactly) and hinted at with blurred pictures.
 * - The same link always shows the same three. The answers may be corrected twice, no more, so a link cannot be used
 *   to walk through the clients.
 * - Only people who may be seen beyond their adviser's own introductions are shown (see `mayAppearInTrial`).
 * - A number left there, or a registration, becomes an enquiry of the person who sent the link.
 */
const fail = (key: string) => ({ error: key });

export const MATCH_LINK_DAYS = 7;
export const MATCH_CARDS = 3;
export const MAX_ANSWERS = 3;
/** Links nobody left a number on are deleted this long after they stop. */
export const KEEP_ENDED_DAYS = 90;

export const matchTokenSchema = z.string().regex(/^[a-z0-9]{12}$/, fail('invalid'));

export const matchLinkInputSchema = z
  .object({
    label: z.string(fail('required')).trim().min(2, fail('required')).max(80, fail('tooLong')),
    locale: z.enum(REGISTRATION_LOCALES, fail('invalidOption')).default('bn'),
  })
  .strict();
export type MatchLinkInput = z.output<typeof matchLinkInputSchema>;

export const SEEKING = ['bride', 'groom'] as const;
const age = z
  .number(fail('required'))
  .int(fail('invalid'))
  .min(MIN_AGE, fail('invalid'))
  .max(MAX_AGE, fail('invalid'));

export const matchAnswersSchema = z
  .object({
    seeking: z.enum(SEEKING, fail('invalidOption')),
    age,
    ageMin: age,
    ageMax: age,
    religionCode: z.enum(RELIGIONS, fail('invalidOption')),
    districtCode: z.enum(DISTRICTS, fail('invalidOption')),
  })
  .strict()
  .refine((value) => value.ageMin <= value.ageMax, { path: ['ageMax'], message: 'invalid' });
export type MatchAnswers = z.output<typeof matchAnswersSchema>;

export type MatchLinkState = 'open' | 'closed' | 'expired';

export function matchLinkState(
  link: { closedAt: string | null; expiresAt: string },
  now: Date,
): MatchLinkState {
  if (link.closedAt) return 'closed';
  return new Date(link.expiresAt) <= now ? 'expired' : 'open';
}

/** The path of a link on the agency's own site (the page adds its address). */
export const matchLinkPath = (link: { token: string; locale: string }) =>
  `/${link.locale}/m/${link.token}`;

/** A link as staff see it. */
export interface MatchLink {
  id: string;
  label: string;
  locale: 'bn' | 'en';
  path: string;
  createdBy: { id: string; name: string };
  createdAt: string;
  expiresAt: string;
  state: MatchLinkState;
  openedAt: string | null;
  answeredAt: string | null;
  answers: MatchAnswers | null;
  /** How many clients were shown (0 to 3). */
  shown: number;
  /** The enquiry it brought; `registered` when it came from the registration form. */
  lead: { reference: string; name: string; registered: boolean } | null;
}

/**
 * The tag the page puts on the visitor's origin, with the link's token as the campaign. An enquiry or a registration
 * that carries both is joined to the link and goes to the agent who sent it.
 */
export const MATCH_LINK_MEDIUM = 'match_link';

/** Why a person fits, said on the card. Age and religion always do; the district only when it is the same. */
export const FIT_REASONS = ['age', 'district', 'religion'] as const;
export type FitReason = (typeof FIT_REASONS)[number];

export interface MatchLinkCard extends TrialDetails {
  /** A blurred picture as a data URL, or null when the person has no approved photo. */
  photo: string | null;
  fits: FitReason[];
}

/** What the visitor gets. Never a name, a member code or an id of anybody shown. */
export interface MatchLinkView {
  /** The adviser who sent the link; null when an admin did. */
  adviser: string | null;
  seeking: MatchAnswers['seeking'] | null;
  answersLeft: number;
  cards: MatchLinkCard[];
  /** Blurred pictures of a few further fits (data URLs). */
  others: string[];
  /** How many more fit beyond the cards. */
  more: FitCount;
}
