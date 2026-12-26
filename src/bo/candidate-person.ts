import type { CandidateState } from './candidate.js';
import type { PickBlock } from './candidate-browse.js';
import type { PairFit } from './matching.js';
import type { PaymentMethod, PaymentStage } from './payment.js';
import type { ProfileData } from './profile.js';

/**
 * Everything staff may read about one person while choosing for a client (owner, 26 December 2026): the biodata, how
 * the two fit, the fee and payments, the identity check, the photos and what happened so far. Every agent reads all of
 * it, except how to reach the person (phone, email, addresses, the contact person) and the biodata file, which often
 * carries the same: those are for the person's own agent and admins.
 */
export interface PersonStanding {
  state: CandidateState | null;
  handPicked: boolean;
  passedAt: string | null;
  verified: boolean;
  ready: boolean;
  /** A document or number waits for a decision. */
  identityWaiting: boolean;
  /** The kind of document the identity was checked with; null when unknown or not checked. */
  identityDocument: string | null;
  /** Approved photos, the main one first. */
  photoIds: string[];
  hasCv: boolean;
  adviser: { id: string; name: string } | null;
  /** How many other clients were shown this person, and what is going on now. */
  shownToOthers: number;
  openProposals: number;
  meetings: number;
}

export interface PersonPayment {
  id: string;
  amount: number;
  paidOn: string;
  method: PaymentMethod;
  stage: PaymentStage;
  /** The name staff gave the ask it paid; null for an older record. */
  name: string | null;
}

export interface PersonMoney {
  total: number | null;
  paid: number;
  /** The total less what was paid, never below zero; null while no total is set. */
  left: number | null;
  /** Newest first. Cancelled payments are left out. */
  payments: PersonPayment[];
}

export interface CandidatePerson {
  id: string;
  memberCode: string;
  status: string;
  joinedAt: string;
  profile: ProfileData['profile'];
  preferences: ProfileData['preferences'];
  /** The client's own preferences, to lay beside this person's answers. */
  clientPreferences: ProfileData['preferences'];
  fit: PairFit;
  standing: PersonStanding;
  blocked: PickBlock;
  money: PersonMoney;
  /** False when another agent looks after the person: `contact` is then null and the biodata file is not offered. */
  mayContact: boolean;
  contact: ProfileData['contact'] | null;
}

/** Where the fee stands, from the agreed total and the payments that were not cancelled. */
export function moneyOf(total: number | null, payments: PersonPayment[]): PersonMoney {
  const paid = payments.reduce((sum, payment) => sum + payment.amount, 0);
  return { total, paid, left: total === null ? null : Math.max(total - paid, 0), payments };
}
