import { z } from 'zod';
import { normalizePhone } from './phone-number.js';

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
/** What an agreement can be for: the whole fee (`total`), or, in older records, one stage. */
export const AGREEMENT_STAGES = ['registration', 'success', 'total'] as const;
export type AgreementStage = (typeof AGREEMENT_STAGES)[number];
export const PAYMENT_METHODS = ['cash', 'bank', 'bkash', 'nagad', 'other'] as const;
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

/** The old agreement route (`PUT .../agreements/{stage}`): only `total` is still taken, as the total fee. */
export const agreementInputSchema = z.object({ amount: amount(0) }).strict();
export const stageParamSchema = z.enum(AGREEMENT_STAGES, fail('invalidOption'));

/**
 * One ask in the older shape the agent app reads (`instalments` in the ledger), kept while that app still uses it.
 * Since "ask as you go" (18 December 2026) every entry is asked for, so the status is never `not_open`; see
 * `PaymentAsk` in bo/payment-ask.ts for the current shape.
 */
export interface Instalment {
  id: string;
  position: number;
  name: string;
  amount: number;
  dueOn: string | null;
  /** Asked for before the client's match was recorded. */
  beforeMatch: boolean;
  status: 'open' | 'claimed' | 'paid';
  /** The payment window (request) of the ask. */
  requestId: string | null;
  referenceCode: string | null;
}

/** A stored ask (`fee_instalments` row), before its status is read from its request. */
export interface InstalmentRow {
  id: string;
  position: number;
  name: string;
  amount: number;
  dueOn: string | null;
  beforeMatch: boolean;
}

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

/** The agency's bank accounts, the main one first (owner, 30 December 2026). The client picks the one they pay into. */
export const MAX_RECEIVING_BANKS = 10;
const receivingBank = receivingAccountSchema.extend({ id: z.uuid(fail('invalid')) }).strict();
export type ReceivingBank = z.output<typeof receivingBank>;
export const receivingBanksSchema = z
  .object({
    banks: z
      .array(receivingBank)
      .max(MAX_RECEIVING_BANKS, fail('tooLong'))
      .refine((banks) => new Set(banks.map(({ id }) => id)).size === banks.length, fail('invalid')),
  })
  .strict();

/** A bank account in short: enough to know it by, without the whole number. */
export interface BankChoice {
  id: string;
  bank: string;
  branch: string;
  /** The last four characters of the account number. */
  accountEnd: string;
}
export const bankChoice = ({ id, bank, branch, accountNumber }: ReceivingBank): BankChoice => ({
  id,
  bank,
  branch,
  accountEnd: accountNumber.replace(/[\s-]/g, '').slice(-4),
});

/**
 * bKash and Nagad (owner, 29 December 2026). The agency keeps one number for each; the client sends the money in their
 * own app and reports it here. The kind says what the client presses there: Send Money, Payment or Cash Out.
 */
export const WALLETS = ['bkash', 'nagad'] as const;
export type Wallet = (typeof WALLETS)[number];
export const isWallet = (method: string): method is Wallet =>
  (WALLETS as readonly string[]).includes(method);
export const WALLET_KINDS = ['personal', 'merchant', 'agent'] as const;

/** A Bangladeshi mobile number the way the bKash and Nagad apps take it: `01712345678`. */
const walletNumber = z
  .string(fail('required'))
  .trim()
  .min(1, fail('required'))
  .max(40, fail('tooLong'))
  .transform((value, ctx) => {
    const phone = normalizePhone(value);
    if (!phone?.startsWith('+880')) {
      ctx.addIssue({ code: 'custom', message: 'invalidPhone' });
      return z.NEVER;
    }
    return phone.slice(3);
  });
const receivingWallet = z
  .object({ number: walletNumber, kind: z.enum(WALLET_KINDS, fail('invalidOption')) })
  .strict();
/** Both are always sent; null means the agency does not take money that way. */
export const receivingWalletsSchema = z
  .object({ bkash: receivingWallet.nullable(), nagad: receivingWallet.nullable() })
  .strict();
export type ReceivingWallets = z.output<typeof receivingWalletsSchema>;
export const NO_WALLETS: ReceivingWallets = { bkash: null, nagad: null };

/** A bKash or Nagad transaction ID without the spaces and hyphens people type, or null when it cannot be one. */
export function walletTxnId(value: string | undefined): string | null {
  const id = (value ?? '').replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z0-9]{6,20}$/.test(id) ? id : null;
}

export interface PaymentRequest {
  id: string;
  stage: PaymentStage;
  /** The instalment this request asks for, and its name (null for requests made before instalments). */
  instalmentId: string | null;
  name: string | null;
  amount: number;
  status: 'open' | 'claimed' | 'confirmed' | 'cancelled';
  referenceCode: string;
  createdAt: string;
}

export const CLAIM_HEADER = 'x-payment-claim';
export const MAX_CLAIM_HEADER_BYTES = 1024;
export const claimInputSchema = z
  .object({
    method: z.enum(['bank_transfer', 'bangla_qr', ...WALLETS], fail('invalidOption')),
    amount: amount(1).optional(),
    paidOn: z.iso.date(fail('invalid')).optional(),
    txnRef: text(60).refine((value) => value === undefined || !/[\p{Cc}\p{Cs}]/u.test(value), {
      message: 'invalid',
    }),
    /** The number the money was sent from; bKash and Nagad only. */
    senderNumber: walletNumber.optional(),
    /** Which of the agency's bank accounts it went to; bank transfers only. Older apps leave it out. */
    bankId: z.uuid(fail('invalid')).optional(),
    submissionId: z.uuid(fail('invalid')),
    previousSubmissionId: z.uuid(fail('invalid')).optional(),
  })
  .strict()
  .refine((value) => !value.bankId || value.method === 'bank_transfer', {
    path: ['bankId'],
    message: 'invalid',
  })
  // A screenshot is easy to fake, so a wallet payment needs what staff can look up in the agency's own wallet.
  .transform((value, ctx) => {
    if (!isWallet(value.method)) {
      if (value.senderNumber)
        ctx.addIssue({ code: 'custom', path: ['senderNumber'], message: 'invalid' });
      return value;
    }
    const txnRef = walletTxnId(value.txnRef);
    if (!value.senderNumber)
      ctx.addIssue({ code: 'custom', path: ['senderNumber'], message: 'required' });
    if (!txnRef)
      ctx.addIssue({
        code: 'custom',
        path: ['txnRef'],
        message: value.txnRef ? 'invalid' : 'required',
      });
    return { ...value, txnRef: txnRef ?? undefined };
  });
export type ClaimInput = z.output<typeof claimInputSchema>;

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

/**
 * A payment staff received, new or from before the client was on the platform (owner, 26 December 2026). It answers an
 * open ask (`requestId`) or names a new one; `total` sets or changes the total fee first. The receipt file is optional
 * and follows as the payment's invoice. `submissionId` makes a repeated save harmless.
 */
export const RECEIVED_METHODS = ['cash', 'bank', 'bkash', 'nagad', 'bangla_qr', 'other'] as const;
export const receivedPaymentSchema = z
  .object({
    submissionId: z.uuid(fail('invalid')),
    requestId: z.uuid(fail('invalid')).optional(),
    total: amount(1).optional(),
    name: text(60).refine((value) => value === undefined || !/[\p{Cc}\p{Cs}]/u.test(value), {
      message: 'invalid',
    }),
    amount: amount(1),
    method: z.enum(RECEIVED_METHODS, fail('invalidOption')),
    paidOn: z.iso.date(fail('invalid')).optional(),
    note: text(300),
    /** bKash and Nagad only, and optional: an older payment may have neither. */
    txnRef: text(60),
    senderNumber: walletNumber.optional(),
    /** Which of the agency's bank accounts it went to; bank only, and optional. */
    bankId: z.uuid(fail('invalid')).optional(),
  })
  .strict()
  .refine((value) => value.requestId || value.name, { path: ['name'], message: 'required' })
  .refine((value) => !value.bankId || value.method === 'bank', {
    path: ['bankId'],
    message: 'invalid',
  })
  .transform((value, ctx) => {
    if (!isWallet(value.method)) {
      for (const field of ['txnRef', 'senderNumber'] as const)
        if (value[field]) ctx.addIssue({ code: 'custom', path: [field], message: 'invalid' });
      return value;
    }
    const txnRef = walletTxnId(value.txnRef);
    if (value.txnRef && !txnRef)
      ctx.addIssue({ code: 'custom', path: ['txnRef'], message: 'invalid' });
    return { ...value, txnRef: txnRef ?? undefined };
  });
export type ReceivedPaymentInput = z.output<typeof receivedPaymentSchema>;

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
  /** The transaction number is already on a confirmed payment, or on another claim that is waiting. */
  txnRefUsed: boolean;
  request: PaymentRequest;
  profile: { id: string; fullName: string; memberCode: string };
}

export interface PaymentClaim {
  id: string;
  requestId: string;
  status: 'pending' | 'confirmed' | 'rejected' | 'not_found';
  method: ClaimInput['method'];
  amount: number;
  paidOn: string;
  txnRef: string | null;
  /** The number the client paid from (bKash, Nagad). */
  senderNumber: string | null;
  /** The bank account the client chose, as it was then. */
  paidTo: BankChoice | null;
  receipt: { mime: InvoiceType; size: number };
  submissionId: string;
  submittedAt: string;
  updatedAt: string;
  decisionNote?: string;
}

export type ClaimReceipt = { key: string; mime: InvoiceType; size: number };

export const canReadReceivingAccount = (requests: readonly PaymentRequest[]) =>
  requests.some(({ status }) => status === 'open' || status === 'claimed');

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
  id: string;
  stage: PaymentStage;
  amount: number;
  paidOn: string;
  method: PaymentMethod;
  reference: string | null;
  /** The number a bKash or Nagad payment came from, when it was written down. */
  senderNumber?: string;
  /** The agency's bank account it went to, when it was written down. */
  paidTo?: BankChoice;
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
  /** The name of the instalment it paid, when it went through an instalment. */
  instalment?: string;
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
  payments: PaymentRow[];
}

/** One ask as staff and the client see it ("ask as you go", 18 December 2026; rules in bo/payment-ask.ts). */
export interface PaymentAsk {
  id: string;
  name: string;
  amount: number;
  dueOn: string | null;
  /** Made before the client's match was recorded. */
  beforeMatch: boolean;
  /** `registration` for the first ask (the search starts when it is paid), `success` for every later one. */
  stage: PaymentStage;
  /** `open` = waiting for payment; `claimed` = the client reported paying, staff are checking; `paid`. */
  status: 'open' | 'claimed' | 'paid';
  /** Staff may still change or cancel it (open, not reported or paid). */
  canChange: boolean;
  requestId: string;
  referenceCode: string;
  createdAt: string;
}

/** Where the client's fee stands. Every amount is whole taka. */
export interface FeeSummary {
  /** The total fee staff saved; null while none is set. */
  total: number | null;
  /** Paid and not cancelled. */
  paid: number;
  /** Asked for and not paid yet (open, or reported and being checked). */
  waiting: number;
  /** The total less everything asked for (paid, waiting); null while no total is set. */
  notAskedYet: number | null;
  /** Everything asked for: live payment windows, plus older payments recorded without one. */
  asked: number;
  /** What can no longer move: paid or reported windows, plus older payments recorded without one. */
  locked: number;
}

/** What the ledger adds for "ask as you go" (18 December 2026): where the fee stands and the asks. */
export interface AskLedger {
  fee: FeeSummary;
  asks: PaymentAsk[];
  /** The asks in the older shape, for the agent app (same entries as `asks`). */
  instalments: Instalment[];
}

export type StaffPaymentLedger = PaymentLedger &
  AskLedger & {
    requests: PaymentRequest[];
    claims: PaymentClaim[];
    receivingAccountConfigured: boolean;
    /** The agency's bank accounts in short, to say which one a payment went to. */
    bankChoices: BankChoice[];
  };
export type MemberPaymentLedger = PaymentLedger &
  AskLedger & {
    requests: PaymentRequest[];
    claims: PaymentClaim[];
    /** The main (first) bank account, for the phone app that knows only one. */
    receivingAccount: ReceivingAccount | null;
    /** Every bank account the client can pay into; empty under the same rule as `receivingAccount`. */
    receivingBanks: ReceivingBank[];
    /** Null under the same rule as the bank details: nothing is open or being checked. */
    receivingWallets: ReceivingWallets | null;
  };

/** A new amount for a recorded payment, with the reason it was changed. Admins only. */
export const amountChangeSchema = z
  .object({
    amount: amount(1),
    reason: z.string(fail('required')).trim().min(3, fail('tooShort')).max(300, fail('tooLong')),
  })
  .strict();
export type AmountChangeInput = z.output<typeof amountChangeSchema>;
