import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowEvent } from '../src/bo/event.js';
import {
  laterDecisionSchema,
  laterInputSchema,
  matchRequestInputSchema,
  sideState,
  type LaterState,
  type SideInstalment,
} from '../src/bo/match-request.js';
import type {
  MatchProfile,
  StoredMatchRequest,
} from '../src/db/raw/repository/couple-match-repository.js';
import type { CoupleMatchUnit } from '../src/db/service/couple-match-db-service.js';
import { AppError } from '../src/exception/app-error.js';
import { MatchRequestService } from '../src/service/match-request-service.js';
import { agency } from './fixtures.js';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = ID(1);
const SALMA = ID(11);
const KAMAL = ID(12);
const OTHER_AGENT = ID(13);
const CONNECTION = ID(100);
const A = ID(201);
const B = ID(202);

const actor = (role: 'admin' | 'agent', accountId: string) => ({
  agencyId: agency,
  accountId,
  role,
});
const code = (status: number, name: string) => (error: unknown) =>
  error instanceof AppError && error.status === status && error.code === name;

const instalment = (position: number, extra: Partial<SideInstalment> = {}): SideInstalment => ({
  id: ID(600 + position),
  name: `Part ${position}`,
  amount: 10000,
  dueOn: null,
  beforeMatch: position === 1,
  status: position === 1 ? 'paid' : 'not_open',
  referenceCode: null,
  ...extra,
});

await test('sideState: nothing asked before the match besides the first is ready by nothing owed', () => {
  const result = sideState([instalment(1), instalment(2)], null);
  assert.deepEqual(result, {
    state: 'ready',
    readyBy: 'nothing_owed',
    owedBefore: 0,
    owedAfter: 10000,
  });
});

await test('sideState: an unpaid before-match instalment waits; paid it is ready by paid', () => {
  const owed = [instalment(1), instalment(2, { beforeMatch: true, status: 'open' })];
  assert.equal(sideState(owed, null).state, 'waiting_payment');
  assert.equal(sideState(owed, null).owedBefore, 10000);
  const claimed = [instalment(1), instalment(2, { beforeMatch: true, status: 'claimed' })];
  assert.equal(sideState(claimed, null).state, 'waiting_payment', 'a claim is not money yet');
  const paid = [instalment(1), instalment(2, { beforeMatch: true, status: 'paid' })];
  assert.deepEqual(sideState(paid, null), {
    state: 'ready',
    readyBy: 'paid',
    owedBefore: 0,
    owedAfter: 0,
  });
});

await test('sideState: a "later" choice decides the state only while money is owed before the match', () => {
  const owed = [instalment(1), instalment(2, { beforeMatch: true })];
  assert.equal(sideState(owed, { status: 'pending' }).state, 'later_pending');
  assert.equal(sideState(owed, { status: 'declined' }).state, 'later_declined');
  assert.deepEqual(sideState(owed, { status: 'approved' }).readyBy, 'later');
  assert.equal(sideState([instalment(1)], { status: 'declined' }).state, 'ready');
  assert.equal(sideState([], null).state, 'ready', 'no plan at all owes nothing');
});

await test('input schemas: a later needs a date and a note; a decline needs a reason', () => {
  assert.equal(laterInputSchema.safeParse({ dueOn: '2027-01-10', note: 'ok' }).success, false);
  assert.equal(
    laterInputSchema.safeParse({ dueOn: '10/01/2027', note: 'Family pays' }).success,
    false,
  );
  assert.equal(
    laterInputSchema.safeParse({ dueOn: '2027-01-10', note: 'Family pays' }).success,
    true,
  );
  assert.equal(laterDecisionSchema.safeParse({ approve: false }).success, false);
  assert.equal(laterDecisionSchema.safeParse({ approve: false, reason: 'No' }).success, false);
  assert.equal(
    laterDecisionSchema.safeParse({ approve: false, reason: 'Pay first' }).success,
    true,
  );
  assert.equal(laterDecisionSchema.safeParse({ approve: true }).success, true);
  assert.equal(matchRequestInputSchema.safeParse({ fees: [] }).success, false);
  assert.equal(matchRequestInputSchema.parse({ note: '  ' }).note, null);
});

function setup(
  options: {
    agentA?: string | null;
    agentB?: string | null;
    plans?: Record<string, SideInstalment[]>;
    statusB?: MatchProfile['status'];
  } = {},
) {
  const events: WorkflowEvent[] = [];
  const notices: Array<{ to: string; template: string; what?: string; forProfileId: string }> = [];
  const due: Array<[string, string]> = [];
  const opened: string[] = [];
  const profile = (id: string, agent: string | null, extra: Partial<MatchProfile> = {}) => ({
    id,
    fullName: id === A ? 'Rahim' : 'Nusrat',
    memberCode: id === A ? 'M1' : 'M2',
    status: 'active' as MatchProfile['status'],
    assignedAgentId: agent,
    ...extra,
  });
  const profiles: Record<string, MatchProfile> = {
    [A]: profile(A, options.agentA === undefined ? SALMA : options.agentA),
    [B]: profile(B, options.agentB === undefined ? KAMAL : options.agentB, {
      status: options.statusB ?? 'active',
    }),
  };
  const plans: Record<string, SideInstalment[]> = options.plans ?? {
    [A]: [instalment(1), instalment(2)],
    [B]: [instalment(1), instalment(2)],
  };
  let request: StoredMatchRequest | null = null;
  const later = new Map<string, LaterState & { by: string }>();
  const readyNoticed = new Set<string>();
  let matched = false;
  const unit = {
    interest: async () => ({ id: CONNECTION, status: 'accepted', aId: A, bId: B }),
    profile: async (_a: string, id: string) => profiles[id] ?? null,
    existing: async () => matched,
    matchRequest: async () => request,
    insertMatchRequest: async (
      _a: string,
      input: { by: string; note: string | null; story: unknown },
    ) => {
      if (request?.status === 'open') return null;
      request = {
        id: ID(700),
        status: 'open',
        startedBy: input.by,
        startedByName: 'Starter',
        startedAt: '2026-12-16T10:00:00.000Z',
        note: input.note,
        story: null,
        closedAt: null,
      };
      later.clear();
      readyNoticed.clear();
      return request.id;
    },
    updateMatchRequest: async (_a: string, _id: string, change: { note?: string | null }) => {
      if (request && change.note !== undefined) request.note = change.note;
    },
    closeMatchRequest: async (
      _a: string,
      _id: string,
      close: { status: 'matched' | 'cancelled' },
    ) => {
      if (request)
        request = { ...request, status: close.status, closedAt: '2026-12-16T10:00:00.000Z' };
    },
    laterOfSides: async () => new Map([...later].map(([id, state]) => [id, state])),
    setLater: async (
      _a: string,
      _r: string,
      profileId: string,
      input: { dueOn: string; note: string; by: string; approvedBy: string | null },
    ) =>
      void later.set(profileId, {
        dueOn: input.dueOn,
        note: input.note,
        status: input.approvedBy ? 'approved' : 'pending',
        declineReason: null,
        requestedBy: input.by,
        decidedBy: input.approvedBy,
        by: input.by,
      }),
    clearLater: async (_a: string, _r: string, profileId: string) => {
      later.delete(profileId);
      readyNoticed.delete(profileId);
    },
    markReadyNotified: async (_a: string, _r: string, profileId: string) => {
      if (readyNoticed.has(profileId)) return false;
      readyNoticed.add(profileId);
      return true;
    },
    decideLater: async (
      _a: string,
      _r: string,
      profileId: string,
      decision: { approve: boolean; by: string; reason: string | null },
    ) => {
      const current = later.get(profileId);
      if (current?.status !== 'pending') return false;
      later.set(profileId, {
        ...current,
        status: decision.approve ? 'approved' : 'declined',
        declineReason: decision.reason,
        decidedBy: decision.by,
      });
      return true;
    },
    setDueOfOwedBefore: async (_a: string, profileId: string, dueOn: string) =>
      void due.push([profileId, dueOn]),
    sideInstalments: async (_a: string, profileId: string) => plans[profileId] ?? [],
    agentName: async (_a: string, id: string) => (id === SALMA ? 'Salma' : 'Kamal'),
    adminIds: async () => [ADMIN],
    notifyStaff: async (
      _a: string,
      to: string,
      template: string,
      payload: { forProfileId: string; what?: string },
    ) =>
      void notices.push({ to, template, forProfileId: payload.forProfileId, what: payload.what }),
    openRequestsOf: async () => (request?.status === 'open' ? [CONNECTION] : []),
    openMatchRequests: async () => (request?.status === 'open' ? [CONNECTION] : []),
    // recordMatch
    matchProfile: async (_a: string, id: string) => {
      profiles[id] = { ...profiles[id]!, status: 'matched' };
    },
    setSuccessFee: async () => true,
    agencyAppCode: async () => 'MSBD',
    wantsSuccessRequest: async () => false,
    openSuccessRequest: async () => null,
    openNextInstalment: async (_a: string, profileId: string) => {
      const next = plans[profileId]?.find((item) => item.status === 'not_open');
      if (!next) return null;
      next.status = 'open';
      opened.push(`${profileId}:${next.id}`);
      return ID(800 + opened.length);
    },
    insertMatch: async () => {
      matched = true;
      return ID(900);
    },
    insertStory: async () => undefined,
    appendEvent: async (event: WorkflowEvent) => void events.push(event),
  };
  const db = {
    inTransaction: async <T>(_agency: string, work: (u: CoupleMatchUnit) => Promise<T>) =>
      work(unit as unknown as CoupleMatchUnit),
  };
  let n = 1000;
  return {
    events,
    notices,
    due,
    opened,
    plans,
    later,
    profiles,
    request: () => request,
    service: new MatchRequestService(
      db,
      () => new Date('2026-12-16T10:00:00Z'),
      () => ID(n++),
    ),
  };
}

const owedBefore = () => ({
  [A]: [instalment(1), instalment(2, { beforeMatch: true, status: 'open' }), instalment(3)],
  [B]: [instalment(1), instalment(2)],
});

await test('start: both sides ready records the match at once and opens every not-opened instalment', async () => {
  const s = setup();
  const view = await s.service.start(actor('agent', SALMA), CONNECTION, {}, 'r1', B);
  assert.equal(view.request?.status, 'matched');
  assert.equal(view.matchedAt, '2026-12-16T10:00:00.000Z');
  assert.equal(view.sides[0].profileId, B, '?for= puts that side first');
  assert.deepEqual(
    s.events.map((event) => event.type),
    ['match.requested', 'payment.request_created', 'payment.request_created', 'match.recorded'],
  );
  assert.equal(s.opened.length, 2);
  // Kamal heard of the request; both agents heard of the match.
  assert.deepEqual(
    s.notices.map((notice) => `${notice.to}:${notice.template}`),
    [`${KAMAL}:match.requested`, `${SALMA}:match.recorded_staff`, `${KAMAL}:match.recorded_staff`],
  );
});

await test('start: money owed before the match keeps the request open; a second start is refused', async () => {
  const s = setup({ plans: owedBefore() });
  const view = await s.service.start(
    actor('agent', SALMA),
    CONNECTION,
    { note: 'Met twice' },
    'r1',
  );
  assert.equal(view.request?.status, 'open');
  assert.equal(view.sides[0].state, 'waiting_payment');
  assert.equal(view.sides[1].state, 'ready');
  assert.equal(view.sides[0].canAct, true);
  assert.equal(view.sides[1].canAct, false, "Kamal's side is read-only for Salma");
  assert.equal(view.canDecide, false);
  await assert.rejects(
    s.service.start(actor('agent', SALMA), CONNECTION, {}, 'r2'),
    code(409, 'MATCH_REQUEST_OPEN'),
  );
});

await test('an agent who looks after neither client is told the proposal is not found', async () => {
  const s = setup();
  await assert.rejects(
    s.service.view(actor('agent', OTHER_AGENT), CONNECTION),
    code(404, 'CONNECTION_NOT_FOUND'),
  );
  await assert.rejects(
    s.service.start(actor('agent', OTHER_AGENT), CONNECTION, {}, 'r'),
    code(404, 'CONNECTION_NOT_FOUND'),
  );
});

await test('an agent may ask "later" only for their own side', async () => {
  const s = setup({ plans: owedBefore() });
  await s.service.start(actor('agent', SALMA), CONNECTION, {}, 'r1');
  await assert.rejects(
    s.service.askLater(
      actor('agent', KAMAL),
      CONNECTION,
      A,
      { dueOn: '2027-01-10', note: 'Later' },
      'r',
    ),
    code(403, 'MATCH_SIDE_NOT_YOURS'),
  );
  await assert.rejects(
    s.service.askLater(
      actor('agent', KAMAL),
      CONNECTION,
      B,
      { dueOn: '2027-01-10', note: 'Later' },
      'r',
    ),
    code(409, 'NOTHING_OWED_BEFORE_MATCH'),
  );
});

await test('agent asks later, admin declines with a reason, then approves a new one: the match is recorded', async () => {
  const s = setup({ plans: owedBefore() });
  await s.service.start(actor('agent', SALMA), CONNECTION, {}, 'r1');
  const asked = await s.service.askLater(
    actor('agent', SALMA),
    CONNECTION,
    A,
    { dueOn: '2027-01-10', note: 'Family pays after the wedding' },
    'r2',
  );
  assert.equal(asked.sides[0].state, 'later_pending');
  assert.ok(s.notices.some((n) => n.to === ADMIN && n.template === 'match.later_requested'));
  assert.deepEqual(s.due, [], 'nothing changes before an admin decides');

  await assert.rejects(
    s.service.decideLater(actor('agent', SALMA), CONNECTION, A, { approve: true }, 'r'),
    code(403, 'ROLE_FORBIDDEN'),
  );
  const declined = await s.service.decideLater(
    actor('admin', ADMIN),
    CONNECTION,
    A,
    { approve: false, reason: 'Take it before' },
    'r3',
  );
  assert.equal(declined.sides[0].state, 'later_declined');
  assert.equal(declined.sides[0].later?.declineReason, 'Take it before');
  assert.equal(declined.request?.status, 'open');
  assert.ok(s.notices.some((n) => n.to === SALMA && n.what === 'declined'));
  await assert.rejects(
    s.service.decideLater(actor('admin', ADMIN), CONNECTION, A, { approve: true }, 'r'),
    code(409, 'NOTHING_TO_DECIDE'),
  );

  await s.service.askLater(
    actor('agent', SALMA),
    CONNECTION,
    A,
    { dueOn: '2027-02-01', note: 'Second try' },
    'r4',
  );
  const approved = await s.service.decideLater(
    actor('admin', ADMIN),
    CONNECTION,
    A,
    { approve: true },
    'r5',
  );
  assert.deepEqual(s.due, [[A, '2027-02-01']]);
  assert.equal(approved.request?.status, 'matched');
  assert.equal(approved.sides.find((side) => side.profileId === A)?.readyBy, 'later');
});

await test('an admin choosing later is approved at once', async () => {
  const s = setup({ plans: owedBefore() });
  await s.service.start(actor('agent', SALMA), CONNECTION, {}, 'r1');
  const view = await s.service.askLater(
    actor('admin', ADMIN),
    CONNECTION,
    A,
    { dueOn: '2027-01-10', note: 'Approved by the office' },
    'r2',
  );
  assert.equal(view.request?.status, 'matched');
  assert.deepEqual(s.due, [[A, '2027-01-10']]);
});

await test('a payment confirmed later settles the request; a paused profile keeps it open', async () => {
  const s = setup({ plans: owedBefore() });
  await s.service.start(actor('agent', SALMA), CONNECTION, {}, 'r1');
  assert.equal(await s.service.settleProfile(agency, A, 'pay'), 0, 'still owed');
  s.plans[A]![1]!.status = 'paid';
  assert.equal(await s.service.settleAll(agency, 'round'), 1);
  assert.equal(s.request()?.status, 'matched');
  assert.equal(s.events.at(-1)?.actorId, SALMA, 'recorded in the name of who started it');

  const paused = setup({ plans: owedBefore() });
  await paused.service.start(actor('agent', SALMA), CONNECTION, {}, 'r1');
  paused.plans[A]![1]!.status = 'paid';
  paused.profiles[B] = { ...paused.profiles[B]!, status: 'paused' };
  assert.equal(await paused.service.settleAll(agency, 'round'), 0);
  assert.equal(paused.request()?.status, 'open');
});

await test('withdraw and cancel need an open request', async () => {
  const s = setup({ plans: owedBefore() });
  await assert.rejects(
    s.service.cancel(actor('agent', SALMA), CONNECTION, 'r'),
    code(409, 'NO_OPEN_MATCH_REQUEST'),
  );
  await s.service.start(actor('agent', SALMA), CONNECTION, {}, 'r1');
  await s.service.askLater(
    actor('agent', SALMA),
    CONNECTION,
    A,
    { dueOn: '2027-01-10', note: 'Later' },
    'r2',
  );
  const withdrawn = await s.service.withdrawLater(actor('agent', SALMA), CONNECTION, A);
  assert.equal(withdrawn.sides[0].state, 'waiting_payment');
  const cancelled = await s.service.cancel(actor('agent', KAMAL), CONNECTION, 'r3');
  assert.equal(cancelled.request?.status, 'cancelled');
  assert.equal(s.events.at(-1)?.type, 'match.request_cancelled');
});

await test('a client with no agent: every admin is told', async () => {
  const s = setup({ agentB: null, plans: owedBefore() });
  await s.service.start(actor('agent', SALMA), CONNECTION, {}, 'r1');
  assert.deepEqual(
    s.notices.map((n) => `${n.to}:${n.forProfileId === B ? 'B' : 'A'}`),
    [`${ADMIN}:B`],
  );
});

const bothOwe = () => ({
  [A]: [instalment(1), instalment(2, { beforeMatch: true, status: 'open' }), instalment(3)],
  [B]: [instalment(1), instalment(2, { beforeMatch: true, status: 'open' }), instalment(3)],
});
const sideReady = (s: ReturnType<typeof setup>) =>
  s.notices
    .filter((n) => n.template === 'match.side_ready')
    .map((n) => `${n.to}:${n.forProfileId}`);

await test("one side becomes ready: the other side's agent is told once", async () => {
  const s = setup({ plans: bothOwe() });
  await s.service.start(actor('agent', SALMA), CONNECTION, {}, 'r1');
  assert.deepEqual(sideReady(s), [], 'nobody is ready yet');
  s.plans[A]![1]!.status = 'paid';
  assert.equal(await s.service.settleProfile(agency, A, 'pay'), 0);
  assert.deepEqual(sideReady(s), [`${KAMAL}:${B}`], "Kamal hears Rahim's side is ready");
  s.plans[A]![2]!.status = 'paid';
  await s.service.settleProfile(agency, A, 'pay-after');
  await s.service.settleAll(agency, 'round');
  assert.equal(sideReady(s).length, 1, 'never told twice');
  s.plans[B]![1]!.status = 'paid';
  assert.equal(await s.service.settleProfile(agency, B, 'pay'), 1);
  assert.equal(sideReady(s).length, 1, 'both ready: the match line, not another ready line');
});

await test('ready at the start is not announced again; an admin approving later tells the other agent', async () => {
  const s = setup({ plans: owedBefore() });
  await s.service.start(actor('agent', SALMA), CONNECTION, {}, 'r1');
  await s.service.settleAll(agency, 'round');
  assert.deepEqual(
    sideReady(s),
    [],
    "Kamal's side was ready at the start: the request line said it",
  );

  const t = setup({ plans: bothOwe() });
  await t.service.start(actor('agent', SALMA), CONNECTION, {}, 'r1');
  await t.service.askLater(
    actor('agent', KAMAL),
    CONNECTION,
    B,
    { dueOn: '2027-01-10', note: 'After the wedding' },
    'r2',
  );
  await t.service.decideLater(actor('admin', ADMIN), CONNECTION, B, { approve: true }, 'r3');
  assert.deepEqual(sideReady(t), [`${SALMA}:${A}`]);
  await t.service.withdrawLater(actor('agent', KAMAL), CONNECTION, B);
  await t.service.askLater(
    actor('admin', ADMIN),
    CONNECTION,
    B,
    { dueOn: '2027-01-20', note: 'Office decided' },
    'r4',
  );
  assert.equal(sideReady(t).length, 2, 'taken back and ready again: told again');
});
