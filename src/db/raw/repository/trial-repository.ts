import type {
  TrialPerson,
  TrialPhoto,
  TrialPickRow,
  TrialPoolEntry,
  TrialSlot,
} from '../../../bo/trial.js';
import type { VisibilityChoice } from '../../../bo/visibility.js';
import type { Transaction } from '../../config/database.js';
import { mapProfile } from '../mapper/profile.js';
import { trialQueries } from '../query/trial.js';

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
    }));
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
}
