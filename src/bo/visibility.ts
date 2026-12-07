import { z } from 'zod';
import type { PhotoPrivacy } from './photo.js';

/**
 * Who may see a member before their adviser introduces them: one answer that sets the website card and the photo
 * privacy together (migration 090, member dashboard WP8).
 *
 * 1. A blurred card on the website, released families see the photo clearly, and (once the trial exists, WP10)
 *    members whose identity is verified may see the photo, age and education.
 * 2. A blurred card on the website, released families see the photo clearly.
 * 3. No card on the website, released families see the photo clearly.
 * 4. No card on the website, the photo stays blurred until a proposal is accepted.
 *
 * Since 7 December 2026 only staff set it, and every profile starts on 2 (migration 093). `null` is kept in the type
 * for safety and behaves like 2, except that it is never in a trial.
 */
export const VISIBILITY_CHOICES = [1, 2, 3, 4] as const;
export type VisibilityChoice = (typeof VISIBILITY_CHOICES)[number];

export const visibilitySchema = z
  .object({ choice: z.literal(VISIBILITY_CHOICES, { error: 'invalidOption' }) })
  .strict();

export interface Visibility {
  choice: VisibilityChoice | null;
  websiteHidden: boolean;
  photoPrivacy: PhotoPrivacy;
}

/** The two settings an answer stands for. */
export function settingsFor(choice: VisibilityChoice): Visibility {
  return {
    choice,
    websiteHidden: choice >= 3,
    photoPrivacy: choice === 4 ? 'blurred' : 'clear',
  };
}

/**
 * The older website switch (still called by app versions in members' phones). Turning the card on also clears the
 * photo, since "card shown, photo blurred" is not an answer any more; the trial consent (1) survives only while the
 * card stays shown.
 */
export function afterWebsiteSwitch(current: Visibility, hidden: boolean): Visibility {
  if (hidden) return settingsFor(current.photoPrivacy === 'blurred' ? 4 : 3);
  return settingsFor(current.choice === 1 ? 1 : 2);
}

/** The older photo privacy setting. Blurring the photo is the most private answer, so the card leaves the website. */
export function afterPhotoPrivacy(current: Visibility, privacy: PhotoPrivacy): Visibility {
  if (privacy === 'blurred') return settingsFor(4);
  if (current.websiteHidden) return settingsFor(3);
  return settingsFor(current.choice === 1 ? 1 : 2);
}
