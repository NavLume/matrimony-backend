import type { Pool } from 'pg';

/**
 * A profile takes part in matching only when it is verified and its before-match fee is paid (the guide of
 * 4 December 2026; before that, a recorded total agreement), or staff overrode that (migration 043). Tests about matching itself are not about that rule, so they
 * record the override for each profile just before it is sent for review (approval refreshes the list at once).
 * Any update raises the profile version, so this returns the new version for the submit that follows.
 */
export async function readyForMatching(admin: Pool, profileId: string): Promise<number> {
  const result = await admin.query<{ version: number }>(
    `UPDATE matrimony.member_profiles
        SET matching_override_at = now(), matching_override_reason = 'integration test'
      WHERE id = $1
  RETURNING version`,
    [profileId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`no profile ${profileId}`);
  return Number(row.version);
}
