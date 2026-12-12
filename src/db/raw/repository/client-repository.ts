import type { Cursor } from '../../../bo/review.js';
import type {
  AssignmentRecord,
  ClientListItem,
  ClientMeta,
  StaffMember,
} from '../../../bo/client.js';
import type { Transaction } from '../../config/database.js';
import { parsePublicConfig } from '../../../bo/public-config.js';
import { mapAssignment, mapClientItem, mapClientMeta, mapStaff } from '../mapper/client.js';
import { clientItemQuery, clientListQuery, clientQueries } from '../query/client.js';

/** What narrows the list. Every part is optional. */
export interface ClientFilter {
  status: string | undefined;
  serviceMode: string | undefined;
  /** An admin's filter: this agent's clients. */
  agentId: string | null;
  /** An admin's filter: clients nobody looks after. */
  unassignedOnly: boolean;
  search: string | undefined;
}

/** Turns what was typed into a LIKE pattern that matches it anywhere, with its own wildcards disarmed. */
export const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** All client-management reads and writes. Every method runs inside the transaction it is given. */
export class ClientRepository {
  /**
   * One page of clients. `viewer` is the agent whose view this is (they see only their own), or
   * null for an admin. Asks for one more than `limit`, so the caller can tell if there is a next page.
   */
  async list(
    tx: Transaction,
    agencyId: string,
    filter: ClientFilter,
    viewer: string | null,
    page: { limit: number; after: Cursor | null },
  ): Promise<ClientListItem[]> {
    const result = await tx.query(clientListQuery, [
      agencyId,
      viewer,
      filter.status ?? null,
      filter.serviceMode ?? null,
      filter.agentId,
      filter.unassignedOnly,
      filter.search ? likePattern(filter.search) : null,
      page.after?.createdAt ?? null,
      page.after?.id ?? null,
      page.limit + 1,
    ]);
    return result.rows.map(mapClientItem);
  }

  async meta(tx: Transaction, agencyId: string, profileId: string): Promise<ClientMeta | null> {
    const result = await tx.query(clientQueries.meta, [agencyId, profileId]);
    if (!result.rows[0]) return null;
    const item = await tx.query(clientItemQuery, [agencyId, profileId]);
    return { ...mapClientMeta(result.rows[0]), step: mapClientItem(item.rows[0]).step };
  }

  async staff(tx: Transaction, agencyId: string): Promise<StaffMember[]> {
    const result = await tx.query(clientQueries.staff, [agencyId]);
    return result.rows.map(mapStaff);
  }

  async staffMember(
    tx: Transaction,
    agencyId: string,
    accountId: string,
  ): Promise<StaffMember | null> {
    const result = await tx.query(clientQueries.staffMember, [agencyId, accountId]);
    return result.rows[0] ? mapStaff(result.rows[0]) : null;
  }

  /** Who looked after the profile before, or `undefined` when there is no such profile. */
  async assign(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    agentId: string | null,
  ): Promise<{ previous: string | null } | undefined> {
    const before = await tx.query(clientQueries.assignee, [agencyId, profileId]);
    const row = before.rows[0] as { assigned_agent_id: string | null } | undefined;
    if (!row) return undefined;
    // The same adviser again changes nothing: no write, so the profile version (and a waiting review) stays as it is.
    if ((row.assigned_agent_id ?? null) !== agentId)
      await tx.query(clientQueries.assign, [agencyId, profileId, agentId]);
    return { previous: row.assigned_agent_id ?? null };
  }

  async recordAssignment(
    tx: Transaction,
    agencyId: string,
    input: { profileId: string; from: string | null; to: string | null; by: string },
  ): Promise<void> {
    await tx.query(clientQueries.recordAssignment, [
      agencyId,
      input.profileId,
      input.from,
      input.to,
      input.by,
    ]);
  }

  /** False when the account is not staff, or is not in the other of active and disabled. */
  /** Sets the office a staff member works at. False when there is no such staff account. */
  async setBranch(
    tx: Transaction,
    agencyId: string,
    accountId: string,
    branch: string | null,
  ): Promise<boolean> {
    const result = await tx.query(clientQueries.setBranch, [agencyId, accountId, branch]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Sets a staff member's work number. False when there is no such staff account. */
  async setWorkPhone(
    tx: Transaction,
    agencyId: string,
    accountId: string,
    phone: string | null,
  ): Promise<boolean> {
    const result = await tx.query(clientQueries.setWorkPhone, [agencyId, accountId, phone]);
    return (result.rowCount ?? 0) > 0;
  }

  /** The slugs of the agency's offices, as the public site reads them. */
  async branchSlugs(tx: Transaction, agencyId: string): Promise<string[]> {
    const result = await tx.query(clientQueries.publicConfig, [agencyId]);
    const config = parsePublicConfig(
      (result.rows[0] as { public_config?: unknown } | undefined)?.public_config ?? {},
    );
    return (config.branches ?? []).map((b) => b.slug).filter((s): s is string => Boolean(s));
  }

  async setStatus(
    tx: Transaction,
    agencyId: string,
    accountId: string,
    status: 'active' | 'disabled',
  ): Promise<boolean> {
    const result = await tx.query(clientQueries.setStatus, [agencyId, accountId, status]);
    return result.rows.length > 0;
  }

  async activeAdmins(tx: Transaction, agencyId: string): Promise<number> {
    const result = await tx.query(clientQueries.activeAdmins, [agencyId]);
    return (result.rows[0] as { n: number }).n;
  }

  /** The profiles that were handed over. */
  async handOver(
    tx: Transaction,
    agencyId: string,
    fromAgentId: string,
    toAgentId: string | null,
    by: string,
  ): Promise<string[]> {
    const result = await tx.query(clientQueries.handOver, [agencyId, fromAgentId, toAgentId, by]);
    return result.rows.map((row) => (row as { profile_id: string }).profile_id);
  }

  async assignments(
    tx: Transaction,
    agencyId: string,
    profileId: string,
  ): Promise<AssignmentRecord[]> {
    const result = await tx.query(clientQueries.assignments, [agencyId, profileId]);
    return result.rows.map(mapAssignment);
  }
}
