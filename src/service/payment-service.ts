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
  hasFeePlan,
  instalmentsOf,
  type InstalmentPlan,
  type AgreementStage,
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

/** The first instalment is the fee before matching; every later one is paid after it. */
const stageAt = (position: number) => (position === 1 ? 'registration' : 'success');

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

  /**
   * Sets a client's instalments (see `instalmentPlanSchema`). Runs under the profile lock, like every fee change. The
   * first instalment is opened for payment at once; the others wait for the agent to open them. The agreements follow
   * the plan: `registration` = the first, `success` = the rest, `total` = all.
   */
  async setInstalments(
    actor: ProfileActor,
    profileId: string,
    plan: InstalmentPlan,
    correlationId: string,
  ) {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const { agencyId, accountId } = actor;
      const state = instalmentsOf(
        await unit.instalments(agencyId, profile.id),
        await unit.requests(agencyId, profile.id),
      );
      const byId = new Map(state.map((item) => [item.id, item]));
      const items = plan.instalments.map((item, index) => ({
        ...item,
        position: index + 1,
        dueOn: item.dueOn ?? null,
        // The first is the fee before matching; a later one keeps its answer unless the agent changed it.
        beforeMatch:
          index === 0 ||
          (item.beforeMatch ?? (item.id ? byId.get(item.id)?.beforeMatch : undefined) ?? false),
      }));
      for (const item of items)
        if (item.id && !byId.has(item.id)) throw new AppError(404, 'INSTALMENT_NOT_FOUND');
      // Money already reported or received ties an instalment to its amount and its place.
      for (const old of state) {
        if (old.status !== 'claimed' && old.status !== 'paid') continue;
        const next = items.find((item) => item.id === old.id);
        if (!next || next.amount !== old.amount || next.position !== old.position)
          throw new AppError(409, 'INSTALMENT_LOCKED');
      }
      let changed = false;
      const kept = new Set(items.flatMap((item) => (item.id ? [item.id] : [])));
      for (const old of state) {
        if (kept.has(old.id)) continue;
        if (old.requestId) await this.closeRequest(unit, actor, old.requestId, correlationId);
        await unit.removeInstalment(agencyId, old.id, accountId);
        changed = true;
      }
      for (const item of items) {
        const old = item.id ? byId.get(item.id) : undefined;
        const fields = {
          position: item.position,
          name: item.name,
          amount: item.amount,
          dueOn: item.dueOn,
          beforeMatch: item.beforeMatch,
        };
        if (!old) {
          await unit.insertInstalment(agencyId, profile.id, fields, accountId);
          changed = true;
          continue;
        }
        if (
          old.position !== item.position ||
          old.name !== item.name ||
          old.amount !== item.amount ||
          old.dueOn !== item.dueOn ||
          old.beforeMatch !== item.beforeMatch
        ) {
          await unit.updateInstalment(agencyId, old.id, fields, accountId);
          changed = true;
        }
        if (old.status !== 'open' || !old.requestId) continue;
        // An open window follows the instalment: a new amount, or a new stage when it moves to or from the first place.
        if (stageAt(old.position) !== stageAt(item.position)) {
          await this.closeRequest(unit, actor, old.requestId, correlationId);
          await this.openRequest(
            unit,
            actor,
            profile,
            stageAt(item.position),
            item.amount,
            old.id,
            correlationId,
          );
        } else if (old.amount !== item.amount) {
          if (!(await unit.changeOpenRequest(agencyId, old.requestId, item.amount, accountId)))
            throw new AppError(409, 'INSTALMENT_LOCKED');
          await unit.appendEvent(
            this.event('payment.request_amount_changed', actor, old.requestId, correlationId),
          );
        }
      }
      // The first instalment is always open for payment.
      const now = instalmentsOf(
        await unit.instalments(agencyId, profile.id),
        await unit.requests(agencyId, profile.id),
      );
      const first = now[0];
      if (first && first.status === 'not_open')
        await this.openRequest(
          unit,
          actor,
          profile,
          'registration',
          first.amount,
          first.id,
          correlationId,
        );

      const previous = await unit.agreements(agencyId, profile.id);
      const amounts = [
        ['registration', items[0]!.amount],
        ['success', items.slice(1).reduce((sum, item) => sum + item.amount, 0)],
        ['total', items.reduce((sum, item) => sum + item.amount, 0)],
      ] as const;
      const totalChanged = previous.get('total') !== amounts[2][1];
      for (const [stage, amount] of amounts)
        if (previous.get(stage) !== amount) {
          await unit.setAgreement(agencyId, profile.id, stage, amount, accountId);
          changed = true;
        }
      // The client is told what changed: a new total, or (16 December 2026) the same total split differently, for
      // example two parts combined into one, a new name or a new date.
      if (changed)
        await unit.appendEvent(
          this.event(
            totalChanged ? 'payment.agreement_set' : 'payment.plan_changed',
            actor,
            profile.id,
            correlationId,
          ),
        );
      return this.read(unit, actor, profile, true);
    });
  }

  /** Opens an instalment for payment, when it is due. 409 INSTALMENT_ALREADY_OPEN when it was opened before. */
  async openInstalment(
    actor: ProfileActor,
    profileId: string,
    instalmentId: string,
    correlationId: string,
  ) {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const found = instalmentsOf(
        await unit.instalments(actor.agencyId, profile.id),
        await unit.requests(actor.agencyId, profile.id),
      ).find((item) => item.id === instalmentId);
      if (!found) throw new AppError(404, 'INSTALMENT_NOT_FOUND');
      if (found.status !== 'not_open') throw new AppError(409, 'INSTALMENT_ALREADY_OPEN');
      await this.openRequest(
        unit,
        actor,
        profile,
        stageAt(found.position),
        found.amount,
        found.id,
        correlationId,
      );
      return this.read(unit, actor, profile, true);
    });
  }

  /** Cancels an open window. A reported or paid one is never closed here (the plan rules refuse that first). */
  private async closeRequest(
    unit: PaymentUnit,
    actor: ProfileActor,
    requestId: string,
    correlationId: string,
  ) {
    if (!(await unit.changeOpenRequest(actor.agencyId, requestId, 0, actor.accountId)))
      throw new AppError(409, 'INSTALMENT_LOCKED');
    await unit.appendEvent(
      this.event('payment.request_cancelled', actor, requestId, correlationId),
    );
  }

  /** Opens a payment window with a fresh reference. */
  private async openRequest(
    unit: PaymentUnit,
    actor: ProfileActor,
    profile: PaymentProfile,
    stage: 'registration' | 'success',
    amount: number,
    instalmentId: string | null,
    correlationId: string,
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
    await unit.appendEvent(this.event('payment.request_created', actor, requestId, correlationId));
  }

  /**
   * The older two-part plan (before and after a match). Still used by apps that do not know instalments yet. Once a
   * client has instalments it is refused (409 USE_INSTALMENTS), so it can never overwrite names or extra parts.
   */
  async setFeePlan(actor: ProfileActor, profileId: string, plan: FeePlan, correlationId: string) {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      // Lock the same profile row as Matched and the legacy agreement route, even before any agreements exist.
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const { agencyId, accountId } = actor;
      if ((await unit.instalments(agencyId, profile.id)).length > 0)
        throw new AppError(409, 'USE_INSTALMENTS');
      const previous = await unit.agreements(agencyId, profile.id);
      // The after-match request opens when the client is marked matched; once matched, it follows the plan too.
      const createdBefore = await this.syncRequest(
        unit,
        actor,
        profile,
        'registration',
        plan.beforeMatch,
        true,
        correlationId,
      );
      const createdAfter = await this.syncRequest(
        unit,
        actor,
        profile,
        'success',
        plan.afterMatch,
        profile.status === 'matched',
        correlationId,
      );
      const needsRequest = createdBefore || createdAfter;

      const amounts = [
        ['registration', plan.beforeMatch],
        ['success', plan.afterMatch],
        ['total', plan.beforeMatch + plan.afterMatch],
      ] as const;
      const changes = amounts.filter(([stage, amount]) => previous.get(stage) !== amount);
      for (const [stage, amount] of changes)
        await unit.setAgreement(agencyId, profile.id, stage, amount, accountId);
      if (changes.length || needsRequest)
        await unit.appendEvent(
          this.event('payment.agreement_set', actor, profile.id, correlationId),
        );
      return this.read(unit, actor, profile, true);
    });
  }

  /**
   * Brings a stage's request in line with the plan: an open one takes the new amount (zero closes it), a claimed or
   * confirmed one cannot change (409 AMOUNT_LOCKED), and a missing one is opened when `create` and the amount is
   * above zero. Returns whether a request was opened.
   */
  private async syncRequest(
    unit: PaymentUnit,
    actor: ProfileActor,
    profile: PaymentProfile,
    stage: 'registration' | 'success',
    amount: number,
    create: boolean,
    correlationId: string,
  ): Promise<boolean> {
    const { agencyId, accountId } = actor;
    const request = (await unit.requests(agencyId, profile.id)).find(
      (row) => row.stage === stage && row.status !== 'cancelled',
    );
    if (request && request.amount !== amount) {
      if (
        request.status !== 'open' ||
        !(await unit.changeOpenRequest(agencyId, request.id, amount, accountId))
      )
        throw new AppError(409, 'AMOUNT_LOCKED');
      const type = amount === 0 ? 'payment.request_cancelled' : 'payment.request_amount_changed';
      await unit.appendEvent(this.event(type, actor, request.id, correlationId));
      return false;
    }
    if (request || amount <= 0 || !create) return false;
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
      );
    }
    if (!requestId) throw new AppError(503, 'PAYMENT_REFERENCE_UNAVAILABLE');
    await unit.appendEvent(this.event('payment.request_created', actor, requestId, correlationId));
    return true;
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
    await this.afterPaid(actor.agencyId, profileId, correlationId);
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
        const profile = await this.profileOf(unit, actor, { kind: 'own' });
        if (!canReadReceivingAccount(await unit.requests(actor.agencyId, profile.id))) return null;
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
        const claim = await unit.saveClaim(
          actor.agencyId,
          requestId,
          actor.accountId,
          actor.role as 'member' | 'agent' | 'admin',
          { ...input, amount: input.amount ?? request.amount, paidOn },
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
  ) {
    const agreements = await unit.agreements(actor.agencyId, profile.id);
    const payments = await unit.payments(actor.agencyId, profile.id);
    const requests = await unit.requests(actor.agencyId, profile.id);
    const claims = await unit.claims(actor.agencyId, profile.id);
    const instalments = instalmentsOf(await unit.instalments(actor.agencyId, profile.id), requests);
    const ledger = {
      ...ledgerOf(profile, agreements, payments, showReasons),
      instalments,
      requests,
      claims,
    };
    const account =
      showReasons || canReadReceivingAccount(requests)
        ? await unit.receivingAccount(actor.agencyId)
        : null;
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
