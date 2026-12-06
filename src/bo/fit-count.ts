import { z } from 'zod';
import { DISTRICTS, EDUCATION_LEVELS, MARITAL_STATUSES, RELIGIONS } from './dictionaries.js';
import { fitOf } from './matching.js';
import { MAX_AGE, MIN_AGE, type ProfileContent, type ProfilePreferences } from './profile.js';

/**
 * "N profiles fit you" (WP5 of the member dashboard, owner decision 5 December 2026). A number only: how many
 * published profiles of the other gender fit what a member is looking for, in both directions, using the same
 * fit rules the candidate list uses (a preference left empty does not matter, and an unanswered question
 * counts neither for nor against). It never says who, and a handful is never counted exactly (see `fitCountOf`),
 * so the number cannot be used to pick out one person.
 */
export const FEW_BELOW = 5;

/** The five quick questions; each one given in the query replaces the saved answer for this count only. */
export type FitAnswers = Partial<
  Pick<
    ProfilePreferences,
    | 'ageMin'
    | 'ageMax'
    | 'maritalStatusCodes'
    | 'religionCodes'
    | 'districtCodes'
    | 'educationMinCode'
  >
>;

const list = <T extends string>(values: readonly T[]) =>
  z
    .string()
    .max(2000)
    .transform((text) => (text === '' ? [] : text.split(',')))
    .pipe(z.array(z.enum(values as [T, ...T[]])).max(values.length))
    .transform((picked) => values.filter((value) => picked.includes(value)));
const age = z
  .string()
  .max(3)
  .transform((text) => (text === '' ? null : Number(text)))
  .pipe(z.number().int().min(MIN_AGE).max(MAX_AGE).nullable());

export const fitCountQuerySchema = z
  .object({
    ageMin: age.optional(),
    ageMax: age.optional(),
    maritalStatusCodes: list(MARITAL_STATUSES).optional(),
    religionCodes: list(RELIGIONS).optional(),
    districtCodes: list(DISTRICTS).optional(),
    educationMinCode: z
      .string()
      .max(40)
      .transform((text) => (text === '' ? null : text))
      .pipe(z.enum(EDUCATION_LEVELS).nullable())
      .optional(),
  })
  .strict();

export interface FitCount {
  /** The exact number, or null when it is between 1 and 4 (see `few`). */
  count: number | null;
  /** True when one to four profiles fit: too few to count exactly without pointing at a person. */
  few: boolean;
}

/** Zero is shown as zero (it points at nobody); one to four is only "a few"; from five up the exact number. */
export function fitCountOf(fits: number): FitCount {
  if (fits === 0) return { count: 0, few: false };
  if (fits < FEW_BELOW) return { count: null, few: true };
  return { count: fits, few: false };
}

interface Person {
  profile: ProfileContent;
  preferences: ProfilePreferences;
}

/** How many of the pool fit the member and the member fits them: nothing on either side measures as a miss. */
export function countFits(own: Person, answers: FitAnswers, pool: readonly Person[], today: Date) {
  const wanted: ProfilePreferences = { ...own.preferences, ...definedOnly(answers) };
  const noMiss = (results: ReturnType<typeof fitOf>) =>
    results.every((result) => result.outcome !== 'unmet');
  return pool.filter(
    (other) =>
      noMiss(fitOf(wanted, other.profile, today)) &&
      noMiss(fitOf(other.preferences, own.profile, today)),
  ).length;
}

const definedOnly = (answers: FitAnswers): FitAnswers =>
  Object.fromEntries(Object.entries(answers).filter(([, value]) => value !== undefined));
