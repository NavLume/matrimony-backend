import type {
  TrialPerson,
  TrialPhoto,
  TrialPickRow,
  TrialPoolEntry,
  TrialSlot,
} from '../../../bo/trial.js';
import type { ProfileData } from '../../../bo/profile.js';
import type { VisibilityChoice } from '../../../bo/visibility.js';
import type { Transaction } from '../../config/database.js';
import { mapProfile } from '../mapper/profile.js';
import { candidateQueries } from '../query/candidate.js';
import { trialQueries } from '../query/trial.js';
import { DEFAULT_CAP } from '../../../bo/release.js';

type Row = Record<string, unknown>;

/** Every trial read and write (WP10). Each method runs inside the transaction it is given. */
export class TrialRepository {
  async pool(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    clientGender: string,
    limit: number,
  ): Promise<TrialPoolEntry[]> {
    const result = await tx.query(trialQueries.pool, [agencyId, clientId, clientGender, limit]);
    return result.rows.map((row: Row) => {
      const record = mapProfile(row, undefined, row);
      return {
        id: record.id,
        createdAt: record.createdAt,
        data: record.data,
        visibility: (row.visibility_choice ?? null) as VisibilityChoice | null,
        hasPhoto: row.has_photo === true,
        verified: row.verified === true,
      };
    });
  }

  async picks(tx: Transaction, agencyId: string, clientId: string): Promise<TrialPickRow[]> {
    const result = await tx.query(trialQueries.picks, [agencyId, clientId]);
    return result.rows.map((row: Row) => ({
      slot: Number(row.slot) as TrialSlot,
      candidateId: row.candidate_profile_id as string,
      pickedBy: row.picked_by
        ? { id: row.picked_by as string, name: (row.picked_by_name as string | null) ?? null }
        : null,
      pickedAt: row.picked_at as string,
      live: row.candidate_status === 'active',
    }));
  }

  async setPick(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    slot: TrialSlot,
    candidateId: string,
    pickedBy: string | null,
  ): Promise<void> {
    await tx.query(trialQueries.setPick, [agencyId, clientId, slot, candidateId, pickedBy]);
  }

  async people(tx: Transaction, agencyId: string, ids: readonly string[]): Promise<TrialPerson[]> {
    if (ids.length === 0) return [];
    const result = await tx.query(trialQueries.people, [agencyId, [...ids]]);
    return result.rows.map((row: Row) => ({
      id: row.id as string,
      memberCode: row.member_code as string,
      fullName: (row.full_name as string | null) ?? null,
      dateOfBirth: (row.date_of_birth as string | null) ?? null,
      highestDegreeCode: (row.highest_degree_code as string | null) ?? null,
      visibility: (row.visibility_choice ?? null) as VisibilityChoice | null,
      status: row.status as string,
      gender: (row.gender as string | null) ?? null,
      hasPhoto: row.has_photo === true,
      verified: row.verified === true,
    }));
  }

  /** The profile and preferences of each person, by id, for the facts a card shows. */
  async details(
    tx: Transaction,
    agencyId: string,
    ids: readonly string[],
  ): Promise<Map<string, ProfileData>> {
    if (ids.length === 0) return new Map();
    const result = await tx.query(trialQueries.details, [agencyId, [...ids]]);
    return new Map(
      result.rows.map((row: Row) => {
        const record = mapProfile(row, undefined, row);
        return [record.id, record.data];
      }),
    );
  }

  async byCode(tx: Transaction, agencyId: string, memberCode: string): Promise<string | null> {
    const result = await tx.query(trialQueries.byCode, [agencyId, memberCode]);
    return ((result.rows[0] as Row | undefined)?.id as string | undefined) ?? null;
  }

  async viewer(
    tx: Transaction,
    agencyId: string,
    profileId: string,
  ): Promise<{ memberCode: string; verified: boolean } | null> {
    const result = await tx.query(trialQueries.viewer, [agencyId, profileId]);
    const row = result.rows[0] as Row | undefined;
    return row ? { memberCode: row.member_code as string, verified: row.verified === true } : null;
  }

  async logViews(
    tx: Transaction,
    agencyId: string,
    viewerId: string,
    views: readonly { viewedId: string; photo: TrialPhoto }[],
  ): Promise<void> {
    if (views.length === 0) return;
    await tx.query(trialQueries.logViews, [
      agencyId,
      viewerId,
      views.map((view) => view.viewedId),
      views.map((view) => view.photo),
    ]);
  }

  async viewedDays(
    tx: Transaction,
    agencyId: string,
    viewerId: string,
  ): Promise<Map<string, number>> {
    const result = await tx.query(trialQueries.viewedDays, [agencyId, viewerId]);
    return new Map(
      result.rows.map((row: Row) => [row.viewed_profile_id as string, Number(row.days)]),
    );
  }

  async photoKey(tx: Transaction, agencyId: string, profileId: string): Promise<string | null> {
    const result = await tx.query(trialQueries.photo, [agencyId, profileId]);
    return ((result.rows[0] as Row | undefined)?.storage_key as string | undefined) ?? null;
  }

  /**
   * A paid member opens one of their three cards (owner, 7 December 2026): the person joins the member's window as a
   * released candidate, so the profile page and the usual request work. A person staff removed, or the member said no
   * to, stays out; the window's cap still holds. Returns whether the person is in the window now.
   */
  async releaseToClient(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    candidateId: string,
    by: string,
  ): Promise<'released' | 'refused' | 'full'> {
    const current = await tx.query(
      `SELECT state FROM matrimony.client_candidates
        WHERE agency_id = $1 AND client_profile_id = $2 AND candidate_profile_id = $3`,
      [agencyId, clientId, candidateId],
    );
    const state = (current.rows[0] as { state?: string } | undefined)?.state;
    if (state === 'released') return 'released';
    if (state === 'removed' || state === 'passed') return 'refused';
    const settings = await tx.query(candidateQueries.settings, [agencyId, clientId]);
    const cap = (settings.rows[0] as { cap?: number } | undefined)?.cap ?? DEFAULT_CAP;
    const count = await tx.query(candidateQueries.releasedCount, [agencyId, clientId]);
    if ((count.rows[0] as { n: number }).n >= cap) return 'full';
    await tx.query(
      `INSERT INTO matrimony.client_candidates
         (agency_id, client_profile_id, candidate_profile_id, state, met_count, unmet_count, unknown_count,
          criteria, decided_by, decided_at)
       VALUES ($1, $2, $3, 'released', 0, 0, 0, '{"forward": [], "reverse": []}'::jsonb, $4, now())
       ON CONFLICT (agency_id, client_profile_id, candidate_profile_id) DO UPDATE
         SET state = 'released', decided_by = EXCLUDED.decided_by, decided_at = now(), updated_at = now()
       WHERE matrimony.client_candidates.state IN ('proposed', 'lapsed')`,
      [agencyId, clientId, candidateId, by],
    );
    return 'released';
  }
}
