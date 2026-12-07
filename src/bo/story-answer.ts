import { z } from 'zod';

/**
 * The matched member's own answer to "May we share your story?" (Phase 7 of the owner's guide, 7 December 2026,
 * migration 092). Asked only once the journey is complete: the member is matched and the after-match fee is paid.
 */
export interface StoryAnswerState {
  /** True when the question applies: an active match and the after-match fee paid in full. */
  asked: boolean;
  /** The member's answer, or null when they have not answered yet. */
  answer: boolean | null;
}

export const storyAnswerInputSchema = z
  .object({ answer: z.boolean({ error: 'required' }) })
  .strict();
export type StoryAnswerInput = z.infer<typeof storyAnswerInputSchema>;

/** The member's match as the question needs it. */
export interface OwnMatch {
  matchId: string;
  profileId: string;
  side: 'a' | 'b';
  names: { a: string; b: string };
  afterMatch: number | null;
  paidAfter: number;
  answer: boolean | null;
}

/** Complete, as in the member's journey (stage 9): an after-match amount was agreed and it is paid in full. */
export const isComplete = (match: OwnMatch) =>
  match.afterMatch !== null && match.paidAfter >= match.afterMatch;
