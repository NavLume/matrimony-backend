import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  claimInputSchema,
  receivedPaymentSchema,
  receivingWalletsSchema,
  walletTxnId,
} from '../src/bo/payment.js';

// bKash and Nagad beside the bank account (owner, 29 December 2026).
const submissionId = randomUUID();
const problems = (result: { success: boolean; error?: { issues: readonly unknown[] } }) =>
  (result.error?.issues ?? []).map((issue) => {
    const { path, message } = issue as { path: PropertyKey[]; message: string };
    return `${path.join('.')}:${message}`;
  });

await test('the agency keeps one number for each wallet, written any usual way, or none', () => {
  assert.deepEqual(
    receivingWalletsSchema.parse({
      bkash: { number: '+880 1712-345678', kind: 'merchant' },
      nagad: { number: '০১৮১২৩৪৫৬৭৮', kind: 'personal' },
    }),
    {
      bkash: { number: '01712345678', kind: 'merchant' },
      nagad: { number: '01812345678', kind: 'personal' },
    },
  );
  assert.ok(receivingWalletsSchema.safeParse({ bkash: null, nagad: null }).success);
  // A landline, a number abroad, an unknown kind or a missing wallet is refused.
  for (const bkash of [
    { number: '02-5555555', kind: 'personal' },
    { number: '+447911123456', kind: 'personal' },
    { number: '01712345678', kind: 'shop' },
  ])
    assert.equal(receivingWalletsSchema.safeParse({ bkash, nagad: null }).success, false);
  assert.equal(receivingWalletsSchema.safeParse({ bkash: null }).success, false);
});

await test('a wallet claim needs the number it came from and a transaction ID; a bank claim takes neither rule', () => {
  const claim = (extra: object) => claimInputSchema.safeParse({ submissionId, ...extra });
  assert.deepEqual(problems(claim({ method: 'bkash' })), [
    'senderNumber:required',
    'txnRef:required',
  ]);
  assert.deepEqual(
    problems(claim({ method: 'nagad', senderNumber: '01712345678', txnRef: 'done' })),
    ['txnRef:invalid'],
  );
  const good = claim({ method: 'bkash', senderNumber: '8801712345678', txnRef: 'bl7 x2k-9qa1' });
  assert.equal(good.data?.senderNumber, '01712345678');
  assert.equal(good.data?.txnRef, 'BL7X2K9QA1');
  assert.ok(claim({ method: 'bank_transfer' }).success);
  // The bank account it went to belongs to a bank transfer only.
  assert.equal(claim({ method: 'bank_transfer', bankId: submissionId }).data?.bankId, submissionId);
  assert.deepEqual(problems(claim({ method: 'bangla_qr', bankId: submissionId })), [
    'bankId:invalid',
  ]);
  assert.equal(claim({ method: 'bank_transfer', txnRef: 'লেনদেন-৪২' }).data?.txnRef, 'লেনদেন-৪২');
  assert.deepEqual(problems(claim({ method: 'bank_transfer', senderNumber: '01712345678' })), [
    'senderNumber:invalid',
  ]);
});

await test('staff may leave the number and the ID of an older wallet payment out', () => {
  const received = (extra: object) =>
    receivedPaymentSchema.safeParse({ submissionId, name: 'Fee', amount: 500, ...extra });
  assert.ok(received({ method: 'nagad' }).success);
  assert.equal(received({ method: 'nagad', txnRef: '7abc 1234' }).data?.txnRef, '7ABC1234');
  assert.deepEqual(problems(received({ method: 'bkash', txnRef: '--' })), ['txnRef:invalid']);
  assert.deepEqual(problems(received({ method: 'cash', txnRef: '7ABC1234' })), ['txnRef:invalid']);
  assert.equal(walletTxnId(undefined), null);
});
