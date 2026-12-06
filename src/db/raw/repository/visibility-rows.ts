import type { PhotoPrivacy } from '../../../bo/photo.js';
import type { Visibility, VisibilityChoice } from '../../../bo/visibility.js';
import type { Transaction } from '../../config/database.js';
import { visibilityQueries } from '../query/visibility.js';

/** Shared by the photo and showcase repositories: both settings are changed through the visibility answer. */
export async function readVisibility(
  tx: Transaction,
  agencyId: string,
  profileId: string,
): Promise<Visibility> {
  const result = await tx.query(visibilityQueries.read, [agencyId, profileId]);
  const row = result.rows[0] as
    | { visibility_choice: number | null; website_hidden: boolean; photo_privacy: string }
    | undefined;
  return {
    choice: (row?.visibility_choice ?? null) as VisibilityChoice | null,
    websiteHidden: row?.website_hidden === true,
    photoPrivacy: (row?.photo_privacy ?? 'clear') as PhotoPrivacy,
  };
}

export async function applyVisibility(
  tx: Transaction,
  agencyId: string,
  profileId: string,
  visibility: Visibility,
) {
  await tx.query(visibilityQueries.apply, [
    agencyId,
    profileId,
    visibility.choice,
    visibility.websiteHidden,
    visibility.photoPrivacy,
  ]);
  if (visibility.websiteHidden)
    await tx.query(visibilityQueries.leaveShowcase, [agencyId, profileId]);
}
