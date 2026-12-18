import { z } from 'zod';
import {
  MAX_PAYMENT_AMOUNT,
  type AgreementStage,
  type FeeSummary,
  type Instalment,
  type InstalmentRow,
  type PaymentAsk,
  type PaymentRequest,
  type PaymentRow,
  type PaymentStage,
} from './payment.js';

export type { FeeSummary, PaymentAsk };

/**
 * "Ask as you go" (owner, 18 December 2026; docs/features/payment-asks.md). Replaces planning every instalment up
 * front (7 and 16 December 2026).
 *
 * - Staff save the client's total fee on its own. It can change later, never below what is already paid or reported
 *   (`TOTAL_BELOW_PAID`), and never below what is asked for now (`TOTAL_BELOW_ASKED`: change or cancel an open ask
 *   first), so "not asked yet" is never negative.
 * - Staff ask for one payment at a time: a name (free text), an amount and an optional due date. The ask is open for
 *   the client at once (Pay now). A total must be set first (`TOTAL_FEE_NOT_SET`), and the amount is at most what is
 *   not asked yet (`ASK_OVER_REMAINING`).
 * - An open ask can be changed (the same amount rule) or cancelled. Once the client reported paying it, or it is paid,
 *   it is locked (`PAYMENT_ASK_LOCKED`).
 * - The first ask is the fee before matching (stage `registration`): the search starts when it is paid. Every later
 *   ask, and every ask made after the client's match, is stage `success`. The first ask cannot be cancelled while a later one exists (`FIRST_ASK_HAS_LATER`), so a
 *   client is never left with later asks and no first one.
 * - Before or after the match is decided by when the ask is made: before the client's match is recorded it is
 *   "before the match" (a match request waits for it), after that it is "after the match".
 *
 * An ask is stored as a `fee_instalments` row with its payment window (`payment_requests` row) opened in the same
 * transaction, so receipts, claims, the agenda and the match request keep reading the same tables.
 */
const fail = (key: string) => ({ error: key });

/** At most this many asks are live for one client at a time (cancelled ones do not count). */
export const MAX_PAYMENT_ASKS = 20;

const money = (min: number) =>
  z
    .number(fail('invalid'))
    .int(fail('invalid'))
    .min(min, fail('outOfRange'))
    .max(MAX_PAYMENT_AMOUNT, fail('outOfRange'));

export const totalFeeInputSchema = z.object({ amount: money(1) }).strict();
export type TotalFeeInput = z.output<typeof totalFeeInputSchema>;

/** A new ask, or the whole of a changed one. A due date left out means none. */
export const paymentAskInputSchema = z
  .object({
    name: z
      .string(fail('invalid'))
      .trim()
      .min(1, fail('required'))
      .max(60, fail('tooLong'))
      .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value), fail('invalid')),
    amount: money(1),
    dueOn: z.iso.date(fail('invalid')).nullable().optional(),
  })
  .strict();
export type PaymentAskInput = z.output<typeof paymentAskInputSchema>;

/** A stored ask with when it was made, before its status is read from its payment window. */
export type AskRow = InstalmentRow & { createdAt: string };

/** Whether a payment window still counts (open, reported or paid). */
const live = (request: PaymentRequest) => request.status !== 'cancelled';

/**
 * The asks in order, each with the status of its live payment window. A row without one (cancelled, or a part of an
 * older plan that was never opened) is not an ask any more and is left out.
 */
export function asksOf(rows: readonly AskRow[], requests: readonly PaymentRequest[]): PaymentAsk[] {
  return rows.flatMap((row) => {
    const request = requests.find((item) => item.instalmentId === row.id && live(item));
    if (!request) return [];
    const status: PaymentAsk['status'] =
      request.status === 'confirmed' ? 'paid' : request.status === 'claimed' ? 'claimed' : 'open';
    return [
      {
        id: row.id,
        name: row.name,
        amount: row.amount,
        dueOn: row.dueOn,
        beforeMatch: row.beforeMatch,
        stage: request.stage,
        status,
        canChange: status === 'open',
        requestId: request.id,
        referenceCode: request.referenceCode,
        createdAt: row.createdAt,
      },
    ];
  });
}

/** The asks in the older `instalments` shape the agent app reads, numbered in order. */
export const asInstalments = (asks: readonly PaymentAsk[]): Instalment[] =>
  asks.map((ask, index) => ({
    id: ask.id,
    position: index + 1,
    name: ask.name,
    amount: ask.amount,
    dueOn: ask.dueOn,
    beforeMatch: ask.beforeMatch,
    status: ask.status,
    requestId: ask.requestId,
    referenceCode: ask.referenceCode,
  }));

/** Where the client's fee stands (see `FeeSummary`). */
export function feeSummary(
  total: number | null,
  requests: readonly PaymentRequest[],
  payments: readonly Pick<PaymentRow, 'amount' | 'voided' | 'receipt'>[],
): FeeSummary {
  const sum = (items: readonly { amount: number }[]) =>
    items.reduce((all, item) => all + item.amount, 0);
  const kept = payments.filter((payment) => !payment.voided);
  // A payment from the payment flow has a receipt and is counted through its window; an older one recorded by hand
  // has neither, and still counts as money asked for and received.
  const older = sum(kept.filter((payment) => !payment.receipt));
  const windows = requests.filter(live);
  const asked = sum(windows) + older;
  return {
    total,
    paid: sum(kept),
    waiting: sum(windows.filter((request) => request.status !== 'confirmed')),
    notAskedYet: total === null ? null : total - asked,
    asked,
    locked: sum(windows.filter((request) => request.status !== 'open')) + older,
  };
}

export type Refusal = { status: number; code: string; details?: Record<string, unknown> };

/**
 * Whether an ask of `amount` fits. `current` is the amount of the ask being changed (it is already counted as asked).
 */
export function askAmountRefusal(summary: FeeSummary, amount: number, current = 0): Refusal | null {
  if (summary.total === null || summary.notAskedYet === null)
    return { status: 409, code: 'TOTAL_FEE_NOT_SET' };
  const remaining = summary.notAskedYet + current;
  if (amount > remaining)
    return { status: 409, code: 'ASK_OVER_REMAINING', details: { remaining } };
  return null;
}

/** Whether the total may become `next`: never below what is paid or reported, nor below what is asked for. */
export function totalRefusal(summary: FeeSummary, next: number): Refusal | null {
  if (next < summary.locked)
    return { status: 409, code: 'TOTAL_BELOW_PAID', details: { minimum: summary.locked } };
  if (next < summary.asked)
    return { status: 409, code: 'TOTAL_BELOW_ASKED', details: { minimum: summary.asked } };
  return null;
}

/** An ask may change or be cancelled only while it is open. */
export const changeRefusal = (ask: PaymentAsk): Refusal | null =>
  ask.canChange ? null : { status: 409, code: 'PAYMENT_ASK_LOCKED' };

/** The first ask cannot be cancelled while a later ask exists. */
export const cancelRefusal = (ask: PaymentAsk, asks: readonly PaymentAsk[]): Refusal | null =>
  changeRefusal(ask) ??
  (ask.stage === 'registration' && asks.some((other) => other.id !== ask.id)
    ? { status: 409, code: 'FIRST_ASK_HAS_LATER' }
    : null);

/**
 * A new ask is the fee before matching (`registration`) when no live first-stage window exists yet and the client is
 * not matched; otherwise it is a later one (`success`). A client matched without paying a first fee (let through by an
 * admin) is asked for after-match money only.
 */
export const stageOfNewAsk = (
  requests: readonly PaymentRequest[],
  matched: boolean,
): PaymentStage =>
  matched || requests.some((request) => live(request) && request.stage === 'registration')
    ? 'success'
    : 'registration';

/** Made before the client's match was recorded, the ask is "before the match". */
export const beforeMatchOfNewAsk = (matched: boolean) => !matched;

/**
 * The agreements the rest of the platform reads (readiness, journey, client step, reports), from the total and the
 * asks: `registration` = the first ask's amount, `success` = the rest of the total. With no first ask but later asks
 * (a client matched without a first fee, or a first ask refunded) the whole total is `success`. Null means the
 * agreement should not exist. Returns only the two derived stages; `total` is saved as it is.
 */
export function derivedAgreements(
  total: number | null,
  requests: readonly PaymentRequest[],
): Record<Exclude<AgreementStage, 'total'>, number | null> {
  const first = requests.find((request) => live(request) && request.stage === 'registration');
  const registration = first?.amount ?? null;
  const later = requests.some((request) => live(request) && request.stage === 'success');
  return {
    registration,
    success:
      total === null || (registration === null && !later)
        ? null
        : Math.max(total - (registration ?? 0), 0),
  };
}
