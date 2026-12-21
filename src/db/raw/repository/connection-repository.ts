import type {
  ConnectionRecord,
  ConnectionStatus,
  NotificationFilter,
  NotificationItem,
  NotificationKind,
  ProfileLite,
  ReviewParty,
  ReviewRequestRow,
  StaffConnectionRow,
} from '../../../bo/connection.js';
import { ageOn } from '../../../bo/profile.js';
import type { Cursor } from '../../../bo/review.js';
import type { Transaction } from '../../config/database.js';
import { connectionQueries } from '../query/connection.js';

type Row = Record<string, unknown>;

// The inbox line of each kind of notification: the template the frontend turns into a sentence.
const TEMPLATE_OF: Record<NotificationKind, string> = {
  connection_request: 'interest.received',
  connection_accepted: 'interest.accepted',
  connection_declined: 'interest.declined',
  connection_withdrawn: 'interest.withdrawn',
  connection_forwarded: 'interest.forwarded',
  contact_shared: 'interest.contact_shared',
  staff_joined: 'staff.joined',
  connection_review: 'interest.review',
  connection_review_reminder: 'interest.review_reminder',
  connection_sent: 'interest.sent',
  connection_matched: 'interest.matched',
  connection_unavailable: 'interest.unavailable',
  review_requested: 'profile.review_requested',
  review_decided: 'profile.review_decided',
  candidates_released: 'candidates.released',
  client_assigned: 'client.assigned',
  lead_new: 'lead.new',
  payment_claim_received: 'payment.claim_received',
  payment_claim_confirmed: 'payment.claim_confirmed',
  payment_claim_rejected: 'payment.claim_rejected',
  payment_reversed: 'payment.reversed',
  lead_callback: 'lead.callback',
  lead_overdue: 'lead.overdue',
  package_ending: 'package.ending',
  package_expired: 'package.expired',
  match_requested: 'match.requested',
  match_later_requested: 'match.later_requested',
  match_later_decided: 'match.later_decided',
  match_side_ready: 'match.side_ready',
  match_recorded: 'match.recorded_staff',
  pass_requested: 'candidates.pass_requested',
  deletion_requested: 'account.deletion_requested',
  client_update: 'client.update',
  client_added: 'client.added',
  concern_reported: 'concern.reported',
  concern_resolved: 'concern.resolved',
  chat_requested: 'chat.requested',
  chat_accepted: 'chat.accepted',
  chat_message: 'chat.message',
  chat_reported: 'chat.reported',
  chat_invited: 'chat.invited',
  meeting_update: 'meeting.update',
  meeting_reminder: 'meeting.reminder',
  guardian_request: 'guardian.requested',
  guardian_advice: 'guardian.advice',
  guardian_answer: 'guardian.answer',
};
const KIND_OF = Object.fromEntries(
  Object.entries(TEMPLATE_OF).map(([kind, template]) => [template, kind]),
) as Record<string, NotificationKind>;

/** Only a line about a staff account that joined has these. */
const staffOf = (payload: { name?: string; role?: string }) =>
  payload.name && payload.role ? { name: payload.name, role: payload.role } : null;

const record = (row: Row): ConnectionRecord => ({
  id: row.id as string,
  fromProfileId: row.from_profile_id as string,
  toProfileId: row.to_profile_id as string,
  status: row.status as ConnectionStatus,
  fromShared: row.from_shared_contact === true,
  toShared: row.to_shared_contact === true,
});

/** Every connection write and the inbox. Each method runs inside the transaction it is given. */
export class ConnectionRepository {
  /** The profiles, locked, in a fixed order. */
  async lockProfiles(
    tx: Transaction,
    agencyId: string,
    ids: readonly string[],
  ): Promise<ProfileLite[]> {
    const result = await tx.query(connectionQueries.lockProfiles, [agencyId, [...ids]]);
    return result.rows.map((row) => ({
      id: row.id as string,
      status: row.status as string,
      serviceMode: row.service_mode as ProfileLite['serviceMode'],
      ownerId: row.owner_account_id as string | null,
      assignedAgentId: row.assigned_agent_id as string | null,
    }));
  }

  /** The profiles, not locked. */
  async readProfiles(
    tx: Transaction,
    agencyId: string,
    ids: readonly string[],
  ): Promise<ProfileLite[]> {
    const result = await tx.query(connectionQueries.readProfiles, [agencyId, [...ids]]);
    return result.rows.map((row) => ({
      id: row.id as string,
      status: row.status as string,
      serviceMode: row.service_mode as ProfileLite['serviceMode'],
      ownerId: row.owner_account_id as string | null,
      assignedAgentId: row.assigned_agent_id as string | null,
    }));
  }

  async released(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    candidateId: string,
  ): Promise<boolean> {
    const result = await tx.query(connectionQueries.released, [agencyId, clientId, candidateId]);
    return result.rows.length > 0;
  }

  async pair(
    tx: Transaction,
    agencyId: string,
    a: string,
    b: string,
  ): Promise<ConnectionRecord | null> {
    const result = await tx.query(connectionQueries.pair, [agencyId, a, b]);
    return result.rows[0] ? record(result.rows[0] as Row) : null;
  }

  /** The connection. Its two profiles are locked by the caller first, which is what serialises changes to it. */
  async byId(tx: Transaction, agencyId: string, id: string): Promise<ConnectionRecord | null> {
    const result = await tx.query(connectionQueries.byId, [agencyId, id]);
    return result.rows[0] ? record(result.rows[0] as Row) : null;
  }

  async insert(
    tx: Transaction,
    agencyId: string,
    fromId: string,
    toId: string,
    accountId: string,
    status: 'in_review' | 'pending',
    note: string | null,
    viaAdviser = false,
  ): Promise<string> {
    const result = await tx.query(connectionQueries.insert, [
      agencyId,
      fromId,
      toId,
      accountId,
      status,
      note,
      viaAdviser,
    ]);
    return (result.rows[0] as { id: string }).id;
  }

  async repend(
    tx: Transaction,
    agencyId: string,
    id: string,
    fromId: string,
    toId: string,
    accountId: string,
    status: 'in_review' | 'pending',
    note: string | null,
    viaAdviser = false,
  ): Promise<boolean> {
    const result = await tx.query(connectionQueries.repend, [
      agencyId,
      id,
      fromId,
      toId,
      accountId,
      status,
      note,
      viaAdviser,
    ]);
    return result.rows.length > 0;
  }

  /** Approves (true) or rejects (false) a request waiting for review. False when it no longer waits. */
  async reviewDecide(
    tx: Transaction,
    agencyId: string,
    id: string,
    approve: boolean,
    accountId: string,
  ): Promise<boolean> {
    const result = await tx.query(connectionQueries.reviewDecide, [
      agencyId,
      id,
      approve,
      accountId,
    ]);
    return result.rows.length > 0;
  }

  /** A declined pair becomes one that can be asked again. */
  async reopen(tx: Transaction, agencyId: string, id: string): Promise<boolean> {
    const result = await tx.query(connectionQueries.reopen, [agencyId, id]);
    return result.rows.length > 0;
  }

  /** The account of the profile's active guardian, who is told about proposals too. */
  async guardianAccount(
    tx: Transaction,
    agencyId: string,
    profileId: string,
  ): Promise<string | null> {
    const result = await tx.query(
      `SELECT account_id FROM matrimony.profile_guardians
        WHERE agency_id = $1 AND profile_id = $2 AND status = 'active'`,
      [agencyId, profileId],
    );
    return (result.rows[0]?.account_id as string | undefined) ?? null;
  }

  async admins(tx: Transaction, agencyId: string): Promise<string[]> {
    const result = await tx.query(connectionQueries.admins, [agencyId]);
    return result.rows.map((row) => row.id as string);
  }

  /** One page of requests waiting for review, longest-waiting first. Asks for one more than `limit`. */
  async reviewQueue(
    tx: Transaction,
    agencyId: string,
    reader: { accountId: string; isAdmin: boolean },
    page: { limit: number; after: Cursor | null },
    today: Date,
  ): Promise<ReviewRequestRow[]> {
    const result = await tx.query(connectionQueries.reviewQueue, [
      agencyId,
      reader.isAdmin,
      reader.accountId,
      page.after?.createdAt ?? null,
      page.after?.id ?? null,
      page.limit + 1,
    ]);
    const party = (row: Row, side: 'from' | 'to'): ReviewParty => {
      const born = row[`${side}_dob`] as string | null;
      return {
        profileId: row[`${side}_id`] as string,
        memberCode: row[`${side}_code`] as string,
        fullName: row[`${side}_name`] as string,
        age: born ? ageOn(born, today) : null,
        professionCode: row[`${side}_profession`] as string | null,
        currentDistrictCode: row[`${side}_district`] as string | null,
      };
    };
    return result.rows.map((row) => ({
      connectionId: row.connection_id as string,
      createdAt: (row.created_at as Date).toISOString(),
      waitingSince: (row.review_started_at as Date).toISOString(),
      remindersSent: row.reminders_sent as number,
      note: (row.note as string | null) ?? null,
      position: row.position as string,
      asker: party(row, 'from'),
      client: party(row, 'to'),
    }));
  }

  async reviewCount(
    tx: Transaction,
    agencyId: string,
    reader: { accountId: string; isAdmin: boolean },
  ): Promise<number> {
    const result = await tx.query(connectionQueries.reviewCount, [
      agencyId,
      reader.isAdmin,
      reader.accountId,
    ]);
    return (result.rows[0]?.total as number | undefined) ?? 0;
  }

  /** Requests whose next reminder is due, locked for this transaction. */
  async dueReminders(
    tx: Transaction,
    agencyId: string,
    now: Date,
    firstAfterSeconds: number,
    thenAfterSeconds: number,
    limit: number,
  ) {
    const result = await tx.query(connectionQueries.dueReminders, [
      agencyId,
      now,
      firstAfterSeconds,
      thenAfterSeconds,
      limit,
    ]);
    return result.rows.map((row) => ({
      id: row.id as string,
      fromProfileId: row.from_profile_id as string,
      toProfileId: row.to_profile_id as string,
      assignedAgentId: (row.assigned_agent_id as string | null) ?? null,
      remindersSent: row.reminders_sent as number,
    }));
  }

  async markReminded(tx: Transaction, agencyId: string, id: string, now: Date): Promise<void> {
    await tx.query(connectionQueries.markReminded, [agencyId, id, now]);
  }

  async respond(
    tx: Transaction,
    agencyId: string,
    id: string,
    status: 'accepted' | 'declined',
    accountId: string,
    reason: string | null = null,
    viaAdviser = false,
  ): Promise<boolean> {
    const result = await tx.query(connectionQueries.respond, [
      agencyId,
      id,
      status,
      accountId,
      status === 'declined' ? reason : null,
      status === 'accepted' && viaAdviser,
    ]);
    return result.rows.length > 0;
  }

  async withdraw(tx: Transaction, agencyId: string, id: string, fromId: string): Promise<boolean> {
    const result = await tx.query(connectionQueries.withdraw, [agencyId, id, fromId]);
    return result.rows.length > 0;
  }

  /** Marks the given side of an accepted connection as having shared its contact details. */
  async share(
    tx: Transaction,
    agencyId: string,
    id: string,
    profileId: string,
    side: 'from' | 'to',
  ): Promise<boolean> {
    const sql = side === 'from' ? connectionQueries.shareFrom : connectionQueries.shareTo;
    const result = await tx.query(sql, [agencyId, id, profileId]);
    return result.rows.length > 0;
  }

  async isMatched(tx: Transaction, agencyId: string, id: string): Promise<boolean> {
    const result = await tx.query(
      `SELECT 1 FROM matrimony.couple_matches
        WHERE agency_id = $1 AND interest_id = $2 AND undone_at IS NULL`,
      [agencyId, id],
    );
    return result.rows.length > 0;
  }

  async notify(
    tx: Transaction,
    agencyId: string,
    recipientId: string,
    kind: NotificationKind,
    connectionId: string,
    forProfileId: string,
    aboutProfileId: string,
    eventKey: string,
  ): Promise<void> {
    await tx.query(connectionQueries.notify, [
      agencyId,
      recipientId,
      eventKey,
      TEMPLATE_OF[kind],
      JSON.stringify({ interestId: connectionId, forProfileId, aboutProfileId }),
    ]);
  }

  /** How many lines of the inbox this account has not read. */
  async unreadCount(tx: Transaction, agencyId: string, accountId: string): Promise<number> {
    const result = await tx.query(connectionQueries.unreadCount, [agencyId, accountId]);
    return (result.rows[0]?.unread as number | undefined) ?? 0;
  }

  /** Marks the given lines, or every line when `ids` is null, as read. Returns how many changed. */
  async markRead(
    tx: Transaction,
    agencyId: string,
    accountId: string,
    ids: readonly string[] | null,
  ): Promise<number> {
    const result = await tx.query(connectionQueries.markRead, [
      agencyId,
      accountId,
      ids ? [...ids] : null,
    ]);
    return result.rows.length;
  }

  /** The two sides of an accepted connection become candidates of each other. */
  async releaseBoth(
    tx: Transaction,
    agencyId: string,
    a: string,
    b: string,
    actorId: string,
  ): Promise<void> {
    await tx.query(connectionQueries.releaseBoth, [agencyId, a, b, actorId]);
  }

  /** One page of an account's inbox, newest first. Asks for one more than `limit`. */
  async notifications(
    tx: Transaction,
    agencyId: string,
    accountId: string,
    showNames: boolean,
    page: { limit: number; after: Cursor | null },
    filter: NotificationFilter,
  ): Promise<NotificationItem[]> {
    const result = await tx.query(connectionQueries.notifications, [
      agencyId,
      accountId,
      page.after?.createdAt ?? null,
      page.after?.id ?? null,
      page.limit + 1,
      showNames,
      filter.kinds ? filter.kinds.map((kind) => TEMPLATE_OF[kind]) : null,
      filter.read,
      filter.from,
      filter.to,
      filter.text,
      filter.client,
    ]);
    return result.rows.map((row) => ({
      id: row.id as string,
      kind: KIND_OF[row.template_key as string]!,
      createdAt: (row.created_at as Date).toISOString(),
      position: row.position as string,
      read: row.is_read === true,
      connectionId: (row.payload as { interestId?: string }).interestId ?? null,
      what: (row.payload as { what?: string }).what ?? null,
      decision:
        (row.payload as { decision?: 'approved' | 'rejected' | 'withdrawn' }).decision ?? null,
      count: (row.payload as { count?: number }).count ?? null,
      chatId: (row.payload as { conversationId?: string }).conversationId ?? null,
      staff: staffOf(row.payload as { name?: string; role?: string }),
      forProfileId: (row.payload as { forProfileId?: string }).forProfileId ?? null,
      about: row.about_profile_id
        ? {
            profileId: row.about_profile_id as string,
            memberCode: row.member_code as string,
            fullName: (row.full_name as string | null) ?? null,
          }
        : null,
    }));
  }

  /** A client's connections as staff see them. */
  async staffList(
    tx: Transaction,
    agencyId: string,
    clientId: string,
    today: Date,
  ): Promise<StaffConnectionRow[]> {
    const result = await tx.query(connectionQueries.staffList, [agencyId, clientId]);
    return result.rows.map((row) => {
      const sent = row.sent === true;
      const born = row.date_of_birth as string | null;
      return {
        connectionId: row.connection_id as string,
        status: row.status as ConnectionStatus,
        direction: sent ? 'sent' : 'received',
        createdAt: (row.created_at as Date).toISOString(),
        respondedAt: row.responded_at ? (row.responded_at as Date).toISOString() : null,
        clientShared: (sent ? row.from_shared_contact : row.to_shared_contact) === true,
        otherShared: (sent ? row.to_shared_contact : row.from_shared_contact) === true,
        matchedAt: row.matched_at ? (row.matched_at as Date).toISOString() : null,
        matchRequestOpen: row.match_request_open === true,
        guardianAdvice: row.advice
          ? {
              advice: row.advice as 'supportive' | 'concerned',
              note: (row.advice_note as string | null) ?? null,
              at: (row.advice_at as Date).toISOString(),
            }
          : null,
        other: {
          profileId: row.id as string,
          memberCode: row.member_code as string,
          fullName: row.full_name as string,
          age: born ? ageOn(born, today) : null,
          professionCode: row.profession_code as string | null,
          currentDistrictCode: row.current_district_code as string | null,
          serviceMode: row.service_mode as StaffConnectionRow['other']['serviceMode'],
        },
      };
    });
  }
}
