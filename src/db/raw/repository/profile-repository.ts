import { divisionOf } from '../../../bo/dictionaries.js';
import type { ProfileData, ProposedChanges } from '../../../bo/profile.js';
import type {
  PhoneCheck,
  ProfileRecord,
  ReviewKind,
  ReviewRecord,
} from '../../../bo/profile-state.js';
import type { Transaction } from '../../config/database.js';
import { mapProfile, mapReview } from '../mapper/profile.js';
import { notifyClientAdded, notifyReviewers } from './notice.js';
import { autoAssign } from '../query/auto-assign.js';
import { profileQueries } from '../query/profile.js';
import {
  CONTACT_COLUMNS,
  emptyValue,
  isJsonColumn,
  PREFERENCE_COLUMNS,
  PROFILE_COLUMNS,
  type ColumnSpec,
} from '../query/profile-columns.js';

/** The values for a table's columns, in column order. A field the content lacks is stored empty. */
const valuesFor = (specs: readonly ColumnSpec[], content: object) =>
  specs.map((spec) => {
    const value = (content as Record<string, unknown>)[spec.key] ?? emptyValue(spec);
    // The driver would write a list as a PostgreSQL array; these columns are JSON.
    return isJsonColumn(spec) ? JSON.stringify(value) : value;
  });

const divisionFor = (data: ProfileData) => divisionOf(data.profile.currentDistrictCode);

/** All profile reads and writes. Every method runs inside the transaction it is given. */
export class ProfileRepository {
  async phoneCheck(tx: Transaction, agencyId: string, profileId: string): Promise<PhoneCheck> {
    const found = await tx.query(profileQueries.phoneCheck, [agencyId, profileId]);
    const row = found.rows[0];
    if (!row?.phone) return { phone: null, confirmed: false, how: null, confirmedAt: null };
    const how = row.by_code ? 'code' : row.by_staff ? 'staff' : null;
    return {
      phone: row.phone as string,
      confirmed: how !== null,
      how,
      confirmedAt:
        how === 'staff' && row.confirmed_at ? new Date(row.confirmed_at).toISOString() : null,
    };
  }

  /** True when a number was on the profile to confirm. */
  async confirmPhone(tx: Transaction, agencyId: string, profileId: string, by: string) {
    const result = await tx.query(profileQueries.confirmPhone, [agencyId, profileId, by]);
    return result.rowCount === 1;
  }

  async findByOwner(
    tx: Transaction,
    agencyId: string,
    ownerId: string,
    lock: boolean,
  ): Promise<ProfileRecord | null> {
    const found = await tx.query(lock ? profileQueries.byOwnerForUpdate : profileQueries.byOwner, [
      agencyId,
      ownerId,
    ]);
    const row = found.rows[0];
    if (!row) return null;
    const [contact, preferences] = await Promise.all([
      tx.query(profileQueries.contact, [agencyId, row.id]),
      tx.query(profileQueries.preferences, [agencyId, row.id]),
    ]);
    return mapProfile(row, contact.rows[0], preferences.rows[0]);
  }

  async findById(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    lock: boolean,
  ): Promise<ProfileRecord | null> {
    const found = await tx.query(lock ? profileQueries.byIdForUpdate : profileQueries.byId, [
      agencyId,
      profileId,
    ]);
    const row = found.rows[0];
    if (!row) return null;
    const [contact, preferences] = await Promise.all([
      tx.query(profileQueries.contact, [agencyId, row.id]),
      tx.query(profileQueries.preferences, [agencyId, row.id]),
    ]);
    return mapProfile(row, contact.rows[0], preferences.rows[0]);
  }

  /** Inserts a draft for an assisted client. Null when the member code is already taken. */
  async createClient(
    tx: Transaction,
    agencyId: string,
    createdBy: string,
    assignedAgentId: string | null,
    memberCode: string,
    data: ProfileData,
  ): Promise<string | null> {
    const result = await tx.query(profileQueries.insertClient, [
      agencyId,
      memberCode,
      createdBy,
      assignedAgentId,
      divisionFor(data),
      ...valuesFor(PROFILE_COLUMNS, data.profile),
    ]);
    const id = (result.rows[0] as { id: string } | undefined)?.id ?? null;
    if (id) await this.saveChildren(tx, agencyId, id, data);
    // A client an admin adds without choosing an agent still gets one.
    if (id && assignedAgentId === null) await this.assignAutomatically(tx, agencyId, id);
    return id;
  }

  /**
   * Every client has an agent from the start: one who has none is given to the agent with the fewest
   * clients. Returns that agent, or null when the agency has no active agent yet (the admins are then
   * the ones who see it, in the list of clients nobody looks after).
   */
  async assignAutomatically(
    tx: Transaction,
    agencyId: string,
    profileId: string,
  ): Promise<string | null> {
    const result = await tx.query(autoAssign, [agencyId, profileId]);
    return (result.rows[0] as { assigned_agent_id: string } | undefined)?.assigned_agent_id ?? null;
  }

  /** Inserts a new draft. False when the owner already has a profile or the member code is taken. */
  async create(
    tx: Transaction,
    agencyId: string,
    ownerId: string,
    memberCode: string,
    data: ProfileData,
  ): Promise<string | null> {
    const result = await tx.query(profileQueries.insert, [
      agencyId,
      memberCode,
      ownerId,
      divisionFor(data),
      ...valuesFor(PROFILE_COLUMNS, data.profile),
    ]);
    const id = (result.rows[0] as { id: string } | undefined)?.id ?? null;
    if (id) {
      await this.saveChildren(tx, agencyId, id, data);
      // A member who registers is given an agent at once, so their profile is never nobody's.
      await this.assignAutomatically(tx, agencyId, id);
    }
    return id;
  }

  /**
   * Replaces the content and sets the status. The parent row is always updated, even when only
   * the contact or preferences changed, so the version rises for every change (the database
   * trigger cannot see edits to the two child tables).
   */
  async saveContent(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    status: ProfileRecord['status'],
    data: ProfileData,
  ) {
    await tx.query(profileQueries.updateContent, [
      agencyId,
      profileId,
      status,
      divisionFor(data),
      ...valuesFor(PROFILE_COLUMNS, data.profile),
    ]);
    await this.saveChildren(tx, agencyId, profileId, data);
  }

  async setStatus(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    status: ProfileRecord['status'],
  ) {
    await tx.query(profileQueries.updateStatus, [agencyId, profileId, status]);
  }

  /**
   * Withdraws every request still waiting to or from the profile, and tells the people who had asked
   * it. `matched` says it matched with another participant; `unavailable` that it is not available.
   */
  async withdrawOpenRequests(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    reason: 'matched' | 'unavailable',
  ): Promise<number> {
    const result = await tx.query(profileQueries.withdrawOpenRequests, [
      agencyId,
      profileId,
      reason === 'matched' ? 'interest.matched' : 'interest.unavailable',
    ]);
    return (result.rows[0]?.withdrawn as number | undefined) ?? 0;
  }

  async insertReview(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    submittedBy: string,
    kind: ReviewKind,
    baseVersion: number,
    changes: ProposedChanges | ProfileData,
  ): Promise<ReviewRecord> {
    const result = await tx.query(profileQueries.insertReview, [
      agencyId,
      profileId,
      submittedBy,
      kind,
      baseVersion,
      JSON.stringify(changes),
    ]);
    // Whoever reviews it is told in their inbox, in the same transaction.
    await notifyReviewers(
      tx,
      agencyId,
      profileId,
      submittedBy,
      kind === 'initial_submission' ? 'profile' : 'edit',
    );
    return mapReview(result.rows[0]);
  }

  /**
   * A review that is approved as it is written: staff sent a no-login client's biodata (or a change to it), which
   * goes live without anyone else checking. A first biodata tells every admin that a new client was added.
   */
  async insertApprovedReview(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    submittedBy: string,
    kind: 'initial_submission' | 'field_update',
    baseVersion: number,
    changes: ProposedChanges | ProfileData,
  ): Promise<ReviewRecord> {
    const result = await tx.query(profileQueries.insertApprovedReview, [
      agencyId,
      profileId,
      submittedBy,
      kind,
      baseVersion,
      JSON.stringify(changes),
    ]);
    if (kind === 'initial_submission')
      await notifyClientAdded(tx, agencyId, profileId, submittedBy);
    return mapReview(result.rows[0]);
  }

  async pendingReview(tx: Transaction, agencyId: string, profileId: string) {
    const result = await tx.query(profileQueries.pendingReview, [agencyId, profileId]);
    return result.rows[0] ? mapReview(result.rows[0]) : null;
  }

  async cancelReview(tx: Transaction, agencyId: string, reviewId: string) {
    await tx.query(profileQueries.cancelReview, [agencyId, reviewId]);
  }

  async lastDecision(tx: Transaction, agencyId: string, profileId: string) {
    const result = await tx.query(profileQueries.lastDecision, [agencyId, profileId]);
    return result.rows[0] ? mapReview(result.rows[0]) : null;
  }

  private async saveChildren(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    data: ProfileData,
  ) {
    await tx.query(profileQueries.upsertContact, [
      agencyId,
      profileId,
      ...valuesFor(CONTACT_COLUMNS, data.contact),
    ]);
    await tx.query(profileQueries.upsertPreferences, [
      agencyId,
      profileId,
      ...valuesFor(PREFERENCE_COLUMNS, data.preferences),
    ]);
  }
}
