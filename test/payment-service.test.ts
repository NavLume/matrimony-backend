import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { PaymentService, invoiceTypeOf, ledgerOf } from '../src/service/payment-service.js';
import type {
  AgreementStage,
  PaymentRequest,
  PaymentRow,
  ReceivingAccountDetails,
} from '../src/bo/payment.js';
import type { PaymentUnit } from '../src/db/service/payment-db-service.js';
import { amountChangeSchema, feePlanSchema } from '../src/bo/payment.js';
import { AppError } from '../src/exception/app-error.js';
import { agency, accountId, otherAgency } from './fixtures.js';

const profile = {
  id: '11111111-1111-4111-8111-aaaaaaaaaaaa',
  memberCode: 'M100',
  fullName: 'Rahim Uddin',
  assignedAgentId: accountId,
  ownerAccountId: null,
  serviceMode: 'assisted' as const,
};
const other = '22222222-2222-4222-8222-bbbbbbbbbbbb';
const staff = (role: 'admin' | 'agent' = 'agent', id = accountId) => ({
  agencyId: agency,
  accountId: id,
  role,
});
const code = (status: number, name: string) => (error: unknown) =>
  error instanceof AppError && error.status === status && error.code === name;

const row = (patch: Partial<PaymentRow> = {}): PaymentRow => ({
  id: 'p1',
  stage: 'registration',
  amount: 2000,
  paidOn: '2026-10-16',
  method: 'cash',
  reference: null,
  note: null,
  connection: null,
  receivedBy: 'Salma',
  createdAt: '2026-10-16T00:00:00.000Z',
  invoice: null,
  voided: null,
  amountChanges: [],
  ...patch,
});

function fixture() {
  const inserted: unknown[] = [];
  const events: string[] = [];
  const files = new Map<string, Buffer>();
  const stored: PaymentRow[] = [row()];
  const agreements = new Map<AgreementStage, number>([['registration', 5000]]);
  const requests: PaymentRequest[] = [];
  let details: ReceivingAccountDetails | null = null;
  let qrKey: string | null = null;
  let nextReference = 0;
  let invoiceKey: string | null = null;
  const unit = {
    profileById: async (a: string, id: string) =>
      a === agency && id === profile.id ? profile : null,
    ownProfile: async () => profile,
    agreements: async () => new Map(agreements),
    setAgreement: async (_a: string, _id: string, stage: AgreementStage, amount: number) => {
      agreements.set(stage, amount);
    },
    requests: async () => requests.map((request) => ({ ...request })),
    claims: async () => [],
    agencyAppCode: async () => 'M2S3',
    createRequest: async (
      _a: string,
      _id: string,
      amount: number,
      referenceCode: string,
      _by: string,
      stage: PaymentRequest['stage'] = 'registration',
    ) => {
      if (requests.some((request) => request.referenceCode === referenceCode)) return null;
      const id = String(requests.length + 1);
      requests.unshift({
        id,
        stage,
        status: 'open',
        amount,
        referenceCode,
        createdAt: '2026-10-17T10:00:00.000Z',
      });
      return id;
    },
    changeOpenRequest: async (_a: string, id: string, amount: number) => {
      const request = requests.find((request) => request.id === id && request.status === 'open');
      if (!request) return false;
      if (amount) request.amount = amount;
      else request.status = 'cancelled';
      return true;
    },
    receivingAccount: async () => ({ details, qrKey }),
    setReceivingAccount: async (_a: string, next: ReceivingAccountDetails) => {
      details = next;
    },
    swapReceivingQr: async (_a: string, next: string | null) => {
      const previous = qrKey;
      qrKey = next;
      return previous;
    },
    payments: async () => stored,
    payment: async (_a: string, _p: string, id: string) =>
      id === 'p1' || id === 'p2' ? { row: stored[0]!, invoiceKey } : null,
    acceptedFor: async () => false,
    insertPayment: async (_a: string, input: unknown) => {
      inserted.push(input);
    },
    setInvoice: async (_a: string, _id: string, file: { key: string }) => {
      if (invoiceKey) return false;
      invoiceKey = file.key;
      return true;
    },
    voidPayment: async () => true,
    deletePayment: async (_a: string, _p: string, id: string) =>
      id === 'p1' ? { invoiceKey } : undefined,
    changeAmount: async (_a: string, _id: string, amount: number) => {
      stored[0]!.amount = amount;
      return true;
    },
    setAllocation: async (_a: string, id: string, beforeMatch: number, afterMatch: number) => {
      stored.find((payment) => payment.id === id)!.allocation = { beforeMatch, afterMatch };
    },
    appendEvent: async (event: { type: string }) => {
      events.push(event.type);
    },
  } as unknown as PaymentUnit;
  const service = new PaymentService(
    { inTransaction: async (_a, work) => work(unit) },
    {
      put: async (key, bytes) => {
        files.set(key, bytes);
      },
      get: async (key) => files.get(key) ?? null,
      delete: async (key) => {
        files.delete(key);
      },
    },
    { error: () => {} },
    () => new Date('2026-10-17T10:00:00.000Z'),
    () => 'p2',
    () => ['22222', '22222', '22223'][nextReference++] ?? '99999',
  );
  return {
    service,
    inserted,
    events,
    files,
    stored,
    requests,
    unit,
    setKey: (key: string | null) => (invoiceKey = key),
  };
}

const pdf = Buffer.from('%PDF-1.4 test');

await test('fee plan creates, updates and cancels one request without reusing a reference', async () => {
  const { service, events, stored } = fixture();
  stored.length = 0;
  const save = (beforeMatch: number) =>
    service.setFeePlan(staff(), profile.id, { beforeMatch, afterMatch: 100000 }, 'test');
  const created = await save(50000);
  assert.equal(created.total.agreed, 150000);
  assert.equal(created.requests[0]?.referenceCode, 'MS-22222');
  assert.equal(created.requests[0]?.status, 'open');
  const updated = await save(20000);
  assert.equal(updated.requests[0]?.id, created.requests[0]?.id);
  assert.equal(updated.requests[0]?.amount, 20000);
  assert.equal((await save(0)).requests[0]?.status, 'cancelled');
  assert.equal((await save(50000)).requests[0]?.referenceCode, 'MS-22223');
  assert.deepEqual(
    events.filter((event) => event.startsWith('payment.request_')),
    [
      'payment.request_created',
      'payment.request_amount_changed',
      'payment.request_cancelled',
      'payment.request_created',
    ],
  );
});

await test('validates whole taka and the total and allows either instalment to be zero', () => {
  assert.equal(feePlanSchema.safeParse({ beforeMatch: 0, afterMatch: 0 }).success, false);
  assert.equal(feePlanSchema.safeParse({ beforeMatch: 0, afterMatch: 50000 }).success, true);
  assert.equal(feePlanSchema.safeParse({ beforeMatch: 50000, afterMatch: 0 }).success, true);
  assert.equal(feePlanSchema.safeParse({ beforeMatch: 1.5, afterMatch: 0 }).success, false);
  assert.equal(feePlanSchema.safeParse({ beforeMatch: 100000000, afterMatch: 1 }).success, false);
});

await test('locked requests and legacy writes cannot move a fee plan; other actors cannot write it', async () => {
  const { service, requests, stored } = fixture();
  stored.length = 0;
  const plan = { beforeMatch: 5000, afterMatch: 2000 };
  await service.setFeePlan(staff(), profile.id, plan, 'test');
  // Only a payment waiting to be decided locks its fee; a confirmed one does not.
  for (const status of ['claimed'] as const) {
    requests[0]!.status = status;
    await assert.rejects(
      service.setFeePlan(staff(), profile.id, { ...plan, beforeMatch: 0 }, 'test'),
      code(409, 'AMOUNT_LOCKED'),
    );
    assert.equal(
      (await service.setFeePlan(staff(), profile.id, { ...plan, afterMatch: 1000 }, 'test')).total
        .agreed,
      6000,
    );
  }
  for (const stage of ['registration', 'success', 'total'] as const) {
    await assert.rejects(
      service.setAgreement(staff(), profile.id, stage, 5, 'test'),
      code(409, 'USE_FEE_PLAN'),
    );
  }
  await assert.rejects(
    service.setFeePlan(staff('agent', other), profile.id, plan, 'test'),
    code(404, 'PROFILE_NOT_FOUND'),
  );
  await assert.rejects(
    service.setFeePlan({ ...staff('admin'), agencyId: otherAgency }, profile.id, plan, 'test'),
    code(404, 'PROFILE_NOT_FOUND'),
  );
  for (const role of ['member', 'guardian'] as const) {
    await assert.rejects(
      service.setFeePlan({ ...staff(), role }, profile.id, plan, 'test'),
      code(403, 'ROLE_FORBIDDEN'),
    );
  }
});

await test('receiving information is conditional and the stored QR preserves pixels', async () => {
  const { service, requests, files } = fixture();
  const admin = staff('admin');
  const member = { ...staff(), role: 'member' as const };
  const details = {
    accountName: 'Test agency',
    bank: 'Test bank',
    branch: 'Test branch',
    accountNumber: '001',
    routingNumber: '002',
  };
  const own = { kind: 'own' } as const;
  await assert.rejects(
    service.saveReceivingAccount(staff(), details, 'test'),
    code(403, 'ROLE_FORBIDDEN'),
  );
  await service.setFeePlan(staff(), profile.id, { beforeMatch: 5000, afterMatch: 0 }, 'test');
  assert.equal(
    ((await service.ledger(member, own)) as { receivingAccount?: unknown }).receivingAccount,
    null,
  );
  await service.saveReceivingAccount(admin, details, 'test');
  const qr = (side: number) =>
    sharp(Buffer.from(Array.from({ length: side * side * 3 }, (_, index) => (index * 13) % 256)), {
      raw: { width: side, height: side, channels: 3 },
    })
      .png()
      .withExif({ IFD0: { Copyright: 'Test metadata' } })
      .toBuffer();
  await assert.rejects(
    service.saveReceivingQr(admin, await qr(127), 'test'),
    code(422, 'IMAGE_TOO_SMALL'),
  );
  const original = await qr(128);
  await service.saveReceivingQr(admin, original, 'test');
  const stored = [...files.values()][0]!;
  assert.deepEqual(await sharp(stored).raw().toBuffer(), await sharp(original).raw().toBuffer());
  assert.equal((await sharp(stored).metadata()).exif, undefined);
  assert.deepEqual(await service.receivingQrFile(member), stored);
  const widePixels = Uint16Array.from(
    { length: 128 * 128 * 3 },
    (_, index) => (index * 17) % 65535,
  );
  const wideImage = await sharp(widePixels, { raw: { width: 128, height: 128, channels: 3 } })
    .toColourspace('rgb16')
    .png()
    .toBuffer();
  await service.saveReceivingQr(admin, wideImage, 'test');
  const wideQr = await service.receivingQrFile(member);
  assert.equal((await sharp(wideQr).metadata()).depth, 'ushort');
  const raw16 = (image: Buffer) =>
    sharp(image).toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer();
  assert.deepEqual(await raw16(wideQr), await raw16(wideImage));
  // With nothing asked for, the member may still pay: the account and the QR stay readable.
  requests[0]!.status = 'confirmed';
  assert.deepEqual(
    ((await service.ledger(member, own)) as { receivingAccount?: unknown }).receivingAccount,
    { ...details, hasQr: true },
  );
  assert.deepEqual(await service.receivingQrFile(member), await service.receivingQrFile(admin));
  await assert.rejects(
    service.receivingQrFile({ ...member, role: 'guardian' }),
    code(403, 'ROLE_FORBIDDEN'),
  );
  await service.saveReceivingQr(admin, null, 'test');
  assert.equal(files.size, 0);
});

await test('the balance is the agreed amount less what was paid, and a cancelled payment does not count', () => {
  const ledger = ledgerOf(
    profile,
    new Map([['registration', 5000]]),
    [
      row(),
      row({ id: 'p2', amount: 1500 }),
      row({ id: 'p3', amount: 900, voided: { at: 'x', reason: 'twice' } }),
    ],
    true,
  );
  assert.deepEqual(ledger.stages.registration, { agreed: 5000, paid: 3500, balance: 1500 });
  assert.deepEqual(ledger.stages.success, { agreed: null, paid: 0, balance: null });
});

await test('the total fee is the agreed total less everything paid in both stages', () => {
  const ledger = ledgerOf(
    profile,
    new Map([['total', 100000]]),
    [
      row({ stage: 'registration', amount: 30000 }),
      row({ id: 'p2', stage: 'success', amount: 20000 }),
      row({ id: 'p3', stage: 'success', amount: 5000, voided: { at: 'x', reason: 'twice' } }),
    ],
    true,
  );
  assert.deepEqual(ledger.total, { agreed: 100000, paid: 50000, balance: 50000 });
  assert.deepEqual(ledgerOf(profile, new Map(), [], true).total, {
    agreed: null,
    paid: 0,
    balance: null,
  });
});

await test('a client is told a payment was cancelled but not why', () => {
  const voided = row({ voided: { at: 'x', reason: 'entered twice' } });
  assert.equal(ledgerOf(profile, new Map(), [voided], false).payments[0]!.voided?.reason, null);
  assert.equal(
    ledgerOf(profile, new Map(), [voided], true).payments[0]!.voided?.reason,
    'entered twice',
  );
});

await test('a file must start with the bytes of the type it claims', () => {
  assert.equal(invoiceTypeOf(pdf, 'application/pdf'), 'application/pdf');
  assert.equal(invoiceTypeOf(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'), 'image/jpeg');
  assert.equal(invoiceTypeOf(Buffer.from('MZ not a pdf'), 'application/pdf'), null);
  assert.equal(invoiceTypeOf(pdf, 'text/html'), null);
});

await test('the old record route is closed: every new payment goes through the payment flow', async () => {
  const { service, inserted } = fixture();
  const input = {
    stage: 'registration' as const,
    amount: 2000,
    paidOn: '2026-10-16',
    method: 'cash' as const,
  };
  await assert.rejects(
    service.record(staff(), profile.id, input, 'c1'),
    code(409, 'USE_PAYMENT_FLOW'),
  );
  await assert.rejects(
    service.record(staff('admin', other), profile.id, input, 'c2'),
    code(409, 'USE_PAYMENT_FLOW'),
  );
  assert.equal(inserted.length, 0);
});

await test('the invoice is attached once, only when it is what it says it is', async () => {
  const { service, files } = fixture();
  await assert.rejects(
    service.attachInvoice(
      staff(),
      profile.id,
      'p1',
      Buffer.from('nope'),
      'application/pdf',
      undefined,
      'c',
    ),
    code(422, 'INVOICE_INVALID'),
  );
  assert.equal(files.size, 0);
  const done = await service.attachInvoice(
    staff(),
    profile.id,
    'p1',
    pdf,
    'application/pdf',
    'a/b\\receipt.pdf',
    'c',
  );
  assert.equal(files.size, 1);
  assert.ok(done);
  await assert.rejects(
    service.attachInvoice(staff(), profile.id, 'p1', pdf, 'application/pdf', undefined, 'c'),
    code(409, 'INVOICE_ALREADY_ATTACHED'),
  );
});

await test('only an admin cancels a payment', async () => {
  const { service, events } = fixture();
  await assert.rejects(
    service.voidPayment(staff(), profile.id, 'p1', 'typed wrong', 'c'),
    code(403, 'ROLE_FORBIDDEN'),
  );
  await service.voidPayment(staff('admin', other), profile.id, 'p1', 'typed wrong', 'c');
  assert.deepEqual(events, ['payment.voided']);
  await assert.rejects(
    service.voidPayment(staff('admin', other), profile.id, 'missing', 'typed wrong', 'c'),
    code(404, 'PAYMENT_NOT_FOUND'),
  );
  assert.ok(otherAgency);
});

await test('only an admin deletes a payment record, with a reason, and its invoice file goes too', async () => {
  const f = fixture();
  f.files.set('invoice-key', pdf);
  f.setKey('invoice-key');
  await assert.rejects(
    f.service.deletePayment(staff(), profile.id, 'p1', 'the books were wrong', 'c'),
    code(403, 'ROLE_FORBIDDEN'),
  );
  assert.equal(f.files.has('invoice-key'), true);
  await f.service.deletePayment(
    staff('admin', other),
    profile.id,
    'p1',
    'the books were wrong',
    'c',
  );
  assert.deepEqual(f.events, ['payment.deleted']);
  assert.equal(f.files.has('invoice-key'), false);
  await assert.rejects(
    f.service.deletePayment(
      staff('admin', other),
      profile.id,
      'missing',
      'the books were wrong',
      'c',
    ),
    code(404, 'PAYMENT_NOT_FOUND'),
  );
});

await test('an admin can change a recorded amount with a reason; nobody else, not a cancelled payment, not to the same amount', async () => {
  const f = fixture();
  const change = (amount: number, who = staff('admin', other)) =>
    f.service.changeAmount(
      who,
      profile.id,
      'p1',
      amountChangeSchema.parse({ amount, reason: 'Typed wrong' }),
      'c',
    );
  await assert.rejects(() => change(2500, staff()), code(403, 'ROLE_FORBIDDEN'));
  await assert.rejects(() => change(2000), code(409, 'AMOUNT_UNCHANGED'));
  await assert.rejects(
    () =>
      f.service.changeAmount(
        staff('admin', other),
        profile.id,
        'missing',
        amountChangeSchema.parse({ amount: 1, reason: 'Typed wrong' }),
        'c',
      ),
    code(404, 'PAYMENT_NOT_FOUND'),
  );
  const ledger = await change(2500);
  assert.equal(ledger.payments[0]?.amount, 2500);
  assert.deepEqual(f.events.at(-1), 'payment.amount_changed');
  f.stored[0]!.voided = { at: 'x', reason: 'twice' };
  await assert.rejects(() => change(3000), code(409, 'PAYMENT_VOIDED'));
});

await test('the change history is for the office; a client sees only the amount as it now stands', () => {
  const changed = row({
    amountChanges: [{ from: 2000, to: 2500, reason: 'Typed wrong', at: 'x', by: 'Admin' }],
  });
  assert.equal(ledgerOf(profile, new Map(), [changed], true).payments[0]!.amountChanges.length, 1);
  assert.deepEqual(ledgerOf(profile, new Map(), [changed], false).payments[0]!.amountChanges, []);
});

await test('a new amount is whole taka within range and needs a reason of a few words', () => {
  assert.equal(amountChangeSchema.safeParse({ amount: 0, reason: 'abc' }).success, false);
  assert.equal(amountChangeSchema.safeParse({ amount: 10.5, reason: 'abc' }).success, false);
  assert.equal(amountChangeSchema.safeParse({ amount: 100, reason: 'a' }).success, false);
  assert.equal(
    amountChangeSchema.safeParse({ amount: 100, reason: 'Entered wrongly' }).success,
    true,
  );
});

await test('money waits until staff put it to a fee, any way they choose', async () => {
  const { service, stored, requests } = fixture();
  stored.length = 0;
  stored.push(
    row({ stage: 'other', amount: 50000, allocation: { beforeMatch: 0, afterMatch: 0 } }),
  );
  const planned = await service.setFeePlan(
    staff(),
    profile.id,
    { beforeMatch: 50000, afterMatch: 50000 },
    'test',
  );
  // Nothing is placed by itself: the fee before a match is still asked for.
  assert.equal(planned.unassigned, 50000);
  assert.equal(planned.total.balance, 50000);
  assert.equal(requests[0]?.status, 'open');
  const after = await service.allocatePayment(
    staff(),
    profile.id,
    'p1',
    { beforeMatch: 0, afterMatch: 50000 },
    'test',
  );
  assert.equal(after.stages.success.paid, 50000);
  assert.equal(after.stages.registration.paid, 0);
  assert.equal(after.unassigned, 0);
  const moved = await service.allocatePayment(
    staff(),
    profile.id,
    'p1',
    { beforeMatch: 50000, afterMatch: 0 },
    'test',
  );
  assert.equal(moved.stages.registration.balance, 0);
  assert.equal(requests[0]?.status, 'cancelled');
  await assert.rejects(
    service.allocatePayment(
      staff(),
      profile.id,
      'p1',
      { beforeMatch: 50000, afterMatch: 1 },
      'test',
    ),
    code(409, 'ALLOCATION_EXCEEDS_PAYMENT'),
  );
  await assert.rejects(
    service.markPaidInFull(staff(), profile.id, 'test'),
    code(409, 'NOT_ENOUGH_UNASSIGNED'),
  );
  stored.push(
    row({ id: 'p2', stage: 'other', amount: 60000, allocation: { beforeMatch: 0, afterMatch: 0 } }),
  );
  const full = await service.markPaidInFull(staff(), profile.id, 'test');
  assert.equal(full.stages.success.balance, 0);
  assert.equal(full.unassigned, 10000);
});

await test('money taken in the office without a request is recorded once and left to be placed', async () => {
  const { service, events, requests, unit } = fixture();
  const taken: { amount: number; submissionId?: string }[] = [];
  Object.assign(unit, {
    hasSubmission: async (...a: unknown[]) => taken.some((row) => row.submissionId === a[2]),
    confirmCash: async (...a: unknown[]) => {
      const request = a[2] as PaymentRequest;
      taken.push({ amount: request.amount, submissionId: a[6] as string });
      return { paymentId: 'p2', claimId: 'c1' };
    },
    notifyClaimDecision: async () => {},
  });
  const input = { amount: 50000, submissionId: '33333333-3333-4333-8333-333333333333' };
  await service.recordReceivedMoney(staff(), profile.id, input, 'test');
  await service.recordReceivedMoney(staff(), profile.id, input, 'test');
  assert.equal(taken.length, 1);
  assert.equal(taken[0]!.amount, 50000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.stage, 'other');
  assert.ok(events.includes('payment.office_payment'));
  await assert.rejects(
    service.recordReceivedMoney(
      staff(),
      profile.id,
      { ...input, submissionId: '44444444-4444-4444-8444-444444444444', paidOn: '2026-10-18' },
      'test',
    ),
    code(400, 'INVALID_REQUEST'),
  );
  await assert.rejects(
    service.recordReceivedMoney({ ...staff(), role: 'member' }, profile.id, input, 'test'),
    code(403, 'ROLE_FORBIDDEN'),
  );
});
