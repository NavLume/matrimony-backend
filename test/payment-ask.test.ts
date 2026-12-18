import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  askAmountRefusal,
  asInstalments,
  asksOf,
  beforeMatchOfNewAsk,
  cancelRefusal,
  changeRefusal,
  derivedAgreements,
  feeSummary,
  paymentAskInputSchema,
  stageOfNewAsk,
  totalFeeInputSchema,
  totalRefusal,
  type AskRow,
} from '../src/bo/payment-ask.js';
import type { PaymentRequest } from '../src/bo/payment.js';

// "Ask as you go" (owner, 18 December 2026): the pure rules in bo/payment-ask.ts.

const request = (patch: Partial<PaymentRequest> = {}): PaymentRequest => ({
  id: 'q1',
  stage: 'registration',
  instalmentId: 'a1',
  name: 'Registration fee',
  amount: 5000,
  status: 'open',
  referenceCode: 'MS-22222',
  createdAt: '2026-12-18T10:00:00.000Z',
  ...patch,
});
const askRow = (patch: Partial<AskRow> = {}): AskRow => ({
  id: 'a1',
  position: 1,
  name: 'Registration fee',
  amount: 5000,
  dueOn: null,
  beforeMatch: true,
  createdAt: '2026-12-18T10:00:00.000Z',
  ...patch,
});
const payment = (amount: number, patch: { receipt?: boolean; voided?: boolean } = {}) => ({
  amount,
  voided: patch.voided ? { at: 'x', reason: 'wrong' } : null,
  ...(patch.receipt === false ? {} : { receipt: { number: 'R-000001', referenceCode: 'MS-1' } }),
});

await test('the summary: paid, waiting, asked and not asked yet; a cancelled window and a cancelled payment do not count', () => {
  const requests = [
    request({ id: 'q1', amount: 5000, status: 'confirmed' }),
    request({ id: 'q2', stage: 'success', amount: 7000, status: 'claimed', instalmentId: 'a2' }),
    request({ id: 'q3', stage: 'success', amount: 3000, status: 'open', instalmentId: 'a3' }),
    request({ id: 'q4', stage: 'success', amount: 9000, status: 'cancelled', instalmentId: 'a4' }),
  ];
  const summary = feeSummary(50000, requests, [payment(5000), payment(400, { voided: true })]);
  assert.deepEqual(summary, {
    total: 50000,
    paid: 5000,
    waiting: 10000,
    notAskedYet: 35000,
    asked: 15000,
    locked: 12000,
  });
  assert.equal(feeSummary(null, requests, []).notAskedYet, null);
});

await test('an older payment recorded by hand (no window, no receipt) counts as asked and paid', () => {
  const summary = feeSummary(10000, [], [payment(2000, { receipt: false })]);
  assert.equal(summary.asked, 2000);
  assert.equal(summary.locked, 2000);
  assert.equal(summary.paid, 2000);
  assert.equal(summary.notAskedYet, 8000);
});

await test('a new ask needs a total and fits in what is not asked yet; a changed ask counts its own amount as free', () => {
  assert.deepEqual(askAmountRefusal(feeSummary(null, [], []), 1), {
    status: 409,
    code: 'TOTAL_FEE_NOT_SET',
  });
  const summary = feeSummary(20000, [request({ amount: 5000 })], []);
  assert.equal(askAmountRefusal(summary, 15000), null);
  assert.deepEqual(askAmountRefusal(summary, 15001), {
    status: 409,
    code: 'ASK_OVER_REMAINING',
    details: { remaining: 15000 },
  });
  assert.equal(askAmountRefusal(summary, 20000, 5000), null);
  assert.deepEqual(askAmountRefusal(summary, 20001, 5000)?.details, { remaining: 20000 });
});

await test('the total never goes below what is paid or reported, nor below what is asked for', () => {
  const summary = feeSummary(
    30000,
    [
      request({ amount: 5000, status: 'confirmed' }),
      request({ id: 'q2', stage: 'success', amount: 4000, status: 'claimed' }),
      request({ id: 'q3', stage: 'success', amount: 6000, status: 'open' }),
    ],
    [payment(5000)],
  );
  assert.deepEqual(totalRefusal(summary, 8999), {
    status: 409,
    code: 'TOTAL_BELOW_PAID',
    details: { minimum: 9000 },
  });
  assert.deepEqual(totalRefusal(summary, 14999), {
    status: 409,
    code: 'TOTAL_BELOW_ASKED',
    details: { minimum: 15000 },
  });
  assert.equal(totalRefusal(summary, 15000), null);
  assert.equal(totalRefusal(summary, 90000), null);
});

await test('only an open ask may change or be cancelled; the first cannot be cancelled while a later one exists', () => {
  const rows = [
    askRow(),
    askRow({ id: 'a2', position: 2, name: 'Second instalment', amount: 7000 }),
  ];
  const open = asksOf(rows, [
    request(),
    request({ id: 'q2', stage: 'success', instalmentId: 'a2', amount: 7000 }),
  ]);
  assert.equal(changeRefusal(open[0]!), null);
  assert.deepEqual(cancelRefusal(open[0]!, open), { status: 409, code: 'FIRST_ASK_HAS_LATER' });
  assert.equal(cancelRefusal(open[1]!, open), null);
  assert.equal(cancelRefusal(open[0]!, open.slice(0, 1)), null);
  for (const status of ['claimed', 'confirmed'] as const) {
    const [locked] = asksOf(rows.slice(0, 1), [request({ status })]);
    assert.equal(locked!.canChange, false);
    assert.deepEqual(changeRefusal(locked!), { status: 409, code: 'PAYMENT_ASK_LOCKED' });
    assert.deepEqual(cancelRefusal(locked!, [locked!]), {
      status: 409,
      code: 'PAYMENT_ASK_LOCKED',
    });
  }
});

await test('an ask is listed with its window; a row without a live window (cancelled, never opened) is not an ask', () => {
  const asks = asksOf(
    [askRow(), askRow({ id: 'a2', position: 2 }), askRow({ id: 'a3', position: 3 })],
    [
      request({ status: 'confirmed' }),
      request({ id: 'q2', instalmentId: 'a2', status: 'cancelled' }),
    ],
  );
  assert.deepEqual(
    asks.map((ask) => [ask.id, ask.status, ask.stage, ask.requestId, ask.referenceCode]),
    [['a1', 'paid', 'registration', 'q1', 'MS-22222']],
  );
  assert.deepEqual(asInstalments(asks)[0], {
    id: 'a1',
    position: 1,
    name: 'Registration fee',
    amount: 5000,
    dueOn: null,
    beforeMatch: true,
    status: 'paid',
    requestId: 'q1',
    referenceCode: 'MS-22222',
  });
});

await test('the first ask is the fee before matching; later ones, and any after the match, are success; a refunded first makes room for a new first', () => {
  assert.equal(stageOfNewAsk([], false), 'registration');
  assert.equal(stageOfNewAsk([request({ status: 'confirmed' })], false), 'success');
  assert.equal(stageOfNewAsk([request({ status: 'open' })], false), 'success');
  assert.equal(stageOfNewAsk([request({ status: 'cancelled' })], false), 'registration');
  assert.equal(stageOfNewAsk([request({ stage: 'success' })], false), 'registration');
  // Matched without a first fee (let through by an admin): only after-match money is asked.
  assert.equal(stageOfNewAsk([], true), 'success');
});

await test('before or after the match is decided by when the ask is made', () => {
  assert.equal(beforeMatchOfNewAsk(false), true);
  assert.equal(beforeMatchOfNewAsk(true), false);
});

await test('the derived agreements: registration = the first ask, success = the rest of the total', () => {
  assert.deepEqual(derivedAgreements(50000, [request({ amount: 5000 })]), {
    registration: 5000,
    success: 45000,
  });
  assert.deepEqual(derivedAgreements(null, [request({ amount: 5000 })]), {
    registration: 5000,
    success: null,
  });
  assert.deepEqual(derivedAgreements(50000, [request({ status: 'cancelled' })]), {
    registration: null,
    success: null,
  });
  assert.deepEqual(derivedAgreements(50000, []), { registration: null, success: null });
  // No first ask but later ones (matched without a first fee, or the first refunded): all of it is after the match.
  assert.deepEqual(derivedAgreements(20000, [request({ stage: 'success', amount: 20000 })]), {
    registration: null,
    success: 20000,
  });
});

await test('input: a name of up to 60 characters, whole taka from 1, an optional date; the total is at least 1', () => {
  const ok = (value: unknown) => paymentAskInputSchema.safeParse(value).success;
  assert.equal(ok({ name: 'Registration fee', amount: 5000 }), true);
  assert.equal(ok({ name: 'Second instalment', amount: 1, dueOn: '2027-01-15' }), true);
  assert.equal(ok({ name: 'Success fee', amount: 1, dueOn: null }), true);
  assert.equal(ok({ name: ' ', amount: 1 }), false);
  assert.equal(ok({ name: 'x'.repeat(61), amount: 1 }), false);
  assert.equal(ok({ name: 'Bad\u0007name', amount: 1 }), false);
  assert.equal(ok({ name: 'X', amount: 0 }), false);
  assert.equal(ok({ name: 'X', amount: 1.5 }), false);
  assert.equal(ok({ name: 'X', amount: 100_000_001 }), false);
  assert.equal(ok({ name: 'X', amount: 1, dueOn: '15-01-2027' }), false);
  assert.equal(ok({ name: 'X', amount: 1, beforeMatch: true }), false);
  assert.equal(
    paymentAskInputSchema.parse({ name: '  Success fee ', amount: 1 }).name,
    'Success fee',
  );
  assert.equal(totalFeeInputSchema.safeParse({ amount: 0 }).success, false);
  assert.equal(totalFeeInputSchema.safeParse({ amount: 150000 }).success, true);
});
