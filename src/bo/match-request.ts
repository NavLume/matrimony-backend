import { z } from 'zod';
import { localized } from './couple-match.js';

/**
 * The match request (match payment flow, step 2, 16 December 2026; docs/features/match-payment-flow.md).
 *
 * Pressing Match on an accepted proposal opens a request with one side per client. Each side is handled by that
 * client's agent (or an admin; the same agent may handle both). A side is ready when:
 *   - nothing asked for before the match is unpaid (every ask made before the match was recorded is paid), or
 *   - a "take it later" asked before 18 December 2026 was approved by an admin. Asking a new one is retired with
 *     "ask as you go" (docs/features/payment-asks.md): staff simply ask before the match only for what they want then.
 * When both sides are ready the match is recorded automatically. A match is never blocked by money owed after it.
 */
const fail = (key: string) => ({ error: key });

const note = z
  .string(fail('invalid'))
  .trim()
  .max(500, fail('tooLong'))
  .transform((value) => (value === '' ? null : value));

export const matchStorySchema = z
  .object({
    names: localized(120),
    text: localized(1500),
    year: z.number(fail('invalid')).int(fail('invalid')).min(1900).max(2100).optional(),
    consentFrom: z
      .array(z.uuid(fail('invalid')))
      .max(2, fail('tooLong'))
      .default([]),
  })
  .strict();
export type MatchStory = z.output<typeof matchStorySchema>;

export const matchRequestInputSchema = z
  .object({
    note: note.optional(),
    /** Null removes the draft. */
    story: matchStorySchema.nullable().optional(),
  })
  .strict();
export type MatchRequestInput = z.output<typeof matchRequestInputSchema>;

export const laterInputSchema = z
  .object({
    dueOn: z.iso.date(fail('invalid')),
    note: z.string(fail('required')).trim().min(3, fail('tooShort')).max(500, fail('tooLong')),
  })
  .strict();
export type LaterInput = z.output<typeof laterInputSchema>;

export const laterDecisionSchema = z
  .object({
    approve: z.boolean(fail('invalid')),
    reason: z.string(fail('invalid')).trim().max(300, fail('tooLong')).optional(),
  })
  .strict()
  .refine((value) => value.approve || (value.reason?.length ?? 0) >= 3, {
    path: ['reason'],
    message: 'tooShort',
  });
export type LaterDecision = z.output<typeof laterDecisionSchema>;

/** One ask as the dialog shows it (an ask is open from the moment it is made, 18 December 2026). */
export interface SideInstalment {
  id: string;
  name: string;
  amount: number;
  dueOn: string | null;
  beforeMatch: boolean;
  status: 'open' | 'claimed' | 'paid';
  referenceCode: string | null;
}

export interface LaterState {
  dueOn: string;
  note: string;
  status: 'pending' | 'approved' | 'declined';
  declineReason: string | null;
  requestedBy: string | null;
  decidedBy: string | null;
}

export type SideState = 'ready' | 'waiting_payment' | 'later_pending' | 'later_declined';
export type ReadyBy = 'nothing_owed' | 'paid' | 'later';

/**
 * How one side stands. `nothing_owed` = nothing was asked for before the match besides the first ask (the search's own
 * gate); `paid` = every before-match ask is paid; `later` = an approved "take it later" (from before 18 December 2026).
 */
export function sideState(
  instalments: readonly SideInstalment[],
  later: Pick<LaterState, 'status'> | null,
): { state: SideState; readyBy: ReadyBy | null; owedBefore: number; owedAfter: number } {
  const before = instalments.filter((item) => item.beforeMatch);
  const unpaid = (item: SideInstalment) => item.status !== 'paid';
  const owedBefore = before.filter(unpaid).reduce((sum, item) => sum + item.amount, 0);
  const owedAfter = instalments
    .filter((item) => !item.beforeMatch && unpaid(item))
    .reduce((sum, item) => sum + item.amount, 0);
  const counts = { owedBefore, owedAfter };
  if (owedBefore === 0) {
    // Only the first (the search's own fee) is before the match: nothing was asked for the match itself.
    const readyBy = before.length <= 1 ? 'nothing_owed' : 'paid';
    return { state: 'ready', readyBy, ...counts };
  }
  if (later?.status === 'approved') return { state: 'ready', readyBy: 'later', ...counts };
  if (later?.status === 'pending') return { state: 'later_pending', readyBy: null, ...counts };
  if (later?.status === 'declined') return { state: 'later_declined', readyBy: null, ...counts };
  return { state: 'waiting_payment', readyBy: null, ...counts };
}

/** One side as the dialog shows it. */
export interface MatchSide {
  profileId: string;
  memberCode: string;
  fullName: string;
  agentName: string | null;
  /** The viewer may act on this side (its agent, or an admin). */
  canAct: boolean;
  instalments: SideInstalment[];
  state: SideState;
  readyBy: ReadyBy | null;
  owedBefore: number;
  owedAfter: number;
  /**
   * The part of the total fee nobody has asked for yet, null while no total fee is set. The dialog warns about it
   * before the match is recorded; it never blocks the match.
   */
  notAskedYet: number | null;
  later: LaterState | null;
}

export interface MatchRequestView {
  connectionId: string;
  request: {
    id: string;
    status: 'open' | 'matched' | 'cancelled';
    startedAt: string;
    startedBy: string | null;
    note: string | null;
    story: MatchStory | null;
  } | null;
  matchedAt: string | null;
  /** The viewer is an admin: they may approve or decline a "take it later". */
  canDecide: boolean;
  /** The side asked for first (`?for=`), then the other. */
  sides: [MatchSide, MatchSide];
}
