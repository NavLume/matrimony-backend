import assert from 'node:assert/strict';
import test from 'node:test';
import { clientStep, summariseSteps, type ClientStepFacts } from '../src/bo/client-step.js';

const base: ClientStepFacts = {
  status: 'active',
  assisted: false,
  verified: true,
  override: false,
  verificationPending: false,
  beforeMatch: 5000,
  afterMatch: 20000,
  paidBefore: 5000,
  paidAfter: 0,
  claimPending: false,
  hasReleased: false,
  proposalInReview: false,
  askOpen: false,
  answerWaiting: false,
  hasConnection: false,
  meetingUpcoming: false,
  meetingOverdue: false,
  meetingDone: false,
};
const step = (f: Partial<ClientStepFacts>) => clientStep({ ...base, ...f });

await test('biodata comes first: the agent checks a sent one, fills an assisted one, waits on a member', () => {
  assert.deepEqual(step({ status: 'pending_review' }), {
    step: 'biodata',
    owner: 'you',
    action: 'review_biodata',
  });
  assert.equal(step({ status: 'draft', assisted: true }).action, 'fill_biodata');
  assert.deepEqual(step({ status: 'draft' }), {
    step: 'biodata',
    owner: 'client',
    action: 'client_fills_biodata',
  });
  assert.equal(step({ status: 'rejected' }).action, 'client_fixes_biodata');
});

await test('then the first payment, then the identity, as the member sees it', () => {
  // Not paid yet: the identity is not asked for, even when a document came early (owner, 26 December 2026).
  const unpaid = { verified: false, beforeMatch: null, paidBefore: 0 };
  assert.equal(step(unpaid).action, 'set_fee');
  assert.equal(step({ ...unpaid, verificationPending: true }).action, 'set_fee');
  assert.equal(step({ verified: false, paidBefore: 0 }).action, 'client_pays');
  assert.equal(step({ verified: false, verificationPending: true }).action, 'check_id');
  assert.equal(step({ verified: false }).action, 'client_sends_id');
  assert.equal(step({ verified: false, assisted: true }).action, 'send_id');
  assert.deepEqual(step({ beforeMatch: null, paidBefore: 0 }), {
    step: 'payment',
    owner: 'you',
    action: 'set_fee',
  });
  assert.equal(step({ paidBefore: 0, claimPending: true }).action, 'confirm_payment');
  assert.deepEqual(step({ paidBefore: 1000 }), {
    step: 'payment',
    owner: 'client',
    action: 'client_pays',
  });
  // An admin's let-through skips identity and payment.
  assert.equal(step({ verified: false, paidBefore: 0, override: true }).step, 'matching');
});

await test('matching, proposals and the meeting', () => {
  assert.deepEqual(step({}), { step: 'matching', owner: 'you', action: 'release_matches' });
  assert.equal(step({ hasReleased: true }).action, 'client_chooses');
  assert.equal(step({ hasReleased: true, answerWaiting: true }).owner, 'client');
  assert.equal(step({ hasReleased: true, proposalInReview: true }).action, 'approve_proposal');
  // Also when this client has no matches of their own yet: another family is waiting for the agent.
  assert.deepEqual(step({ proposalInReview: true }), {
    step: 'proposals',
    owner: 'you',
    action: 'approve_proposal',
  });
  assert.equal(step({ hasConnection: true }).action, 'arrange_meeting');
  assert.deepEqual(step({ hasConnection: true, meetingUpcoming: true }), {
    step: 'meeting',
    owner: 'none',
    action: 'meeting_planned',
  });
  assert.equal(step({ hasConnection: true, meetingOverdue: true }).action, 'record_meeting');
  assert.equal(step({ hasConnection: true, meetingDone: true }).action, 'follow_up');
});

await test('matched, paused and closed', () => {
  // Nobody asked for the rest of the fee yet: the agent has to; once asked, the client pays, then the agent confirms.
  assert.deepEqual(step({ status: 'matched' }), {
    step: 'matched',
    owner: 'you',
    action: 'after_match_fee',
  });
  assert.equal(step({ status: 'matched', askOpen: true }).owner, 'client');
  assert.equal(step({ status: 'matched', claimPending: true }).action, 'confirm_payment');
  assert.equal(step({ status: 'matched', paidAfter: 20000 }).action, 'done');
  assert.equal(step({ status: 'matched', afterMatch: null }).action, 'done');
  assert.equal(step({ status: 'paused' }).owner, 'none');
  assert.equal(step({ status: 'closed' }).step, 'closed');
});

await test('the summary counts every step in path order and lists what waits on the agent', () => {
  const c = (n: number, f: Partial<ClientStepFacts>) => ({
    id: `id${n}`,
    memberCode: `M${n}`,
    fullName: `Client ${n}`,
    step: step(f),
  });
  const summary = summariseSteps([
    c(1, { status: 'pending_review' }),
    c(2, { status: 'draft' }),
    c(3, {}),
  ]);
  assert.equal(summary.counts[0]?.step, 'biodata');
  assert.deepEqual(summary.counts[0], { step: 'biodata', total: 2, yours: 1 });
  // Tasks are grouped by kind, a decision first.
  assert.deepEqual(
    summary.tasks.map((t) => [t.action, t.count, t.clients.map((x) => x.id)]),
    [
      ['review_biodata', 1, ['id1']],
      ['release_matches', 1, ['id3']],
    ],
  );
});
