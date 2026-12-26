import { z } from 'zod';

/**
 * Ready for matching. Staff may release candidates for a client once the before-match fee is paid, and the same step
 * makes the member "activated" in their journey. The identity check is optional: the office does not take an ID from
 * everyone (owner, 26 December 2026; it was required before). An admin can let a client through with a reason.
 */
export interface MatchingReadiness {
  /** True when the before-match fee is paid, or an admin let the client through. */
  ready: boolean;
  /** A before-match amount is agreed (shown to staff; paying it is what counts). */
  agreementRecorded: boolean;
  /** The before-match fee is agreed and paid in full (an agreed zero counts). Needed to release candidates, not to find them. */
  feePaid: boolean;
  /** The identity document is checked. Shown to staff; nothing waits for it. */
  verified: boolean;
  /** Set when an admin let the client through; the reason is shown to staff. */
  override: { at: string; reason: string; by: string | null } | null;
}

export const readinessOverrideSchema = z
  .object({ reason: z.string().trim().min(3).max(300) })
  .strict();
export type ReadinessOverrideInput = z.infer<typeof readinessOverrideSchema>;
