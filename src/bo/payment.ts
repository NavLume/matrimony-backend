import { z } from 'zod';

/**
 * Payments recorded in the office (decided with Shammo Bhai on 16 October 2026). Money is paid outside
 * the platform; the platform keeps what each client agreed to pay and what they paid.
 *
 * - Two stages: `registration` (the fee before a match) and `success` (the fee after a match).
 * - A client has an agreed amount per stage, set by their agent (or an admin). It is a record of what
 *   was agreed, not a charge.
 * - A payment is never changed or deleted. An admin cancels a mistaken one with a reason and a new one
 *   is entered. The invoice file (PDF, JPG or PNG, up to 5 MB) is attached once.
 * - An agent sees the payments of their own clients; a client sees their own; an admin sees all.
 */
const fail = (key: string) => ({ error: key });

export const PAYMENT_STAGES = ['registration', 'success'] as const;
export type PaymentStage = (typeof PAYMENT_STAGES)[number];
/** What a request or a payment is for: a fee stage, or `other` — a payment the member sends without being asked. */
export type RequestStage = PaymentStage | 'other';
/** How many of a member's own payments may wait for the office at the same time. */
export const MAX_PENDING_OTHER_PAYMENTS = 3;
/** What an agreement can be for: the whole fee (`total`), or, in older records, one stage. */
export const AGREEMENT_STAGES = ['registration', 'success', 'total'] as const;
export type AgreementStage = (typeof AGREEMENT_STAGES)[number];
export const PAYMENT_METHODS = ['cash', 'bank', 'bkash', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number] | 'bangla_qr';

export const MAX_PAYMENT_AMOUNT = 100_000_000;
export const MAX_INVOICE_BYTES = 5 * 1024 * 1024;
export const MAX_RECEIVING_QR_BYTES = 2 * 1024 * 1024;
export const INVOICE_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export type InvoiceType = (typeof INVOICE_TYPES)[number];
export const INVOICE_EXTENSION: Record<InvoiceType, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};

const amount = (min: number) =>
  z
    .number(fail('invalid'))
    .int(fail('invalid'))
    .min(min, fail('outOfRange'))
    .max(MAX_PAYMENT_AMOUNT, fail('outOfRange'));
const text = (max: number) =>
  z
    .string(fail('invalid'))
    .trim()
    .max(max, fail('tooLong'))
    .transform((value) => (value === '' ? undefined : value))
    .optional();

export const paymentInputSchema = z
  .object({
    stage: z.enum(PAYMENT_STAGES, fail('invalidOption')),
    amount: amount(1),
    paidOn: z.string(fail('invalid')).regex(/^\d{4}-\d{2}-\d{2}$/, fail('invalid')),
    method: z.enum(PAYMENT_METHODS, fail('invalidOption')),
    reference: text(60),
    note: text(300),
    /** For a success fee: the accepted proposal it came from. */
    connectionId: z.uuid(fail('invalid')).optional(),
  })
  .strict()
  .refine((value) => !value.connectionId || value.stage === 'success', {
    path: ['connectionId'],
    message: 'invalid',
  });
export type PaymentInput = z.output<typeof paymentInputSchema>;

export const agreementInputSchema = z.object({ amount: amount(0) }).strict();
export const stageParamSchema = z.enum(AGREEMENT_STAGES, fail('invalidOption'));

export const feePlanSchema = z
  .object({ beforeMatch: amount(0), afterMatch: amount(0) })
  .strict()
  .refine((value) => value.beforeMatch + value.afterMatch > 0, {
    path: ['beforeMatch'],
    message: 'outOfRange',
  })
  .refine((value) => value.beforeMatch + value.afterMatch <= MAX_PAYMENT_AMOUNT, {
    path: ['afterMatch'],
    message: 'outOfRange',
  });
export type FeePlan = z.output<typeof feePlanSchema>;

export const hasFeePlan = (agreements: ReadonlyMap<AgreementStage, number>) =>
  agreements.has('registration') && agreements.has('total');

const requiredText = (max: number) =>
  z.string(fail('invalid')).trim().min(1, fail('required')).max(max, fail('tooLong'));
export const receivingAccountSchema = z
  .object({
    accountName: requiredText(160),
    bank: requiredText(120),
    branch: requiredText(120),
    accountNumber: requiredText(40),
    routingNumber: requiredText(40),
  })
  .strict();
export type ReceivingAccountDetails = z.output<typeof receivingAccountSchema>;
export type ReceivingAccount = ReceivingAccountDetails & { hasQr: boolean };

export interface PaymentRequest {
  id: string;
  stage: RequestStage;
  amount: number;
  status: 'open' | 'claimed' | 'confirmed' | 'cancelled';
  referenceCode: string;
  createdAt: string;
}

export const CLAIM_HEADER = 'x-payment-claim';
export const MAX_CLAIM_HEADER_BYTES = 1024;
export const claimInputSchema = z
  .object({
    method: z.enum(['bank_transfer', 'bangla_qr'], fail('invalidOption')),
    amount: amount(1).optional(),
    paidOn: z.iso.date(fail('invalid')).optional(),
    txnRef: text(60).refine((value) => value === undefined || !/[\p{Cc}\p{Cs}]/u.test(value), {
      message: 'invalid',
    }),
    submissionId: z.uuid(fail('invalid')),
    previousSubmissionId: z.uuid(fail('invalid')).optional(),
  })
  .strict();
export type ClaimInput = z.output<typeof claimInputSchema>;
/** A payment the member sends on their own: there is no request to take the amount from, so it must be given. */
export const ownPaymentClaimSchema = claimInputSchema
  .omit({ previousSubmissionId: true })
  .extend({ amount: amount(1) });

const decisionVersion = { submissionId: z.uuid(fail('invalid')) };
export const confirmClaimSchema = z
  .object({
    ...decisionVersion,
    amount: amount(1),
    bankRef: text(60).refine(
      (value) =>
        value === undefined ||
        (!/[\p{Cc}\p{Cs}]/u.test(value) && value.replace(/[\s-]/g, '').length > 0),
      fail('invalid'),
    ),
    creditedOn: z.iso.date(fail('invalid')).optional(),
  })
  .strict();
export const reversePaymentSchema = z
  .object({
    reason: z
      .string(fail('required'))
      .trim()
      .min(3, fail('tooShort'))
      .max(300, fail('tooLong'))
      .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value), fail('invalid')),
    /** A refund: the money goes back, so the request is closed instead of asking for it again. */
    refund: z.boolean().optional(),
  })
  .strict();
export type ReversePaymentInput = z.output<typeof reversePaymentSchema>;

export const officePaymentSchema = z
  .object({ amount: amount(1), paidOn: z.iso.date(fail('invalid')).optional() })
  .strict();
export type OfficePaymentInput = z.output<typeof officePaymentSchema>;

/** Money staff took in the office without asking for it first: any amount. The ID makes a resend harmless. */
export const receivedMoneySchema = officePaymentSchema.extend({
  submissionId: z.uuid(fail('invalid')),
});
export type ReceivedMoneyInput = z.output<typeof receivedMoneySchema>;

/** Where staff put a confirmed payment: any part to each fee. What is left stays unassigned. */
export const allocationSchema = z
  .object({ beforeMatch: amount(0), afterMatch: amount(0) })
  .strict();
export type Allocation = z.output<typeof allocationSchema>;

export const rejectClaimSchema = z
  .object({
    ...decisionVersion,
    reason: z
      .string(fail('required'))
      .trim()
      .min(3, fail('tooShort'))
      .max(300, fail('tooLong'))
      .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value), fail('invalid')),
  })
  .strict();
export type ClaimDecision =
  | ({ kind: 'confirm' } & z.output<typeof confirmClaimSchema>)
  | ({ kind: 'reject' } & z.output<typeof rejectClaimSchema>);

export interface StaffPaymentClaim {
  claim: PaymentClaim;
  request: PaymentRequest;
  profile: { id: string; fullName: string; memberCode: string };
}

export interface PaymentClaim {
  id: string;
  requestId: string;
  status: 'pending' | 'confirmed' | 'rejected' | 'not_found';
  method: ClaimInput['method'] | 'cash';
  amount: number;
  paidOn: string;
  txnRef: string | null;
  receipt: { mime: InvoiceType; size: number };
  submissionId: string;
  submittedAt: string;
  updatedAt: string;
  decisionNote?: string;
}

export type ClaimReceipt = { key: string; mime: InvoiceType; size: number };

export const voidInputSchema = z
  .object({
    reason: z.string(fail('required')).trim().min(3, fail('tooShort')).max(300, fail('tooLong')),
  })
  .strict();

/**
 * Deleting a payment record (admins only, from 21 October 2026): a longer reason than a cancellation, because
 * nothing can be brought back. What was deleted is kept as a short record (amount, stage, date, why, who).
 */
export const deletePaymentSchema = z
  .object({
    reason: z.string(fail('required')).trim().min(5, fail('tooShort')).max(300, fail('tooLong')),
  })
  .strict();

export interface PaymentRow {
  /** How much of it counts toward each fee. Set by staff; before that, the instalment it was asked for. */
  allocation?: Allocation;
  id: string;
  stage: RequestStage;
  amount: number;
  paidOn: string;
  method: PaymentMethod;
  reference: string | null;
  note: string | null;
  /** The accepted proposal a success fee came from. */
  connection: { id: string; memberCode: string; fullName: string } | null;
  receivedBy: string;
  createdAt: string;
  invoice: { name: string; mime: InvoiceType; size: number } | null;
  /** When it was cancelled and why. The reason is for the office; a client sees null. */
  voided: { at: string; reason: string | null } | null;
  /** Changes to the amount, oldest first. Only the office sees them (a client gets an empty list). */
  amountChanges: AmountChange[];
  receipt?: { number: string; referenceCode: string };
}

export interface AmountChange {
  from: number;
  to: number;
  reason: string;
  at: string;
  by: string;
}

export interface StageSummary {
  agreed: number | null;
  paid: number;
  /** The agreed amount less what was paid. Null while no amount is agreed. */
  balance: number | null;
}

export interface PaymentLedger {
  profile: { id: string; memberCode: string; fullName: string };
  stages: Record<PaymentStage, StageSummary>;
  /** The whole fee: the agreed total, everything paid (both stages) and what is left. */
  total: StageSummary;
  /** Money received that staff have not put to either fee yet. */
  unassigned: number;
  payments: PaymentRow[];
}

export type StaffPaymentLedger = PaymentLedger & {
  requests: PaymentRequest[];
  claims: PaymentClaim[];
  receivingAccountConfigured: boolean;
};
export type MemberPaymentLedger = PaymentLedger & {
  requests: PaymentRequest[];
  claims: PaymentClaim[];
  receivingAccount: ReceivingAccount | null;
};

/** A new amount for a recorded payment, with the reason it was changed. Admins only. */
export const amountChangeSchema = z
  .object({
    amount: amount(1),
    reason: z.string(fail('required')).trim().min(3, fail('tooShort')).max(300, fail('tooLong')),
  })
  .strict();
export type AmountChangeInput = z.output<typeof amountChangeSchema>;
