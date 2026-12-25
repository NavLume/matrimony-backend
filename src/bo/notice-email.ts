/**
 * Emails about what waits in the inbox (25 December 2026, owner). Only these kinds; everything else stays in the inbox.
 *
 *   - A member: new matches, a proposal received or accepted, a payment asked for, confirmed or sent back.
 *   - An agent: a website enquiry, a biodata, photo or document to check, a payment receipt to check. An administrator
 *     gets these only where no agent looks after the matter.
 *
 * An email names the kind of thing and nothing else: no name, no amount, no member code (mail is read on shared phones).
 * Lines close together go in one email, a line already read in the app sends none, and there are limits per person and
 * per agency, because the same mail account also carries the registration links.
 */
export const NOTICE_KINDS = [
  'matches_ready',
  'proposal_received',
  'proposal_accepted',
  'payment_asked',
  'payment_confirmed',
  'payment_rejected',
  'lead_new',
  'lead_callback',
  'review_waiting',
  'receipt_waiting',
] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

/** Which inbox lines are emailed, by the reader. */
export const MEMBER_TEMPLATES: Readonly<Record<string, NoticeKind>> = {
  'candidates.released': 'matches_ready',
  'interest.received': 'proposal_received',
  'interest.accepted': 'proposal_accepted',
  'payment.claim_confirmed': 'payment_confirmed',
  'payment.claim_rejected': 'payment_rejected',
};
/** The `client.update` lines that are emailed, by their `what`. */
export const MEMBER_UPDATES: Readonly<Record<string, NoticeKind>> = {
  payment_requested: 'payment_asked',
  payment_recorded: 'payment_confirmed',
};
export const STAFF_TEMPLATES: Readonly<Record<string, NoticeKind>> = {
  'lead.new': 'lead_new',
  'lead.callback': 'lead_callback',
  'profile.review_requested': 'review_waiting',
  'payment.claim_received': 'receipt_waiting',
};

/** After an email, the next one to the same person waits this long and gathers what came meanwhile. */
export const MEMBER_GAP_MINUTES = 30;
export const STAFF_GAP_MINUTES = 10;
/** The most emails one person gets in a day (Bangladesh time). */
export const MEMBER_PER_DAY = 5;
export const STAFF_PER_DAY = 40;

export interface NoticeLine {
  template: string;
  what: string | null;
}

export function kindOf(line: NoticeLine): NoticeKind | null {
  if (line.template === 'client.update')
    return (line.what !== null && MEMBER_UPDATES[line.what]) || null;
  return MEMBER_TEMPLATES[line.template] ?? STAFF_TEMPLATES[line.template] ?? null;
}

export interface NoticeItem {
  kind: NoticeKind;
  count: number;
}

/** One item for each kind, in the order of NOTICE_KINDS, with how many lines it stands for. */
export function gather(lines: readonly NoticeLine[]): NoticeItem[] {
  const counts = new Map<NoticeKind, number>();
  for (const line of lines) {
    const kind = kindOf(line);
    if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return NOTICE_KINDS.filter((kind) => counts.has(kind)).map((kind) => ({
    kind,
    count: counts.get(kind)!,
  }));
}
