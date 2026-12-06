import { z } from 'zod';
import type { FitCount } from './fit-count.js';
import { compareFit, pairFit } from './matching.js';
import type { ProfileData } from './profile.js';
import type { VisibilityChoice } from './visibility.js';

/**
 * The trial before activation (WP10; owner decisions of 6 December 2026). Behind the agency setting
 * `trial.enabled`, which is off by default and needs an expert's security review before it is switched on.
 *
 * - A member whose identity is verified but whose search is not activated yet (fee not paid) sees three real
 *   profiles: photo, age and education only. No name, member code, contact, district or anything else.
 * - The system picks the three at once from the member's preferences; the adviser may swap any of them at any
 *   time, even after the member has seen them.
 * - A photo is clear only when its owner chose answer 1 ("Open to all") and the viewer's identity is verified,
 *   and then it carries the viewer's member code; otherwise it is blurred.
 * - Every trial view is recorded (who saw whom, which day, clear or blurred).
 */
export const TRIAL_SLOTS = [1, 2, 3] as const;
export type TrialSlot = (typeof TRIAL_SLOTS)[number];

/** How many suggestions an adviser is offered when swapping a card. */
export const TRIAL_SUGGESTIONS = 12;

/** A profile the system may pick or an adviser may choose, with what the rules need. */
export interface TrialPoolEntry {
  id: string;
  createdAt: string;
  data: ProfileData;
  visibility: VisibilityChoice | null;
  hasPhoto: boolean;
}

/**
 * Only people who agreed to be seen beyond their adviser's own introductions may be on a trial card: answers 1
 * and 2 (not asked counts as 2, the default before WP8). Answers 3 and 4 are only ever counted, never shown, not
 * even by the adviser (owner decision recorded 6 December 2026).
 */
export const mayAppearInTrial = (visibility: VisibilityChoice | null) =>
  visibility === null || visibility <= 2;

/** The system also needs an approved photo; the adviser may choose someone without one (the card says so). */
export const systemMayPick = (entry: TrialPoolEntry) =>
  entry.hasPhoto && mayAppearInTrial(entry.visibility);

/**
 * Best first: profiles with no clear mismatch either way before the rest, then those whose photo can be shown
 * clearly (answer 1), then the candidate list's own fit order.
 */
export function rankForTrial(
  own: ProfileData,
  pool: readonly TrialPoolEntry[],
  today: Date,
): TrialPoolEntry[] {
  return pool
    .map((entry) => ({ entry, fit: pairFit(own, entry.data, today) }))
    .sort(
      (a, b) =>
        Number(a.fit.unmet > 0) - Number(b.fit.unmet > 0) ||
        Number(a.entry.visibility !== 1) - Number(b.entry.visibility !== 1) ||
        compareFit(
          { ...a.fit, createdAt: a.entry.createdAt, id: a.entry.id },
          { ...b.fit, createdAt: b.entry.createdAt, id: b.entry.id },
        ),
    )
    .map(({ entry }) => entry);
}

/** The slots still empty, filled in order from the ranked pool, never twice with one person. */
export function fillSlots(
  taken: ReadonlyMap<TrialSlot, string>,
  ranked: readonly TrialPoolEntry[],
): { slot: TrialSlot; candidateId: string }[] {
  const used = new Set(taken.values());
  const free = TRIAL_SLOTS.filter((slot) => !taken.has(slot));
  const picks: { slot: TrialSlot; candidateId: string }[] = [];
  for (const entry of ranked) {
    if (picks.length === free.length) break;
    if (used.has(entry.id) || !systemMayPick(entry)) continue;
    used.add(entry.id);
    picks.push({ slot: free[picks.length]!, candidateId: entry.id });
  }
  return picks;
}

export interface TrialPickRow {
  slot: TrialSlot;
  candidateId: string;
  pickedBy: { id: string; name: string | null } | null;
  pickedAt: string;
  /** False when the person is no longer published: the slot is filled again. */
  live: boolean;
}

export interface TrialPerson {
  id: string;
  memberCode: string;
  fullName: string | null;
  dateOfBirth: string | null;
  highestDegreeCode: string | null;
  visibility: VisibilityChoice | null;
  status: string;
  gender: string | null;
  hasPhoto: boolean;
}

export type TrialPhoto = 'clear' | 'blurred' | 'none';

export function trialPhoto(
  pictured: { visibility: VisibilityChoice | null; hasPhoto: boolean },
  viewerVerified: boolean,
): TrialPhoto {
  if (!pictured.hasPhoto) return 'none';
  return pictured.visibility === 1 && viewerVerified ? 'clear' : 'blurred';
}

/** One trial card as the member sees it. Nothing else of the person ever leaves the server. */
export interface TrialCard {
  slot: TrialSlot;
  age: number | null;
  highestDegreeCode: string | null;
  photo: TrialPhoto;
}

export interface MemberTrial {
  /** The agency switched the trial on. */
  enabled: boolean;
  /** Enabled, identity verified and the search not activated yet. */
  open: boolean;
  cards: TrialCard[];
  /** How many more profiles fit, beyond the cards (the WP5 rule: 1 to 4 is only "a few"). Null when not open. */
  more: FitCount | null;
}

/** One pick as the adviser sees it on the client's page. */
export interface StaffTrialPick {
  slot: TrialSlot;
  candidateId: string;
  memberCode: string;
  fullName: string | null;
  age: number | null;
  highestDegreeCode: string | null;
  visibility: VisibilityChoice | null;
  photo: TrialPhoto;
  /** Null when the system picked it. */
  pickedBy: { id: string; name: string | null } | null;
  pickedAt: string;
  /** Days the client looked at this person in the trial. */
  viewedDays: number;
}

export interface StaffTrialSuggestion {
  candidateId: string;
  memberCode: string;
  fullName: string | null;
  age: number | null;
  highestDegreeCode: string | null;
  visibility: VisibilityChoice | null;
  hasPhoto: boolean;
}

export interface StaffTrial {
  enabled: boolean;
  /** The client sees the cards now (verified, not activated). */
  open: boolean;
  picks: StaffTrialPick[];
  suggestions: StaffTrialSuggestion[];
}

const fail = (key: string) => ({ error: key });

export const trialSlotSchema = z.coerce
  .number(fail('invalid'))
  .int(fail('invalid'))
  .pipe(z.literal(TRIAL_SLOTS, fail('invalid')));

/** The adviser chooses someone for a card by id (a suggestion) or by member code (typed). */
export const trialPickSchema = z
  .object({
    candidateId: z.uuid(fail('invalid')).optional(),
    memberCode: z
      .string(fail('invalid'))
      .trim()
      .toUpperCase()
      .regex(/^M\d{7}$/, fail('invalid'))
      .optional(),
  })
  .strict()
  .refine((input) => (input.candidateId === undefined) !== (input.memberCode === undefined), {
    message: 'required',
    path: ['candidateId'],
  });
export type TrialPickInput = z.output<typeof trialPickSchema>;
