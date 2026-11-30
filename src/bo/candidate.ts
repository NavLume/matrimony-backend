import { z } from 'zod';
import { DECLINE_REASONS } from './decline.js';
import type { CriterionResult } from './matching.js';

/**
 * Candidate lists (slice 3.B, docs/features/candidate-generation.md): the profiles the system
 * proposes for a client, for staff to review. A client never receives any of this.
 */
const fail = (key: string) => ({ error: key });

/** The most proposals saved per run. Staff choose the client's window (for example 50) from them. */
export const MAX_PROPOSALS = 100;
/**
 * The most published profiles looked at in one run. An agency is far smaller than this today; a run
 * that reaches the bound is logged so the matching can be moved into SQL before it silently drops people.
 */
export const POOL_LIMIT = 5000;
export const MAX_LIST = 200;

export const CANDIDATE_STATES = ['proposed', 'lapsed', 'released', 'removed', 'passed'] as const;
export type CandidateState = (typeof CANDIDATE_STATES)[number];

export const candidateListQuerySchema = z
  .object({
    state: z.enum(CANDIDATE_STATES, fail('invalidOption')).default('proposed'),
    limit: z.coerce
      .number(fail('invalid'))
      .int(fail('invalid'))
      .min(1, fail('outOfRange'))
      .max(MAX_LIST, fail('outOfRange'))
      .default(MAX_PROPOSALS),
  })
  .strict();
export type CandidateListQuery = z.output<typeof candidateListQuerySchema>;

/** One proposed profile with how it fits, in both directions. Staff only: no contact details. */
export interface CandidateItem {
  candidateId: string;
  memberCode: string;
  fullName: string;
  age: number | null;
  professionCode: string | null;
  occupationCode: string | null;
  currentDistrictCode: string | null;
  religionCode: string | null;
  maritalStatus: string | null;
  /** The candidate profile's own status now (a paused profile may still sit in an old proposal). */
  profileStatus: string;
  state: CandidateState;
  met: number;
  unmet: number;
  unknown: number;
  forward: CriterionResult[];
  reverse: CriterionResult[];
  proposedAt: string;
  /** The client said no to this profile (state passed, or removed after a pass): when, why and who pressed it. */
  pass: {
    at: string;
    reason: string | null;
    byClient: boolean;
    /** Staff who recorded it for the client; null when the client did it. */
    by: string | null;
  } | null;
  /** The client said "no, thank you" and it waits for their agent to approve (state stays released). */
  passRequest: { at: string; reason: string | null } | null;
  /** The proposal (connection request) between the client and this candidate, if there is one. */
  connection: {
    status: 'in_review' | 'pending' | 'accepted' | 'declined';
    direction: 'sent' | 'received';
  } | null;
}

/** Saying "no, thank you" to a released profile: the reason is optional (see bo/decline.ts). */
export const passInputSchema = z
  .object({ reason: z.enum(DECLINE_REASONS, fail('invalidOption')).optional() })
  .strict();
export type PassInput = z.output<typeof passInputSchema>;

/** Staff answer a member's "no, thank you": approve (the profile leaves the window) or turn it down (it stays). */
export const passRequestAnswerSchema = z.object({ approve: z.boolean(fail('invalid')) }).strict();
export type PassRequestAnswer = z.output<typeof passRequestAnswerSchema>;

/** Where one released row stands, for saying no to it. */
export interface PassTarget {
  state: CandidateState;
  /** A proposal between the two is alive (asked, waiting or accepted). */
  live: boolean;
  /** The member's "no, thank you" already waits for staff. */
  requested: boolean;
  requestReason: string | null;
}

/** A member's "no, thank you" waiting for staff. */
export interface PassRequestRow {
  clientId: string;
  clientCode: string;
  clientName: string | null;
  candidateId: string;
  candidateCode: string;
  requestedAt: string;
  reason: string | null;
}

/** A profile the member said no to (approved, or recorded by staff for them): only what identifies the card. */
export interface PassedItem {
  candidateId: string;
  professionCode: string | null;
  districtCode: string | null;
  age: number | null;
  passedAt: string;
  byClient: boolean;
}

export interface CandidateList {
  items: CandidateItem[];
}

export interface GenerationResult extends CandidateList {
  /** Published profiles that were measured. */
  considered: number;
  /** Proposals saved by this run. */
  proposed: number;
}

/** What a profile row needs to be scored: kept apart from the API's shapes. */
export interface ProposalRow {
  candidateId: string;
  met: number;
  unmet: number;
  unknown: number;
  forward: CriterionResult[];
  reverse: CriterionResult[];
}
