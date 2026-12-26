import { z } from 'zod';

/**
 * Ready for matching (owner's guide, 4 December 2026; replaces the rule of 20 October 2026). Staff may release
 * candidates for a client only when both steps are done, the before-match fee is paid, and then the
 * identity is verified (owner, 26 December 2026; the ID used to come first). The same two steps make the member "activated" in their journey. An admin can let a
 * client through with a reason.
 */
export interface MatchingReadiness {
  /** True when both steps are done, or an admin let the client through. */
  ready: boolean;
  /** A before-match amount is agreed (shown to staff; paying it is what counts). */
  agreementRecorded: boolean;
  /** The before-match fee is agreed and paid in full (an agreed zero counts). Needed to release candidates, not to find them. */
  feePaid: boolean;
  verified: boolean;
  /** Set when an admin let the client through; the reason is shown to staff. */
  override: { at: string; reason: string; by: string | null } | null;
}

export const readinessOverrideSchema = z
  .object({ reason: z.string().trim().min(3).max(300) })
  .strict();
export type ReadinessOverrideInput = z.infer<typeof readinessOverrideSchema>;
