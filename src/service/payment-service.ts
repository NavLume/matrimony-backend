import { randomInt, randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { canManage, isStaff } from '../bo/access.js';
import type { WorkflowEvent } from '../bo/event.js';
import {
  INVOICE_EXTENSION,
  INVOICE_TYPES,
  MAX_INVOICE_BYTES,
  MAX_RECEIVING_QR_BYTES,
  PAYMENT_STAGES,
  MAX_PENDING_OTHER_PAYMENTS,
  hasFeePlan,
  type AgreementStage,
  type Allocation,
  type AmountChangeInput,
  type InvoiceType,
  type FeePlan,
  type MemberPaymentLedger,
  type ReceivingAccountDetails,
  type StaffPaymentLedger,
  type PaymentInput,
  type PaymentLedger,
  type PaymentRow,
  type ClaimInput,
  type ClaimReceipt,
  type ClaimDecision,
  type OfficePaymentInput,
  type ReceivedMoneyInput,
  type RequestStage,
  type ReversePaymentInput,
} from '../bo/payment.js';
import type { PaymentProfile } from '../db/raw/repository/payment-repository.js';
import type { PaymentDbService, PaymentUnit } from '../db/service/payment-db-service.js';
import { AppError } from '../exception/app-error.js';
import { checkBiodataFile } from '../security/biodata-file-check.js';
import { processReceivingQr } from '../security/image-processor.js';
import type { FileStorage } from '../storage/service/file-storage.js';
import type { ProfileActor } from './profile-service.js';

type EventType = Extract<
  WorkflowEvent['type'],
  | 'payment.recorded'
  | 'payment.agreement_set'
  | 'payment.invoice_added'
  | 'payment.voided'
  | 'payment.deleted'
  | 'payment.amount_changed'
  | 'payment.request_created'
  | 'payment.claim_created'
  | 'payment.claim_replaced'
  | 'payment.claim_confirmed'
  | 'payment.claim_rejected'
  | 'payment.office_payment'
  | 'payment.reversed'
  | 'payment.request_amount_changed'
  | 'payment.request_cancelled'
  | 'payment.allocated'
  | 'payment.receiving_account_changed'
  | 'payment.receiving_qr_changed'
>;

/** Whose payments: the signed-in member's own, or a client's, for staff who look after them. */
export type PaymentTarget = { kind: 'own' } | { kind: 'client'; profileId: string };

const dhakaDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Dhaka', dateStyle: 'short' });

/** A file starts with the bytes of the type it claims, so a renamed file is refused. */
export function invoiceTypeOf(bytes: Buffer, declared: string): InvoiceType | null {
  const type = INVOICE_TYPES.find((candidate) => declared.toLowerCase().startsWith(candidate));
  if (!type) return null;
  const starts = (...head: number[]) => head.every((byte, i) => bytes[i] === byte);
  if (type === 'application/pdf') return starts(0x25, 0x50, 0x44, 0x46, 0x2d) ? type : null;
  if (type === 'image/jpeg') return starts(0xff, 0xd8, 0xff) ? type : null;
  return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) ? type : null;
}

/** How much of a payment counts for a fee: what staff placed, or the instalment it was asked for. */
const shareOf = (payment: PaymentRow, stage: 'registration' | 'success') =>
  payment.allocation
    ? payment.allocation[stage === 'registration' ? 'beforeMatch' : 'afterMatch']
    : payment.stage === stage
      ? payment.amount
      : 0;

/** The ledger of a client: what was agreed, what was paid, and what is left, for each stage. */
export function ledgerOf(
  profile: Pick<PaymentProfile, 'id' | 'memberCode' | 'fullName'>,
  agreements: ReadonlyMap<AgreementStage, number>,
  payments: readonly PaymentRow[],
  showReasons: boolean,
): PaymentLedger {
  const live = payments.filter((p) => !p.voided);
  const stages = {} as PaymentLedger['stages'];
  for (const stage of PAYMENT_STAGES) {
    const paid = live.reduce((sum, p) => sum + shareOf(p, stage), 0);
    const agreed = agreements.get(stage) ?? null;
    stages[stage] = { agreed, paid, balance: agreed === null ? null : agreed - paid };
  }
  const paidAll = live.reduce((sum, p) => sum + p.amount, 0);
  const agreedTotal = agreements.get('total') ?? null;
  const unassigned = paidAll - stages.registration.paid - stages.success.paid;
  return {
    profile: { id: profile.id, memberCode: profile.memberCode, fullName: profile.fullName },
    stages,
    total: {
      agreed: agreedTotal,
      paid: paidAll,
      balance: agreedTotal === null ? null : agreedTotal - paidAll,
    },
    unassigned,
    // The reason a payment was cancelled is for the office; the client only sees that it was.
    // The history of changes to an amount is for the office too; the client sees the amount as it now stands.
    payments: payments.map((p) =>
      showReasons
        ? p
        : {
            ...p,
            amountChanges: [],
            voided: p.voided ? { at: p.voided.at, reason: null } : null,
          },
    ),
  };
}

/**
 * The rules for payments recorded in the office (see bo/payment.ts). Files are stored here too.
 *
 * - Staff work on the clients they look after (an admin on all). Anyone else gets "not found", so an
 *   agent cannot learn that another agent's client exists.
 * - A member sees their own ledger only, and never the reason a payment was cancelled.
 * - Nothing is changed or deleted. Cancelling is for admins and needs a reason.
 */
export class PaymentService {
  constructor(
    private readonly db: Pick<PaymentDbService, 'inTransaction'>,
    private readonly storage: Pick<FileStorage, 'put' | 'get' | 'delete'>,
    private readonly logger: Pick<Logger, 'error'>,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
    private readonly referenceDigits: () => string = () =>
      Array.from({ length: 5 }, () => randomInt(2, 10)).join(''),
  ) {}

  async ledger(
    actor: ProfileActor,
    target: PaymentTarget,
  ): Promise<StaffPaymentLedger | MemberPaymentLedger> {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, target);
      return this.read(unit, actor, profile, target.kind === 'client');
    });
  }

  async setAgreement(
    actor: ProfileActor,
    profileId: string,
    stage: AgreementStage,
    amount: number,
    correlationId: string,
  ): Promise<PaymentLedger> {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      if (hasFeePlan(await unit.agreements(actor.agencyId, profile.id)))
        throw new AppError(409, 'USE_FEE_PLAN');
      await unit.setAgreement(actor.agencyId, profile.id, stage, amount, actor.accountId);
      await unit.appendEvent(this.event('payment.agreement_set', actor, profile.id, correlationId));
      return this.read(unit, actor, profile, true);
    });
  }

  async setFeePlan(actor: ProfileActor, profileId: string, plan: FeePlan, correlationId: string) {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      // Lock the same profile row as Matched and the legacy agreement route, even before any agreements exist.
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const { agencyId, accountId } = actor;
      const previous = await unit.agreements(agencyId, profile.id);
      const requests = await unit.requests(agencyId, profile.id);
      // A fee the client has just reported paying cannot change until that receipt is decided.
      for (const [stage, amount] of [
        ['registration', plan.beforeMatch],
        ['success', plan.afterMatch],
      ] as const)
        if (
          previous.get(stage) !== amount &&
          requests.some((row) => row.stage === stage && row.status === 'claimed')
        )
          throw new AppError(409, 'AMOUNT_LOCKED');
      const amounts = [
        ['registration', plan.beforeMatch],
        ['success', plan.afterMatch],
        ['total', plan.beforeMatch + plan.afterMatch],
      ] as const;
      const changes = amounts.filter(([stage, amount]) => previous.get(stage) !== amount);
      for (const [stage, amount] of changes)
        await unit.setAgreement(agencyId, profile.id, stage, amount, accountId);
      const asked = await this.reconcile(unit, actor, profile, correlationId);
      if (changes.length || asked)
        await unit.appendEvent(
          this.event('payment.agreement_set', actor, profile.id, correlationId),
        );
      return this.read(unit, actor, profile, true);
    });
  }

  /**
   * Where a confirmed payment goes, as the client's agent (or an admin) decides: any part to the fee before a
   * match and any part to the fee after one, now or later. A fee never takes more than was agreed for it.
   */
  async allocatePayment(
    actor: ProfileActor,
    profileId: string,
    paymentId: string,
    input: Allocation,
    correlationId: string,
  ) {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const ledger = await this.planned(unit, actor, profile);
      const payment = ledger.payments.find((row) => row.id === paymentId && !row.voided);
      if (!payment) throw new AppError(404, 'PAYMENT_NOT_FOUND');
      if (input.beforeMatch + input.afterMatch > payment.amount)
        throw new AppError(409, 'ALLOCATION_EXCEEDS_PAYMENT');
      for (const [stage, next] of [
        ['registration', input.beforeMatch],
        ['success', input.afterMatch],
      ] as const) {
        const { agreed, paid } = ledger.stages[stage];
        const now = shareOf(payment, stage);
        if (next > now && paid - now + next > (agreed ?? 0))
          throw new AppError(409, 'ALLOCATION_EXCEEDS_FEE');
      }
      await unit.setAllocation(
        actor.agencyId,
        payment.id,
        input.beforeMatch,
        input.afterMatch,
        actor.accountId,
      );
      await unit.appendEvent(this.event('payment.allocated', actor, payment.id, correlationId));
      await this.reconcile(unit, actor, profile, correlationId);
      return this.read(unit, actor, profile, true);
    });
  }

  /** "Fully paid": puts the unassigned money onto both fees at once, when it covers everything still due. */
  async markPaidInFull(actor: ProfileActor, profileId: string, correlationId: string) {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const ledger = await this.planned(unit, actor, profile);
      const due = {
        registration: Math.max(ledger.stages.registration.balance ?? 0, 0),
        success: Math.max(ledger.stages.success.balance ?? 0, 0),
      };
      if (due.registration + due.success === 0) throw new AppError(409, 'ALREADY_PAID_IN_FULL');
      if (ledger.unassigned < due.registration + due.success)
        throw new AppError(409, 'NOT_ENOUGH_UNASSIGNED');
      for (const payment of [...ledger.payments].reverse()) {
        if (payment.voided) continue;
        let free = payment.amount - shareOf(payment, 'registration') - shareOf(payment, 'success');
        const registration = Math.min(free, due.registration);
        free -= registration;
        const success = Math.min(free, due.success);
        if (!registration && !success) continue;
        due.registration -= registration;
        due.success -= success;
        await unit.setAllocation(
          actor.agencyId,
          payment.id,
          shareOf(payment, 'registration') + registration,
          shareOf(payment, 'success') + success,
          actor.accountId,
        );
        await unit.appendEvent(this.event('payment.allocated', actor, payment.id, correlationId));
      }
      await this.reconcile(unit, actor, profile, correlationId);
      return this.read(unit, actor, profile, true);
    });
  }

  /** The ledger of a client who has a fee plan; money cannot be placed before there is one. */
  private async planned(unit: PaymentUnit, actor: ProfileActor, profile: PaymentProfile) {
    const agreements = await unit.agreements(actor.agencyId, profile.id);
    if (!hasFeePlan(agreements)) throw new AppError(409, 'FEE_PLAN_REQUIRED');
    return ledgerOf(profile, agreements, await unit.payments(actor.agencyId, profile.id), true);
  }

  /**
   * Brings each fee's waiting request in line with what is still due: an open one takes that amount (nothing due
   * closes it), a claimed one is left for its decision, and a missing one is opened when `create`. The after-match
   * fee is only asked for once the client is matched. Returns whether anything changed.
   */
  private async reconcile(
    unit: PaymentUnit,
    actor: ProfileActor,
    profile: PaymentProfile,
    correlationId: string,
    create = true,
  ): Promise<boolean> {
    const { agencyId, accountId } = actor;
    const agreements = await unit.agreements(agencyId, profile.id);
    if (!hasFeePlan(agreements)) return false;
    const ledger = ledgerOf(profile, agreements, await unit.payments(agencyId, profile.id), true);
    const requests = await unit.requests(agencyId, profile.id);
    let changed = false;
    for (const stage of PAYMENT_STAGES) {
      const due = Math.max(ledger.stages[stage].balance ?? 0, 0);
      const waiting = requests.find(
        (row) => row.stage === stage && (row.status === 'open' || row.status === 'claimed'),
      );
      if (waiting?.status === 'claimed') continue;
      if (waiting) {
        if (waiting.amount === due) continue;
        if (!(await unit.changeOpenRequest(agencyId, waiting.id, due, accountId))) continue;
        const type = due === 0 ? 'payment.request_cancelled' : 'payment.request_amount_changed';
        await unit.appendEvent(this.event(type, actor, waiting.id, correlationId));
        changed = true;
      } else if (create && due > 0 && (stage === 'registration' || profile.status === 'matched')) {
        await this.openRequest(unit, actor, profile.id, stage, due, correlationId);
        changed = true;
      }
    }
    return changed;
  }

  private async openRequest(
    unit: PaymentUnit,
    actor: ProfileActor,
    profileId: string,
    stage: RequestStage,
    amount: number,
    correlationId: string,
  ): Promise<string> {
    const { agencyId, accountId } = actor;
    const letters = (await unit.agencyAppCode(agencyId))?.replace(/[^A-Z]/g, '').slice(0, 2);
    const prefix = letters?.length === 2 ? letters : 'PY';
    let requestId: string | null = null;
    for (let attempt = 0; attempt < 12 && !requestId; attempt++) {
      requestId = await unit.createRequest(
        agencyId,
        profileId,
        amount,
        `${prefix}-${this.referenceDigits()}`,
        accountId,
        stage,
      );
    }
    if (!requestId) throw new AppError(503, 'PAYMENT_REFERENCE_UNAVAILABLE');
    await unit.appendEvent(this.event('payment.request_created', actor, requestId, correlationId));
    return requestId;
  }

  /**
   * Cash taken in the office. The client's agent (or an admin) records it and it is confirmed in the same action,
   * with a numbered receipt; nobody else has to approve it (owner decision, 3 December 2026). It cannot be edited,
   * only reversed with a reason.
   */
  async recordOfficePayment(
    actor: ProfileActor,
    profileId: string,
    requestId: string,
    input: OfficePaymentInput,
    correlationId: string,
  ) {
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const request = (await unit.requests(actor.agencyId, profile.id)).find(
        (row) => row.id === requestId,
      );
      if (!request) throw new AppError(404, 'PAYMENT_REQUEST_NOT_FOUND');
      if (request.status === 'claimed') throw new AppError(409, 'CLAIM_PENDING');
      if (request.status !== 'open') throw new AppError(409, 'CLAIM_REQUEST_CLOSED');
      if (input.amount !== request.amount) throw new AppError(409, 'CLAIM_AMOUNT_MISMATCH');
      const today = dhakaDate.format(this.now());
      const paidOn = input.paidOn ?? today;
      if (paidOn > today)
        throw new AppError(400, 'INVALID_REQUEST', {
          fields: [{ path: 'paidOn', code: 'invalid' }],
        });
      const done = await unit.confirmCash(
        actor.agencyId,
        profile.id,
        request,
        actor.accountId,
        actor.role as 'agent' | 'admin',
        paidOn,
      );
      if (!done) throw new AppError(409, 'CLAIM_REQUEST_CLOSED');
      await unit.appendEvent(
        this.event('payment.office_payment', actor, done.paymentId, correlationId),
      );
      await unit.notifyClaimDecision(actor.agencyId, profile, done.claimId, true);
      return this.read(unit, actor, profile, true);
    });
  }

  /**
   * Corrects a payment that was confirmed by mistake, or gives money back. A reason is always required. The payment
   * stays on record, marked cancelled; its request is open again (or closed, for a refund), the client's matching
   * is held until it is paid again, and the client, their agent and the admins are told.
   */
  /**
   * Money staff took in the office that nobody asked for first: before a fee is agreed, or all of it at once.
   * It is confirmed at once with a numbered receipt, and waits for staff to place it toward a fee.
   */
  async recordReceivedMoney(
    actor: ProfileActor,
    profileId: string,
    input: ReceivedMoneyInput,
    correlationId: string,
  ) {
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      // The same submission sent again (a lost answer) records nothing more.
      if (await unit.hasSubmission(actor.agencyId, profile.id, input.submissionId))
        return this.read(unit, actor, profile, true);
      const today = dhakaDate.format(this.now());
      const paidOn = input.paidOn ?? today;
      if (paidOn > today)
        throw new AppError(400, 'INVALID_REQUEST', {
          fields: [{ path: 'paidOn', code: 'invalid' }],
        });
      const id = await this.openRequest(
        unit,
        actor,
        profile.id,
        'other',
        input.amount,
        correlationId,
      );
      const request = (await unit.requests(actor.agencyId, profile.id)).find(
        (row) => row.id === id,
      );
      const done =
        request &&
        (await unit.confirmCash(
          actor.agencyId,
          profile.id,
          request,
          actor.accountId,
          actor.role as 'agent' | 'admin',
          paidOn,
          input.submissionId,
        ));
      if (!done) throw new AppError(409, 'CLAIM_REQUEST_CLOSED');
      await unit.appendEvent(
        this.event('payment.office_payment', actor, done.paymentId, correlationId),
      );
      await unit.notifyClaimDecision(actor.agencyId, profile, done.claimId, true);
      return this.read(unit, actor, profile, true);
    });
  }

  async reversePayment(
    actor: ProfileActor,
    profileId: string,
    paymentId: string,
    input: ReversePaymentInput,
    correlationId: string,
  ) {
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const found = await unit.payment(actor.agencyId, profile.id, paymentId);
      if (!found) throw new AppError(404, 'PAYMENT_NOT_FOUND');
      if (!found.row.receipt) throw new AppError(409, 'PAYMENT_NOT_FROM_FLOW');
      if (found.row.voided) throw new AppError(409, 'PAYMENT_ALREADY_VOIDED');
      const reversed = await unit.reversePayment(
        actor.agencyId,
        profile.id,
        paymentId,
        actor.accountId,
        input.reason,
        input.refund === true,
      );
      if (!reversed) throw new AppError(409, 'PAYMENT_ALREADY_VOIDED');
      await unit.appendEvent(this.event('payment.reversed', actor, paymentId, correlationId));
      await unit.notifyReversal(actor.agencyId, profile, paymentId, actor.accountId);
      // A refunded fee is not asked for again.
      await this.reconcile(unit, actor, profile, correlationId, input.refund !== true);
      return this.read(unit, actor, profile, true);
    });
  }

  async getReceivingAccount(actor: ProfileActor) {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const { details, qrKey } = await unit.receivingAccount(actor.agencyId);
      return { details, hasQr: qrKey !== null };
    });
  }

  async saveReceivingAccount(
    actor: ProfileActor,
    details: ReceivingAccountDetails,
    correlationId: string,
  ) {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      await unit.setReceivingAccount(actor.agencyId, details);
      await unit.appendEvent(
        this.event('payment.receiving_account_changed', actor, actor.agencyId, correlationId),
      );
      const current = await unit.receivingAccount(actor.agencyId);
      return { details, hasQr: current.qrKey !== null };
    });
  }

  async saveReceivingQr(actor: ProfileActor, input: Buffer | null, correlationId: string) {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    if (input && (input.length === 0 || input.length > MAX_RECEIVING_QR_BYTES))
      throw new AppError(413, 'PAYLOAD_TOO_LARGE');
    const key = input ? `${actor.agencyId}/receiving-qr/${this.newId()}.png` : null;
    if (input && key) await this.storage.put(key, await processReceivingQr(input), 'image/png');
    const oldKey = await this.db
      .inTransaction(actor.agencyId, async (unit) => {
        const previous = await unit.swapReceivingQr(actor.agencyId, key);
        if (previous !== key)
          await unit.appendEvent(
            this.event('payment.receiving_qr_changed', actor, actor.agencyId, correlationId),
          );
        return previous;
      })
      .catch(async (error: unknown) => {
        if (key) {
          // A lost commit response is ambiguous. Delete the staged file only if a fresh read confirms it is unused.
          const current = await this.db
            .inTransaction(actor.agencyId, (unit) => unit.receivingAccount(actor.agencyId))
            .catch(() => null);
          if (current && current.qrKey !== key) await this.deleteReceivingQr(key);
        }
        throw error;
      });
    if (oldKey && oldKey !== key) await this.deleteReceivingQr(oldKey);
  }

  async receivingQrFile(actor: ProfileActor): Promise<Buffer> {
    if (actor.role !== 'admin' && actor.role !== 'member')
      throw new AppError(403, 'ROLE_FORBIDDEN');
    const key = await this.db.inTransaction(actor.agencyId, async (unit) => {
      if (actor.role === 'member') {
        await this.profileOf(unit, actor, { kind: 'own' });
      }
      const { details, qrKey } = await unit.receivingAccount(actor.agencyId);
      return actor.role === 'admin' || details ? qrKey : null;
    });
    const bytes = key && (await this.storage.get(key));
    if (!bytes) throw new AppError(404, 'RECEIVING_QR_NOT_FOUND');
    return bytes;
  }

  private async deleteReceivingQr(key: string) {
    await this.storage
      .delete(key)
      .catch(() =>
        this.logger.error(
          { code: 'RECEIVING_QR_DELETE_FAILED' },
          'Could not delete a receiving QR file',
        ),
      );
  }

  /** `requestId` null: the member's own payment, which opens its request together with the receipt. */
  async submitClaim(
    actor: ProfileActor,
    requestId: string | null,
    input: ClaimInput,
    bytes: Buffer,
    mime: string,
    correlationId: string,
    target: PaymentTarget = { kind: 'own' },
  ) {
    const attempt = await this.db.inTransaction(actor.agencyId, (unit) =>
      this.claimAttempt(unit, actor, target, requestId, input),
    );
    const type = INVOICE_TYPES.find((candidate) => candidate === mime.trim().toLowerCase());
    if (!bytes.length) throw new AppError(400, 'CLAIM_RECEIPT_REQUIRED');
    if (bytes.length > MAX_INVOICE_BYTES) throw new AppError(413, 'CLAIM_RECEIPT_TOO_LARGE');
    if (!type) throw new AppError(415, 'CLAIM_RECEIPT_INVALID');
    const clean = await checkBiodataFile(bytes, type).catch((error: unknown) => {
      if (!(error instanceof AppError)) throw error;
      if (error.code === 'CV_TOO_LARGE') throw new AppError(413, 'CLAIM_RECEIPT_TOO_LARGE');
      if (error.code === 'CV_ACTIVE_CONTENT')
        throw new AppError(422, 'CLAIM_RECEIPT_ACTIVE_CONTENT');
      throw new AppError(422, 'CLAIM_RECEIPT_INVALID');
    });
    if (attempt.current?.submissionId === input.submissionId) return attempt.current;
    const receipt: ClaimReceipt = {
      key: `${actor.agencyId}/claim-receipts/${this.newId()}.${INVOICE_EXTENSION[type]}`,
      mime: type,
      size: clean.bytes.length,
    };
    let previousKey: string | undefined;
    let storedClaim;
    try {
      await this.storage.put(receipt.key, clean.bytes, type);
      storedClaim = await this.db.inTransaction(actor.agencyId, async (unit) => {
        const { profile, request, current } = await this.claimAttempt(
          unit,
          actor,
          target,
          requestId,
          input,
          true,
        );
        if (current?.submissionId === input.submissionId)
          return { claim: current, usedFile: false };
        const today = dhakaDate.format(this.now());
        const paidOn = input.paidOn ?? today;
        if (paidOn > today)
          throw new AppError(400, 'INVALID_REQUEST', {
            fields: [{ path: 'paidOn', code: 'invalid' }],
          });
        const amount = input.amount ?? request?.amount;
        if (!amount) throw new AppError(400, 'CLAIM_FIELDS_INVALID');
        const id =
          request?.id ??
          (await this.openRequest(unit, actor, profile.id, 'other', amount, correlationId));
        if (current)
          previousKey = (await unit.claimReceipt(actor.agencyId, profile.id, current.id))?.key;
        else if (!(await unit.markClaimed(actor.agencyId, id)))
          throw new AppError(409, 'CLAIM_REQUEST_CLOSED');
        // The member's own payment has no agreed amount: its request follows the receipt that replaces it.
        if (request?.stage === 'other' && amount !== request.amount)
          await unit.setClaimedAmount(actor.agencyId, id, amount);
        const claim = await unit.saveClaim(
          actor.agencyId,
          id,
          actor.accountId,
          actor.role as 'member' | 'agent' | 'admin',
          { ...input, amount, paidOn },
          receipt,
        );
        await unit.appendEvent(
          this.event(
            current ? 'payment.claim_replaced' : 'payment.claim_created',
            actor,
            claim.id,
            correlationId,
          ),
        );
        if (!current) await unit.notifyClaim(actor.agencyId, profile, claim);
        return { claim, usedFile: true };
      });
    } catch (error) {
      // A transaction can commit even when its acknowledgement is lost. Check after taking the same lock.
      const keys = previousKey ? [receipt.key, previousKey] : [receipt.key];
      const unused = await this.db
        .inTransaction(actor.agencyId, async (unit) => {
          await unit.profileById(actor.agencyId, attempt.profile.id, true);
          const unreferenced = [];
          for (const key of keys)
            if (!(await unit.isClaimReceiptCurrent(actor.agencyId, key))) unreferenced.push(key);
          return unreferenced;
        })
        .catch(() => {
          this.logger.error(
            { code: 'CLAIM_RECEIPT_STATE_UNKNOWN' },
            'Could not check claim receipt references',
          );
          return [];
        });
      for (const key of unused) await this.deleteClaimReceipt(key);
      throw error;
    }
    if (!storedClaim.usedFile) await this.deleteClaimReceipt(receipt.key);
    if (previousKey) await this.deleteClaimReceipt(previousKey);
    return storedClaim.claim;
  }

  private async claimAttempt(
    unit: PaymentUnit,
    actor: ProfileActor,
    target: PaymentTarget,
    requestId: string | null,
    input: ClaimInput,
    lock = false,
  ) {
    const profile = await this.profileOf(unit, actor, target, lock);
    if (target.kind === 'client' && (profile.ownerAccountId || profile.serviceMode !== 'assisted'))
      throw new AppError(409, 'CLAIM_MEMBER_MUST_SUBMIT');
    if (requestId === null) {
      const claims = await unit.claims(actor.agencyId, profile.id);
      // The same submission sent again (a lost answer) returns what was stored.
      const current = claims.find((row) => row.submissionId === input.submissionId);
      if (!current) {
        const own = new Set(
          (await unit.requests(actor.agencyId, profile.id))
            .filter((row) => row.stage === 'other' && row.status === 'claimed')
            .map((row) => row.id),
        );
        if (own.size >= MAX_PENDING_OTHER_PAYMENTS)
          throw new AppError(409, 'TOO_MANY_PENDING_PAYMENTS');
      }
      return { profile, request: null, current };
    }
    const request = (await unit.requests(actor.agencyId, profile.id)).find(
      (row) => row.id === requestId,
    );
    if (!request) throw new AppError(404, 'PAYMENT_REQUEST_NOT_FOUND');
    if (request.status !== 'open' && request.status !== 'claimed')
      throw new AppError(409, 'CLAIM_REQUEST_CLOSED');
    const current =
      request.status === 'claimed'
        ? (await unit.claims(actor.agencyId, profile.id)).find(
            (row) => row.requestId === requestId && row.status === 'pending',
          )
        : undefined;
    if (
      current?.submissionId !== input.submissionId &&
      (current?.submissionId !== input.previousSubmissionId ||
        (request.status === 'claimed' && !current))
    )
      throw new AppError(409, 'CLAIM_CHANGED');
    return { profile, request, current };
  }

  async pendingClaims(actor: ProfileActor, offset: number) {
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
    const assignedTo = actor.role === 'admin' ? null : actor.accountId;
    return this.db.inTransaction(actor.agencyId, async (unit) => ({
      items: await unit.pendingClaims(actor.agencyId, assignedTo, offset),
      count: await unit.pendingClaimCount(actor.agencyId, assignedTo),
    }));
  }

  async pendingClaimCount(actor: ProfileActor) {
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => ({
      count: await unit.pendingClaimCount(
        actor.agencyId,
        actor.role === 'admin' ? null : actor.accountId,
      ),
    }));
  }

  async decideClaim(
    actor: ProfileActor,
    claimId: string,
    decision: ClaimDecision,
    correlationId: string,
  ) {
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const { agencyId, accountId } = actor;
      const profileId = await unit.claimProfileId(agencyId, claimId);
      if (!profileId) throw new AppError(404, 'PAYMENT_CLAIM_NOT_FOUND');
      // Take the same lock as submission, fee changes and erasure before reading the current receipt.
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const found = await unit.claimReceipt(agencyId, profile.id, claimId);
      if (!found) throw new AppError(404, 'PAYMENT_CLAIM_NOT_FOUND');
      const { claim } = found;
      if (claim.status !== 'pending') throw new AppError(409, 'CLAIM_ALREADY_DECIDED');
      if (claim.submissionId !== decision.submissionId) throw new AppError(409, 'CLAIM_CHANGED');
      const request = (await unit.requests(agencyId, profile.id)).find(
        (item) => item.id === claim.requestId,
      );
      if (request?.status !== 'claimed') throw new AppError(409, 'CLAIM_REQUEST_CLOSED');

      let paymentId: string | null = null;
      if (decision.kind === 'confirm') {
        if (decision.amount !== request.amount || decision.amount !== claim.amount)
          throw new AppError(409, 'CLAIM_AMOUNT_MISMATCH');
        if (decision.creditedOn && decision.creditedOn > dhakaDate.format(this.now()))
          throw new AppError(400, 'INVALID_REQUEST', {
            fields: [{ path: 'creditedOn', code: 'invalid' }],
          });
        paymentId = await unit.confirmPayment(
          agencyId,
          profile.id,
          request,
          claim,
          accountId,
          decision,
        );
        if (!paymentId) throw new AppError(409, 'BANK_REFERENCE_USED');
      }
      if (!(await unit.decideClaim(agencyId, claim, decision, accountId)))
        throw new AppError(409, 'CLAIM_ALREADY_DECIDED');
      const confirmed = decision.kind === 'confirm';
      await unit.appendEvent(
        this.event(
          confirmed ? 'payment.claim_confirmed' : 'payment.claim_rejected',
          actor,
          claim.id,
          correlationId,
        ),
      );
      await unit.notifyClaimDecision(agencyId, profile, claim.id, confirmed);
      await this.reconcile(unit, actor, profile, correlationId);
      return { paymentId };
    });
  }

  async claimReceiptFile(actor: ProfileActor, target: PaymentTarget, claimId: string) {
    const found = await this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, target);
      return unit.claimReceipt(actor.agencyId, profile.id, claimId);
    });
    const bytes = found && (await this.storage.get(found.key));
    if (!found || !bytes) throw new AppError(404, 'CLAIM_RECEIPT_NOT_FOUND');
    const mime = found.claim.receipt.mime;
    return { bytes, mime, name: `payment-proof.${INVOICE_EXTENSION[mime]}` };
  }

  private async deleteClaimReceipt(key: string) {
    await this.storage.delete(key).catch(() => {
      this.logger.error(
        { code: 'CLAIM_RECEIPT_DELETE_FAILED' },
        'Could not delete a claim receipt',
      );
    });
  }

  async record(
    actor: ProfileActor,
    profileId: string,
    input: PaymentInput,
    correlationId: string,
  ): Promise<PaymentRow> {
    // Every new payment goes through the payment flow (fee plan, request, receipt, confirmation or office cash).
    void actor;
    void profileId;
    void input;
    void correlationId;
    throw new AppError(409, 'USE_PAYMENT_FLOW');
  }

  /** Attaches the invoice file to a payment, once. */
  async attachInvoice(
    actor: ProfileActor,
    profileId: string,
    paymentId: string,
    bytes: Buffer,
    declaredType: string,
    fileName: string | undefined,
    correlationId: string,
  ): Promise<PaymentRow> {
    if (bytes.length === 0 || bytes.length > MAX_INVOICE_BYTES)
      throw new AppError(413, 'PAYLOAD_TOO_LARGE');
    const type = invoiceTypeOf(bytes, declaredType);
    if (!type) throw new AppError(422, 'INVOICE_INVALID');
    const name = (fileName ?? '')
      .replace(/[\\/\u0000-\u001f]/g, '')
      .trim()
      .slice(0, 120);
    const label = name || `invoice.${INVOICE_EXTENSION[type]}`;
    const key = `${actor.agencyId}/${profileId}/invoice-${paymentId}.${INVOICE_EXTENSION[type]}`;
    // Checked first, so a file is not stored for a payment that cannot take it.
    await this.db.inTransaction(actor.agencyId, async (unit) => {
      await this.profileOf(unit, actor, { kind: 'client', profileId });
      const found = await unit.payment(actor.agencyId, profileId, paymentId);
      if (!found) throw new AppError(404, 'PAYMENT_NOT_FOUND');
      if (found.row.voided) throw new AppError(409, 'PAYMENT_VOIDED');
      if (found.invoiceKey) throw new AppError(409, 'INVOICE_ALREADY_ATTACHED');
    });
    await this.storage.put(key, bytes, type);
    try {
      return await this.db.inTransaction(actor.agencyId, async (unit) => {
        const done = await unit.setInvoice(actor.agencyId, paymentId, {
          key,
          name: label,
          mime: type,
          size: bytes.length,
        });
        if (!done) throw new AppError(409, 'INVOICE_ALREADY_ATTACHED');
        await unit.appendEvent(
          this.event('payment.invoice_added', actor, paymentId, correlationId),
        );
        return (await unit.payment(actor.agencyId, profileId, paymentId))!.row;
      });
    } catch (error) {
      await this.storage.delete(key).catch(() => {
        // Only the code is logged: a storage error can carry the bucket or the path.
        this.logger.error(
          { code: 'INVOICE_FILE_DELETE_FAILED' },
          'Could not delete an invoice file',
        );
      });
      throw error;
    }
  }

  async invoiceFile(
    actor: ProfileActor,
    target: PaymentTarget,
    paymentId: string,
  ): Promise<{ bytes: Buffer; mime: InvoiceType; name: string }> {
    const found = await this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, target);
      return unit.payment(actor.agencyId, profile.id, paymentId);
    });
    if (!found?.invoiceKey || !found.row.invoice) throw new AppError(404, 'INVOICE_NOT_FOUND');
    const bytes = await this.storage.get(found.invoiceKey);
    if (!bytes) throw new AppError(404, 'INVOICE_NOT_FOUND');
    return { bytes, mime: found.row.invoice.mime, name: found.row.invoice.name };
  }

  /** Cancels a payment, with a reason. Admins only; the record stays. */
  async voidPayment(
    actor: ProfileActor,
    profileId: string,
    paymentId: string,
    reason: string,
    correlationId: string,
  ): Promise<PaymentLedger> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId });
      const found = await unit.payment(actor.agencyId, profile.id, paymentId);
      if (!found) throw new AppError(404, 'PAYMENT_NOT_FOUND');
      if (found.row.receipt) throw new AppError(409, 'PAYMENT_REVERSAL_REQUIRED');
      if (!(await unit.voidPayment(actor.agencyId, paymentId, actor.accountId, reason)))
        throw new AppError(409, 'PAYMENT_ALREADY_VOIDED');
      await unit.appendEvent(this.event('payment.voided', actor, paymentId, correlationId));
      return this.read(unit, actor, profile, true);
    });
  }

  /**
   * Deletes a payment record, with a reason. Admins only. The agency keeps an erased client's payments until its
   * admin decides to delete them, and this is how. It removes the payment, the history of its amount and the
   * invoice file; what remains is a short record (amount, stage, date, why, who) so the books can be explained.
   * 404 PAYMENT_NOT_FOUND.
   */
  async deletePayment(
    actor: ProfileActor,
    profileId: string,
    paymentId: string,
    reason: string,
    correlationId: string,
  ): Promise<PaymentLedger> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    const { ledger, invoiceKey } = await this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId });
      const found = await unit.payment(actor.agencyId, profile.id, paymentId);
      if (!found) throw new AppError(404, 'PAYMENT_NOT_FOUND');
      if (found.row.receipt) throw new AppError(409, 'PAYMENT_REVERSAL_REQUIRED');
      const deleted = await unit.deletePayment(
        actor.agencyId,
        profile.id,
        paymentId,
        actor.accountId,
        reason,
      );
      if (!deleted) throw new AppError(404, 'PAYMENT_NOT_FOUND');
      await unit.appendEvent(this.event('payment.deleted', actor, paymentId, correlationId));
      return {
        ledger: await this.read(unit, actor, profile, true),
        invoiceKey: deleted.invoiceKey,
      };
    });
    // The file goes after the record is gone, so a failure here leaves a stray file, never a record without one.
    if (invoiceKey)
      await this.storage.delete(invoiceKey).catch(() => {
        // Only the code is logged: a storage error can carry the bucket or the path.
        this.logger.error(
          { code: 'INVOICE_FILE_DELETE_FAILED' },
          'Could not delete an invoice file',
        );
      });
    return ledger;
  }

  /**
   * Changes the amount of a recorded payment, with a reason. Admins only. The earlier amount stays in the change
   * record, a cancelled payment cannot be changed, and every total follows the new amount.
   */
  async changeAmount(
    actor: ProfileActor,
    profileId: string,
    paymentId: string,
    input: AmountChangeInput,
    correlationId: string,
  ): Promise<PaymentLedger> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId });
      const found = await unit.payment(actor.agencyId, profile.id, paymentId);
      if (!found) throw new AppError(404, 'PAYMENT_NOT_FOUND');
      if (found.row.receipt) throw new AppError(409, 'PAYMENT_REVERSAL_REQUIRED');
      if (found.row.voided) throw new AppError(409, 'PAYMENT_VOIDED');
      if (found.row.amount === input.amount) throw new AppError(409, 'AMOUNT_UNCHANGED');
      if (
        !(await unit.changeAmount(
          actor.agencyId,
          paymentId,
          input.amount,
          actor.accountId,
          input.reason,
        ))
      )
        throw new AppError(409, 'AMOUNT_UNCHANGED');
      await unit.appendEvent(this.event('payment.amount_changed', actor, paymentId, correlationId));
      return this.read(unit, actor, profile, true);
    });
  }

  private async read(
    unit: PaymentUnit,
    actor: ProfileActor,
    profile: PaymentProfile,
    showReasons: boolean,
  ) {
    const agreements = await unit.agreements(actor.agencyId, profile.id);
    const payments = await unit.payments(actor.agencyId, profile.id);
    const requests = await unit.requests(actor.agencyId, profile.id);
    const claims = await unit.claims(actor.agencyId, profile.id);
    const ledger = { ...ledgerOf(profile, agreements, payments, showReasons), requests, claims };
    // A member may pay at any time, so the account to pay into is always theirs to read.
    const account = await unit.receivingAccount(actor.agencyId);
    return showReasons
      ? { ...ledger, receivingAccountConfigured: Boolean(account?.details) }
      : {
          ...ledger,
          receivingAccount: account?.details
            ? { ...account.details, hasQr: Boolean(account.qrKey) }
            : null,
        };
  }

  /** The profile the actor may see payments of, or "not found". */
  private async profileOf(
    unit: PaymentUnit,
    actor: ProfileActor,
    target: PaymentTarget,
    lock = false,
  ): Promise<PaymentProfile> {
    if (target.kind === 'own') {
      if (actor.role !== 'member') throw new AppError(403, 'ROLE_FORBIDDEN');
      const own = await unit.ownProfile(actor.agencyId, actor.accountId, lock);
      if (!own) throw new AppError(404, 'PROFILE_NOT_FOUND');
      return own;
    }
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
    const profile = await unit.profileById(actor.agencyId, target.profileId, lock);
    if (!profile || !canManage({ accountId: actor.accountId, role: actor.role }, profile))
      throw new AppError(404, 'PROFILE_NOT_FOUND');
    return profile;
  }

  private event(
    type: EventType,
    actor: ProfileActor,
    subjectId: string,
    correlationId: string,
  ): WorkflowEvent {
    return {
      id: this.newId(),
      agencyId: actor.agencyId,
      actorId: actor.accountId,
      subjectId,
      type,
      version: 1,
      occurredAt: this.now().toISOString(),
      correlationId,
    };
  }
}
