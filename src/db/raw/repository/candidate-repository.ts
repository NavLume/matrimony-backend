import type { MatchingReadiness } from '../../../bo/readiness.js';
import type {
  CandidateItem,
  CandidateState,
  PassedItem,
  PassRequestRow,
  PassTarget,
  ProposalRow,
} from '../../../bo/candidate.js';
import type { ProfileRecord } from '../../../bo/profile-state.js';
import type { VisibleField } from '../../../bo/release.js';
import type { Transaction } from '../../config/database.js';
import { mapCandidate } from '../mapper/candidate.js';
import { mapProfile } from '../mapper/profile.js';
import { notifyPassRequested, notifyReleased } from './notice.js';
import { candidateQueries } from '../query/candidate.js';

/** Every candidate-list read and write. Each method runs inside the transaction it is given. */
export class CandidateRepository {
  /** The client, with their preferences, locked for this transaction. Null when there is no such profile. */
  async lockClient(
    tx: Transaction,
    agencyId: string,
    clientId: string,
  ): Promise<ProfileRecord | null> {
    const result = await tx.query(candidateQueries.client, [agencyId, clientId]);
    const row = result.rows[0];
    return row ? mapProfile(row, undefined, row) : null;
  }

  /** The client as above, without locking, for reading a list. */
  async readClient(
    tx: Transaction,
    agencyId: string,
    clientId: string,
  ): Promise<ProfileRecord | null> {
    const result = await tx.query(candidateQueries.clientRead, [agencyId, clientId]);
    const row = result.rows[0];
    return row ? mapProfile(row, undefined, row) : null;
  }

  /** The published profiles that may be proposed to this client, at most `limit` of them. */
  async pool(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    clientGender: string,
    limit: number,
  ): Promise<ProfileRecord[]> {
    const result = await tx.query(candidateQueries.pool, [agencyId, clientId, clientGender, limit]);
    return result.rows.map((row) => mapProfile(row, undefined, row));
  }

  /** Saves the proposals, and lets the earlier proposals that are not among them lapse. */
  async saveProposals(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    rows: readonly ProposalRow[],
  ): Promise<void> {
    if (rows.length > 0) {
      await tx.query(candidateQueries.upsert, [
        agencyId,
        clientId,
        rows.map((row) => row.candidateId),
        rows.map((row) => row.met),
        rows.map((row) => row.unmet),
        rows.map((row) => row.unknown),
        rows.map((row) => JSON.stringify({ forward: row.forward, reverse: row.reverse })),
      ]);
    }
    await tx.query(candidateQueries.lapse, [
      agencyId,
      clientId,
      rows.map((row) => row.candidateId),
    ]);
  }

  /** What staff set for this client, or null when nothing was set yet. */
  async settings(
    tx: Transaction,
    agencyId: string,
    clientId: string,
  ): Promise<{ cap: number; visibleFields: VisibleField[]; allowCodeSearch: boolean } | null> {
    const result = await tx.query(candidateQueries.settings, [agencyId, clientId]);
    const row = result.rows[0] as
      { cap: number; visible_fields: string[]; allow_code_search: boolean } | undefined;
    return row
      ? {
          cap: row.cap,
          visibleFields: row.visible_fields as VisibleField[],
          allowCodeSearch: row.allow_code_search === true,
        }
      : null;
  }

  /** Published clients that can have a list, for the nightly refresh. */
  async activeClients(tx: Transaction, agencyId: string): Promise<string[]> {
    const result = await tx.query(candidateQueries.activeClients, [agencyId]);
    return result.rows.map((row) => (row as { id: string }).id);
  }

  /** True when this call is the one that owns today's run of the job. */
  async claimJob(
    tx: Transaction,
    agencyId: string,
    name: string,
    now: Date,
    startOfDay: Date,
  ): Promise<boolean> {
    const result = await tx.query(candidateQueries.claimJob, [agencyId, name, now, startOfDay]);
    return result.rows.length > 0;
  }

  async saveSettings(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    input: { cap: number; visibleFields: readonly VisibleField[]; allowCodeSearch: boolean },
    accountId: string,
  ): Promise<void> {
    await tx.query(candidateQueries.saveSettings, [
      agencyId,
      clientId,
      input.cap,
      [...input.visibleFields],
      accountId,
      input.allowCodeSearch,
    ]);
  }

  async releasedCount(tx: Transaction, agencyId: string, clientId: string): Promise<number> {
    const result = await tx.query(candidateQueries.releasedCount, [agencyId, clientId]);
    return (result.rows[0] as { n: number }).n;
  }

  /** Of the asked-for profiles, those that are still proposed and still published. */
  async releasable(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    ids: readonly string[],
  ): Promise<string[]> {
    const result = await tx.query(candidateQueries.releasable, [agencyId, clientId, [...ids]]);
    return result.rows.map((row) => (row as { id: string }).id);
  }

  async markReleased(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    ids: readonly string[],
    accountId: string,
  ): Promise<string[]> {
    const result = await tx.query(candidateQueries.markReleased, [
      agencyId,
      clientId,
      [...ids],
      accountId,
    ]);
    const moved = result.rows.map((row) => (row as { id: string }).id);
    // A client who signs in is told that new profiles are waiting for them.
    await notifyReleased(tx, agencyId, clientId, moved.length);
    return moved;
  }

  async readiness(tx: Transaction, agencyId: string, clientId: string): Promise<MatchingReadiness> {
    const result = await tx.query(candidateQueries.readiness, [agencyId, clientId]);
    const row = result.rows[0] as
      | {
          verified: boolean;
          agreed: boolean;
          matching_override_at: Date | null;
          matching_override_reason: string | null;
          override_by: string | null;
        }
      | undefined;
    const override = row?.matching_override_at
      ? {
          at: row.matching_override_at.toISOString(),
          reason: row.matching_override_reason ?? '',
          by: row.override_by,
        }
      : null;
    const verified = row?.verified === true;
    const agreementRecorded = row?.agreed === true;
    return {
      ready: (verified && agreementRecorded) || override !== null,
      agreementRecorded,
      verified,
      override,
    };
  }

  async setOverride(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    accountId: string,
    reason: string,
  ): Promise<void> {
    await tx.query(candidateQueries.setOverride, [agencyId, clientId, accountId, reason]);
  }

  async markRemoved(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    ids: readonly string[],
    accountId: string,
  ): Promise<string[]> {
    const result = await tx.query(candidateQueries.markRemoved, [
      agencyId,
      clientId,
      [...ids],
      accountId,
    ]);
    return result.rows.map((row) => (row as { id: string }).id);
  }

  /** The member's own profile, if they have one. */
  async ownProfile(
    tx: Transaction,
    agencyId: string,
    accountId: string,
  ): Promise<{ id: string; status: string } | null> {
    const result = await tx.query(candidateQueries.ownProfile, [agencyId, accountId]);
    return (result.rows[0] as { id: string; status: string } | undefined) ?? null;
  }

  /** Where one released row stands (locked), and whether a proposal between the two is alive. */
  async passTarget(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    candidateId: string,
  ): Promise<PassTarget | null> {
    const result = await tx.query(candidateQueries.passTarget, [agencyId, clientId, candidateId]);
    const row = result.rows[0] as
      | {
          state: CandidateState;
          live: boolean;
          pass_requested_at: Date | null;
          pass_request_reason: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      state: row.state,
      live: row.live,
      requested: row.pass_requested_at !== null,
      requestReason: row.pass_request_reason ?? null,
    };
  }

  /** The member's "no, thank you", waiting for staff. False when it is not released or already waiting. */
  async markPassRequested(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    candidateId: string,
    reason: string | null,
  ): Promise<boolean> {
    const result = await tx.query(candidateQueries.markPassRequested, [
      agencyId,
      clientId,
      candidateId,
      reason,
    ]);
    if ((result.rowCount ?? 0) === 0) return false;
    await notifyPassRequested(tx, agencyId, clientId, candidateId);
    return true;
  }

  /** Staff turned the member's answer down. False when nothing was waiting. */
  async clearPassRequest(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    candidateId: string,
  ): Promise<boolean> {
    const result = await tx.query(candidateQueries.clearPassRequest, [
      agencyId,
      clientId,
      candidateId,
    ]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Members' answers waiting for staff; an agent sees only their own clients' (agentId), an admin every one (null). */
  async passRequests(
    tx: Transaction,
    agencyId: string,
    agentId: string | null,
  ): Promise<PassRequestRow[]> {
    const result = await tx.query(candidateQueries.passRequests, [agencyId, agentId]);
    return result.rows.map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        clientId: row.client_profile_id as string,
        clientCode: row.client_code as string,
        clientName: (row.client_name as string | null) ?? null,
        candidateId: row.candidate_profile_id as string,
        candidateCode: row.candidate_code as string,
        requestedAt: (row.pass_requested_at as Date).toISOString(),
        reason: (row.pass_request_reason as string | null) ?? null,
      };
    });
  }

  /** The profiles the client said no to, newest first. */
  async passedOwn(tx: Transaction, agencyId: string, clientId: string): Promise<PassedItem[]> {
    const result = await tx.query(candidateQueries.passedOwn, [agencyId, clientId]);
    return result.rows.map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        candidateId: row.candidate_profile_id as string,
        professionCode: (row.profession_code as string | null) ?? null,
        districtCode: (row.current_district_code as string | null) ?? null,
        age: (row.age as number | null) ?? null,
        passedAt: (row.passed_at as Date).toISOString(),
        byClient: row.passed_by_client === true,
      };
    });
  }

  async markPassed(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    candidateId: string,
    reason: string | null,
    accountId: string,
    byClient: boolean,
  ): Promise<void> {
    await tx.query(candidateQueries.markPassed, [
      agencyId,
      clientId,
      candidateId,
      reason,
      accountId,
      byClient,
    ]);
  }

  /** The member opened this profile for the first time. Nothing happens when it was seen before or is not released. */
  async markSeen(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    candidateId: string,
  ): Promise<void> {
    await tx.query(candidateQueries.markSeen, [agencyId, clientId, candidateId]);
  }

  /** Back into the window. False when it was not passed or the profile is no longer published. */
  async markUnpassed(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    candidateId: string,
    accountId: string,
  ): Promise<boolean> {
    const result = await tx.query(candidateQueries.markUnpassed, [
      agencyId,
      clientId,
      candidateId,
      accountId,
    ]);
    return (result.rowCount ?? 0) > 0;
  }

  async list(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    state: CandidateState,
    limit: number,
    today: Date,
  ): Promise<CandidateItem[]> {
    const result = await tx.query(candidateQueries.list, [agencyId, clientId, state, limit]);
    return result.rows.map((row) => mapCandidate(row, today));
  }
}
