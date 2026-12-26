import { z } from 'zod';
import type { FitCount } from './fit-count.js';
import { compareFit, pairFit } from './matching.js';
import type { ProfileData } from './profile.js';
import { ageBand, type ShowcaseCard } from './showcase.js';
import type { VisibilityChoice } from './visibility.js';

/**
 * The three matches on "My matches" (WP10, owner decisions of 6 December 2026, changed 7 December 2026). Behind
 * the agency setting `trial.enabled`, on unless the admin turns it off.
 *
 * - A member who sent their biodata with the partner preferences sees three real profiles, before any payment or
 *   identity check (owner, 26 December 2026), with a photo and the same generic facts as a public "Meet our members" card (age band, profession, district, religion,
 *   country, education, a few words of what the person looks for). No name, member code or contact.
 * - The cards stay after the member pays; the profiles the adviser releases are shown beside them.
 * - Below them a row of further fits is shown locked: the same facts, the photo heavily blurred, never clickable.
 * - The system picks the three at once from the member's preferences (verified people first); the adviser may swap
 *   any of them at any time, even after the member has seen them.
 * - A photo is clear (carrying the viewer's member code) once the viewer's identity is verified, unless its owner's
 *   adviser chose answer 4 (most private). Until then it is blurred: members are promised that only people whose
 *   identity was checked see their photo.
 * - Every trial view is recorded (who saw whom, which day, clear or blurred).
 */
export const TRIAL_SLOTS = [1, 2, 3] as const;
export type TrialSlot = (typeof TRIAL_SLOTS)[number];

/** How many suggestions an adviser is offered when swapping a card. */
export const TRIAL_SUGGESTIONS = 12;

/** How many locked cards follow the three (one row on a computer). */
export const LOCKED_CARDS = 3;

/** A profile the system may pick or an adviser may choose, with what the rules need. */
export interface TrialPoolEntry {
  id: string;
  createdAt: string;
  data: ProfileData;
  visibility: VisibilityChoice | null;
  hasPhoto: boolean;
  /** Identity verified by the agency: such people are picked first. */
  verified: boolean;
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
 * Best first: profiles with no clear mismatch either way before the rest, then verified people, then answer 1, then
 * the candidate list's own fit order.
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
        Number(!a.entry.verified) - Number(!b.entry.verified) ||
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
  verified: boolean;
}

export type TrialPhoto = 'clear' | 'blurred' | 'none';

export function trialPhoto(
  pictured: { visibility: VisibilityChoice | null; hasPhoto: boolean },
  viewerVerified: boolean,
): TrialPhoto {
  if (!pictured.hasPhoto) return 'none';
  return pictured.visibility === 4 || !viewerVerified ? 'blurred' : 'clear';
}

/** The generic facts a card shows: the same as a public "Meet our members" card. */
export type TrialDetails = Omit<ShowcaseCard, 'ref'>;

export function trialDetails(data: ProfileData, today: Date): TrialDetails {
  const { profile, preferences } = data;
  return {
    ageBand: ageBand(profile.dateOfBirth ?? null, today),
    professionCode: profile.professionCode ?? null,
    districtCode: profile.currentDistrictCode ?? null,
    religionCode: profile.religionCode ?? null,
    countryCode: profile.countryCode ?? 'bangladesh',
    educationCode: profile.highestDegreeCode ?? null,
    wants: {
      ageMin: preferences.ageMin ?? null,
      ageMax: preferences.ageMax ?? null,
      educationMinCode: preferences.educationMinCode ?? null,
      professionCodes: (preferences.professionCodes ?? []).slice(0, 2),
      districtCodes: (preferences.districtCodes ?? []).slice(0, 1),
      practiceCodes: (preferences.religiousPracticeCodes ?? []).slice(0, 1),
    },
  };
}

/** One of the three cards as the member sees it. Nothing else of the person ever leaves the server. */
export interface TrialCard extends TrialDetails {
  slot: TrialSlot;
  photo: TrialPhoto;
  verified: boolean;
}

/** A locked card: the same facts, a heavily blurred photo (a data URL, made on the server), never opened. */
export interface LockedCard extends TrialDetails {
  photo: string | null;
}

export interface MemberTrial {
  /** The agency switched the trial on. */
  enabled: boolean;
  /** Enabled, identity verified and partner preferences given. */
  open: boolean;
  cards: TrialCard[];
  locked: LockedCard[];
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
  /** The client sees the cards now (verified, preferences given). */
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
