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
  canReadReceivingAccount,
  type AgreementStage,
  type AmountChangeInput,
  type InvoiceType,
  type MemberPaymentLedger,
  bankChoice,
  type ReceivingBank,
  type ReceivingWallets,
  type StaffPaymentLedger,
  type PaymentInput,
  type PaymentLedger,
  type PaymentRow,
  type ClaimInput,
  type ClaimReceipt,
  type ClaimDecision,
  type OfficePaymentInput,
  type ReceivedPaymentInput,
  type ReversePaymentInput,
} from '../bo/payment.js';
import {
  MAX_PAYMENT_ASKS,
  asInstalments,
  askAmountRefusal,
  asksOf,
  beforeMatchOfNewAsk,
  cancelRefusal,
  changeRefusal,
  derivedAgreements,
  feeSummary,
  stageOfNewAsk,
  totalRefusal,
  type PaymentAskInput,
  type Refusal,
  type TotalFeeInput,
} from '../bo/payment-ask.js';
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
  | 'payment.plan_changed'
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
  | 'payment.receiving_account_changed'
  | 'payment.receiving_qr_changed'
>;

/** Whose payments: the signed-in member's own, or a client's, for staff who look after them. */
export type PaymentTarget = { kind: 'own' } | { kind: 'client'; profileId: string };

/** Turns a rule's refusal (bo/payment-ask.ts) into the error the client gets. */
function refuse(refusal: Refusal | null) {
  if (refusal) throw new AppError(refusal.status, refusal.code, refusal.details);
}

const dhakaDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Dhaka', dateStyle: 'short' });

/** The main bank account the way the phone app reads it: without the id, with the QR flag. */
function mainAccount(account: { banks: ReceivingBank[]; qrKey: string | null } | null) {
  if (!account?.banks[0]) return null;
  const { accountName, bank, branch, accountNumber, routingNumber } = account.banks[0];
  const hasQr = Boolean(account.qrKey);
  return { accountName, bank, branch, accountNumber, routingNumber, hasQr };
}

/** A file starts with the bytes of the type it claims, so a renamed file is refused. */
export function invoiceTypeOf(bytes: Buffer, declared: string): InvoiceType | null {
  const type = INVOICE_TYPES.find((candidate) => declared.toLowerCase().startsWith(candidate));
  if (!type) return null;
  const starts = (...head: number[]) => head.every((byte, i) => bytes[i] === byte);
  if (type === 'application/pdf') return starts(0x25, 0x50, 0x44, 0x46, 0x2d) ? type : null;
  if (type === 'image/jpeg') return starts(0xff, 0xd8, 0xff) ? type : null;
  return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) ? type : null;
}

/** The ledger of a client: what was agreed, what was paid, and what is left, for each stage. */
export function ledgerOf(
  profile: Pick<PaymentProfile, 'id' | 'memberCode' | 'fullName'>,
  agreements: ReadonlyMap<AgreementStage, number>,
  payments: readonly PaymentRow[],
  showReasons: boolean,
): PaymentLedger {
  const stages = {} as PaymentLedger['stages'];
  for (const stage of PAYMENT_STAGES) {
    const paid = payments
      .filter((p) => p.stage === stage && !p.voided)
      .reduce((sum, p) => sum + p.amount, 0);
    const agreed = agreements.get(stage) ?? null;
    stages[stage] = { agreed, paid, balance: agreed === null ? null : agreed - paid };
  }
  const paidAll = payments.filter((p) => !p.voided).reduce((sum, p) => sum + p.amount, 0);
  const agreedTotal = agreements.get('total') ?? null;
  return {
    profile: { id: profile.id, memberCode: profile.memberCode, fullName: profile.fullName },
    stages,
    total: {
      agreed: agreedTotal,
      paid: paidAll,
      balance: agreedTotal === null ? null : agreedTotal - paidAll,
    },
    // The reason a payment was cancelled is for the office; the client only sees that it was.
    // The history of changes to an amount is for the office too; the client sees the amount as it now stands.
    payments: payments.map((p) =>
      showReasons
        ? p
        : {
            ...p,
            // A note staff wrote about a payment is for the office.
            note: null,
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

  /** Told after a payment is confirmed (match requests record a match whose sides became ready). */
  private paidHook:
    ((agencyId: string, profileId: string, correlationId: string) => Promise<unknown>) | null =
    null;

  onPaid(hook: (agencyId: string, profileId: string, correlationId: string) => Promise<unknown>) {
    this.paidHook = hook;
  }

  /** Runs the hook after the payment's own transaction; a failure is logged and the round tries again later. */
  private async afterPaid(agencyId: string, profileId: string, correlationId: string) {
    if (!this.paidHook) return;
    try {
      await this.paidHook(agencyId, profileId, correlationId);
    } catch {
      this.logger.error({ agencyId, code: 'AFTER_PAYMENT_FAILED' }, 'After-payment step failed');
    }
  }

  async ledger(
    actor: ProfileActor,
    target: PaymentTarget,
  ): Promise<StaffPaymentLedger | MemberPaymentLedger> {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, target);
      return this.read(unit, actor, profile, target.kind === 'client');
    });
  }

  /**
   * The old agreement route. Only `total` is still taken (as the total fee, with its rules); `registration` and
   * `success` follow the first ask now, so they are refused (409 USE_PAYMENT_ASKS).
   */
  async setAgreement(
    actor: ProfileActor,
    profileId: string,
    stage: AgreementStage,
    amount: number,
    correlationId: string,
  ): Promise<StaffPaymentLedger> {
    if (stage !== 'total') throw new AppError(409, 'USE_PAYMENT_ASKS');
    if (amount < 1)
      throw new AppError(400, 'INVALID_REQUEST', {
        fields: [{ path: 'amount', code: 'outOfRange' }],
      });
    return this.setTotalFee(actor, profileId, { amount }, correlationId);
  }

  /**
   * Saves the client's total fee ("ask as you go", bo/payment-ask.ts). Never below what is paid or reported (409
   * TOTAL_BELOW_PAID) or what is asked for (409 TOTAL_BELOW_ASKED); `details.minimum` says how low it may go. Runs
   * under the profile lock, like every fee change, so an ask or a claim cannot slip in between the check and the save.
   */
  async setTotalFee(
    actor: ProfileActor,
    profileId: string,
    input: TotalFeeInput,
    correlationId: string,
  ): Promise<StaffPaymentLedger> {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      await this.saveTotal(unit, actor, profile, input.amount, correlationId);
      return this.staffRead(unit, actor, profile);
    });
  }

  private async saveTotal(
    unit: PaymentUnit,
    actor: ProfileActor,
    profile: PaymentProfile,
    amount: number,
    correlationId: string,
  ) {
    const state = await this.feeState(unit, actor.agencyId, profile.id);
    refuse(totalRefusal(state.summary, amount));
    if (state.summary.total === amount) return;
    await unit.setAgreement(actor.agencyId, profile.id, 'total', amount, actor.accountId);
    // A membership package waiting for the fee starts today (docs/features/membership-packages.md).
    await unit.startWaitingPackage(actor.agencyId, profile.id, this.now());
    await this.followAgreements(unit, actor, profile.id, false);
    await unit.appendEvent(this.event('payment.agreement_set', actor, profile.id, correlationId));
  }

  /**
   * Asks the client for one payment: a name, an amount and an optional due date. It is open for the client at once (a
   * payment window with a fresh reference), stage `registration` when it is the first ask and `success` after that
   * (or once the client is matched), "before the match" unless the client's match is already recorded. 409 TOTAL_FEE_NOT_SET, ASK_OVER_REMAINING
   * (`details.remaining`), PAYMENT_ASK_LIMIT.
   */
  async createAsk(
    actor: ProfileActor,
    profileId: string,
    input: PaymentAskInput,
    correlationId: string,
  ): Promise<StaffPaymentLedger> {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const requestId = await this.saveAsk(unit, actor, profile, input);
      // The window's event is the client's "payment requested" line, with the ask's name and amount.
      await unit.appendEvent(
        this.event('payment.request_created', actor, requestId, correlationId),
      );
      return this.staffRead(unit, actor, profile);
    });
  }

  /** Adds one ask with its open payment window, and returns the window. The caller tells the client, or not. */
  private async saveAsk(
    unit: PaymentUnit,
    actor: ProfileActor,
    profile: PaymentProfile,
    input: PaymentAskInput,
  ) {
    const { agencyId, accountId } = actor;
    const state = await this.feeState(unit, agencyId, profile.id);
    refuse(askAmountRefusal(state.summary, input.amount));
    if (state.rows.length >= MAX_PAYMENT_ASKS) throw new AppError(409, 'PAYMENT_ASK_LIMIT');
    const matched = await unit.hasStandingMatch(agencyId, profile.id);
    const stage = stageOfNewAsk(state.requests, matched);
    const askId = await unit.insertInstalment(
      agencyId,
      profile.id,
      {
        position: state.rows.reduce((last, row) => Math.max(last, row.position), 0) + 1,
        name: input.name,
        amount: input.amount,
        dueOn: input.dueOn ?? null,
        beforeMatch: beforeMatchOfNewAsk(matched),
      },
      accountId,
    );
    const requestId = await this.openRequest(unit, actor, profile, stage, input.amount, askId);
    await this.followAgreements(unit, actor, profile.id, false);
    return requestId;
  }

  /**
   * Changes an open ask (its name, amount and due date; a due date left out is removed). The amount follows the same
   * rule as a new ask, counting the ask's own amount as free. 404 PAYMENT_ASK_NOT_FOUND, 409 PAYMENT_ASK_LOCKED once the
   * client reported paying it or it is paid, 409 ASK_OVER_REMAINING. The client is told (`payment.plan_changed`).
   */
  async changeAsk(
    actor: ProfileActor,
    profileId: string,
    askId: string,
    input: PaymentAskInput,
    correlationId: string,
  ): Promise<StaffPaymentLedger> {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const { agencyId, accountId } = actor;
      const state = await this.feeState(unit, agencyId, profile.id);
      const ask = state.asks.find((item) => item.id === askId);
      if (!ask) throw new AppError(404, 'PAYMENT_ASK_NOT_FOUND');
      refuse(changeRefusal(ask));
      refuse(askAmountRefusal(state.summary, input.amount, ask.amount));
      const dueOn = input.dueOn ?? null;
      if (ask.name === input.name && ask.amount === input.amount && ask.dueOn === dueOn)
        return this.staffRead(unit, actor, profile);
      const row = state.rows.find((item) => item.id === askId)!;
      await unit.updateInstalment(
        agencyId,
        askId,
        { ...row, name: input.name, amount: input.amount, dueOn },
        accountId,
      );
      if (ask.amount !== input.amount) {
        // The status check in the update is what stops a claim that arrived meanwhile.
        if (!(await unit.changeOpenRequest(agencyId, ask.requestId, input.amount, accountId)))
          throw new AppError(409, 'PAYMENT_ASK_LOCKED');
        await unit.appendEvent(
          this.event('payment.request_amount_changed', actor, ask.requestId, correlationId),
        );
        await this.followAgreements(unit, actor, profile.id, false);
      }
      await unit.appendEvent(this.event('payment.plan_changed', actor, profile.id, correlationId));
      return this.staffRead(unit, actor, profile);
    });
  }

  /**
   * Cancels an open ask: its window closes (the reference stops working) and it leaves the list. 404
   * PAYMENT_ASK_NOT_FOUND, 409 PAYMENT_ASK_LOCKED, 409 FIRST_ASK_HAS_LATER (the first ask while a later one exists).
   * The client is told (`payment.plan_changed`).
   */
  async cancelAsk(
    actor: ProfileActor,
    profileId: string,
    askId: string,
    correlationId: string,
  ): Promise<StaffPaymentLedger> {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const { agencyId, accountId } = actor;
      const state = await this.feeState(unit, agencyId, profile.id);
      const ask = state.asks.find((item) => item.id === askId);
      if (!ask) throw new AppError(404, 'PAYMENT_ASK_NOT_FOUND');
      refuse(cancelRefusal(ask, state.asks));
      if (!(await unit.cancelOpenRequest(agencyId, ask.requestId, accountId, 'ask_cancelled')))
        throw new AppError(409, 'PAYMENT_ASK_LOCKED');
      await unit.appendEvent(
        this.event('payment.request_cancelled', actor, ask.requestId, correlationId),
      );
      await unit.removeInstalment(agencyId, askId, accountId);
      await unit.renumberInstalments(agencyId, profile.id);
      await this.followAgreements(unit, actor, profile.id, true);
      await unit.appendEvent(this.event('payment.plan_changed', actor, profile.id, correlationId));
      return this.staffRead(unit, actor, profile);
    });
  }

  /**
   * Retired with "ask as you go" (18 December 2026): the up-front plan (`PUT .../instalments`), opening a planned part
   * (`POST .../instalments/{id}/open`) and the older two-part plan (`PUT .../fee-plan`). Refused with 409
   * USE_PAYMENT_ASKS so an older app cannot write a plan the new rules do not know.
   */
  retiredPlanRoute(actor: ProfileActor): never {
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
    throw new AppError(409, 'USE_PAYMENT_ASKS');
  }

  /** The client's fee as the rules read it, under the caller's lock. */
  private async feeState(unit: PaymentUnit, agencyId: string, profileId: string) {
    const [agreements, requests, payments, rows] = [
      await unit.agreements(agencyId, profileId),
      await unit.requests(agencyId, profileId),
      await unit.payments(agencyId, profileId),
      await unit.instalments(agencyId, profileId),
    ];
    return {
      requests,
      rows,
      asks: asksOf(rows, requests),
      summary: feeSummary(agreements.get('total') ?? null, requests, payments),
    };
  }

  /**
   * Keeps the agreements the rest of the platform reads (readiness, journey, client step, reports) in step with the
   * total and the asks (`derivedAgreements`). One that should not exist is removed only when `dropped` (an ask was just
   * cancelled or refunded), so an older client's agreements are never taken away by an unrelated change.
   */
  private async followAgreements(
    unit: PaymentUnit,
    actor: ProfileActor,
    profileId: string,
    dropped: boolean,
  ) {
    const { agencyId, accountId } = actor;
    const agreements = await unit.agreements(agencyId, profileId);
    const derived = derivedAgreements(
      agreements.get('total') ?? null,
      await unit.requests(agencyId, profileId),
    );
    for (const stage of ['registration', 'success'] as const) {
      const amount = derived[stage];
      if (amount === null) {
        if (dropped && agreements.has(stage))
          await unit.deleteAgreement(agencyId, profileId, stage);
      } else if (agreements.get(stage) !== amount) {
        await unit.setAgreement(agencyId, profileId, stage, amount, accountId);
      }
    }
  }

  /** Opens a payment window with a fresh reference. */
  private async openRequest(
    unit: PaymentUnit,
    actor: ProfileActor,
    profile: PaymentProfile,
    stage: 'registration' | 'success',
    amount: number,
    instalmentId: string | null,
  ) {
    const { agencyId, accountId } = actor;
    const letters = (await unit.agencyAppCode(agencyId))?.replace(/[^A-Z]/g, '').slice(0, 2);
    const prefix = letters?.length === 2 ? letters : 'PY';
    let requestId: string | null = null;
    for (let attempt = 0; attempt < 12 && !requestId; attempt++) {
      requestId = await unit.createRequest(
        agencyId,
        profile.id,
        amount,
        `${prefix}-${this.referenceDigits()}`,
        accountId,
        stage,
        instalmentId,
      );
    }
    if (!requestId) throw new AppError(503, 'PAYMENT_REFERENCE_UNAVAILABLE');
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
    const result = await this.db.inTransaction(actor.agencyId, async (unit) => {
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
      const done = await unit.confirmReceived(
        actor.agencyId,
        profile.id,
        request,
        actor.accountId,
        actor.role as 'agent' | 'admin',
        { paidOn, method: 'cash' },
      );
      if (typeof done === 'string') throw new AppError(409, 'CLAIM_REQUEST_CLOSED');
      await unit.appendEvent(
        this.event('payment.office_payment', actor, done.paymentId, correlationId),
      );
      await unit.notifyClaimDecision(actor.agencyId, profile, done.claimId, true);
      return this.read(unit, actor, profile, true);
    });
    await this.afterPaid(actor.agencyId, profileId, correlationId);
    return result;
  }

  /**
   * A payment staff received, written down in one form and confirmed at once, whatever way it was paid; the receipt
   * file is optional and follows through `attachInvoice` (owner, 26 December 2026: MSBD's older payments have none).
   * It answers the open ask `requestId`, or a new ask is made for it without asking the client. `total` sets the total
   * fee first. The same `submissionId` again returns the payment already made. 409 as in setTotalFee, createAsk and
   * recordOfficePayment, and BANK_REFERENCE_USED for a bKash or Nagad transaction ID that is already on a payment.
   */
  async recordReceived(
    actor: ProfileActor,
    profileId: string,
    input: ReceivedPaymentInput,
    correlationId: string,
  ): Promise<{ paymentId: string; ledger: StaffPaymentLedger }> {
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
    const today = dhakaDate.format(this.now());
    const paidOn = input.paidOn ?? today;
    if (paidOn > today)
      throw new AppError(400, 'INVALID_REQUEST', {
        fields: [{ path: 'paidOn', code: 'invalid' }],
      });
    const { agencyId, accountId } = actor;
    const result = await this.db.inTransaction(agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const before = await unit.receivedBySubmission(agencyId, profile.id, input.submissionId);
      if (before) return { paymentId: before, ledger: await this.staffRead(unit, actor, profile) };
      if (input.total !== undefined)
        await this.saveTotal(unit, actor, profile, input.total, correlationId);
      const requestId =
        input.requestId ??
        (await this.saveAsk(unit, actor, profile, { name: input.name!, amount: input.amount }));
      const request = (await unit.requests(agencyId, profile.id)).find(
        (row) => row.id === requestId,
      );
      if (!request) throw new AppError(404, 'PAYMENT_REQUEST_NOT_FOUND');
      if (request.status === 'claimed') throw new AppError(409, 'CLAIM_PENDING');
      if (request.status !== 'open') throw new AppError(409, 'CLAIM_REQUEST_CLOSED');
      if (input.amount !== request.amount) throw new AppError(409, 'CLAIM_AMOUNT_MISMATCH');
      const done = await unit.confirmReceived(
        agencyId,
        profile.id,
        request,
        accountId,
        actor.role as 'agent' | 'admin',
        {
          paidOn,
          method: input.method,
          paidTo: await this.bankPaidTo(unit, agencyId, input.bankId),
          submissionId: input.submissionId,
          ...(input.note ? { note: input.note } : {}),
          ...(input.txnRef ? { txnRef: input.txnRef } : {}),
          ...(input.senderNumber ? { senderNumber: input.senderNumber } : {}),
        },
      );
      if (done === 'referenceUsed') throw new AppError(409, 'BANK_REFERENCE_USED');
      if (done === 'closed') throw new AppError(409, 'CLAIM_REQUEST_CLOSED');
      await unit.appendEvent(
        this.event('payment.office_payment', actor, done.paymentId, correlationId),
      );
      await unit.notifyClaimDecision(agencyId, profile, done.claimId, true);
      return { paymentId: done.paymentId, ledger: await this.staffRead(unit, actor, profile) };
    });
    await this.afterPaid(agencyId, profileId, correlationId);
    return result;
  }

  /**
   * Corrects a payment that was confirmed by mistake, or gives money back. A reason is always required. The payment
   * stays on record, marked cancelled; its request is open again (or closed, for a refund), the client's matching
   * is held until it is paid again, and the client, their agent and the admins are told.
   */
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
      // A refund closes the window for good, so its ask is no longer asked for: it leaves the list (and the agenda),
      // and its amount is "not asked yet" again. Without a refund the ask is simply open again.
      const request = input.refund
        ? (await unit.requests(actor.agencyId, profile.id)).find((item) => item.id === reversed)
        : undefined;
      if (request?.instalmentId) {
        await unit.removeInstalment(actor.agencyId, request.instalmentId, actor.accountId);
        await unit.renumberInstalments(actor.agencyId, profile.id);
        await this.followAgreements(unit, actor, profile.id, true);
      }
      return this.read(unit, actor, profile, true);
    });
  }

  async getReceivingAccount(actor: ProfileActor) {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const { banks, wallets, qrKey } = await unit.receivingAccount(actor.agencyId);
      return { banks, wallets, hasQr: qrKey !== null };
    });
  }

  /** The agency's bank accounts, the main one first; the list sent replaces the one before. */
  async saveReceivingBanks(actor: ProfileActor, banks: ReceivingBank[], correlationId: string) {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      await unit.setReceivingBanks(actor.agencyId, banks);
      await unit.appendEvent(
        this.event('payment.receiving_account_changed', actor, actor.agencyId, correlationId),
      );
      const current = await unit.receivingAccount(actor.agencyId);
      return { banks, wallets: current.wallets, hasQr: current.qrKey !== null };
    });
  }

  /** The agency's bKash and Nagad numbers (owner, 29 December 2026); null takes one away. */
  async saveReceivingWallets(
    actor: ProfileActor,
    wallets: ReceivingWallets,
    correlationId: string,
  ) {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      await unit.setReceivingWallets(actor.agencyId, wallets);
      await unit.appendEvent(
        this.event('payment.receiving_account_changed', actor, actor.agencyId, correlationId),
      );
      const current = await unit.receivingAccount(actor.agencyId);
      return { banks: current.banks, wallets, hasQr: current.qrKey !== null };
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
        const profile = await this.profileOf(unit, actor, { kind: 'own' });
        if (!canReadReceivingAccount(await unit.requests(actor.agencyId, profile.id))) return null;
      }
      const { banks, qrKey } = await unit.receivingAccount(actor.agencyId);
      return actor.role === 'admin' || banks.length ? qrKey : null;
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

  async submitClaim(
    actor: ProfileActor,
    requestId: string,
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
        if (current)
          previousKey = (await unit.claimReceipt(actor.agencyId, profile.id, current.id))?.key;
        else if (!(await unit.markClaimed(actor.agencyId, requestId)))
          throw new AppError(409, 'CLAIM_REQUEST_CLOSED');
        const paidTo = await this.bankPaidTo(unit, actor.agencyId, input.bankId);
        const claim = await unit.saveClaim(
          actor.agencyId,
          requestId,
          actor.accountId,
          actor.role as 'member' | 'agent' | 'admin',
          { ...input, amount: input.amount ?? request.amount, paidOn, paidTo },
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

  /** The bank account a payment went to, in short, or null when it was not said. */
  private async bankPaidTo(unit: PaymentUnit, agencyId: string, bankId: string | undefined) {
    if (!bankId) return null;
    const bank = (await unit.receivingAccount(agencyId)).banks.find(({ id }) => id === bankId);
    // The agency took the account away in the meantime: the page reads the list again.
    if (!bank) throw new AppError(409, 'PAYMENT_BANK_GONE');
    return bankChoice(bank);
  }

  private async claimAttempt(
    unit: PaymentUnit,
    actor: ProfileActor,
    target: PaymentTarget,
    requestId: string,
    input: ClaimInput,
    lock = false,
  ) {
    const profile = await this.profileOf(unit, actor, target, lock);
    if (target.kind === 'client' && (profile.ownerAccountId || profile.serviceMode !== 'assisted'))
      throw new AppError(409, 'CLAIM_MEMBER_MUST_SUBMIT');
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
    let confirmedFor: string | null = null;
    const result = await this.db.inTransaction(actor.agencyId, async (unit) => {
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
      if (paymentId) confirmedFor = profile.id;
      return { paymentId };
    });
    if (confirmedFor) await this.afterPaid(actor.agencyId, confirmedFor, correlationId);
    return result;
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
  ): Promise<StaffPaymentLedger | MemberPaymentLedger> {
    const agreements = await unit.agreements(actor.agencyId, profile.id);
    const payments = await unit.payments(actor.agencyId, profile.id);
    const requests = await unit.requests(actor.agencyId, profile.id);
    const claims = await unit.claims(actor.agencyId, profile.id);
    const asks = asksOf(await unit.instalments(actor.agencyId, profile.id), requests);
    const ledger = {
      ...ledgerOf(profile, agreements, payments, showReasons),
      fee: feeSummary(agreements.get('total') ?? null, requests, payments),
      asks,
      instalments: asInstalments(asks),
      requests,
      claims,
    };
    const account =
      showReasons || canReadReceivingAccount(requests)
        ? await unit.receivingAccount(actor.agencyId)
        : null;
    return showReasons
      ? {
          ...ledger,
          receivingAccountConfigured: Boolean(
            account?.banks.length || account?.wallets.bkash || account?.wallets.nagad,
          ),
          bankChoices: account?.banks.map(bankChoice) ?? [],
        }
      : {
          ...ledger,
          receivingAccount: mainAccount(account),
          receivingBanks: account?.banks ?? [],
          receivingWallets: account?.wallets ?? null,
        };
  }

  /** The ledger as staff see it. */
  private async staffRead(unit: PaymentUnit, actor: ProfileActor, profile: PaymentProfile) {
    return (await this.read(unit, actor, profile, true)) as StaffPaymentLedger;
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
