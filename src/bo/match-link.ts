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
 * - A link can also be made for many people (a group post, an email to a list). It works longer, everybody gets an
 *   empty form, and the first answers make a visit of their own, with its own token, that follows the rules above.
 * - A number left there, or a registration, becomes an enquiry of the person who sent the link.
 */
const fail = (key: string) => ({ error: key });

export const MATCH_LINK_DAYS = 7;
/** A link for many: people open an email or a post days later. */
export const SHARED_LINK_DAYS = 30;
/** The people a link for many brought, listed for staff (newest first); the counts cover everybody. */
export const PEOPLE_LISTED = 50;
export const MATCH_CARDS = 3;
export const MAX_ANSWERS = 3;
/** Links nobody left a number on are deleted this long after they stop. */
export const KEEP_ENDED_DAYS = 90;

export const matchTokenSchema = z.string().regex(/^[a-z0-9]{12}$/, fail('invalid'));

export const matchLinkInputSchema = z
  .object({
    label: z.string(fail('required')).trim().min(2, fail('required')).max(80, fail('tooLong')),
    locale: z.enum(REGISTRATION_LOCALES, fail('invalidOption')).default('bn'),
    shared: z.boolean(fail('invalidOption')).default(false),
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

/** The enquiry a link brought; `registered` when it came from the registration form. */
export interface MatchLinkLead {
  reference: string;
  name: string;
  registered: boolean;
}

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
  lead: MatchLinkLead | null;
  /** Only for a link made for many people: how far they got, and who left a number or registered. */
  visits: {
    opened: number;
    looked: number;
    leads: number;
    people: { lead: MatchLinkLead; answers: MatchAnswers }[];
  } | null;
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
  /** Made for many: the first answers go to `visits`, and the page goes on with the token that returns. */
  shared: boolean;
  /** The visitor's own token, returned once by `visits`. */
  visit: string | null;
  seeking: MatchAnswers['seeking'] | null;
  answersLeft: number;
  cards: MatchLinkCard[];
  /** Blurred pictures of a few further fits (data URLs). */
  others: string[];
  /** How many more fit beyond the cards. */
  more: FitCount;
}
