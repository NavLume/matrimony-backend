// Where a client stands on the path to a match, and whose move it is, for the staff side
// (owner request, 12 December 2026: an agent must see at a glance what each client needs).
// It follows the member's own path (biodata, payment, identity, then matching; owner, 26 December 2026) and uses the
// same activation rule as the member's journey (`service/journey-state.ts`).

export const CLIENT_STEPS = [
  'biodata',
  'payment',
  'identity',
  'matching',
  'proposals',
  'meeting',
  'matched',
  'paused',
  'closed',
] as const;
export type ClientStepName = (typeof CLIENT_STEPS)[number];

/** Who has to act next: the agent (`you`), the client, or nobody right now (`none`). */
export type StepOwner = 'you' | 'client' | 'none';

export const STEP_ACTIONS = [
  'review_biodata',
  'fill_biodata',
  'client_fills_biodata',
  'client_fixes_biodata',
  'check_id',
  'send_id',
  'client_sends_id',
  'set_fee',
  'confirm_payment',
  'client_pays',
  'release_matches',
  'approve_proposal',
  'client_answers',
  'client_chooses',
  'arrange_meeting',
  'record_meeting',
  'meeting_planned',
  'follow_up',
  'after_match_fee',
  'done',
  'paused',
  'closed',
] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];

export interface ClientStep {
  step: ClientStepName;
  owner: StepOwner;
  action: StepAction;
}

/** What the list query reads for each client. */
export interface ClientStepFacts {
  status: string;
  /** An assisted client has no login: the agent acts for them. */
  assisted: boolean;
  verified: boolean;
  override: boolean;
  verificationPending: boolean;
  beforeMatch: number | null;
  afterMatch: number | null;
  paidBefore: number;
  paidAfter: number;
  claimPending: boolean;
  /** A payment has been asked for and the client has not reported it yet. */
  askOpen: boolean;
  hasReleased: boolean;
  /** Another family's proposal to this client waits for this client's own agent. */
  proposalInReview: boolean;
  answerWaiting: boolean;
  hasConnection: boolean;
  meetingUpcoming: boolean;
  meetingOverdue: boolean;
  meetingDone: boolean;
}

const at = (step: ClientStepName, owner: StepOwner, action: StepAction): ClientStep => ({
  step,
  owner,
  action,
});

export function clientStep(f: ClientStepFacts): ClientStep {
  if (f.status === 'closed') return at('closed', 'none', 'closed');
  if (f.status === 'matched') {
    const afterPaid = f.afterMatch === null || f.paidAfter >= f.afterMatch;
    if (afterPaid) return at('matched', 'none', 'done');
    if (f.claimPending) return at('matched', 'you', 'confirm_payment');
    // The client can only pay what was asked for: until the agent asks for the rest, it is the agent's move.
    const clientPays = f.askOpen && !f.assisted;
    return at('matched', clientPays ? 'client' : 'you', 'after_match_fee');
  }
  if (f.status === 'paused') return at('paused', 'none', 'paused');

  // 1. Biodata: a profile that is not yet published.
  if (f.status === 'pending_review') return at('biodata', 'you', 'review_biodata');
  if (f.status === 'draft' || f.status === 'rejected') {
    if (f.assisted) return at('biodata', 'you', 'fill_biodata');
    return f.status === 'rejected'
      ? at('biodata', 'client', 'client_fixes_biodata')
      : at('biodata', 'client', 'client_fills_biodata');
  }

  // The same activation rule as the member's journey: verified and the first fee paid, or let through.
  const feePaid = f.beforeMatch !== null && f.paidBefore >= f.beforeMatch;
  if (!f.override && !(f.verified && feePaid)) {
    // 2. Payment.
    if (!feePaid) {
      if (f.beforeMatch === null) return at('payment', 'you', 'set_fee');
      if (f.claimPending) return at('payment', 'you', 'confirm_payment');
      return at('payment', f.assisted ? 'you' : 'client', 'client_pays');
    }
    // 3. Identity, asked for only after the first payment.
    if (f.verificationPending) return at('identity', 'you', 'check_id');
    return f.assisted
      ? at('identity', 'you', 'send_id')
      : at('identity', 'client', 'client_sends_id');
  }

  // A proposal another family sent waits for this agent before the client may see it. It comes first, even when the
  // agent has released nobody yet, because a family is waiting and only the agent can move it.
  if (!f.hasConnection && f.proposalInReview) return at('proposals', 'you', 'approve_proposal');

  // 4. Matching: nobody released yet.
  if (!f.hasReleased && !f.hasConnection) return at('matching', 'you', 'release_matches');

  // 5. Proposals, until one is accepted.
  if (!f.hasConnection) {
    if (f.answerWaiting) return at('proposals', f.assisted ? 'you' : 'client', 'client_answers');
    return at('proposals', f.assisted ? 'you' : 'client', 'client_chooses');
  }

  // 6. Meeting.
  if (f.meetingOverdue) return at('meeting', 'you', 'record_meeting');
  if (f.meetingUpcoming) return at('meeting', 'none', 'meeting_planned');
  if (f.meetingDone) return at('meeting', 'you', 'follow_up');
  return at('meeting', 'you', 'arrange_meeting');
}

/** The most clients a step filter or the dashboard summary reads in one go. */
export const STEP_SCAN = 2000;

/**
 * The agent's own tasks, most urgent first: someone is waiting on a decision, then work that moves a
 * client forward. The dashboard lists them in this order.
 */
export const TASK_ORDER: readonly StepAction[] = [
  'review_biodata',
  'check_id',
  'confirm_payment',
  'approve_proposal',
  'record_meeting',
  'set_fee',
  'arrange_meeting',
  'release_matches',
  'fill_biodata',
  'send_id',
  'client_pays',
  'client_answers',
  'client_chooses',
  'follow_up',
  'after_match_fee',
];

/** How many clients each task line names. */
export const TASK_CLIENTS = 5;

export interface StepClient {
  id: string;
  memberCode: string;
  fullName: string;
}

export interface StepTask {
  action: StepAction;
  step: ClientStepName;
  count: number;
  /** The first few clients, most recently changed first. */
  clients: StepClient[];
}

export interface ClientStepSummary {
  counts: { step: ClientStepName; total: number; yours: number }[];
  tasks: StepTask[];
}

/** Counts per step (every step listed, in path order) and the agent's tasks grouped by kind. */
export function summariseSteps(
  clients: readonly (StepClient & { step: ClientStep })[],
): ClientStepSummary {
  const counts = CLIENT_STEPS.map((step) => ({ step, total: 0, yours: 0 }));
  const byAction = new Map<StepAction, StepTask>();
  for (const c of clients) {
    const row = counts.find((r) => r.step === c.step.step)!;
    row.total += 1;
    if (c.step.owner !== 'you') continue;
    row.yours += 1;
    const task = byAction.get(c.step.action) ?? {
      action: c.step.action,
      step: c.step.step,
      count: 0,
      clients: [],
    };
    task.count += 1;
    if (task.clients.length < TASK_CLIENTS)
      task.clients.push({ id: c.id, memberCode: c.memberCode, fullName: c.fullName });
    byAction.set(c.step.action, task);
  }
  const rank = (a: StepAction) => {
    const i = TASK_ORDER.indexOf(a);
    return i === -1 ? TASK_ORDER.length : i;
  };
  const tasks = [...byAction.values()].sort((a, b) => rank(a.action) - rank(b.action));
  return { counts, tasks };
}
