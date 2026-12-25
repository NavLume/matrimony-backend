import type { LeadSource } from '../../../bo/consultation.js';
import type { ClientStep, ClientStepName } from '../../../bo/client-step.js';
import { splitShare } from '../../../bo/lead-report.js';
import type {
  ActivityWho,
  AuditKind,
  CheckKind,
  ClientCame,
  ClientFilter,
  LeadFilter,
  ClientSearch,
  LeadSearch,
  PlatformAction,
  PlatformActivityItem,
  PlatformAgency,
  PlatformAuditItem,
  PlatformCheck,
  PlatformClient,
  PlatformClientsSummary,
  PlatformLead,
  PlatformMonth,
  PlatformOperatorSecrets,
  FeeRows,
  PlatformPayment,
  PlatformPerson,
  PlatformSettlement,
  PlatformStaff,
  PlatformStanding,
  PlatformTeam,
  SettlementInput,
} from '../../bo/platform.js';
import { AUDIT_ACTIONS, IDLE_DAYS, LIST_VIEWS, stepCounts } from '../../bo/platform.js';
import { clientStepRow } from '../../../db/entity/client.js';
import { mapClientStep } from '../../../db/raw/mapper/client.js';
import { clientStepsQuery } from '../../../db/raw/query/client.js';
import type { Transaction } from '../../../db/config/database.js';
import {
  FEES,
  FIRST_LEAD,
  MATCHED_CLIENTS,
  ORIGIN,
  PAID,
} from '../../../db/raw/query/client-origin.js';

type Row = Record<string, unknown>;
const num = (value: unknown) => Number(value ?? 0);
const text = (value: unknown) => (value as string | null) ?? null;
/** As it is printed on the receipt. */
const receiptNo = (value: unknown) =>
  value ? `R-${String(value as string).padStart(6, '0')}` : null;
const time = (value: unknown) => (value ? (value as Date).toISOString() : null);
const bdDay = (column: string) => `(${column} AT TIME ZONE 'Asia/Dhaka')::date`;
/** Biodata a client was given: released to them once, whatever they answered since. */
const GIVEN = `c.agency_id = $1 AND c.decided_at IS NOT NULL AND c.state IN ('released', 'passed', 'lapsed')`;
const bdMonth = (column: string) => `to_char(${column} AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM')`;

/** Who client `m` is: with NAMED joined, what `personOf` reads. */
const PERSON = `m.member_code, CASE WHEN m.erased_at IS NULL THEN m.full_name END AS client_name,
              coalesce(pc.phone_e164, o.phone_e164) AS client_phone,
              coalesce(nullif(btrim(pc.email), ''), o.email) AS client_email`;
const NAMED = `LEFT JOIN matrimony.accounts o ON o.agency_id = $1 AND o.id = m.owner_account_id AND m.erased_at IS NULL
         LEFT JOIN matrimony.profile_contacts pc ON pc.agency_id = $1 AND pc.profile_id = m.id AND m.erased_at IS NULL`;
const personOf = (row: Row): PlatformPerson => ({
  memberCode: row.member_code as string,
  name: text(row.client_name),
  phone: text(row.client_phone),
  email: text(row.client_email),
});

/** The whole agreed fee is paid. */
const PAID_UP = 'paid > 0 AND paid >= fee';

/** What the client of enquiry `l` paid on or after the day of it. */
const LEAD_PAID = `(SELECT coalesce(sum(lp.amount), 0) FROM matrimony.client_payments lp
                WHERE lp.agency_id = $1 AND lp.profile_id = l.client_profile_id AND lp.voided_at IS NULL
                  AND lp.paid_on >= ${bdDay('l.created_at')})`;

/**
 * What the platform owners' panel reads and changes. Every read of an agency names it ($1) and runs inside that agency's
 * row-level security. Nothing here selects a client's name, full number, documents, words or messages; only an
 * enquiry is read with the name and number the visitor left.
 */
export class PlatformRepository {
  // ---- the people of the panel ----------------------------------------------------------------
  private operator(row: Row | undefined): PlatformOperatorSecrets | null {
    return row
      ? {
          id: row.id as string,
          email: row.email as string,
          displayName: row.display_name as string,
          passwordHash: row.password_hash as string,
        }
      : null;
  }
  async operatorByEmail(tx: Transaction, email: string) {
    const result = await tx.query(
      `SELECT * FROM matrimony.platform_operators WHERE email = $1 AND status = 'active'`,
      [email],
    );
    return this.operator(result.rows[0] as Row | undefined);
  }
  async operatorById(tx: Transaction, id: string) {
    const result = await tx.query(
      `SELECT * FROM matrimony.platform_operators WHERE id = $1 AND status = 'active'`,
      [id],
    );
    return this.operator(result.rows[0] as Row | undefined);
  }
  async signedIn(tx: Transaction, id: string) {
    await tx.query(
      `UPDATE matrimony.platform_operators SET last_sign_in_at = now() WHERE id = $1`,
      [id],
    );
  }
  async setPassword(tx: Transaction, id: string, hash: string) {
    await tx.query(
      `UPDATE matrimony.platform_operators SET password_hash = $2, password_changed_at = now() WHERE id = $1`,
      [id, hash],
    );
  }

  // ---- the log --------------------------------------------------------------------------------
  async audit(
    tx: Transaction,
    entry: {
      operatorId: string;
      action: PlatformAction;
      agencyId?: string;
      reason?: string;
      requestId: string;
    },
  ) {
    await tx.query(
      `INSERT INTO matrimony.platform_audit (operator_id, action, agency_id, detail, request_id)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [
        entry.operatorId,
        entry.action,
        entry.agencyId ?? null,
        JSON.stringify(entry.reason ? { reason: entry.reason } : {}),
        entry.requestId,
      ],
    );
  }
  /** Newest first. The agency is only an id here: its name is behind its own isolation. */
  async auditLog(
    tx: Transaction,
    filter: { agencyId: string | null; kind: AuditKind; operatorId: string | null },
    limit: number,
    offset: number,
  ) {
    const { agencyId, kind, operatorId } = filter;
    const result = await tx.query(
      `SELECT l.id, l.at, l.action, l.agency_id, l.detail ->> 'reason' AS reason,
              l.detail ? 'searched' AS searched, o.display_name
         FROM matrimony.platform_audit l JOIN matrimony.platform_operators o ON o.id = l.operator_id
        WHERE ($1::uuid IS NULL OR l.agency_id = $1) AND ($4::uuid IS NULL OR l.operator_id = $4)
          AND (l.action = ANY($5::text[])) = $6
        ORDER BY l.at DESC, l.id DESC LIMIT $2 OFFSET $3`,
      [
        agencyId,
        limit,
        offset,
        operatorId,
        kind === 'done' ? LIST_VIEWS : AUDIT_ACTIONS[kind],
        kind !== 'done',
      ],
    );
    return (result.rows as Row[]).map((row): PlatformAuditItem => ({
      id: row.id as string,
      at: time(row.at)!,
      operator: row.display_name as string,
      action: row.action as string,
      agency: text(row.agency_id),
      reason: text(row.reason),
      client: null,
      searched: row.searched === true,
    }));
  }
  /** The panel's own people by name. */
  async operators(tx: Transaction) {
    const result = await tx.query(
      `SELECT id, display_name FROM matrimony.platform_operators ORDER BY display_name, id`,
    );
    return (result.rows as Row[]).map((row) => ({
      id: row.id as string,
      name: row.display_name as string,
    }));
  }
  /** One line for the looks of ten minutes: the page asks again at every page, filter and return to it. */
  async listViewed(
    tx: Transaction,
    entry: {
      agencyId: string;
      operatorId: string;
      action: (typeof LIST_VIEWS)[number];
      searched: boolean;
      requestId: string;
    },
  ) {
    await tx.query(
      `INSERT INTO matrimony.platform_audit (operator_id, action, agency_id, detail, request_id)
       SELECT $1, $2, $3, $4::jsonb, $5
        WHERE NOT EXISTS (
          SELECT 1 FROM matrimony.platform_audit
           WHERE operator_id = $1 AND action = $2 AND agency_id = $3 AND detail = $4::jsonb
             AND at > now() - interval '10 minutes')`,
      [
        entry.operatorId,
        entry.action,
        entry.agencyId,
        JSON.stringify(entry.searched ? { searched: true } : {}),
        entry.requestId,
      ],
    );
  }

  // ---- one agency -----------------------------------------------------------------------------
  async agency(tx: Transaction, agencyId: string): Promise<PlatformAgency | null> {
    const result = await tx.query(
      `SELECT id, coalesce(nullif(public_config ->> 'name', ''), name) AS name, hostname, status, app_code,
              chat_enabled, is_test, created_at
         FROM matrimony.agencies WHERE id = $1`,
      [agencyId],
    );
    const row = result.rows[0] as Row | undefined;
    return row
      ? {
          id: row.id as string,
          name: row.name as string,
          hostname: row.hostname as string,
          status: row.status as PlatformAgency['status'],
          appCode: text(row.app_code),
          chatEnabled: row.chat_enabled === true,
          isTest: row.is_test === true,
          createdAt: time(row.created_at)!,
        }
      : null;
  }
  /** False when it already was so. */
  async setStatus(tx: Transaction, agencyId: string, status: PlatformAgency['status']) {
    const result = await tx.query(
      `UPDATE matrimony.agencies SET status = $2 WHERE id = $1 AND status <> $2`,
      [agencyId, status],
    );
    return result.rowCount === 1;
  }
  async setChat(tx: Transaction, agencyId: string, enabled: boolean) {
    const result = await tx.query(
      `UPDATE matrimony.agencies SET chat_enabled = $2 WHERE id = $1 AND chat_enabled <> $2`,
      [agencyId, enabled],
    );
    return result.rowCount === 1;
  }

  /** `count` months ending with `last` (YYYY-MM), oldest first, with zeros where nothing happened. */
  async months(
    tx: Transaction,
    agencyId: string,
    last: string,
    count: number,
  ): Promise<Omit<PlatformMonth, 'received'>[]> {
    const result = await tx.query(
      `WITH span AS (
         SELECT ($2 || '-01')::date - make_interval(months => $3::int - 1) AS starts,
                ($2 || '-01')::date + interval '1 month' AS ends),
       m AS (
         SELECT to_char(d, 'YYYY-MM') AS month
           FROM span, generate_series(span.starts, span.ends - interval '1 day', interval '1 month') d),
       v AS (SELECT to_char(day, 'YYYY-MM') AS month, sum(visits) AS n FROM matrimony.site_visits, span
              WHERE agency_id = $1 AND day >= starts AND day < ends GROUP BY 1),
       l AS (SELECT ${bdMonth('created_at')} AS month, count(*) AS n FROM matrimony.website_leads
              WHERE agency_id = $1 AND kind = 'consultation' GROUP BY 1),
       c AS (SELECT ${bdMonth('created_at')} AS month, count(*) AS n FROM matrimony.member_profiles
              WHERE agency_id = $1 AND erased_at IS NULL GROUP BY 1),
       w AS (SELECT ${bdMonth('matched_at')} AS month, count(*) AS n FROM matrimony.couple_matches
              WHERE agency_id = $1 AND undone_at IS NULL GROUP BY 1),
       g AS (SELECT ${bdMonth('c.decided_at')} AS month, count(*) AS n FROM matrimony.client_candidates c
              WHERE ${GIVEN} GROUP BY 1),
       pay AS (
         SELECT to_char(paid_on, 'YYYY-MM') AS month, sum(amount) AS n FROM matrimony.client_payments, span
          WHERE agency_id = $1 AND voided_at IS NULL AND paid_on >= starts AND paid_on < ends GROUP BY 1)
       SELECT m.month, v.n AS visits, l.n AS leads, c.n AS clients, w.n AS matches, g.n AS given, pay.n AS collected
         FROM m LEFT JOIN v USING (month) LEFT JOIN l USING (month) LEFT JOIN c USING (month)
         LEFT JOIN w USING (month) LEFT JOIN g USING (month) LEFT JOIN pay USING (month)
        ORDER BY m.month`,
      [agencyId, last, count],
    );
    return (result.rows as Row[]).map((row) => ({
      month: row.month as string,
      visits: num(row.visits),
      leads: num(row.leads),
      newClients: num(row.clients),
      collected: num(row.collected),
      share: splitShare(num(row.collected)).share,
      matches: num(row.matches),
      given: num(row.given),
    }));
  }

  /** How things stand now. */
  async standing(
    tx: Transaction,
    agencyId: string,
  ): Promise<Omit<PlatformStanding, 'received' | 'outstanding'>> {
    const clients = await tx.query(
      `WITH lead_clients AS (
         SELECT DISTINCT client_profile_id AS id FROM matrimony.website_leads
          WHERE agency_id = $1 AND client_profile_id IS NOT NULL),
       suggested AS (
         SELECT DISTINCT c.client_profile_id AS id FROM matrimony.client_candidates c WHERE ${GIVEN}),
       pairs AS (
         SELECT i.id AS interest_id, v.id FROM matrimony.interests i
          CROSS JOIN LATERAL (VALUES (i.sender_profile_id), (i.recipient_profile_id)) v(id)
          WHERE i.agency_id = $1 AND i.status = 'accepted'),
       met AS (
         SELECT DISTINCT pairs.id FROM pairs JOIN matrimony.meetings m
             ON m.agency_id = $1 AND m.interest_id = pairs.interest_id
          WHERE m.status <> 'cancelled' AND m.scheduled_at < now())
       SELECT count(*) AS clients,
              count(*) FILTER (WHERE lc.id IS NOT NULL) AS from_lead,
              count(*) FILTER (WHERE lc.id IS NULL AND p.service_mode = 'self_service') AS online,
              count(*) FILTER (WHERE lc.id IS NULL AND p.service_mode <> 'self_service') AS office,
              count(p.owner_account_id) AS with_login,
              count(*) FILTER (WHERE p.status IN ('active', 'paused', 'matched')) AS live,
              count(p.verified_at) AS verified,
              count(*) FILTER (WHERE p.id IN (SELECT id FROM suggested)) AS suggested,
              count(*) FILTER (WHERE p.id IN (SELECT id FROM pairs)) AS introduced,
              count(*) FILTER (WHERE p.id IN (SELECT id FROM met)) AS met,
              count(*) FILTER (WHERE p.status = 'matched') AS matched
         FROM matrimony.member_profiles p LEFT JOIN lead_clients lc ON lc.id = p.id
        WHERE p.agency_id = $1 AND p.erased_at IS NULL`,
      [agencyId],
    );
    const rest = await tx.query(
      `WITH ${FIRST_LEAD}, ${FEES}, ${PAID}, ${MATCHED_CLIENTS},
       money AS (
         SELECT coalesce(sum(paid.paid), 0) AS collected,
                coalesce(sum(paid.paid) FILTER (WHERE ${ORIGIN} = 'office'), 0) AS office_paid,
                coalesce(sum(greatest(fees.fee - coalesce(paid.paid, 0), 0))
                  FILTER (WHERE m.status <> 'closed' AND m.erased_at IS NULL), 0) AS unpaid
           FROM matrimony.member_profiles m LEFT JOIN first_lead f ON f.client_profile_id = m.id
           LEFT JOIN fees ON fees.profile_id = m.id LEFT JOIN paid ON paid.profile_id = m.id
          WHERE m.agency_id = $1),
       enquiries AS (
         SELECT l.status, l.client_profile_id, ${LEAD_PAID} > 0 AS paid FROM matrimony.website_leads l
          WHERE l.agency_id = $1 AND l.kind = 'consultation')
       SELECT money.*,
              (SELECT count(*) FROM matrimony.client_candidates c WHERE ${GIVEN}) AS given,
              (SELECT count(*) FROM enquiries) AS leads,
              (SELECT count(*) FROM enquiries WHERE client_profile_id IS NOT NULL) AS leads_client,
              (SELECT count(*) FROM enquiries WHERE paid) AS leads_paid,
              (SELECT count(*) FROM enquiries WHERE NOT paid AND status <> 'closed') AS leads_remaining,
              (SELECT count(*) FROM enquiries WHERE client_profile_id IN (SELECT profile_id FROM matched)) AS leads_matched,
              (SELECT count(*) FROM matrimony.accounts
                WHERE agency_id = $1 AND role = 'admin' AND status = 'active') AS admins,
              (SELECT count(*) FROM matrimony.accounts
                WHERE agency_id = $1 AND role = 'agent' AND status = 'active') AS agents,
              (SELECT count(*) FROM matrimony.website_leads
                WHERE agency_id = $1 AND kind = 'consultation' AND status = 'new' AND first_contact_at IS NULL
                  AND followup_reminded_at IS NOT NULL) AS leads_late,
              (SELECT count(*) FROM matrimony.website_leads
                WHERE agency_id = $1 AND kind = 'consultation' AND status <> 'closed' AND verified_at IS NOT NULL
                  AND client_profile_id IS NULL AND created_at < now() - interval '7 days') AS leads_unlinked,
              (SELECT count(*) FROM matrimony.payment_claims
                WHERE agency_id = $1 AND status = 'pending') AS claims_waiting,
              (SELECT min(submitted_at) FROM matrimony.payment_claims
                WHERE agency_id = $1 AND status = 'pending') AS oldest_claim,
              (SELECT max(o.created_at) FROM matrimony.event_outbox o
                 JOIN matrimony.accounts a ON a.agency_id = $1 AND a.id::text = o.event ->> 'actorId'
                WHERE o.agency_id = $1 AND a.role IN ('admin', 'agent')) AS last_staff
         FROM money`,
      [agencyId],
    );
    const row = { ...(clients.rows[0] as Row), ...(rest.rows[0] as Row) } as Row;
    const share = splitShare(num(row.collected)).share;
    return {
      clients: num(row.clients),
      fromLead: num(row.from_lead),
      online: num(row.online),
      office: num(row.office),
      withLogin: num(row.with_login),
      live: num(row.live),
      verified: num(row.verified),
      suggested: num(row.suggested),
      introduced: num(row.introduced),
      met: num(row.met),
      matched: num(row.matched),
      agreed: num(row.collected) + num(row.unpaid),
      collected: num(row.collected),
      officePaid: num(row.office_paid),
      share,
      // The whole less what is due already, so the two always add up.
      toCome: splitShare(num(row.collected) + num(row.unpaid)).share - share,
      given: num(row.given),
      leads: num(row.leads),
      leadsClient: num(row.leads_client),
      leadsPaid: num(row.leads_paid),
      leadsRemaining: num(row.leads_remaining),
      leadsMatched: num(row.leads_matched),
      admins: num(row.admins),
      agents: num(row.agents),
      leadsLate: num(row.leads_late),
      leadsUnlinked: num(row.leads_unlinked),
      claimsWaiting: num(row.claims_waiting),
      oldestClaimAt: time(row.oldest_claim),
      lastStaffAt: time(row.last_staff),
    };
  }

  /** The enquiries made in a month (or `all`), newest first. */
  async leads(
    tx: Transaction,
    agencyId: string,
    query: {
      month: string;
      filter: LeadFilter;
      source: LeadSource | null;
      search: LeadSearch;
      limit: number;
      offset: number;
    },
  ): Promise<{ items: PlatformLead[]; total: number }> {
    const { month, filter, source, search, limit, offset } = query;
    const where = {
      all: 'true',
      not_called: `l.first_contact_at IS NULL AND l.status = 'new'`,
      no_client: 'l.client_profile_id IS NULL',
      paid: `${LEAD_PAID} > 0`,
      remaining: `l.status <> 'closed' AND ${LEAD_PAID} = 0`,
    }[filter];
    const result = await tx.query(
      `SELECT l.id, l.reference, l.created_at, coalesce(l.source, 'direct') AS source, l.utm_campaign,
              l.name, l.phone_e164, l.verified_at IS NOT NULL AS verified, l.first_contact_at,
              l.followup_reminded_at IS NOT NULL AND l.first_contact_at IS NULL AND l.status = 'new' AS late,
              l.status, ${PERSON},
              ${LEAD_PAID} AS paid,
              count(*) OVER () AS total
         FROM matrimony.website_leads l
         LEFT JOIN matrimony.member_profiles m ON m.agency_id = $1 AND m.id = l.client_profile_id
         ${NAMED}
        WHERE l.agency_id = $1 AND l.kind = 'consultation' AND ($2 = 'all' OR ${bdMonth('l.created_at')} = $2) AND ${where}
          AND ($5::text IS NULL OR coalesce(l.source, 'direct') = $5::text)
          AND ($6::text IS NULL OR l.name ILIKE $6::text OR replace(l.reference, '-', '') LIKE $7::text
               OR l.phone_e164 LIKE $8::text)
        ORDER BY l.created_at DESC, l.id DESC LIMIT $3 OFFSET $4`,
      [agencyId, month, limit, offset, source, search.name, search.reference, search.phone],
    );
    const rows = result.rows as Row[];
    return {
      total: num(rows[0]?.total),
      items: rows.map((row) => ({
        id: row.id as string,
        reference: text(row.reference),
        createdAt: time(row.created_at)!,
        source: row.source as LeadSource,
        campaign: text(row.utm_campaign),
        name: row.name as string,
        phone: row.phone_e164 as string,
        verified: row.verified === true,
        calledAt: time(row.first_contact_at),
        late: row.late === true,
        status: row.status as string,
        client: row.member_code ? personOf(row) : null,
        paid: num(row.paid),
      })),
    };
  }

  /** The payments made in a month (or `all`), newest first, cancelled ones too. */
  async payments(
    tx: Transaction,
    agencyId: string,
    month: string,
    limit = 5000,
  ): Promise<PlatformPayment[]> {
    const result = await tx.query(
      `WITH ${FIRST_LEAD}
       SELECT p.id, p.paid_on::text AS paid_on, p.amount, p.stage, p.method, ${PERSON},
              p.voided_at IS NOT NULL AS cancelled, ${ORIGIN} AS origin, f.reference, f.source,
              p.created_at, a.display_name AS recorded_by, p.receipt_no,
              CASE WHEN q.receipt_key IS NOT NULL THEN 'proof' WHEN p.invoice_key IS NOT NULL THEN 'invoice' END AS file
         FROM matrimony.client_payments p
         JOIN matrimony.member_profiles m ON m.agency_id = $1 AND m.id = p.profile_id
         ${NAMED}
         JOIN matrimony.accounts a ON a.agency_id = $1 AND a.id = p.received_by
         LEFT JOIN matrimony.payment_claims q ON q.agency_id = $1 AND q.id = p.claim_id
         LEFT JOIN first_lead f ON f.client_profile_id = p.profile_id
        WHERE p.agency_id = $1 AND ($2 = 'all' OR to_char(p.paid_on, 'YYYY-MM') = $2)
        ORDER BY p.paid_on DESC, p.created_at DESC, p.id LIMIT $3`,
      [agencyId, month, limit],
    );
    return (result.rows as Row[]).map((row) => ({
      id: row.id as string,
      paidOn: row.paid_on as string,
      amount: num(row.amount),
      stage: row.stage as string,
      method: text(row.method),
      ...personOf(row),
      cancelled: row.cancelled === true,
      origin: row.origin as PlatformPayment['origin'],
      recordedAt: time(row.created_at)!,
      recordedBy: row.recorded_by as string,
      receiptNo: receiptNo(row.receipt_no),
      file: row.file as PlatformPayment['file'],
      leadReference: text(row.reference),
      leadSource: row.source as LeadSource | null,
    }));
  }

  /** The clients with a fee, an ask or a payment, what they were asked for by name, and which payment paid what. */
  async feeRows(tx: Transaction, agencyId: string): Promise<Omit<FeeRows, 'payments'>> {
    const clients = await tx.query(
      `WITH ${FIRST_LEAD}, ${FEES}, ${PAID}
       SELECT m.id, ${PERSON}, ${ORIGIN} AS origin, f.reference, f.source, a.display_name AS agent,
              fees.fee, coalesce(paid.paid, 0) AS paid,
              m.status <> 'closed' AND m.erased_at IS NULL AS open
         FROM matrimony.member_profiles m
         LEFT JOIN first_lead f ON f.client_profile_id = m.id
         LEFT JOIN fees ON fees.profile_id = m.id LEFT JOIN paid ON paid.profile_id = m.id
         LEFT JOIN matrimony.accounts a ON a.agency_id = $1 AND a.id = m.assigned_agent_id
         ${NAMED}
        WHERE m.agency_id = $1
          AND (fees.fee IS NOT NULL
               OR m.id IN (SELECT profile_id FROM matrimony.client_payments WHERE agency_id = $1)
               OR m.id IN (SELECT profile_id FROM matrimony.fee_instalments
                            WHERE agency_id = $1 AND removed_at IS NULL))
        ORDER BY m.id`,
      [agencyId],
    );
    const asks = await tx.query(
      `SELECT i.id, i.profile_id, i.name, i.amount, i.created_at, q.stage, q.status AS request
         FROM matrimony.fee_instalments i
         JOIN matrimony.payment_requests q ON q.agency_id = $1 AND q.instalment_id = i.id AND q.status <> 'cancelled'
        WHERE i.agency_id = $1 AND i.removed_at IS NULL
        ORDER BY i.profile_id, i.position, i.created_at, i.id`,
      [agencyId],
    );
    const links = await tx.query(
      `SELECT p.id, p.profile_id, q.instalment_id FROM matrimony.client_payments p
         LEFT JOIN matrimony.payment_requests q ON q.agency_id = $1 AND q.id = p.request_id
        WHERE p.agency_id = $1`,
      [agencyId],
    );
    return {
      clients: (clients.rows as Row[]).map((row) => ({
        id: row.id as string,
        ...personOf(row),
        origin: row.origin as PlatformPayment['origin'],
        leadReference: text(row.reference),
        leadSource: row.source as LeadSource | null,
        agent: text(row.agent),
        fee: row.fee === null ? null : num(row.fee),
        paid: num(row.paid),
        open: row.open === true,
      })),
      asks: (asks.rows as Row[]).map((row) => ({
        id: row.id as string,
        profileId: row.profile_id as string,
        name: row.name as string,
        stage: row.stage as string,
        amount: num(row.amount),
        request: row.request as string,
        askedAt: time(row.created_at)!,
      })),
      links: new Map(
        (links.rows as Row[]).map((row) => [
          row.id as string,
          { profileId: row.profile_id as string, askId: text(row.instalment_id) },
        ]),
      ),
    };
  }
  /**
   * What may make our share smaller than it should be, newest first: a match without a fee, a fee or a payment made
   * smaller, a payment cancelled or deleted, an agent whose clients owe but pay nothing.
   */
  async checks(tx: Transaction, agencyId: string): Promise<PlatformCheck[]> {
    const result = await tx.query(
      `WITH ${FEES}, ${PAID}, ${MATCHED_CLIENTS},
       waiting AS (
         SELECT m.assigned_agent_id AS agent_id, count(*) AS clients
           FROM matrimony.member_profiles m
           LEFT JOIN fees ON fees.profile_id = m.id LEFT JOIN paid ON paid.profile_id = m.id
          WHERE m.agency_id = $1 AND m.erased_at IS NULL AND m.status <> 'closed'
            AND m.created_at < now() - make_interval(days => $2)
            AND (fees.fee IS NULL OR fees.fee > coalesce(paid.paid, 0))
          GROUP BY 1),
       earned AS (
         SELECT v.agent_id, max(p.paid_on) AS last_paid
           FROM matrimony.client_payments p
           JOIN matrimony.member_profiles m ON m.agency_id = $1 AND m.id = p.profile_id
          CROSS JOIN LATERAL (VALUES (m.assigned_agent_id), (p.received_by)) v(agent_id)
          WHERE p.agency_id = $1 AND p.voided_at IS NULL GROUP BY 1),
       found AS (
         SELECT 'matched_no_fee' AS kind, w.profile_id AS id, w.matched_on AS day, w.profile_id,
                m.assigned_agent_id AS staff_id, NULL::bigint AS before, NULL::bigint AS after,
                NULL::text AS reason, NULL::bigint AS clients
           FROM matched w JOIN matrimony.member_profiles m ON m.agency_id = $1 AND m.id = w.profile_id
           LEFT JOIN fees ON fees.profile_id = w.profile_id
          WHERE m.erased_at IS NULL AND coalesce(fees.fee, 0) = 0
         UNION ALL
         SELECT 'fee_lowered', c.id, ${bdDay('c.changed_at')}, c.profile_id, c.changed_by, c.old_amount, c.new_amount,
                NULL, NULL
           FROM matrimony.client_fee_changes c WHERE c.agency_id = $1 AND c.new_amount < c.old_amount
         UNION ALL
         SELECT 'payment_cancelled', p.id, ${bdDay('p.voided_at')}, p.profile_id, p.voided_by, p.amount, NULL,
                p.void_reason, NULL
           FROM matrimony.client_payments p WHERE p.agency_id = $1 AND p.voided_at IS NOT NULL
         UNION ALL
         SELECT 'payment_lowered', c.id, ${bdDay('c.changed_at')}, p.profile_id, c.changed_by, c.old_amount, c.new_amount,
                c.reason, NULL
           FROM matrimony.payment_amount_changes c
           JOIN matrimony.client_payments p ON p.agency_id = $1 AND p.id = c.payment_id
          WHERE c.agency_id = $1 AND c.new_amount < c.old_amount
         UNION ALL
         SELECT 'payment_deleted', d.id, ${bdDay('d.deleted_at')}, d.profile_id, d.deleted_by, d.amount, NULL,
                d.reason, NULL
           FROM matrimony.payment_deletions d WHERE d.agency_id = $1
         UNION ALL
         SELECT 'agent_no_money', a.id, e.last_paid, NULL, a.id, NULL, NULL, NULL, w.clients
           FROM matrimony.accounts a JOIN waiting w ON w.agent_id = a.id LEFT JOIN earned e ON e.agent_id = a.id
          WHERE a.agency_id = $1 AND a.role = 'agent' AND a.status = 'active'
            AND a.created_at < now() - make_interval(days => $2)
            AND (e.last_paid IS NULL OR e.last_paid < ${bdDay('now()')} - $2::int))
       SELECT found.kind, found.id, found.day::text AS day, ${PERSON}, a.display_name AS staff, found.before,
              found.after, found.reason, found.clients
         FROM found LEFT JOIN matrimony.member_profiles m ON m.agency_id = $1 AND m.id = found.profile_id
         ${NAMED}
         LEFT JOIN matrimony.accounts a ON a.agency_id = $1 AND a.id = found.staff_id
        ORDER BY found.day DESC NULLS FIRST, found.kind, found.id LIMIT 2000`,
      [agencyId, IDLE_DAYS],
    );
    const amount = (value: unknown) => (value === null ? null : num(value));
    return (result.rows as Row[]).map((row) => ({
      id: row.id as string,
      agencyId,
      kind: row.kind as CheckKind,
      day: text(row.day),
      client: row.member_code ? personOf(row) : null,
      staff: text(row.staff),
      before: amount(row.before),
      after: amount(row.after),
      reason: text(row.reason),
      clients: amount(row.clients),
    }));
  }
  /** Who these member IDs are. */
  async people(tx: Transaction, agencyId: string, codes: string[]): Promise<PlatformPerson[]> {
    const result = await tx.query(
      `SELECT ${PERSON} FROM matrimony.member_profiles m ${NAMED}
        WHERE m.agency_id = $1 AND m.member_code = ANY($2::text[])`,
      [agencyId, codes],
    );
    return (result.rows as Row[]).map(personOf);
  }
  /** Where the file of one payment is kept, and what to call it in the log. */
  async paymentFile(tx: Transaction, agencyId: string, paymentId: string) {
    const result = await tx.query(
      `SELECT coalesce(q.receipt_key, p.invoice_key) AS key,
              CASE WHEN q.receipt_key IS NOT NULL THEN q.receipt_mime ELSE p.invoice_mime END AS mime,
              m.member_code, p.receipt_no
         FROM matrimony.client_payments p
         JOIN matrimony.member_profiles m ON m.agency_id = $1 AND m.id = p.profile_id
         LEFT JOIN matrimony.payment_claims q ON q.agency_id = $1 AND q.id = p.claim_id
        WHERE p.agency_id = $1 AND p.id = $2 AND coalesce(q.receipt_key, p.invoice_key) IS NOT NULL`,
      [agencyId, paymentId],
    );
    const row = result.rows[0] as Row | undefined;
    return row
      ? {
          key: row.key as string,
          mime: row.mime as string,
          label: [row.member_code, receiptNo(row.receipt_no)].filter(Boolean).join(' '),
        }
      : null;
  }

  /** Where clients stand: these ones, or (`null`) every client of the agency. */
  private async steps(
    tx: Transaction,
    agencyId: string,
    ids: string[] | null,
  ): Promise<{ id: string; agentId: string | null; step: ClientStep }[]> {
    const result = await tx.query(clientStepsQuery, [agencyId, ids]);
    return (result.rows as Row[]).map((row) => ({
      id: row.id as string,
      agentId: text(row.assigned_agent_id),
      step: mapClientStep(clientStepRow.parse(row)),
    }));
  }

  /** The clients who joined in a month (or `all`), newest first, and how far all of that month have come. */
  async clients(
    tx: Transaction,
    agencyId: string,
    query: {
      month: string;
      filter: ClientFilter;
      came: ClientCame | null;
      agent: string | null;
      step: ClientStepName | null;
      search: ClientSearch;
      limit: number;
      offset: number;
    },
  ): Promise<{ items: PlatformClient[]; total: number; summary: PlatformClientsSummary }> {
    const { month, filter, came, agent, step, search, limit, offset } = query;
    // A step and whose turn it is are worked out in code, not kept: asked for one, every client's is worked out first.
    const waiting = filter === 'waiting';
    const known = step || waiting ? await this.steps(tx, agencyId, null) : null;
    const atStep =
      known
        ?.filter(
          (row) => (!step || row.step.step === step) && (!waiting || row.step.owner === 'you'),
        )
        .map((row) => row.id) ?? null;
    const where = {
      all: 'true',
      waiting: 'true',
      no_fee: 'fee IS NULL',
      fee_set: 'fee IS NOT NULL',
      unpaid: 'paid = 0',
      paid: 'paid > 0',
      part_paid: 'paid > 0 AND paid < fee',
      paid_up: PAID_UP,
      given: 'given > 0',
      not_given: 'given = 0',
      matched: 'matched_on IS NOT NULL',
    }[filter];
    const how = came
      ? {
          self: 'self_registered',
          office: 'NOT self_registered',
          enquiry: 'lead_source IS NOT NULL',
        }[came]
      : 'true';
    const result = await tx.query(
      `WITH ${FIRST_LEAD}, ${FEES}, ${PAID}, ${MATCHED_CLIENTS},
       listed AS (
         SELECT m.id, ${PERSON}, m.created_at, m.status, w.matched_on::text AS matched_on,
                a.id AS agent_id, a.display_name AS agent_name, ${ORIGIN} AS origin, fees.fee, coalesce(paid.paid, 0) AS paid,
                m.service_mode = 'self_service' AS self_registered,
                CASE WHEN f.client_profile_id IS NOT NULL THEN coalesce(f.source, 'direct') END AS lead_source,
                (SELECT count(*) FROM matrimony.client_candidates c
                  WHERE ${GIVEN} AND c.client_profile_id = m.id) AS given,
                (SELECT max(c.decided_at) FROM matrimony.client_candidates c
                  WHERE ${GIVEN} AND c.client_profile_id = m.id) AS last_given
           FROM matrimony.member_profiles m LEFT JOIN matched w ON w.profile_id = m.id
           LEFT JOIN first_lead f ON f.client_profile_id = m.id
           LEFT JOIN fees ON fees.profile_id = m.id LEFT JOIN paid ON paid.profile_id = m.id
           LEFT JOIN matrimony.accounts a ON a.agency_id = $1 AND a.id = m.assigned_agent_id
           ${NAMED}
          WHERE m.agency_id = $1 AND m.erased_at IS NULL AND ($2 = 'all' OR ${bdMonth('m.created_at')} = $2)
            AND ($5::text IS NULL OR coalesce(m.assigned_agent_id::text, 'none') = $5::text)
            AND ($6::uuid[] IS NULL OR m.id = ANY($6::uuid[])))
       SELECT *, count(*) OVER () AS total FROM listed WHERE ${where} AND ${how}
          AND ($7::text IS NULL OR client_name ILIKE $7::text OR member_code ILIKE $8::text
               OR client_email ILIKE $8::text OR client_phone LIKE $9::text)
        ORDER BY created_at DESC, id LIMIT $3 OFFSET $4`,
      [agencyId, month, limit, offset, agent, atStep, search.name, search.code, search.phone],
    );
    const rows = result.rows as Row[];
    const ids = rows.map((row) => row.id as string);
    const steps = new Map(
      (known ?? (await this.steps(tx, agencyId, ids))).map((row) => [row.id, row.step]),
    );
    return {
      total: num(rows[0]?.total),
      summary: await this.clientsSummary(tx, agencyId, month),
      items: rows.map((row) => ({
        id: row.id as string,
        ...personOf(row),
        agent: row.agent_id ? { id: row.agent_id as string, name: row.agent_name as string } : null,
        step: steps.get(row.id as string)!,
        joinedAt: time(row.created_at)!,
        origin: row.origin as PlatformClient['origin'],
        selfRegistered: row.self_registered === true,
        leadSource: text(row.lead_source) as LeadSource | null,
        status: row.status as string,
        matchedOn: text(row.matched_on),
        given: num(row.given),
        lastGivenAt: time(row.last_given),
        fee: row.fee === null ? null : num(row.fee),
        paid: num(row.paid),
      })),
    };
  }

  private async clientsSummary(
    tx: Transaction,
    agencyId: string,
    month: string,
  ): Promise<PlatformClientsSummary> {
    const result = await tx.query(
      `WITH ${FIRST_LEAD}, ${FEES}, ${PAID}, ${MATCHED_CLIENTS},
       joined AS (
         SELECT m.service_mode, f.client_profile_id IS NOT NULL AS asked, fees.fee, coalesce(paid.paid, 0) AS paid,
                w.profile_id IS NOT NULL AS is_matched
           FROM matrimony.member_profiles m LEFT JOIN matched w ON w.profile_id = m.id
           LEFT JOIN first_lead f ON f.client_profile_id = m.id
           LEFT JOIN fees ON fees.profile_id = m.id LEFT JOIN paid ON paid.profile_id = m.id
          WHERE m.agency_id = $1 AND m.erased_at IS NULL AND ($2 = 'all' OR ${bdMonth('m.created_at')} = $2))
       SELECT count(*) AS clients,
              count(*) FILTER (WHERE service_mode = 'self_service') AS self,
              count(*) FILTER (WHERE asked) AS enquiry,
              count(*) FILTER (WHERE fee IS NOT NULL) AS fee_set,
              count(*) FILTER (WHERE paid > 0) AS paid,
              count(*) FILTER (WHERE ${PAID_UP}) AS paid_up,
              count(*) FILTER (WHERE is_matched) AS matched,
              (SELECT count(*) FROM matrimony.website_leads l
                WHERE l.agency_id = $1 AND l.kind = 'consultation'
                  AND ($2 = 'all' OR ${bdMonth('l.created_at')} = $2)) AS leads
         FROM joined`,
      [agencyId, month],
    );
    const row = result.rows[0] as Row;
    return {
      leads: num(row.leads),
      clients: num(row.clients),
      self: num(row.self),
      enquiry: num(row.enquiry),
      feeSet: num(row.fee_set),
      paid: num(row.paid),
      paidUp: num(row.paid_up),
      matched: num(row.matched),
    };
  }

  /** The agency's team with their work and where their clients stand, busiest first. */
  async staff(tx: Transaction, agencyId: string): Promise<PlatformTeam> {
    const result = await tx.query(
      `WITH work AS (
         SELECT event ->> 'actorId' AS actor, max(created_at) AS last_work,
                max(created_at) FILTER (WHERE event ->> 'type' = 'auth.login') AS last_sign_in
           FROM matrimony.event_outbox WHERE agency_id = $1 GROUP BY 1)
       SELECT a.id, a.display_name, a.role, a.status, w.last_work, w.last_sign_in,
              (SELECT count(*) FROM matrimony.member_profiles p
                WHERE p.agency_id = $1 AND p.assigned_agent_id = a.id AND p.erased_at IS NULL) AS clients,
              (SELECT count(*) FROM matrimony.website_leads l
                WHERE l.agency_id = $1 AND l.assigned_agent_id = a.id AND l.kind = 'consultation') AS leads,
              (SELECT count(*) FROM matrimony.website_leads l
                WHERE l.agency_id = $1 AND l.assigned_agent_id = a.id AND l.kind = 'consultation'
                  AND l.first_contact_at IS NOT NULL) AS called,
              (SELECT count(*) FROM matrimony.couple_matches c
                WHERE c.agency_id = $1 AND c.matched_by = a.id AND c.undone_at IS NULL) AS matches
         FROM matrimony.accounts a LEFT JOIN work w ON w.actor = a.id::text
        WHERE a.agency_id = $1 AND a.role IN ('admin', 'agent')
        ORDER BY a.status, a.role, clients DESC, a.display_name`,
      [agencyId],
    );
    const byAgent = new Map<string | null, ClientStep[]>();
    for (const { agentId, step } of await this.steps(tx, agencyId, null))
      if (!byAgent.get(agentId)?.push(step)) byAgent.set(agentId, [step]);
    const nobodys = byAgent.get(null) ?? [];
    const staff = (result.rows as Row[]).map((row): PlatformStaff => ({
      id: row.id as string,
      name: row.display_name as string,
      role: row.role as PlatformStaff['role'],
      status: row.status as string,
      clients: num(row.clients),
      steps: stepCounts(byAgent.get(row.id as string) ?? []),
      leads: num(row.leads),
      leadsCalled: num(row.called),
      matches: num(row.matches),
      lastSignInAt: time(row.last_sign_in),
      lastWorkAt: time(row.last_work),
    }));
    return { staff, unassigned: { clients: nobodys.length, steps: stepCounts(nobodys) } };
  }

  /** The agency's event log, newest first. An enquiry is its reference. */
  async activity(
    tx: Transaction,
    agencyId: string,
    filter: {
      prefixes: readonly string[];
      who: ActivityWho;
      staffId: string | null;
      from: string | null;
      to: string | null;
    },
    limit: number,
    offset: number,
  ): Promise<PlatformActivityItem[]> {
    const roles = { staff: ['admin', 'agent'], admin: ['admin'], agent: ['agent'], everyone: null };
    const result = await tx.query(
      `WITH e AS (
         SELECT o.id, o.event ->> 'type' AS type, o.created_at, a.id AS actor_id, a.role,
                CASE WHEN a.role IN ('admin', 'agent') THEN a.display_name END AS name,
                nullif(o.event ->> 'subjectId', '')::uuid AS about
           FROM matrimony.event_outbox o
           LEFT JOIN matrimony.accounts a ON a.agency_id = $1 AND a.id::text = o.event ->> 'actorId'
          WHERE o.agency_id = $1 AND split_part(o.event ->> 'type', '.', 1) = ANY($2::text[])
            AND ($3::text[] IS NULL OR a.role = ANY($3::text[])) AND ($4::uuid IS NULL OR a.id = $4::uuid)
            AND ($5::date IS NULL OR ${bdDay('o.created_at')} >= $5::date)
            AND ($6::date IS NULL OR ${bdDay('o.created_at')} <= $6::date)
          ORDER BY o.created_at DESC, o.id DESC LIMIT $7 OFFSET $8)
       SELECT e.*, coalesce(
                (SELECT l.reference FROM matrimony.website_leads l WHERE l.agency_id = $1 AND l.id = e.about),
                (SELECT s.display_name FROM matrimony.accounts s
                  WHERE s.agency_id = $1 AND s.id = e.about AND s.role IN ('admin', 'agent'))) AS subject,
              (SELECT json_agg(c ORDER BY c.member_code) FROM (
                 SELECT ${PERSON}
                   FROM (SELECT e.about AS id
                         UNION SELECT v.id FROM matrimony.interests i
                          CROSS JOIN LATERAL (VALUES (i.sender_profile_id), (i.recipient_profile_id)) v(id)
                          WHERE i.agency_id = $1 AND (i.id = e.about OR i.id = (
                            SELECT g.interest_id FROM matrimony.meetings g WHERE g.agency_id = $1 AND g.id = e.about))
                         UNION SELECT v.id FROM matrimony.couple_matches c
                          CROSS JOIN LATERAL (VALUES (c.profile_a), (c.profile_b)) v(id)
                          WHERE c.agency_id = $1 AND c.id = e.about
                         UNION SELECT s.profile_id FROM matrimony.match_request_sides s WHERE s.agency_id = $1 AND s.request_id = e.about
                         UNION SELECT v.id FROM matrimony.chat_conversations h
                          CROSS JOIN LATERAL (VALUES (h.profile_a), (h.profile_b)) v(id)
                          WHERE h.agency_id = $1 AND h.id = e.about
                         UNION SELECT p.profile_id FROM matrimony.client_payments p WHERE p.agency_id = $1 AND p.id = e.about
                         UNION SELECT p.profile_id FROM matrimony.payment_requests p WHERE p.agency_id = $1 AND p.id = e.about
                         UNION SELECT r.profile_id FROM matrimony.payment_claims q
                           JOIN matrimony.payment_requests r ON r.agency_id = $1 AND r.id = q.request_id
                          WHERE q.agency_id = $1 AND q.id = e.about
                         UNION SELECT n.profile_id FROM matrimony.client_notes n WHERE n.agency_id = $1 AND n.id = e.about
                         UNION SELECT u.profile_id FROM matrimony.profile_guardians u WHERE u.agency_id = $1 AND u.id = e.about
                         UNION SELECT f.profile_id FROM matrimony.profile_verifications f WHERE f.agency_id = $1 AND f.id = e.about
                        ) who JOIN matrimony.member_profiles m ON m.agency_id = $1 AND m.id = who.id
                   ${NAMED}) c) AS clients
         FROM e ORDER BY e.created_at DESC, e.id DESC`,
      [
        agencyId,
        filter.prefixes,
        roles[filter.staffId ? 'everyone' : filter.who],
        filter.staffId,
        filter.from,
        filter.to,
        limit,
        offset,
      ],
    );
    return (result.rows as Row[]).map((row) => ({
      id: row.id as string,
      type: row.type as string,
      at: time(row.created_at)!,
      actor: row.role
        ? { id: row.actor_id as string, name: text(row.name), role: row.role as string }
        : null,
      clients: ((row.clients as Row[] | null) ?? []).map(personOf),
      subject: text(row.subject),
    }));
  }

  // ---- what the agency paid us ----------------------------------------------------------------
  /** Every line, newest first, cancelled ones too. Needs a platform transaction. */
  async settlements(tx: Transaction, agencyId: string): Promise<PlatformSettlement[]> {
    const result = await tx.query(
      `SELECT s.id, s.amount, s.paid_on::text AS paid_on, s.method, s.reference, s.note, s.created_at, r.display_name AS by,
              s.cancelled_at, s.cancel_reason, c.display_name AS cancelled_by
         FROM matrimony.platform_settlements s
         JOIN matrimony.platform_operators r ON r.id = s.recorded_by
         LEFT JOIN matrimony.platform_operators c ON c.id = s.cancelled_by
        WHERE s.agency_id = $1 ORDER BY s.paid_on DESC, s.created_at DESC, s.id`,
      [agencyId],
    );
    return (result.rows as Row[]).map((row) => ({
      id: row.id as string,
      amount: num(row.amount),
      paidOn: row.paid_on as string,
      method: row.method as PlatformSettlement['method'],
      reference: text(row.reference),
      note: text(row.note),
      recordedBy: row.by as string,
      recordedAt: time(row.created_at)!,
      cancelled: row.cancelled_at
        ? {
            at: time(row.cancelled_at)!,
            by: row.cancelled_by as string,
            reason: row.cancel_reason as string,
          }
        : null,
    }));
  }
  async addSettlement(
    tx: Transaction,
    agencyId: string,
    operatorId: string,
    input: SettlementInput,
  ) {
    await tx.query(
      `INSERT INTO matrimony.platform_settlements (agency_id, amount, paid_on, method, reference, note, recorded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [agencyId, input.amount, input.paidOn, input.method, input.reference, input.note, operatorId],
    );
  }
  /** The amount taken out again, or null when there is no such standing line. */
  async cancelSettlement(
    tx: Transaction,
    agencyId: string,
    operatorId: string,
    id: string,
    reason: string,
  ) {
    const result = await tx.query(
      `UPDATE matrimony.platform_settlements SET cancelled_at = now(), cancelled_by = $3, cancel_reason = $4
        WHERE agency_id = $1 AND id = $2 AND cancelled_at IS NULL RETURNING amount`,
      [agencyId, id, operatorId, reason],
    );
    return result.rowCount === 1 ? num((result.rows[0] as Row).amount) : null;
  }
}
