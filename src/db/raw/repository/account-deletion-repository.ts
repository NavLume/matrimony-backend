import type { Transaction } from '../../config/database.js';

export interface DeletionAccount {
  role: 'admin' | 'agent' | 'member' | 'guardian';
  email: string | null;
  phone: string | null;
  hasPassword: boolean;
  erased: boolean;
}

/** A file to delete after an erasure: a photo has size variants, a file is one object. A null key is only 'this account was erased'. */
export interface ErasedRow {
  account_id: string;
  file_key: string | null;
  file_kind: 'photo' | 'file' | null;
}

interface AccountRow {
  role: DeletionAccount['role'];
  email: string | null;
  phone_e164: string | null;
  erased: boolean;
  has_password: boolean;
}

/** A member's request to delete their account, as the member reads it. */
export interface OwnDeletionRequest {
  status: 'pending' | 'approved' | 'declined' | 'cancelled';
  requestedAt: string;
  decidedAt: string | null;
  declineReason: string | null;
}

/** A request as staff read it: the member, their agent and the decision. */
export interface StaffDeletionRequest extends OwnDeletionRequest {
  id: string;
  accountId: string;
  profileId: string | null;
  memberCode: string | null;
  name: string;
  agentId: string | null;
  agentName: string | null;
  decidedByName: string | null;
}

const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);

const own = (row: Row): OwnDeletionRequest => ({
  status: row.status as OwnDeletionRequest['status'],
  requestedAt: iso(row.requested_at)!,
  decidedAt: iso(row.decided_at),
  declineReason: (row.decline_reason as string | null) ?? null,
});

type Row = Record<string, unknown>;

const STAFF_SELECT = `
  SELECT r.id, r.account_id, r.status, r.requested_at, r.decided_at, r.decline_reason,
         p.id AS profile_id, p.member_code, COALESCE(p.full_name, a.display_name) AS name,
         p.assigned_agent_id AS agent_id, ag.display_name AS agent_name, d.display_name AS decided_by_name
    FROM matrimony.account_deletion_requests r
    JOIN matrimony.accounts a ON a.agency_id = r.agency_id AND a.id = r.account_id
    LEFT JOIN LATERAL (
      SELECT mp.id, mp.member_code, mp.full_name, mp.assigned_agent_id
        FROM matrimony.member_profiles mp
       WHERE mp.agency_id = r.agency_id AND mp.owner_account_id = r.account_id
       ORDER BY mp.created_at LIMIT 1
    ) p ON true
    LEFT JOIN matrimony.accounts ag ON ag.agency_id = r.agency_id AND ag.id = p.assigned_agent_id
    LEFT JOIN matrimony.accounts d ON d.agency_id = r.agency_id AND d.id = r.decided_by`;

const staffRow = (row: Row): StaffDeletionRequest => ({
  ...own(row),
  id: row.id as string,
  accountId: row.account_id as string,
  profileId: (row.profile_id as string | null) ?? null,
  memberCode: (row.member_code as string | null) ?? null,
  name: (row.name as string | null) ?? '',
  agentId: (row.agent_id as string | null) ?? null,
  agentName: (row.agent_name as string | null) ?? null,
  decidedByName: (row.decided_by_name as string | null) ?? null,
});

/**
 * A member deleting their own account. The work is done by the database functions of migration 027,
 * which run with the owner's rights; the runtime role can neither delete rows nor edit most columns.
 */
export class AccountDeletionRepository {
  async account(tx: Transaction, agencyId: string, accountId: string) {
    const result = await tx.query(
      `SELECT a.role, a.email, a.phone_e164, a.erased_at IS NOT NULL AS erased,
              EXISTS (SELECT 1 FROM matrimony.account_credentials c
                       WHERE c.agency_id = a.agency_id AND c.account_id = a.id) AS has_password
         FROM matrimony.accounts a WHERE a.agency_id = $1 AND a.id = $2`,
      [agencyId, accountId],
    );
    const row = result.rows[0] as AccountRow | undefined;
    if (!row) return null;
    return {
      role: row.role,
      email: row.email,
      phone: row.phone_e164,
      hasPassword: row.has_password,
      erased: row.erased,
    } satisfies DeletionAccount;
  }
  /** Adds a waiting request. Null when one is already waiting (the unique index decides, so two at once are safe). */
  async createRequest(tx: Transaction, agencyId: string, accountId: string) {
    const result = await tx.query(
      `INSERT INTO matrimony.account_deletion_requests (agency_id, account_id)
       VALUES ($1, $2)
       ON CONFLICT (agency_id, account_id) WHERE status = 'pending' DO NOTHING
       RETURNING id`,
      [agencyId, accountId],
    );
    return ((result.rows[0] as Row | undefined)?.id as string | undefined) ?? null;
  }
  /** The member's newest request, or null. */
  async latestOwn(tx: Transaction, agencyId: string, accountId: string) {
    const result = await tx.query(
      `SELECT status, requested_at, decided_at, decline_reason
         FROM matrimony.account_deletion_requests
        WHERE agency_id = $1 AND account_id = $2
        ORDER BY requested_at DESC LIMIT 1`,
      [agencyId, accountId],
    );
    const row = result.rows[0] as Row | undefined;
    return row ? own(row) : null;
  }
  /** The member takes back their waiting request. False when nothing was waiting. */
  async cancelOwn(tx: Transaction, agencyId: string, accountId: string) {
    const result = await tx.query(
      `UPDATE matrimony.account_deletion_requests SET status = 'cancelled'
        WHERE agency_id = $1 AND account_id = $2 AND status = 'pending'`,
      [agencyId, accountId],
    );
    return (result.rowCount ?? 0) > 0;
  }
  /** Who is told of a new request: the member's agent, or every active admin when there is none. */
  async reviewers(tx: Transaction, agencyId: string, accountId: string) {
    const result = await tx.query(
      `SELECT COALESCE(
                (SELECT ARRAY[p.assigned_agent_id]
                   FROM matrimony.member_profiles p
                   JOIN matrimony.accounts ag ON ag.agency_id = p.agency_id AND ag.id = p.assigned_agent_id
                  WHERE p.agency_id = $1 AND p.owner_account_id = $2 AND ag.status = 'active'
                  ORDER BY p.created_at LIMIT 1),
                ARRAY(SELECT id FROM matrimony.accounts
                       WHERE agency_id = $1 AND role = 'admin' AND status = 'active' AND erased_at IS NULL)
              ) AS ids`,
      [agencyId, accountId],
    );
    return ((result.rows[0] as Row | undefined)?.ids as string[] | undefined) ?? [];
  }
  /** Requests for staff, newest first. `agentId` limits them to that agent's clients (null: every request). */
  async list(
    tx: Transaction,
    agencyId: string,
    state: 'pending' | 'decided',
    agentId: string | null,
  ) {
    const result = await tx.query(
      `${STAFF_SELECT}
        WHERE r.agency_id = $1
          AND (CASE WHEN $2 = 'pending' THEN r.status = 'pending'
                    ELSE r.status IN ('approved', 'declined') END)
          AND ($3::uuid IS NULL OR p.assigned_agent_id = $3)
        ORDER BY r.requested_at DESC
        LIMIT 200`,
      [agencyId, state, agentId],
    );
    return (result.rows as Row[]).map(staffRow);
  }
  /** One request, locked for a decision. */
  async lockOne(tx: Transaction, agencyId: string, requestId: string) {
    const result = await tx.query(
      `${STAFF_SELECT} WHERE r.agency_id = $1 AND r.id = $2 FOR UPDATE OF r`,
      [agencyId, requestId],
    );
    const row = result.rows[0] as Row | undefined;
    return row ? staffRow(row) : null;
  }
  async decide(
    tx: Transaction,
    agencyId: string,
    requestId: string,
    status: 'approved' | 'declined',
    decidedBy: string,
    declineReason: string | null,
  ) {
    await tx.query(
      `UPDATE matrimony.account_deletion_requests
          SET status = $3, decided_by = $4, decided_at = now(), decline_reason = $5
        WHERE agency_id = $1 AND id = $2 AND status = 'pending'`,
      [agencyId, requestId, status, decidedBy, declineReason],
    );
  }
  /** An inbox line. Staff: `what` is the member code. The member: `what` says it was declined. */
  async notify(
    tx: Transaction,
    agencyId: string,
    recipientId: string,
    template: 'account.deletion_requested' | 'client.update',
    payload: Record<string, string>,
  ) {
    await tx.query(
      `INSERT INTO matrimony.notifications (agency_id, recipient_account_id, event_key, template_key, payload)
       VALUES ($1, $2, $3 || ':' || gen_random_uuid()::text, $3, $4::jsonb)`,
      [agencyId, recipientId, template, JSON.stringify(payload)],
    );
  }
  async request(tx: Transaction, agencyId: string, accountId: string) {
    const result = await tx.query('SELECT matrimony.request_member_deletion($1, $2) AS requested', [
      agencyId,
      accountId,
    ]);
    const value = (result.rows[0] as { requested: Date | null } | undefined)?.requested;
    return value ? new Date(value) : null;
  }
  async cancel(tx: Transaction, agencyId: string, accountId: string) {
    const result = await tx.query('SELECT matrimony.cancel_member_deletion($1, $2) AS done', [
      agencyId,
      accountId,
    ]);
    return (result.rows[0] as { done: boolean } | undefined)?.done === true;
  }
  async eraseDue(tx: Transaction, agencyId: string, before: Date, limit: number) {
    const result = await tx.query(
      `SELECT erased_account_id AS account_id, erased_file_key AS file_key, erased_file_kind AS file_kind
         FROM matrimony.erase_due_members($1, $2, $3)`,
      [agencyId, before.toISOString(), limit],
    );
    return result.rows as ErasedRow[];
  }
  /** Schedules the erasure of a client with no login. Null when the profile is not eligible or is already scheduled. */
  async scheduleClient(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    actorId: string,
    reason: string,
  ) {
    const result = await tx.query(
      'SELECT matrimony.schedule_client_erasure($1, $2, $3, $4) AS scheduled',
      [agencyId, profileId, actorId, reason],
    );
    const value = (result.rows[0] as { scheduled: Date | null } | undefined)?.scheduled;
    return value ? new Date(value) : null;
  }
  async cancelClient(tx: Transaction, agencyId: string, profileId: string) {
    const result = await tx.query('SELECT matrimony.cancel_client_erasure($1, $2) AS done', [
      agencyId,
      profileId,
    ]);
    return (result.rows[0] as { done: boolean } | undefined)?.done === true;
  }
  /** The clients whose waiting time is over, erased now. A row with no file marks one profile. */
  async eraseDueClients(tx: Transaction, agencyId: string, before: Date, limit: number) {
    const result = await tx.query(
      `SELECT erased_profile_id AS profile_id, erased_file_key AS file_key, erased_file_kind AS file_kind
         FROM matrimony.erase_due_clients($1, $2, $3)`,
      [agencyId, before.toISOString(), limit],
    );
    return result.rows as (Omit<ErasedRow, 'account_id'> & { profile_id: string })[];
  }
}
