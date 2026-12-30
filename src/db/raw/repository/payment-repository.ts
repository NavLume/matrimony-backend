import type {
  AmountChange,
  InvoiceType,
  PaymentMethod,
  PaymentRow,
  AgreementStage,
  PaymentStage,
  PaymentRequest,
  PaymentClaim,
  ReceivedPaymentInput,
  ClaimInput,
  ClaimReceipt,
  ClaimDecision,
  StaffPaymentClaim,
  BankChoice,
  ReceivingBank,
  ReceivingWallets,
} from '../../../bo/payment.js';
import type { AskRow } from '../../../bo/payment-ask.js';
import {
  isWallet,
  NO_WALLETS,
  receivingBanksSchema,
  receivingWalletsSchema,
} from '../../../bo/payment.js';
import type { Transaction } from '../../config/database.js';
import { startWaitingPackageSql } from '../query/client-package.js';

export interface PaymentProfile {
  id: string;
  memberCode: string;
  fullName: string;
  assignedAgentId: string | null;
  ownerAccountId: string | null;
  serviceMode: 'assisted' | 'self_service';
  status: string;
}

type Row = Record<string, unknown>;

const PAYMENT_COLUMNS = `p.id, p.stage, p.amount::bigint AS amount, to_char(p.paid_on, 'YYYY-MM-DD') AS paid_on,
       p.method, p.reference, p.note, p.created_at, p.invoice_name, p.invoice_mime, p.invoice_size,
       p.voided_at, p.void_reason, p.interest_id, a.display_name AS received_by_name,
       o.member_code AS other_code, o.full_name AS other_name, p.receipt_no, r.reference_code,
       q.sender_number, q.paid_to,
       (SELECT fi.name FROM matrimony.fee_instalments fi
         WHERE fi.agency_id = r.agency_id AND fi.id = r.instalment_id) AS instalment_name`;

const PAYMENT_JOINS = `FROM matrimony.client_payments p
  JOIN matrimony.accounts a ON a.agency_id = p.agency_id AND a.id = p.received_by
  LEFT JOIN matrimony.payment_requests r ON (r.agency_id, r.id) = (p.agency_id, p.request_id)
  LEFT JOIN matrimony.payment_claims q ON (q.agency_id, q.id) = (p.agency_id, p.claim_id)
  LEFT JOIN matrimony.interests i ON i.agency_id = p.agency_id AND i.id = p.interest_id
  LEFT JOIN matrimony.member_profiles o ON o.agency_id = p.agency_id
        AND o.id = CASE WHEN i.sender_profile_id = p.profile_id THEN i.recipient_profile_id ELSE i.sender_profile_id END`;

const CLAIM_COLUMNS = `c.id, c.request_id, c.status, c.method, c.claimed_amount,
    to_char(c.paid_on, 'YYYY-MM-DD') AS paid_on, c.txn_ref, c.sender_number, c.paid_to, c.receipt_key,
    c.receipt_mime, c.receipt_size, c.submission_id, c.submitted_at, c.updated_at, c.decision_note`;
const claimRow = (row: Row): PaymentClaim => ({
  id: row.id as string,
  requestId: row.request_id as string,
  status: row.status as PaymentClaim['status'],
  method: row.method as PaymentClaim['method'],
  amount: Number(row.claimed_amount),
  paidOn: row.paid_on as string,
  txnRef: row.txn_ref as string | null,
  senderNumber: (row.sender_number as string | null) ?? null,
  paidTo: (row.paid_to as BankChoice | null) ?? null,
  receipt: { mime: row.receipt_mime as InvoiceType, size: row.receipt_size as number },
  submissionId: row.submission_id as string,
  submittedAt: (row.submitted_at as Date).toISOString(),
  updatedAt: (row.updated_at as Date).toISOString(),
  ...(row.decision_note ? { decisionNote: row.decision_note as string } : {}),
});

const paymentRow = (row: Row): PaymentRow => ({
  id: row.id as string,
  stage: row.stage as PaymentStage,
  amount: Number(row.amount),
  paidOn: row.paid_on as string,
  method: row.method as PaymentMethod,
  reference: (row.reference as string | null) ?? null,
  ...(row.sender_number ? { senderNumber: row.sender_number as string } : {}),
  ...(row.paid_to ? { paidTo: row.paid_to as BankChoice } : {}),
  note: (row.note as string | null) ?? null,
  connection: row.interest_id
    ? {
        id: row.interest_id as string,
        memberCode: (row.other_code as string | null) ?? '',
        fullName: (row.other_name as string | null) ?? '',
      }
    : null,
  receivedBy: row.received_by_name as string,
  createdAt: (row.created_at as Date).toISOString(),
  invoice: row.invoice_name
    ? {
        name: row.invoice_name as string,
        mime: row.invoice_mime as InvoiceType,
        size: row.invoice_size as number,
      }
    : null,
  voided: row.voided_at
    ? { at: (row.voided_at as Date).toISOString(), reason: row.void_reason as string }
    : null,
  amountChanges: [],
  ...(row.instalment_name ? { instalment: row.instalment_name as string } : {}),
  ...(row.receipt_no
    ? {
        receipt: {
          number: `R-${String(row.receipt_no).padStart(6, '0')}`,
          referenceCode: row.reference_code as string,
        },
      }
    : {}),
});

/** A bank or wallet reference as the unique index `bank_credits_reference` compares it. */
const plainRef = (column: string) => `lower(regexp_replace(${column}, '[[:space:]-]+', '', 'g'))`;

const CLAIM_PROFILE_JOINS = `FROM matrimony.payment_claims c
  JOIN matrimony.payment_requests r ON (r.agency_id, r.id) = (c.agency_id, c.request_id)
  JOIN matrimony.member_profiles p ON (p.agency_id, p.id) = (r.agency_id, r.profile_id)`;
const VISIBLE_PENDING = `WHERE c.agency_id = $1 AND c.status = 'pending' AND r.status = 'claimed'
  AND p.erased_at IS NULL AND ($2::uuid IS NULL OR p.assigned_agent_id = $2)`;

/** What an ask stores (a `fee_instalments` row). */
export interface InstalmentFields {
  position: number;
  name: string;
  amount: number;
  dueOn: string | null;
  beforeMatch: boolean;
}

export class PaymentRepository {
  async profileById(tx: Transaction, agencyId: string, profileId: string, lock = false) {
    const result = await tx.query(
      `SELECT id, member_code, full_name, assigned_agent_id, owner_account_id, service_mode, status
         FROM matrimony.member_profiles WHERE agency_id = $1 AND id = $2
         ${lock ? 'AND erased_at IS NULL FOR UPDATE' : ''}`,
      [agencyId, profileId],
    );
    return this.profile(result.rows[0]);
  }

  async ownProfile(tx: Transaction, agencyId: string, accountId: string, lock = false) {
    const result = await tx.query(
      `SELECT id, member_code, full_name, assigned_agent_id, owner_account_id, service_mode, status
         FROM matrimony.member_profiles WHERE agency_id = $1 AND owner_account_id = $2
           AND erased_at IS NULL ${lock ? 'FOR UPDATE' : ''}`,
      [agencyId, accountId],
    );
    return this.profile(result.rows[0]);
  }

  private profile(row: Row | undefined): PaymentProfile | null {
    return row
      ? {
          id: row.id as string,
          memberCode: row.member_code as string,
          fullName: row.full_name as string,
          assignedAgentId: (row.assigned_agent_id as string | null) ?? null,
          ownerAccountId: (row.owner_account_id as string | null) ?? null,
          serviceMode: row.service_mode as PaymentProfile['serviceMode'],
          status: row.status as string,
        }
      : null;
  }

  async agreements(tx: Transaction, agencyId: string, profileId: string) {
    const result = await tx.query(
      `SELECT stage, amount::bigint AS amount FROM matrimony.client_agreements
        WHERE agency_id = $1 AND profile_id = $2`,
      [agencyId, profileId],
    );
    return new Map(
      (result.rows as Row[]).map((row) => [row.stage as AgreementStage, Number(row.amount)]),
    );
  }

  async setAgreement(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    stage: AgreementStage,
    amount: number,
    by: string,
  ) {
    await tx.query(
      `INSERT INTO matrimony.client_agreements (agency_id, profile_id, stage, amount, set_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (agency_id, profile_id, stage) DO UPDATE
         SET amount = EXCLUDED.amount, set_by = EXCLUDED.set_by, updated_at = now()`,
      [agencyId, profileId, stage, amount, by],
    );
  }

  /**
   * Starts the client's membership package when it is still waiting for a fee (migration 106): the period begins the
   * day the total fee is set. A package already started is left alone.
   */
  async startWaitingPackage(tx: Transaction, agencyId: string, profileId: string, at: Date) {
    await tx.query(startWaitingPackageSql, [agencyId, profileId, at]);
  }

  async requests(tx: Transaction, agencyId: string, profileId: string): Promise<PaymentRequest[]> {
    const result = await tx.query(
      `SELECT q.id, q.stage, q.amount, q.status, q.reference_code, q.created_at, q.instalment_id, i.name
         FROM matrimony.payment_requests q
         LEFT JOIN matrimony.fee_instalments i ON (i.agency_id, i.id) = (q.agency_id, q.instalment_id)
        WHERE q.agency_id = $1 AND q.profile_id = $2 ORDER BY q.created_at DESC, q.id`,
      [agencyId, profileId],
    );
    return result.rows.map((row) => ({
      id: row.id as string,
      stage: row.stage as PaymentStage,
      instalmentId: (row.instalment_id as string | null) ?? null,
      name: (row.name as string | null) ?? null,
      amount: Number(row.amount),
      status: row.status as PaymentRequest['status'],
      referenceCode: row.reference_code as string,
      createdAt: (row.created_at as Date).toISOString(),
    }));
  }

  async claims(tx: Transaction, agencyId: string, profileId: string): Promise<PaymentClaim[]> {
    const result = await tx.query(
      `SELECT ${CLAIM_COLUMNS} FROM matrimony.payment_claims c
        JOIN matrimony.payment_requests r ON (r.agency_id, r.id) = (c.agency_id, c.request_id)
       WHERE r.agency_id = $1 AND r.profile_id = $2 AND c.status <> 'erased' AND c.receipt_key IS NOT NULL
       ORDER BY c.submitted_at DESC, c.id`,
      [agencyId, profileId],
    );
    return result.rows.map(claimRow);
  }

  async claimReceipt(tx: Transaction, agencyId: string, profileId: string, claimId: string) {
    const result = await tx.query(
      `SELECT ${CLAIM_COLUMNS} FROM matrimony.payment_claims c
        JOIN matrimony.payment_requests r ON (r.agency_id, r.id) = (c.agency_id, c.request_id)
       WHERE r.agency_id = $1 AND r.profile_id = $2 AND c.id = $3 AND c.receipt_key IS NOT NULL`,
      [agencyId, profileId, claimId],
    );
    const row = result.rows[0];
    return row ? { claim: claimRow(row), key: row.receipt_key as string } : null;
  }

  async pendingClaims(
    tx: Transaction,
    agencyId: string,
    assignedTo: string | null,
    offset: number,
  ): Promise<StaffPaymentClaim[]> {
    const result = await tx.query(
      `SELECT ${CLAIM_COLUMNS}, r.stage, r.amount AS requested_amount, r.reference_code,
              r.created_at AS request_created_at, p.id AS profile_id, p.full_name, p.member_code,
              r.instalment_id, (SELECT fi.name FROM matrimony.fee_instalments fi
                                 WHERE fi.agency_id = r.agency_id AND fi.id = r.instalment_id) AS instalment_name,
              (EXISTS (SELECT 1 FROM matrimony.bank_credits b
                        WHERE b.agency_id = c.agency_id AND b.bank_ref IS NOT NULL AND b.released_at IS NULL
                          AND ${plainRef('b.bank_ref')} = ${plainRef('c.txn_ref')})
               OR EXISTS (SELECT 1 FROM matrimony.payment_claims o
                           WHERE o.agency_id = c.agency_id AND o.id <> c.id AND o.status = 'pending'
                             AND ${plainRef('o.txn_ref')} = ${plainRef('c.txn_ref')})) AS txn_ref_used
         ${CLAIM_PROFILE_JOINS} ${VISIBLE_PENDING}
        ORDER BY c.submitted_at, c.id LIMIT 50 OFFSET $3`,
      [agencyId, assignedTo, offset],
    );
    return result.rows.map((row) => ({
      claim: claimRow(row),
      txnRefUsed: row.txn_ref_used === true,
      request: {
        id: row.request_id as string,
        stage: row.stage as PaymentStage,
        instalmentId: (row.instalment_id as string | null) ?? null,
        name: (row.instalment_name as string | null) ?? null,
        status: 'claimed',
        amount: Number(row.requested_amount),
        referenceCode: row.reference_code as string,
        createdAt: (row.request_created_at as Date).toISOString(),
      },
      profile: {
        id: row.profile_id as string,
        fullName: row.full_name as string,
        memberCode: row.member_code as string,
      },
    }));
  }

  async pendingClaimCount(tx: Transaction, agencyId: string, assignedTo: string | null) {
    const result = await tx.query(
      `SELECT count(*)::integer AS count ${CLAIM_PROFILE_JOINS} ${VISIBLE_PENDING}`,
      [agencyId, assignedTo],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async claimProfileId(tx: Transaction, agencyId: string, claimId: string) {
    const result = await tx.query(
      `SELECT r.profile_id FROM matrimony.payment_claims c
        JOIN matrimony.payment_requests r ON (r.agency_id, r.id) = (c.agency_id, c.request_id)
       WHERE c.agency_id = $1 AND c.id = $2`,
      [agencyId, claimId],
    );
    return (result.rows[0]?.profile_id as string | undefined) ?? null;
  }

  async decideClaim(
    tx: Transaction,
    agencyId: string,
    claim: PaymentClaim,
    decision: ClaimDecision,
    by: string,
  ) {
    const result = await tx.query(
      `UPDATE matrimony.payment_claims SET status = $4, decided_by = $5, decided_at = now(), decision_note = $6, updated_at = now()
       WHERE agency_id = $1 AND id = $2 AND submission_id = $3 AND status = 'pending' RETURNING id`,
      [
        agencyId,
        claim.id,
        decision.submissionId,
        decision.kind === 'confirm' ? 'confirmed' : 'rejected',
        by,
        decision.kind === 'reject' ? decision.reason : null,
      ],
    );
    if (!result.rows.length) return false;
    const request = await tx.query(
      `UPDATE matrimony.payment_requests SET status = $3
        WHERE agency_id = $1 AND id = $2 AND status = 'claimed' RETURNING id`,
      [agencyId, claim.requestId, decision.kind === 'confirm' ? 'confirmed' : 'open'],
    );
    return request.rows.length > 0;
  }

  async confirmPayment(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    request: PaymentRequest,
    claim: PaymentClaim,
    by: string,
    input: Extract<ClaimDecision, { kind: 'confirm' }>,
  ) {
    // A wallet payment always carries its transaction ID, so the same one cannot confirm two payments.
    const walletRef = isWallet(claim.method) ? (input.bankRef ?? claim.txnRef) : null;
    const credit = await tx.query(
      `INSERT INTO matrimony.bank_credits (agency_id, source, bank_ref, credited_at, amount)
       VALUES ($1, 'manual', $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id`,
      [agencyId, input.bankRef ?? walletRef, input.creditedOn ?? null, input.amount],
    );
    const creditId = credit.rows[0]?.id as string | undefined;
    if (!creditId) return null;
    const number = await tx.query(
      `INSERT INTO matrimony.payment_receipt_counters AS counter (agency_id, last_no) VALUES ($1, 1)
       ON CONFLICT (agency_id) DO UPDATE SET last_no = counter.last_no + 1 RETURNING last_no`,
      [agencyId],
    );
    const payment = await tx.query(
      `INSERT INTO matrimony.client_payments (agency_id, profile_id, stage, amount, paid_on, method, received_by,
         request_id, claim_id, bank_credit_id, verification, verified_by, receipt_no, reference)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'manual', $7, $11, $12) RETURNING id`,
      [
        agencyId,
        profileId,
        request.stage,
        input.amount,
        claim.paidOn,
        claim.method === 'bank_transfer' ? 'bank' : claim.method,
        by,
        request.id,
        claim.id,
        creditId,
        number.rows[0]!.last_no,
        walletRef,
      ],
    );
    const paymentId = payment.rows[0]!.id as string;
    await tx.query(
      'UPDATE matrimony.bank_credits SET payment_id = $3 WHERE agency_id = $1 AND id = $2',
      [agencyId, creditId, paymentId],
    );
    return paymentId;
  }

  async notifyClaimDecision(
    tx: Transaction,
    agencyId: string,
    profile: PaymentProfile,
    claimId: string,
    confirmed: boolean,
  ) {
    const template = confirmed ? 'payment.claim_confirmed' : 'payment.claim_rejected';
    await tx.query(
      `INSERT INTO matrimony.notifications (agency_id, recipient_account_id, event_key, template_key, payload)
       SELECT $1, a.id, $2::text || ':' || $3::text, $2, jsonb_build_object('forProfileId', $4::text)
         FROM matrimony.accounts a WHERE a.agency_id = $1 AND a.status = 'active'
          AND (a.id = $5::uuid OR ($7::boolean AND (a.id = $6::uuid OR a.role = 'admin')))
       ON CONFLICT DO NOTHING`,
      [
        agencyId,
        template,
        claimId,
        profile.id,
        profile.ownerAccountId,
        profile.assignedAgentId,
        confirmed,
      ],
    );
  }

  async saveClaim(
    tx: Transaction,
    agencyId: string,
    requestId: string,
    memberId: string,
    submittedRole: 'member' | 'agent' | 'admin',
    input: ClaimInput & { amount: number; paidOn: string; paidTo: BankChoice | null },
    receipt: ClaimReceipt,
  ): Promise<PaymentClaim> {
    const result = await tx.query(
      `INSERT INTO matrimony.payment_claims AS c
         (agency_id, request_id, submitted_by, submitted_role, method, claimed_amount, paid_on,
          txn_ref, receipt_key, receipt_mime, receipt_size, submission_id, sender_number, paid_to)
       VALUES ($1, $2, $3, $12, $4, $5, $6, $7, $8, $9, $10, $11, $13, $14)
       ON CONFLICT (agency_id, request_id) WHERE status = 'pending' DO UPDATE
         SET method = EXCLUDED.method, claimed_amount = EXCLUDED.claimed_amount, paid_on = EXCLUDED.paid_on,
             txn_ref = EXCLUDED.txn_ref, sender_number = EXCLUDED.sender_number, paid_to = EXCLUDED.paid_to,
             receipt_key = EXCLUDED.receipt_key, receipt_mime = EXCLUDED.receipt_mime,
             submitted_by = EXCLUDED.submitted_by, submitted_role = EXCLUDED.submitted_role,
             receipt_size = EXCLUDED.receipt_size, submission_id = EXCLUDED.submission_id, updated_at = now()
       RETURNING ${CLAIM_COLUMNS}`,
      [
        agencyId,
        requestId,
        memberId,
        input.method,
        input.amount,
        input.paidOn,
        input.txnRef ?? null,
        receipt.key,
        receipt.mime,
        receipt.size,
        input.submissionId,
        submittedRole,
        input.senderNumber ?? null,
        input.paidTo,
      ],
    );
    return claimRow(result.rows[0]!);
  }

  async markClaimed(tx: Transaction, agencyId: string, requestId: string) {
    const result = await tx.query(
      `UPDATE matrimony.payment_requests SET status = 'claimed'
        WHERE agency_id = $1 AND id = $2 AND status = 'open' RETURNING id`,
      [agencyId, requestId],
    );
    return result.rows.length > 0;
  }

  async isClaimReceiptCurrent(tx: Transaction, agencyId: string, key: string) {
    const result = await tx.query(
      'SELECT 1 FROM matrimony.payment_claims WHERE agency_id = $1 AND receipt_key = $2',
      [agencyId, key],
    );
    return result.rows.length > 0;
  }

  async notifyClaim(
    tx: Transaction,
    agencyId: string,
    profile: PaymentProfile,
    claim: PaymentClaim,
  ) {
    await tx.query(
      `INSERT INTO matrimony.notifications (agency_id, recipient_account_id, event_key, template_key, payload)
       SELECT $1, a.id, 'payment.claim_received:' || $3::text, 'payment.claim_received',
              jsonb_build_object('forProfileId', $4::text)
         FROM matrimony.accounts a WHERE a.agency_id = $1 AND a.status = 'active'
          AND (a.id = $2::uuid OR ($2::uuid IS NULL AND a.role = 'admin'))
       ON CONFLICT DO NOTHING`,
      [agencyId, profile.assignedAgentId, claim.id, profile.id],
    );
  }

  async agencyAppCode(tx: Transaction, agencyId: string): Promise<string | null> {
    const result = await tx.query('SELECT app_code FROM matrimony.agencies WHERE id = $1', [
      agencyId,
    ]);
    return (result.rows[0]?.app_code as string | null) ?? null;
  }

  async createRequest(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    amount: number,
    reference: string,
    by: string,
    stage: PaymentStage = 'registration',
    instalmentId: string | null = null,
  ) {
    const result = await tx.query(
      `INSERT INTO matrimony.payment_requests
         (agency_id, profile_id, stage, amount, reference_code, created_by, instalment_id)
       VALUES ($1, $2, $6, $3, $4, $5, $7)
       ON CONFLICT (agency_id, reference_code) DO NOTHING RETURNING id`,
      [agencyId, profileId, amount, reference, by, stage, instalmentId],
    );
    return (result.rows[0]?.id as string | undefined) ?? null;
  }

  /** The client's asks in order (removed ones left out). */
  async instalments(tx: Transaction, agencyId: string, profileId: string): Promise<AskRow[]> {
    const result = await tx.query(
      `SELECT id, position, name, amount::bigint AS amount, to_char(due_on, 'YYYY-MM-DD') AS due_on,
              before_match, created_at
         FROM matrimony.fee_instalments
        WHERE agency_id = $1 AND profile_id = $2 AND removed_at IS NULL
        ORDER BY position, created_at, id`,
      [agencyId, profileId],
    );
    return result.rows.map((row) => ({
      id: row.id as string,
      position: Number(row.position),
      name: row.name as string,
      amount: Number(row.amount),
      dueOn: (row.due_on as string | null) ?? null,
      beforeMatch: row.before_match === true,
      createdAt: (row.created_at as Date).toISOString(),
    }));
  }

  /** Numbers the client's asks 1, 2, 3 again in their order, after one was removed. */
  async renumberInstalments(tx: Transaction, agencyId: string, profileId: string) {
    await tx.query(
      `WITH numbered AS (
         SELECT id, row_number() OVER (ORDER BY position, created_at, id) AS next
           FROM matrimony.fee_instalments
          WHERE agency_id = $1 AND profile_id = $2 AND removed_at IS NULL
       )
       UPDATE matrimony.fee_instalments i SET position = n.next
         FROM numbered n
        WHERE i.agency_id = $1 AND i.id = n.id AND i.position <> n.next`,
      [agencyId, profileId],
    );
  }

  /** Whether the client has a recorded match that was not undone (an ask made now is "after the match"). */
  async hasStandingMatch(tx: Transaction, agencyId: string, profileId: string) {
    const result = await tx.query(
      `SELECT 1 FROM matrimony.couple_matches
        WHERE agency_id = $1 AND undone_at IS NULL AND (profile_a = $2 OR profile_b = $2) LIMIT 1`,
      [agencyId, profileId],
    );
    return result.rows.length > 0;
  }

  /** Takes a derived agreement away (the first ask was cancelled). */
  async deleteAgreement(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    stage: AgreementStage,
  ) {
    await tx.query(
      'DELETE FROM matrimony.client_agreements WHERE agency_id = $1 AND profile_id = $2 AND stage = $3',
      [agencyId, profileId, stage],
    );
  }

  async insertInstalment(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    item: InstalmentFields,
    by: string,
  ): Promise<string> {
    const result = await tx.query(
      `INSERT INTO matrimony.fee_instalments
         (agency_id, profile_id, position, name, amount, due_on, before_match, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        agencyId,
        profileId,
        item.position,
        item.name,
        item.amount,
        item.dueOn,
        item.beforeMatch,
        by,
      ],
    );
    return result.rows[0]!.id as string;
  }

  async updateInstalment(
    tx: Transaction,
    agencyId: string,
    id: string,
    item: InstalmentFields,
    by: string,
  ) {
    await tx.query(
      `UPDATE matrimony.fee_instalments
          SET position = $3, name = $4, amount = $5, due_on = $6, before_match = $8,
              updated_by = $7, updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL
          AND (position, name, amount, due_on, before_match)
              IS DISTINCT FROM ($3::smallint, $4, $5::bigint, $6::date, $8::boolean)`,
      [agencyId, id, item.position, item.name, item.amount, item.dueOn, by, item.beforeMatch],
    );
  }

  async removeInstalment(tx: Transaction, agencyId: string, id: string, by: string) {
    await tx.query(
      `UPDATE matrimony.fee_instalments SET removed_at = now(), updated_by = $3, updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [agencyId, id, by],
    );
  }

  /** The status predicate also protects against a claim arriving while the amount is being changed. */
  async changeOpenRequest(
    tx: Transaction,
    agencyId: string,
    requestId: string,
    amount: number,
    by: string,
  ) {
    const result = await tx.query(
      `UPDATE matrimony.payment_requests
          SET amount = CASE WHEN $3::bigint = 0 THEN amount ELSE $3 END,
              status = CASE WHEN $3 = 0 THEN 'cancelled' ELSE status END,
              cancelled_by = CASE WHEN $3 = 0 THEN $4::uuid ELSE NULL END,
              cancel_reason = CASE WHEN $3 = 0 THEN 'fee_plan_zero' ELSE NULL END
        WHERE agency_id = $1 AND id = $2 AND status = 'open' RETURNING id`,
      [agencyId, requestId, amount, by],
    );
    return result.rows.length > 0;
  }

  /** Closes an open window, with why. False when it is not open any more (reported, paid or closed). */
  async cancelOpenRequest(
    tx: Transaction,
    agencyId: string,
    requestId: string,
    by: string,
    reason: string,
  ) {
    const result = await tx.query(
      `UPDATE matrimony.payment_requests SET status = 'cancelled', cancelled_by = $3, cancel_reason = $4
        WHERE agency_id = $1 AND id = $2 AND status = 'open' RETURNING id`,
      [agencyId, requestId, by, reason],
    );
    return result.rows.length > 0;
  }

  async receivingAccount(tx: Transaction, agencyId: string, lock = false) {
    const result = await tx.query(
      `SELECT banks, qr_key, wallets FROM matrimony.payment_receiving_accounts WHERE agency_id = $1${lock ? ' FOR UPDATE' : ''}`,
      [agencyId],
    );
    const saved = receivingBanksSchema.safeParse({ banks: result.rows[0]?.banks });
    const wallets = receivingWalletsSchema.safeParse(result.rows[0]?.wallets);
    return {
      banks: saved.success ? saved.data.banks : [],
      wallets: wallets.success ? wallets.data : NO_WALLETS,
      qrKey: (result.rows[0]?.qr_key as string | null) ?? null,
    };
  }

  async setReceivingBanks(tx: Transaction, agencyId: string, banks: readonly ReceivingBank[]) {
    await tx.query(
      `INSERT INTO matrimony.payment_receiving_accounts (agency_id, banks) VALUES ($1, $2)
       ON CONFLICT (agency_id) DO UPDATE SET banks = EXCLUDED.banks`,
      [agencyId, JSON.stringify(banks)],
    );
  }

  async setReceivingWallets(tx: Transaction, agencyId: string, wallets: ReceivingWallets) {
    await tx.query(
      `INSERT INTO matrimony.payment_receiving_accounts (agency_id, wallets) VALUES ($1, $2)
       ON CONFLICT (agency_id) DO UPDATE SET wallets = EXCLUDED.wallets`,
      [agencyId, wallets],
    );
  }

  async swapReceivingQr(tx: Transaction, agencyId: string, qrKey: string | null) {
    await tx.query(
      `INSERT INTO matrimony.payment_receiving_accounts (agency_id) VALUES ($1) ON CONFLICT DO NOTHING`,
      [agencyId],
    );
    const current = await this.receivingAccount(tx, agencyId, true);
    if (current.qrKey !== qrKey) {
      await tx.query(
        'UPDATE matrimony.payment_receiving_accounts SET qr_key = $2 WHERE agency_id = $1',
        [agencyId, qrKey],
      );
    }
    return current.qrKey;
  }

  async payments(tx: Transaction, agencyId: string, profileId: string) {
    const result = await tx.query(
      `SELECT ${PAYMENT_COLUMNS} ${PAYMENT_JOINS}
        WHERE p.agency_id = $1 AND p.profile_id = $2
        ORDER BY p.paid_on DESC, p.created_at DESC, p.id`,
      [agencyId, profileId],
    );
    const payments = (result.rows as Row[]).map(paymentRow);
    if (payments.length === 0) return payments;
    const changes = await tx.query(
      `SELECT c.payment_id, c.old_amount::bigint AS old_amount, c.new_amount::bigint AS new_amount,
              c.reason, c.changed_at, a.display_name
         FROM matrimony.payment_amount_changes c
         JOIN matrimony.accounts a ON a.agency_id = c.agency_id AND a.id = c.changed_by
        WHERE c.agency_id = $1 AND c.payment_id = ANY($2::uuid[])
        ORDER BY c.changed_at, c.id`,
      [agencyId, payments.map((p) => p.id)],
    );
    for (const row of changes.rows as Row[]) {
      const change: AmountChange = {
        from: Number(row.old_amount),
        to: Number(row.new_amount),
        reason: row.reason as string,
        at: (row.changed_at as Date).toISOString(),
        by: row.display_name as string,
      };
      payments.find((p) => p.id === row.payment_id)?.amountChanges.push(change);
    }
    return payments;
  }

  async payment(tx: Transaction, agencyId: string, profileId: string, id: string) {
    const result = await tx.query(
      `SELECT ${PAYMENT_COLUMNS}, p.invoice_key ${PAYMENT_JOINS}
        WHERE p.agency_id = $1 AND p.profile_id = $2 AND p.id = $3`,
      [agencyId, profileId, id],
    );
    const row = result.rows[0] as Row | undefined;
    return row
      ? { row: paymentRow(row), invoiceKey: (row.invoice_key as string | null) ?? null }
      : null;
  }

  /** Whether the proposal is accepted and one of its two sides is this profile. */
  async acceptedFor(tx: Transaction, agencyId: string, profileId: string, interestId: string) {
    const result = await tx.query(
      `SELECT 1 FROM matrimony.interests
        WHERE agency_id = $1 AND id = $2 AND status = 'accepted'
          AND (sender_profile_id = $3 OR recipient_profile_id = $3)`,
      [agencyId, interestId, profileId],
    );
    return result.rows.length > 0;
  }

  async insertPayment(
    tx: Transaction,
    agencyId: string,
    input: {
      id: string;
      profileId: string;
      stage: PaymentStage;
      amount: number;
      paidOn: string;
      method: PaymentMethod;
      reference: string | null;
      note: string | null;
      interestId: string | null;
      receivedBy: string;
    },
  ) {
    await tx.query(
      `INSERT INTO matrimony.client_payments
         (agency_id, id, profile_id, stage, amount, paid_on, method, reference, note, interest_id, received_by)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, $10, $11)`,
      [
        agencyId,
        input.id,
        input.profileId,
        input.stage,
        input.amount,
        input.paidOn,
        input.method,
        input.reference,
        input.note,
        input.interestId,
        input.receivedBy,
      ],
    );
  }

  /** Attaches the file, once. False when the payment already has one. */
  async setInvoice(
    tx: Transaction,
    agencyId: string,
    id: string,
    file: { key: string; name: string; mime: InvoiceType; size: number },
  ) {
    const result = await tx.query(
      `UPDATE matrimony.client_payments
          SET invoice_key = $3, invoice_name = $4, invoice_mime = $5, invoice_size = $6
        WHERE agency_id = $1 AND id = $2 AND invoice_key IS NULL AND voided_at IS NULL
        RETURNING id`,
      [agencyId, id, file.key, file.name, file.mime, file.size],
    );
    return result.rows.length > 0;
  }

  /**
   * Deletes a payment and the history of its amount, keeping a short record of what was deleted and why (migration
   * 053). Returns the invoice's file key (null when there was none) so the file can be deleted too, or undefined
   * when there is no such payment for that client.
   */
  async deletePayment(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    id: string,
    by: string,
    reason: string,
  ): Promise<{ invoiceKey: string | null } | undefined> {
    const result = await tx.query(
      'SELECT deleted_invoice_key FROM matrimony.delete_payment($1, $2, $3, $4, $5)',
      [agencyId, profileId, id, by, reason],
    );
    const row = result.rows[0] as { deleted_invoice_key: string | null } | undefined;
    return row ? { invoiceKey: row.deleted_invoice_key } : undefined;
  }

  /**
   * Reverses a payment made through the payment flow: the row stays, marked cancelled with the reason, and the
   * request it settled is opened again (or closed, for a refund). Returns the request, or null when the payment is
   * missing, was not made through the flow, or is already reversed.
   */
  async reversePayment(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    paymentId: string,
    by: string,
    reason: string,
    refund: boolean,
  ) {
    const result = await tx.query(
      `UPDATE matrimony.client_payments
          SET voided_at = now(), voided_by = $4, void_reason = $5
        WHERE agency_id = $1 AND profile_id = $2 AND id = $3 AND voided_at IS NULL AND request_id IS NOT NULL
        RETURNING request_id`,
      [agencyId, profileId, paymentId, by, reason],
    );
    const requestId = result.rows[0]?.request_id as string | undefined;
    if (!requestId) return null;
    const request = await tx.query(
      `UPDATE matrimony.payment_requests
          SET status = CASE WHEN $3::boolean THEN 'cancelled' ELSE 'open' END,
              cancelled_by = CASE WHEN $3::boolean THEN $4::uuid ELSE NULL END,
              cancel_reason = CASE WHEN $3::boolean THEN 'refund' ELSE NULL END
        WHERE agency_id = $1 AND id = $2 AND status = 'confirmed' RETURNING id`,
      [agencyId, requestId, refund, by],
    );
    // Confirmed by mistake: the transaction ID may confirm the right payment. After a refund it stays used.
    if (!refund)
      await tx.query(
        'UPDATE matrimony.bank_credits SET released_at = now() WHERE agency_id = $1 AND payment_id = $2',
        [agencyId, paymentId],
      );
    return request.rows.length > 0 ? requestId : null;
  }

  /** The same people as a confirmation, minus whoever reversed it: the client, their agent and every admin. */
  async notifyReversal(
    tx: Transaction,
    agencyId: string,
    profile: PaymentProfile,
    paymentId: string,
    actorId: string,
  ) {
    await tx.query(
      `INSERT INTO matrimony.notifications (agency_id, recipient_account_id, event_key, template_key, payload)
       SELECT $1, a.id, 'payment.reversed:' || $2::text, 'payment.reversed', jsonb_build_object('forProfileId', $3::text)
         FROM matrimony.accounts a WHERE a.agency_id = $1 AND a.status = 'active' AND a.id <> $6::uuid
          AND (a.id = $4::uuid OR a.id = $5::uuid OR a.role = 'admin')
       ON CONFLICT DO NOTHING`,
      [agencyId, paymentId, profile.id, profile.ownerAccountId, profile.assignedAgentId, actorId],
    );
  }

  /**
   * A payment staff received (cash, bank, bKash...): one action records and confirms it, with no receipt to check.
   * Returns the new payment, `closed` when the request is not open any more, or `referenceUsed` when
   * the transaction ID is already on a payment (the caller must then roll back).
   */
  async confirmReceived(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    request: PaymentRequest,
    by: string,
    role: 'agent' | 'admin',
    input: {
      paidOn: string;
      method: ReceivedPaymentInput['method'];
      note?: string;
      submissionId?: string;
      txnRef?: string;
      senderNumber?: string;
      paidTo?: BankChoice | null;
    },
  ): Promise<{ paymentId: string; claimId: string } | 'closed' | 'referenceUsed'> {
    const { paidOn, method } = input;
    const open = await tx.query(
      `UPDATE matrimony.payment_requests SET status = 'confirmed'
        WHERE agency_id = $1 AND id = $2 AND status = 'open' RETURNING id`,
      [agencyId, request.id],
    );
    if (!open.rows.length) return 'closed';
    const claim = await tx.query(
      `INSERT INTO matrimony.payment_claims
         (agency_id, request_id, method, claimed_amount, paid_on, status, submitted_by, submitted_role, decided_by, decided_at,
          submission_id, txn_ref, sender_number, paid_to)
       VALUES ($1, $2, $7, $3, $4, 'confirmed', $5, $6, $5, now(), $8, $9, $10, $11) RETURNING id`,
      [
        agencyId,
        request.id,
        request.amount,
        paidOn,
        by,
        role,
        method === 'bank' ? 'bank_transfer' : method,
        input.submissionId ?? null,
        input.txnRef ?? null,
        input.senderNumber ?? null,
        input.paidTo ?? null,
      ],
    );
    const credit = await tx.query(
      `INSERT INTO matrimony.bank_credits (agency_id, source, credited_at, amount, bank_ref)
       VALUES ($1, $4, $2, $3, $5) ON CONFLICT DO NOTHING RETURNING id`,
      [
        agencyId,
        paidOn,
        request.amount,
        method === 'cash' ? 'cash' : 'manual',
        input.txnRef ?? null,
      ],
    );
    if (!credit.rows.length) return 'referenceUsed';
    const number = await tx.query(
      `INSERT INTO matrimony.payment_receipt_counters AS counter (agency_id, last_no) VALUES ($1, 1)
       ON CONFLICT (agency_id) DO UPDATE SET last_no = counter.last_no + 1 RETURNING last_no`,
      [agencyId],
    );
    const payment = await tx.query(
      `INSERT INTO matrimony.client_payments (agency_id, profile_id, stage, amount, paid_on, method, received_by,
         request_id, claim_id, bank_credit_id, verification, verified_by, receipt_no, note, reference)
       VALUES ($1, $2, $3, $4, $5, $11, $6, $7, $8, $9, 'manual', $6, $10, $12, $13) RETURNING id`,
      [
        agencyId,
        profileId,
        request.stage,
        request.amount,
        paidOn,
        by,
        request.id,
        claim.rows[0]!.id,
        credit.rows[0]!.id,
        number.rows[0]!.last_no,
        method,
        input.note ?? null,
        input.txnRef ?? null,
      ],
    );
    const paymentId = payment.rows[0]!.id as string;
    await tx.query(
      'UPDATE matrimony.bank_credits SET payment_id = $3 WHERE agency_id = $1 AND id = $2',
      [agencyId, credit.rows[0]!.id, paymentId],
    );
    return { paymentId, claimId: claim.rows[0]!.id as string };
  }

  /** The payment an earlier try of the same save made, if there is one (the caller holds the profile lock). */
  async receivedBySubmission(tx: Transaction, agencyId: string, profileId: string, id: string) {
    const result = await tx.query(
      `SELECT p.id FROM matrimony.client_payments p
         JOIN matrimony.payment_claims c ON (c.agency_id, c.id) = (p.agency_id, p.claim_id)
        WHERE p.agency_id = $1 AND p.profile_id = $2 AND c.submission_id = $3`,
      [agencyId, profileId, id],
    );
    return (result.rows[0]?.id as string | undefined) ?? null;
  }

  /** Cancels a payment, once. The row stays. */
  async voidPayment(tx: Transaction, agencyId: string, id: string, by: string, reason: string) {
    const result = await tx.query(
      `UPDATE matrimony.client_payments
          SET voided_at = now(), voided_by = $3, void_reason = $4
        WHERE agency_id = $1 AND id = $2 AND voided_at IS NULL AND request_id IS NULL
        RETURNING id`,
      [agencyId, id, by, reason],
    );
    return result.rows.length > 0;
  }

  /**
   * Sets a new amount on a payment that has not been cancelled and keeps the old one in the change record.
   * Returns false when the payment is cancelled, missing, or already has that amount.
   */
  async changeAmount(
    tx: Transaction,
    agencyId: string,
    id: string,
    amount: number,
    by: string,
    reason: string,
  ): Promise<boolean> {
    const found = await tx.query(
      `SELECT amount::bigint AS amount FROM matrimony.client_payments
        WHERE agency_id = $1 AND id = $2 AND voided_at IS NULL AND request_id IS NULL FOR UPDATE`,
      [agencyId, id],
    );
    const row = found.rows[0] as Row | undefined;
    if (!row || Number(row.amount) === amount) return false;
    await tx.query(
      `INSERT INTO matrimony.payment_amount_changes (agency_id, payment_id, old_amount, new_amount, reason, changed_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [agencyId, id, Number(row.amount), amount, reason, by],
    );
    await tx.query(
      `UPDATE matrimony.client_payments SET amount = $3 WHERE agency_id = $1 AND id = $2`,
      [agencyId, id, amount],
    );
    return true;
  }
}
