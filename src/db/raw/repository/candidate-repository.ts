import type { MatchingReadiness } from '../../../bo/readiness.js';
import type { BrowseFilters, BrowseRow } from '../../../bo/candidate-browse.js';
import type {
  CandidateItem,
  CandidateState,
  PassedItem,
  PassTarget,
  ProposalRow,
} from '../../../bo/candidate.js';
import type { PersonPayment, PersonStanding } from '../../../bo/candidate-person.js';
import type { ProfileRecord } from '../../../bo/profile-state.js';
import type { VisibleField } from '../../../bo/release.js';
import type { Transaction } from '../../config/database.js';
import { mapCandidate } from '../mapper/candidate.js';
import { mapContact, mapProfile } from '../mapper/profile.js';
import { notifyReleased } from './notice.js';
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

  /** Every published profile of the other gender, at most `limit`, for the fit count (never shown). */
  async fitPool(
    tx: Transaction,
    agencyId: string,
    ownId: string,
    ownGender: string,
    limit: number,
  ): Promise<ProfileRecord[]> {
    const result = await tx.query(candidateQueries.fitPool, [agencyId, ownId, ownGender, limit]);
    return result.rows.map((row) => mapProfile(row, undefined, row));
  }

  /** Every published profile of the other gender matching the filters, newest first, with its state for the client. */
  async browse(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    clientGender: string,
    filters: BrowseFilters,
    limit: number,
  ): Promise<BrowseRow[]> {
    const result = await tx.query(candidateQueries.browse, [
      agencyId,
      clientId,
      clientGender,
      limit,
      filters.memberCode,
      filters.nameLike,
      filters.ageMin,
      filters.ageMax,
      filters.religion,
      filters.district,
      filters.marital,
      filters.profession,
      filters.educationLevels,
      filters.readyOnly,
    ]);
    return result.rows.map((row) => {
      const extra = row as {
        ready: boolean;
        verified: boolean;
        has_photo: boolean;
        candidate_state: BrowseRow['state'];
        hand_picked: boolean;
        passed_at_text: string | null;
      };
      return {
        record: mapProfile(row, undefined, row),
        ready: extra.ready,
        verified: extra.verified,
        hasPhoto: extra.has_photo,
        state: extra.candidate_state ?? null,
        handPicked: extra.hand_picked,
        passedAt: extra.passed_at_text ?? null,
      };
    });
  }

  /** Where one person stands, with the agreed total fee. Null when there is no such person, or they were erased. */
  async personStanding(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    personId: string,
  ): Promise<{ standing: PersonStanding; totalFee: number | null } | null> {
    const result = await tx.query(candidateQueries.personStanding, [agencyId, clientId, personId]);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      standing: {
        state: (row.candidate_state as PersonStanding['state']) ?? null,
        handPicked: row.hand_picked as boolean,
        passedAt: (row.passed_at_text as string | null) ?? null,
        verified: row.verified as boolean,
        ready: row.ready as boolean,
        identityWaiting: row.identity_waiting as boolean,
        identityDocument: (row.identity_document as string | null) ?? null,
        photoIds: row.photo_ids as string[],
        hasCv: row.has_cv as boolean,
        adviser: row.adviser_id
          ? { id: row.adviser_id as string, name: row.adviser_name as string }
          : null,
        shownToOthers: row.shown_to_others as number,
        openProposals: row.open_proposals as number,
        meetings: row.meetings as number,
      },
      totalFee: row.total_fee === null ? null : Number(row.total_fee),
    };
  }

  /** What the person paid and was not cancelled, newest first. */
  async personPayments(
    tx: Transaction,
    agencyId: string,
    personId: string,
  ): Promise<PersonPayment[]> {
    const result = await tx.query(candidateQueries.personPayments, [agencyId, personId]);
    return result.rows.map((row) => ({
      id: row.id as string,
      amount: Number(row.amount),
      paidOn: row.paid_on as string,
      method: row.method as PersonPayment['method'],
      stage: row.stage as PersonPayment['stage'],
      name: (row.name as string | null) ?? null,
    }));
  }

  /** How to reach the person. The caller has already checked that this staff member may know. */
  async personContact(tx: Transaction, agencyId: string, personId: string) {
    const result = await tx.query(candidateQueries.personContact, [agencyId, personId]);
    return mapContact(result.rows[0]);
  }

  /** The asked-for people staff may release by hand now (see the query), locked against a change while released. */
  async pickable(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    clientGender: string,
    ids: readonly string[],
  ): Promise<ProfileRecord[]> {
    const result = await tx.query(candidateQueries.pickable, [
      agencyId,
      clientId,
      clientGender,
      [...ids],
    ]);
    return result.rows.map((row) => mapProfile(row, undefined, row));
  }

  /** Releases the rows by hand, marked as the agent's own pick, and tells a client who signs in. */
  async handPick(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    rows: readonly ProposalRow[],
    accountId: string,
  ): Promise<string[]> {
    if (rows.length === 0) return [];
    const result = await tx.query(candidateQueries.handPick, [
      agencyId,
      clientId,
      accountId,
      rows.map((row) => row.candidateId),
      rows.map((row) => row.met),
      rows.map((row) => row.unmet),
      rows.map((row) => row.unknown),
      rows.map((row) => JSON.stringify({ forward: row.forward, reverse: row.reverse })),
    ]);
    const moved = result.rows.map((row) => (row as { id: string }).id);
    await notifyReleased(tx, agencyId, clientId, moved.length);
    return moved;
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
          fee_paid: boolean;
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
    const feePaid = row?.fee_paid === true;
    return {
      ready: (verified && feePaid) || override !== null,
      agreementRecorded,
      feePaid,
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
    const row = result.rows[0] as { state: CandidateState; live: boolean } | undefined;
    return row ? { state: row.state, live: row.live } : null;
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
