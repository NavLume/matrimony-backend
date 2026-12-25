import { z } from 'zod';
import { CLIENT_STEPS, type ClientStep, type ClientStepName } from '../../bo/client-step.js';
import { ACTIVITY_GROUPS, type ActivityGroup } from '../../bo/activity.js';
import { LEAD_SOURCES, type LeadSource } from '../../bo/consultation.js';
import { emailSchema, newPasswordSchema, normalizePassword } from '../../bo/credentials.js';
import { splitShare, type LeadFunnel } from '../../bo/lead-report.js';
import { asciiDigits } from '../../bo/phone-number.js';

/**
 * The platform owners' own panel, above every agency (24 December 2026).
 *
 * Its people ("platform operators") are a separate identity, not accounts of an agency. They see business figures of
 * each agency and change what belongs to the platform (an agency on or off, its chat switch). An enquiry is shown with
 * the name and number the visitor left, and a client, wherever one is listed, with their name, phone number and email
 * beside the member ID (the owners' decisions of 24 December 2026). They never see a client's photos, identity papers,
 * biodata, chat or notes. The one file they can open is a payment's receipt. Who opened a list that names people, or a
 * receipt, is logged.
 */
const fail = (key: string) => ({ error: key });

/** Who a client is, the same wherever the panel lists one. */
export interface PlatformPerson {
  memberCode: string;
  /** Null once the client was erased. */
  name: string | null;
  /** From the biodata's contact, else from the account they sign in with; null when neither has one. */
  phone: string | null;
  email: string | null;
}

export interface PlatformOperator {
  id: string;
  email: string;
  displayName: string;
}
/** With what signing in needs; never leaves the service. */
export interface PlatformOperatorSecrets extends PlatformOperator {
  passwordHash: string;
}

export const platformLoginSchema = z
  .object({
    email: emailSchema,
    password: z
      .string(fail('required'))
      .min(1, fail('required'))
      .max(256, fail('tooLong'))
      .transform(normalizePassword),
  })
  .strict();

export const platformPasswordSchema = z
  .object({
    currentPassword: platformLoginSchema.shape.password,
    newPassword: newPasswordSchema,
  })
  .strict();

const day = z.iso.date(fail('invalid'));
const month = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, fail('invalid'));
/** A month, or everything since the start. */
const period = z.union([month, z.literal('all')], fail('invalid'));
export const platformPeriodQuerySchema = z.object({ month: period.optional() }).strict();
export const platformMonthQuerySchema = z.object({ month: month.optional() }).strict();

/** `remaining`: an open enquiry that has brought no payment yet, a client already or not. */
export const LEAD_FILTERS = ['all', 'paid', 'remaining', 'not_called', 'no_client'] as const;
export type LeadFilter = (typeof LEAD_FILTERS)[number];
export const platformLeadsQuerySchema = z
  .object({
    month: period.optional(),
    filter: z.enum(LEAD_FILTERS, fail('invalidOption')).default('all'),
    source: z.enum(LEAD_SOURCES, fail('invalidOption')).optional(),
    /** A name, a reference or a phone number. */
    q: z.string().trim().max(80, fail('tooLong')).optional(),
    page: z.coerce.number(fail('invalid')).int().min(1).max(1000).default(1),
  })
  .strict();

/**
 * What was typed in the enquiry search, as each column can be compared with it: part of a name (safe inside LIKE), the
 * start of a reference with or without its dash, or part of a number typed the local way or in Bengali digits.
 */
export function leadSearch(typed: string | undefined) {
  const q = asciiDigits(typed?.trim() ?? '');
  const reference = q.toUpperCase().replace(/[\s-]/g, '');
  const digits = q.replace(/\D/g, '');
  // Written from its start (017…, 88017…, 0088017…) it is compared from the start; else it is any part of a number.
  const local = /^(?:(?:00)?880|0)(?=1)/.exec(digits)?.[0];
  return {
    // The name as it was typed: a name may itself hold Bengali digits.
    name: typed?.trim() ? `%${typed.trim().replace(/[\\%_]/g, '\\$&')}%` : null,
    reference: /^[A-Z0-9]{3,8}$/.test(reference) ? `${reference}%` : null,
    phone:
      /^[\d\s+().-]+$/.test(q) && digits.length >= 3
        ? local
          ? `+880${digits.slice(local.length)}%`
          : `%${digits}%`
        : null,
  };
}
export type LeadSearch = ReturnType<typeof leadSearch>;

/** The same for the client search: a name, an email address, a member ID (Bengali digits too) or a phone number. */
export function clientSearch(typed: string | undefined) {
  const { name, phone } = leadSearch(typed);
  return { name, code: name && asciiDigits(name), phone };
}
export type ClientSearch = ReturnType<typeof clientSearch>;

/**
 * `waiting` is the agency's turn to act; `paid` is a first payment made (whatever is left); `paid_up` is the whole
 * agreed fee.
 */
export const CLIENT_FILTERS = [
  'all',
  'waiting',
  'no_fee',
  'fee_set',
  'unpaid',
  'paid',
  'part_paid',
  'paid_up',
  'given',
  'not_given',
  'matched',
] as const;
export type ClientFilter = (typeof CLIENT_FILTERS)[number];
/** How a client came: registered themselves, written down by the office, or (either way) after a website enquiry. */
export const CLIENT_CAME = ['self', 'office', 'enquiry'] as const;
export type ClientCame = (typeof CLIENT_CAME)[number];
export const platformClientsQuerySchema = z
  .object({
    month: period.optional(),
    filter: z.enum(CLIENT_FILTERS, fail('invalidOption')).default('all'),
    came: z.enum(CLIENT_CAME, fail('invalidOption')).optional(),
    /** Whose clients: one staff member's, or nobody's yet. */
    agent: z.union([z.uuid(), z.literal('none')], fail('invalid')).optional(),
    step: z.enum(CLIENT_STEPS, fail('invalidOption')).optional(),
    /** A name, an email address, a member ID or a phone number. */
    q: z.string().trim().max(80, fail('tooLong')).optional(),
    page: z.coerce.number(fail('invalid')).int().min(1).max(1000).default(1),
  })
  .strict();

/** Whose work the activity log shows: the agency's staff (the usual), one kind of them, or everybody and the system. */
export const ACTIVITY_WHO = ['staff', 'admin', 'agent', 'everyone'] as const;
export type ActivityWho = (typeof ACTIVITY_WHO)[number];
export const platformActivityQuerySchema = z
  .object({
    who: z.enum(ACTIVITY_WHO, fail('invalidOption')).default('staff'),
    /** One staff member, whatever `who` says. */
    staffId: z.uuid(fail('invalid')).optional(),
    from: day.optional(),
    to: day.optional(),
    group: z
      .enum(
        Object.keys(ACTIVITY_GROUPS) as [ActivityGroup, ...ActivityGroup[]],
        fail('invalidOption'),
      )
      .optional(),
    page: z.coerce.number(fail('invalid')).int().min(1).max(1000).default(1),
  })
  .strict();

/** Opening one of the two lists that name people. */
export const LIST_VIEWS = ['clients.viewed', 'leads.viewed'] as const satisfies PlatformAction[];
/** The panel's log: what was done (`done`: everything but opening a list), or who looked at whose details. */
export const AUDIT_KINDS = ['done', 'seen', 'clients', 'leads', 'receipts', 'signins'] as const;
export type AuditKind = (typeof AUDIT_KINDS)[number];
/** The actions a kind shows; `done` is told by what it leaves out. */
export const AUDIT_ACTIONS: Record<Exclude<AuditKind, 'done'>, readonly PlatformAction[]> = {
  seen: [...LIST_VIEWS, 'payment.file_opened', 'auth.signed_in'],
  clients: ['clients.viewed'],
  leads: ['leads.viewed'],
  receipts: ['payment.file_opened'],
  signins: ['auth.signed_in'],
};
export const platformAuditQuerySchema = z
  .object({
    agencyId: z.uuid(fail('invalid')).optional(),
    kind: z.enum(AUDIT_KINDS, fail('invalidOption')).default('done'),
    operatorId: z.uuid(fail('invalid')).optional(),
    page: z.coerce.number(fail('invalid')).int().min(1).max(1000).default(1),
  })
  .strict();

const reason = z.string(fail('required')).trim().min(5, fail('tooShort')).max(300, fail('tooLong'));

export const SETTLEMENT_METHODS = ['bank', 'bkash', 'cash', 'other'] as const;
export type SettlementMethod = (typeof SETTLEMENT_METHODS)[number];
const words = (max: number) =>
  z
    .string()
    .trim()
    .max(max, fail('tooLong'))
    .transform((value) => value || null)
    .nullish()
    .transform((value) => value ?? null);
/** Money the agency paid us of our share. */
export const platformSettlementSchema = z
  .object({
    amount: z
      .number(fail('invalid'))
      .int(fail('invalid'))
      .min(1, fail('outOfRange'))
      .max(100_000_000, fail('outOfRange')),
    paidOn: day,
    method: z.enum(SETTLEMENT_METHODS, fail('invalidOption')),
    reference: words(60),
    note: words(300),
  })
  .strict();
export type SettlementInput = z.output<typeof platformSettlementSchema>;
export const platformReasonSchema = z.object({ reason }).strict();

/** Off or on, with why, and the agency's address typed again when it goes off. */
export const platformStatusSchema = z
  .object({
    status: z.enum(['active', 'suspended'], fail('invalidOption')),
    reason,
    confirm: z.string().trim().max(253).optional(),
  })
  .strict();
export const platformChatSchema = z
  .object({ enabled: z.boolean(fail('invalid')), reason })
  .strict();

export const PLATFORM_PAGE = 25;

export interface PlatformAgency {
  id: string;
  name: string;
  hostname: string;
  status: 'active' | 'suspended';
  appCode: string | null;
  chatEnabled: boolean;
  /** Holds only made-up people and money: shown and reckoned on its own, never added to the others. */
  isTest: boolean;
  createdAt: string;
}

/** What happened in one month. Money is whole taka. */
export interface PlatformMonth {
  month: string;
  visits: number;
  leads: number;
  newClients: number;
  collected: number;
  /** The platform's share of `collected`. */
  share: number;
  /** What the agency paid us in this month. */
  received: number;
  matches: number;
  /** Biodata given to clients: other people's profiles the agency released to them. */
  given: number;
}

/** How things stand now. */
export interface PlatformStanding {
  clients: number;
  /** Clients linked to a website enquiry; registered online without one; entered by the office without one. */
  fromLead: number;
  online: number;
  office: number;
  withLogin: number;
  /** How far clients' journeys are kept on the platform. */
  live: number;
  verified: number;
  suggested: number;
  introduced: number;
  met: number;
  matched: number;
  /** The fees our share is reckoned from: what was collected and what open clients still have to pay. */
  agreed: number;
  collected: number;
  /** The part of `collected` from clients the office added itself, without an enquiry or an online registration. */
  officePaid: number;
  /** The platform's share of `collected`: due now. */
  share: number;
  /** The share of what open clients still have to pay of their agreed fee: due when they pay it. */
  toCome: number;
  /** What the agency has paid us so far, and what is left of the share (below zero: paid ahead). */
  received: number;
  outstanding: number;
  /** Biodata given to clients in all (`suggested` is how many clients got at least one). */
  given: number;
  /** Website enquiries in all: how many became clients, how many brought a payment, how many are
   *  still open without one, and how many ended in a match. */
  leads: number;
  leadsClient: number;
  leadsPaid: number;
  leadsRemaining: number;
  leadsMatched: number;
  admins: number;
  agents: number;
  /** Enquiries nobody called within the agency's own time limit. */
  leadsLate: number;
  /** Enquiries with a proven number that are not a client yet, older than a week. */
  leadsUnlinked: number;
  claimsWaiting: number;
  oldestClaimAt: string | null;
  lastStaffAt: string | null;
}

export const ATTENTION_KINDS = [
  'suspended',
  'staff_quiet',
  'leads_late',
  'leads_unlinked',
  'claims_waiting',
] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];
export interface PlatformAttention {
  kind: AttentionKind;
  agencyId: string;
  /** Items or days, by kind. */
  value: number;
}

const DAY_MS = 86_400_000;
/** Days without any staff work after which an agency counts as quiet. */
export const QUIET_DAYS = 3;
/** Days a payment proof may wait for the agency. */
export const CLAIM_DAYS = 2;

/** What we should look at in one agency, most serious first. */
export function attentionOf(
  agency: Pick<PlatformAgency, 'id' | 'status'>,
  standing: PlatformStanding,
  now: Date,
): PlatformAttention[] {
  const item = (kind: AttentionKind, value: number) => ({ kind, agencyId: agency.id, value });
  if (agency.status === 'suspended') return [item('suspended', 0)];
  const daysSince = (at: string | null) =>
    at ? Math.floor((now.getTime() - new Date(at).getTime()) / DAY_MS) : null;
  const quiet = daysSince(standing.lastStaffAt);
  const claim = daysSince(standing.oldestClaimAt);
  return [
    ...(quiet !== null && quiet >= QUIET_DAYS ? [item('staff_quiet', quiet)] : []),
    ...(standing.leadsLate > 0 ? [item('leads_late', standing.leadsLate)] : []),
    ...(standing.leadsUnlinked > 0 ? [item('leads_unlinked', standing.leadsUnlinked)] : []),
    ...(claim !== null && claim >= CLAIM_DAYS
      ? [item('claims_waiting', standing.claimsWaiting)]
      : []),
  ];
}

export interface PlatformAgencyRow {
  agency: PlatformAgency;
  month: PlatformMonth;
  before: PlatformMonth;
  standing: PlatformStanding;
}
export interface PlatformOverview {
  month: string;
  percent: number;
  agencies: PlatformAgencyRow[];
  /** All agencies together, the last twelve months, oldest first. */
  months: PlatformMonth[];
  attention: PlatformAttention[];
}
export interface PlatformAgencyDetail extends PlatformAgencyRow {
  percent: number;
  /** The newest payments, whatever the month. */
  latest: PlatformPayment[];
  months: PlatformMonth[];
  attention: PlatformAttention[];
}

/** Adds the same months of several agencies together. */
export function addMonths(series: PlatformMonth[][]): PlatformMonth[] {
  const [first, ...rest] = series;
  return (first ?? []).map((row, index) =>
    rest.reduce((sum, other) => {
      const next = other[index]!;
      return {
        month: sum.month,
        visits: sum.visits + next.visits,
        leads: sum.leads + next.leads,
        newClients: sum.newClients + next.newClients,
        collected: sum.collected + next.collected,
        share: sum.share + next.share,
        received: sum.received + next.received,
        matches: sum.matches + next.matches,
        given: sum.given + next.given,
      };
    }, row),
  );
}

/** Today in Bangladesh (YYYY-MM-DD). */
export const bdDay = (now: Date) =>
  new Date(now.getTime() + 6 * 3_600_000).toISOString().slice(0, 10);
/** Bangladesh's current month (YYYY-MM). */
export const bdMonth = (now: Date) =>
  new Date(now.getTime() + 6 * 3_600_000).toISOString().slice(0, 7);
/** The month `count` months before (or, negative, after). */
export function monthBefore(value: string, count: number): string {
  const [year, part] = value.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(year, part - 1 - count, 1)).toISOString().slice(0, 7);
}
export const lastDay = (value: string) => {
  const [year, part] = value.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(year, part, 0)).toISOString().slice(0, 10);
};

export interface PlatformLead {
  id: string;
  reference: string | null;
  createdAt: string;
  source: LeadSource;
  campaign: string | null;
  /** As the visitor gave them. */
  name: string;
  phone: string;
  verified: boolean;
  calledAt: string | null;
  late: boolean;
  status: string;
  /** Who the enquiry became, once it is a client. */
  client: PlatformPerson | null;
  paid: number;
}
export interface PlatformLeads {
  month: string;
  funnel: Pick<LeadFunnel, 'total' | 'bySource'>;
  items: PlatformLead[];
  total: number;
  page: number;
  pageSize: number;
}

/** How a client came: through a website enquiry, by registering online, or added by the office. */
export type ClientOrigin = 'enquiry' | 'online' | 'office';
export interface PlatformPayment extends PlatformPerson {
  id: string;
  paidOn: string;
  amount: number;
  stage: string;
  method: string | null;
  /** Cancelled afterwards: in the list, but in no total. */
  cancelled: boolean;
  origin: ClientOrigin;
  /** When it was put on record, the staff member who did, and the number of the receipt given for it. */
  recordedAt: string;
  recordedBy: string;
  receiptNo: string | null;
  /** The file kept with it: what the client sent as proof, or the agency's invoice. None for cash in the office. */
  file: 'proof' | 'invoice' | null;
  leadReference: string | null;
  leadSource: LeadSource | null;
}
export interface PlatformMoney {
  month: string;
  percent: number;
  collected: number;
  share: number;
  claimsWaiting: number;
  oldestClaimAt: string | null;
  payments: PlatformPayment[];
  /** Each client with what was agreed, what was asked for by name, and whether it is paid. */
  fees: PlatformClientFees[];
}

/** One thing a client was asked to pay, or a payment made without being asked for by name. */
export interface PlatformFeePart {
  /** As the agent named it; null for a payment that belongs to no named fee. */
  name: string | null;
  stage: string;
  amount: number;
  /** `checking`: the client sent proof the agency has not checked yet. */
  state: 'paid' | 'checking' | 'unpaid' | 'cancelled';
  payment: Pick<
    PlatformPayment,
    'id' | 'amount' | 'paidOn' | 'recordedAt' | 'recordedBy' | 'receiptNo' | 'file'
  > | null;
}
export interface PlatformClientFees extends PlatformPerson {
  origin: ClientOrigin;
  leadReference: string | null;
  leadSource: LeadSource | null;
  agent: string | null;
  /** The total fee agreed with them, null while none is. */
  fee: number | null;
  /** Paid in all, whatever the month. */
  paid: number;
  /** In the order they were asked for; cancelled payments last. */
  parts: PlatformFeePart[];
}

/** What the database knows of the clients' fees, before it is put together. */
export interface FeeRows {
  clients: (Omit<PlatformClientFees, 'parts'> & { id: string; open: boolean })[];
  asks: {
    id: string;
    profileId: string;
    name: string;
    stage: string;
    amount: number;
    request: string;
    askedAt: string;
  }[];
  /** Whose each payment is, and which ask it paid. */
  links: Map<string, { profileId: string; askId: string | null }>;
  /** Every payment, newest first. */
  payments: PlatformPayment[];
}

/**
 * The clients with their fees, the latest asked or paid first. A month lists those who paid in it; since the start
 * (`all`) also those who have only agreed a fee, unless their file was closed.
 */
export function clientFees(rows: FeeRows, month: string): PlatformClientFees[] {
  const group = <T>(items: T[], idOf: (item: T) => string | undefined) => {
    const groups = new Map<string, T[]>();
    for (const item of items) {
      const id = idOf(item);
      if (id) groups.set(id, [...(groups.get(id) ?? []), item]);
    }
    return groups;
  };
  const paymentsOf = group(rows.payments, (pay) => rows.links.get(pay.id)?.profileId);
  const asksOf = group(rows.asks, (ask) => ask.profileId);
  return rows.clients
    .map(({ id, open, ...client }) => {
      const payments = [...(paymentsOf.get(id) ?? [])].reverse();
      const asks = asksOf.get(id) ?? [];
      const askOf = (pay: PlatformPayment) =>
        asks.find((ask) => ask.id === rows.links.get(pay.id)?.askId);
      const paidPart = (pay: PlatformPayment, state: 'paid' | 'cancelled'): PlatformFeePart => ({
        name: askOf(pay)?.name ?? null,
        stage: pay.stage,
        amount: pay.amount,
        state,
        payment: detail(pay),
      });
      const live = payments.filter((pay) => !pay.cancelled);
      const listed =
        month === 'all'
          ? payments.length > 0 || (open && (client.fee !== null || asks.length > 0))
          : payments.some((pay) => pay.paidOn.startsWith(month));
      return {
        listed,
        at: [...payments.map((pay) => pay.recordedAt), ...asks.map((ask) => ask.askedAt)]
          .sort()
          .at(-1),
        client: {
          ...client,
          parts: [
            ...live.filter((pay) => !askOf(pay)).map((pay) => paidPart(pay, 'paid')),
            ...asks.map((ask): PlatformFeePart => {
              const paid = live.findLast((pay) => askOf(pay) === ask);
              return {
                name: ask.name,
                stage: ask.stage,
                amount: ask.amount,
                state: paid ? 'paid' : ask.request === 'claimed' ? 'checking' : 'unpaid',
                payment: paid ? detail(paid) : null,
              };
            }),
            ...payments.filter((pay) => pay.cancelled).map((pay) => paidPart(pay, 'cancelled')),
          ],
        },
      };
    })
    .filter((row) => row.listed)
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
    .map((row) => row.client);
}
const detail = (pay: PlatformPayment): NonNullable<PlatformFeePart['payment']> => ({
  id: pay.id,
  amount: pay.amount,
  paidOn: pay.paidOn,
  recordedAt: pay.recordedAt,
  recordedBy: pay.recordedBy,
  receiptNo: pay.receiptNo,
  file: pay.file,
});

/** A payment the agency made to us. */
export interface PlatformSettlement {
  id: string;
  amount: number;
  paidOn: string;
  method: SettlementMethod;
  reference: string | null;
  note: string | null;
  recordedBy: string;
  recordedAt: string;
  cancelled: { at: string; by: string; reason: string } | null;
}
/** The account between the agency and us since the start. */
export interface PlatformDues {
  percent: number;
  /** See PlatformStanding. `officeShare` is the part of `share` from clients the office added. */
  agreed: number;
  collected: number;
  share: number;
  officeShare: number;
  toCome: number;
  received: number;
  outstanding: number;
  settlements: PlatformSettlement[];
}

/**
 * One client: who they are and how to reach them (the owners' decision: this list only), how they came, how many
 * biodata they were given and what they paid.
 */
export interface PlatformClient extends PlatformPerson {
  id: string;
  joinedAt: string;
  origin: ClientOrigin;
  /** They made the account themselves; an enquiry may still have come first. */
  selfRegistered: boolean;
  /** Where their first website enquiry came from, null without one. */
  leadSource: LeadSource | null;
  status: string;
  /** Who looks after them now, null while nobody does. */
  agent: { id: string; name: string } | null;
  /** Where they stand, by the same rule as the agency's own pages (`you` is the agent). */
  step: ClientStep;
  matchedOn: string | null;
  given: number;
  lastGivenAt: string | null;
  /** The total fee agreed with them, null while none is. */
  fee: number | null;
  paid: number;
}
/**
 * How far the clients who joined in the month (or ever) have come, whatever else the list is narrowed to. Fees and
 * payments are as they stand today. `leads` are the enquiries of that month, not all of them clients.
 */
export interface PlatformClientsSummary {
  leads: number;
  clients: number;
  self: number;
  enquiry: number;
  feeSet: number;
  paid: number;
  paidUp: number;
  matched: number;
}
export interface PlatformClients {
  month: string;
  percent: number;
  summary: PlatformClientsSummary;
  items: PlatformClient[];
  total: number;
  page: number;
  pageSize: number;
}

/** How many clients stand at a step, and for how many of them the agent has to act next. */
export interface PlatformStepCount {
  step: ClientStepName;
  total: number;
  waiting: number;
}

export interface PlatformStaff {
  id: string;
  name: string;
  role: 'admin' | 'agent';
  status: string;
  clients: number;
  /** Their clients by step, in the order of the path; steps with nobody are left out. */
  steps: PlatformStepCount[];
  leads: number;
  leadsCalled: number;
  matches: number;
  lastSignInAt: string | null;
  lastWorkAt: string | null;
}
export interface PlatformTeam {
  staff: PlatformStaff[];
  /** The clients nobody looks after yet. */
  unassigned: { clients: number; steps: PlatformStepCount[] };
}

/** Clients counted by the step they stand at. */
export function stepCounts(steps: readonly ClientStep[]): PlatformStepCount[] {
  return CLIENT_STEPS.map((step) => {
    const here = steps.filter((item) => item.step === step);
    return { step, total: here.length, waiting: here.filter((i) => i.owner === 'you').length };
  }).filter((row) => row.total > 0);
}

export interface PlatformActivityItem {
  id: string;
  type: string;
  at: string;
  /** Staff by name; a client or their family only as that. */
  actor: { id: string; name: string | null; role: string } | null;
  /** The clients it was about. */
  clients: PlatformPerson[];
  /** What else it was about: an enquiry's reference or a staff member's name. */
  subject: string | null;
}
export interface PlatformActivity {
  items: PlatformActivityItem[];
  page: number;
  more: boolean;
}

export type PlatformAction =
  | 'auth.signed_in'
  | 'auth.password_changed'
  | 'agency.suspended'
  | 'agency.activated'
  | 'payment.file_opened'
  | 'clients.viewed'
  | 'leads.viewed'
  | 'settlement.recorded'
  | 'settlement.cancelled'
  | 'agency.chat_on'
  | 'agency.chat_off';
export interface PlatformAuditItem {
  id: string;
  at: string;
  operator: string;
  action: string;
  agency: string | null;
  reason: string | null;
  /** Whose receipt was opened, looked up as they are now: the log itself keeps only the member ID. */
  client: PlatformPerson | null;
  /** A list was searched, not only opened. What was typed is not kept: it may be a client's name or number. */
  searched: boolean;
}
export interface PlatformAudit {
  items: PlatformAuditItem[];
  /** The panel's own people, to pick one of them. */
  operators: { id: string; name: string }[];
  page: number;
  more: boolean;
}

/** An agent whose clients paid nothing for this many days is worth a question. */
export const IDLE_DAYS = 60;
export const CHECK_KINDS = [
  'matched_no_fee',
  'fee_lowered',
  'payment_cancelled',
  'payment_lowered',
  'payment_deleted',
  'agent_no_money',
] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
/** Something about the money that may make our share smaller than it should be. A question to ask, not a proof. */
export interface PlatformCheck {
  id: string;
  agencyId: string;
  kind: CheckKind;
  /** The day in Bangladesh: of the match, or of the change; for an agent, of the last payment (null: never). */
  day: string | null;
  /** Null when it is about an agent. */
  client: PlatformPerson | null;
  /** Who changed it, or who looks after the client. */
  staff: string | null;
  before: number | null;
  after: number | null;
  reason: string | null;
  /** For an agent: how many clients of theirs have been there that long and still have something to pay. */
  clients: number | null;
}
export interface PlatformChecks {
  percent: number;
  idleDays: number;
  agencies: { id: string; name: string }[];
  items: PlatformCheck[];
}

export interface PlatformStatement {
  agency: Pick<PlatformAgency, 'id' | 'name' | 'hostname'>;
  month: string;
  percent: number;
  /** When it was drawn up, and whether the month was still running then. */
  madeAt: string;
  running: boolean;
  /** Owed to us when the month began (negative: paid ahead). */
  opening: number;
  collected: number;
  share: number;
  received: number;
  /** Owed when it ended: `opening + share - received`. */
  closing: number;
  payments: Pick<
    PlatformPayment,
    keyof PlatformPerson | 'id' | 'paidOn' | 'stage' | 'receiptNo' | 'amount'
  >[];
  settlements: Pick<PlatformSettlement, 'id' | 'paidOn' | 'method' | 'reference' | 'amount'>[];
}

/**
 * A month of the account between an agency and us, oldest line first. The share is always taken of the whole collected
 * so far, so the months add up to the taka and the running month closes at what is owed now.
 */
export function statementOf(
  month: string,
  payments: readonly PlatformPayment[],
  settlements: readonly PlatformSettlement[],
): Pick<
  PlatformStatement,
  'opening' | 'collected' | 'share' | 'received' | 'closing' | 'payments' | 'settlements'
> {
  const sum = (rows: readonly { amount: number }[]) => rows.reduce((all, r) => all + r.amount, 0);
  const inMonth = (row: { paidOn: string }) => row.paidOn.startsWith(month);
  const before = (row: { paidOn: string }) => row.paidOn < `${month}-01`;
  const oldest = (a: { paidOn: string }, b: { paidOn: string }) => (a.paidOn < b.paidOn ? -1 : 1);
  const paid = payments.filter((row) => !row.cancelled);
  const kept = settlements.filter((row) => !row.cancelled);
  const earlier = sum(paid.filter(before));
  const collected = sum(paid.filter(inMonth));
  const received = sum(kept.filter(inMonth));
  const shareBefore = splitShare(earlier).share;
  const share = splitShare(earlier + collected).share - shareBefore;
  const opening = shareBefore - sum(kept.filter(before));
  return {
    opening,
    collected,
    share,
    received,
    closing: opening + share - received,
    payments: paid
      .filter(inMonth)
      .sort(oldest)
      .map(({ id, paidOn, memberCode, name, phone, email, stage, receiptNo, amount }) => ({
        ...{ id, paidOn, memberCode, name, phone, email, stage, receiptNo, amount },
      })),
    settlements: kept
      .filter(inMonth)
      .sort(oldest)
      .map(({ id, paidOn, method, reference, amount }) => ({
        ...{ id, paidOn, method, reference, amount },
      })),
  };
}
export { LEAD_SOURCES };
