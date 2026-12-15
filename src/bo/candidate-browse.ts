import { z } from 'zod';
import type { CandidateState } from './candidate.js';
import {
  DISTRICTS,
  EDUCATION_LEVELS,
  MARITAL_STATUSES,
  PROFESSIONS,
  RELIGIONS,
} from './dictionaries.js';
import { MAX_AGE, MIN_AGE } from './profile.js';
import type { ProfileRecord } from './profile-state.js';

/**
 * Staff search every published profile for a client (owner, 15 December 2026). "Find candidates" proposes the best
 * fits of the client's preferences; this lets an agent look past those preferences, judge a person themselves and
 * release them by hand. Staff only, never shown to a member, and without contact details (as the candidate list).
 */
export const BROWSE_PAGE_SIZE = 20;

const fail = (key: string) => ({ error: key });
const blank = (text: string) => (text.trim() === '' ? undefined : text.trim());
const code = <T extends string>(values: readonly T[]) =>
  z
    .string()
    .max(60)
    .transform(blank)
    .pipe(z.enum(values as [T, ...T[]], fail('invalidOption')).optional());
const age = z
  .string()
  .max(3)
  .transform((text) => (text.trim() === '' ? undefined : Number(text)))
  .pipe(
    z
      .number(fail('invalid'))
      .int(fail('invalid'))
      .min(MIN_AGE, fail('outOfRange'))
      .max(MAX_AGE, fail('outOfRange'))
      .optional(),
  );

export const browseQuerySchema = z
  .object({
    /** Part of a name, or a member code (`M1234567`, any letter case). */
    q: z.string().max(80).transform(blank).optional(),
    ageMin: age.optional(),
    ageMax: age.optional(),
    religion: code(RELIGIONS).optional(),
    district: code(DISTRICTS).optional(),
    marital: code(MARITAL_STATUSES).optional(),
    profession: code(PROFESSIONS).optional(),
    /** The lowest education wanted: this level and every level above it. */
    education: code(EDUCATION_LEVELS).optional(),
    /** `ready` (default): only people who may be shown now (ID verified and fee paid, or let through). */
    show: z.enum(['ready', 'all'], fail('invalidOption')).default('ready'),
    /** `fit` (default): best two-way fit first; `newest`: most recently registered first. */
    sort: z.enum(['fit', 'newest'], fail('invalidOption')).default('fit'),
    page: z.coerce
      .number(fail('invalid'))
      .int(fail('invalid'))
      .min(1, fail('outOfRange'))
      .max(1000, fail('outOfRange'))
      .default(1),
  })
  .strict()
  .refine((value) => !(value.ageMin && value.ageMax && value.ageMin > value.ageMax), {
    path: ['ageMax'],
    error: 'outOfRange',
  });
export type BrowseQuery = z.output<typeof browseQuerySchema>;

/** The education levels a minimum allows (itself and above); null when no minimum was asked. */
export function educationFrom(min: string | undefined): string[] | null {
  if (!min) return null;
  const at = (EDUCATION_LEVELS as readonly string[]).indexOf(min);
  return at < 0 ? null : EDUCATION_LEVELS.slice(at);
}

/** A member code typed into the search box, upper-cased; null when the text is not one. */
export function typedMemberCode(q: string | undefined): string | null {
  if (!q) return null;
  const text = q.replace(/\s+/g, '').toUpperCase();
  return /^M\d{7}$/.test(text) ? text : null;
}

/** Whether the person may be released to this client by hand, and if not, why. */
export type PickBlock =
  | 'released' // already in the client's window
  | 'passed' // the client said no to this person
  | 'not_ready' // the person's own ID check or fee is not done
  | null;

/** One published profile, as staff see it in the search. */
export interface BrowseItem {
  candidateId: string;
  memberCode: string;
  fullName: string;
  age: number | null;
  religionCode: string | null;
  currentDistrictCode: string | null;
  highestDegreeCode: string | null;
  professionCode: string | null;
  occupationCode: string | null;
  maritalStatus: string | null;
  heightCm: number | null;
  hasPhoto: boolean;
  verified: boolean;
  /** ID verified and the first instalment paid, or let through by an admin. */
  ready: boolean;
  /** Where the person stands in this client's list, or null when never proposed. */
  state: CandidateState | null;
  handPicked: boolean;
  /** Preferences met, not met and unknown, both directions together (as the candidate list). */
  met: number;
  unmet: number;
  unknown: number;
  blocked: PickBlock;
}

export interface BrowsePage {
  items: BrowseItem[];
  /** Every profile that matched the search, before paging. */
  total: number;
  page: number;
  pageSize: number;
  /** How many more the client's window can take now. */
  room: number;
}

/** Why a row cannot be picked, from what is stored about it. */
export function pickBlockOf(row: {
  ready: boolean;
  state: CandidateState | null;
  passedAt: string | null;
}): PickBlock {
  if (row.state === 'released') return 'released';
  if (row.state === 'passed' || row.passedAt) return 'passed';
  if (!row.ready) return 'not_ready';
  return null;
}

/** The search as the database reads it: each null when not used. */
export interface BrowseFilters {
  memberCode: string | null;
  /** Name text with LIKE's own characters escaped. */
  nameLike: string | null;
  ageMin: number | null;
  ageMax: number | null;
  religion: string | null;
  district: string | null;
  marital: string | null;
  profession: string | null;
  educationLevels: string[] | null;
  readyOnly: boolean;
}

/** One published profile read for the search, before it is scored. */
export interface BrowseRow {
  record: ProfileRecord;
  ready: boolean;
  verified: boolean;
  hasPhoto: boolean;
  state: CandidateState | null;
  handPicked: boolean;
  passedAt: string | null;
}

/** The query turned into the database's filters. A member code wins over a name; LIKE characters are escaped. */
export function filtersOf(query: BrowseQuery): BrowseFilters {
  const memberCode = typedMemberCode(query.q);
  return {
    memberCode,
    nameLike: memberCode || !query.q ? null : query.q.replace(/[\\%_]/g, (c) => `\\${c}`),
    ageMin: query.ageMin ?? null,
    ageMax: query.ageMax ?? null,
    religion: query.religion ?? null,
    district: query.district ?? null,
    marital: query.marital ?? null,
    profession: query.profession ?? null,
    educationLevels: educationFrom(query.education),
    readyOnly: query.show === 'ready',
  };
}
