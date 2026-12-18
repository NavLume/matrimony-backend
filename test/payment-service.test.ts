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
import { amountChangeSchema } from '../src/bo/payment.js';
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
  const instalments: {
    id: string;
    position: number;
    name: string;
    amount: number;
    dueOn: string | null;
    beforeMatch: boolean;
    removed: boolean;
  }[] = [];
  const state = { matched: false };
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
      stage: 'registration' | 'success' = 'registration',
      instalmentId: string | null = null,
    ) => {
      if (requests.some((request) => request.referenceCode === referenceCode)) return null;
      const id = String(requests.length + 1);
      requests.unshift({
        id,
        stage,
        instalmentId,
        name: instalments.find((item) => item.id === instalmentId)?.name ?? null,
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
    instalments: async () =>
      instalments
        .filter((item) => !item.removed)
        .sort((x, y) => x.position - y.position)
        .map(({ id, position, name, amount, dueOn, beforeMatch }) => ({
          id,
          position,
          name,
          amount,
          dueOn,
          beforeMatch,
          createdAt: '2026-12-18T10:00:00.000Z',
        })),
    renumberInstalments: async () => {
      instalments
        .filter((item) => !item.removed)
        .sort((x, y) => x.position - y.position)
        .forEach((item, index) => (item.position = index + 1));
    },
    hasStandingMatch: async () => state.matched,
    deleteAgreement: async (_a: string, _id: string, stage: AgreementStage) => {
      agreements.delete(stage);
    },
    cancelOpenRequest: async (_a: string, id: string) => {
      const request = requests.find((item) => item.id === id && item.status === 'open');
      if (!request) return false;
      request.status = 'cancelled';
      return true;
    },
    insertInstalment: async (
      _a: string,
      _p: string,
      item: {
        position: number;
        name: string;
        amount: number;
        dueOn: string | null;
        beforeMatch: boolean;
      },
    ) => {
      const id = `i${instalments.length + 1}`;
      instalments.push({ id, ...item, removed: false });
      return id;
    },
    updateInstalment: async (
      _a: string,
      id: string,
      item: {
        position: number;
        name: string;
        amount: number;
        dueOn: string | null;
        beforeMatch: boolean;
      },
    ) => {
      Object.assign(
        instalments.find((row) => row.id === id)!,
        item,
      );
    },
    removeInstalment: async (_a: string, id: string) => {
      instalments.find((row) => row.id === id)!.removed = true;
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
    () => ['22222', '22222', '22223'][nextReference++] ?? String(100003 - nextReference),
  );
  return {
    service,
    inserted,
    events,
    files,
    stored,
    requests,
    instalments,
    agreements,
    state,
    setKey: (key: string | null) => (invoiceKey = key),
  };
}

const pdf = Buffer.from('%PDF-1.4 test');

/** A client with a total fee and no payments yet ("ask as you go", 18 December 2026). */
async function withTotal(total = 50000) {
  const f = fixture();
  f.stored.length = 0;
  f.agreements.clear();
  await f.service.setTotalFee(staff(), profile.id, { amount: total }, 'test');
  return f;
}

await test('asks: each opens at once with a fresh reference; a change follows the window; a cancel closes it for good', async () => {
  const { service, events } = await withTotal(150000);
  const created = await service.createAsk(
    staff(),
    profile.id,
    { name: 'Registration fee', amount: 50000 },
    'test',
  );
  assert.equal(created.requests[0]?.referenceCode, 'MS-22222');
  assert.equal(created.requests[0]?.status, 'open');
  assert.equal(created.asks[0]?.status, 'open');
  const askId = created.asks[0]!.id;
  const updated = await service.changeAsk(
    staff(),
    profile.id,
    askId,
    { name: 'Registration fee', amount: 20000 },
    'test',
  );
  assert.equal(updated.requests[0]?.id, created.requests[0]?.id);
  assert.equal(updated.requests[0]?.amount, 20000);
  const second = await service.createAsk(
    staff(),
    profile.id,
    { name: 'Second instalment', amount: 50000 },
    'test',
  );
  const secondId = second.asks[1]!.id;
  const cancelled = await service.cancelAsk(staff(), profile.id, secondId, 'test');
  assert.equal(cancelled.requests.find((r) => r.instalmentId === secondId)?.status, 'cancelled');
  assert.equal(cancelled.asks.length, 1);
  const again = await service.createAsk(
    staff(),
    profile.id,
    { name: 'Second instalment', amount: 50000 },
    'test',
  );
  assert.equal(again.asks[1]?.referenceCode, 'MS-99999');
  assert.deepEqual(
    events.filter((event) => event !== 'payment.agreement_set'),
    [
      'payment.request_created',
      'payment.request_amount_changed',
      'payment.plan_changed',
      'payment.request_created',
      'payment.request_cancelled',
      'payment.plan_changed',
      'payment.request_created',
    ],
  );
});

await test('the retired plan routes and the old agreement stages are refused; the total goes through the agreement route too', async () => {
  const { service, agreements } = fixture();
  for (const stage of ['registration', 'success'] as const)
    await assert.rejects(
      service.setAgreement(staff(), profile.id, stage, 5, 'test'),
      code(409, 'USE_PAYMENT_ASKS'),
    );
  await assert.rejects(
    service.setAgreement(staff(), profile.id, 'total', 0, 'test'),
    code(400, 'INVALID_REQUEST'),
  );
  const ledger = await service.setAgreement(staff(), profile.id, 'total', 90000, 'test');
  assert.equal(ledger.fee.total, 90000);
  assert.equal(agreements.get('total'), 90000);
  assert.throws(() => service.retiredPlanRoute(staff()), code(409, 'USE_PAYMENT_ASKS'));
  assert.throws(
    () => service.retiredPlanRoute({ ...staff(), role: 'member' }),
    code(403, 'ROLE_FORBIDDEN'),
  );
});

await test('asks are for staff who look after the client, in their own agency', async () => {
  const { service } = await withTotal();
  const input = { name: 'Registration fee', amount: 5000 };
  await assert.rejects(
    service.createAsk(staff('agent', other), profile.id, input, 'test'),
    code(404, 'PROFILE_NOT_FOUND'),
  );
  await assert.rejects(
    service.createAsk({ ...staff('admin'), agencyId: otherAgency }, profile.id, input, 'test'),
    code(404, 'PROFILE_NOT_FOUND'),
  );
  for (const role of ['member', 'guardian'] as const) {
    await assert.rejects(
      service.createAsk({ ...staff(), role }, profile.id, input, 'test'),
      code(403, 'ROLE_FORBIDDEN'),
    );
    await assert.rejects(
      service.setTotalFee({ ...staff(), role }, profile.id, { amount: 1 }, 'test'),
      code(403, 'ROLE_FORBIDDEN'),
    );
  }
  assert.equal(
    (await service.createAsk(staff('admin', other), profile.id, input, 'test')).asks.length,
    1,
  );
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
  await service.setTotalFee(staff(), profile.id, { amount: 50000 }, 'test');
  await service.createAsk(staff(), profile.id, { name: 'Registration fee', amount: 5000 }, 'test');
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
  requests[0]!.status = 'confirmed';
  assert.equal(
    ((await service.ledger(member, own)) as { receivingAccount?: unknown }).receivingAccount,
    null,
  );
  await assert.rejects(service.receivingQrFile(member), code(404, 'RECEIVING_QR_NOT_FOUND'));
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

await test('asks: a total first; the first ask is the fee before matching, later ones are success; the agreements follow', async () => {
  const f = fixture();
  f.stored.length = 0;
  f.agreements.clear();
  await assert.rejects(
    f.service.createAsk(staff(), profile.id, { name: 'Registration fee', amount: 5000 }, 'test'),
    code(409, 'TOTAL_FEE_NOT_SET'),
  );
  await f.service.setTotalFee(staff(), profile.id, { amount: 35000 }, 'test');
  const first = await f.service.createAsk(
    staff(),
    profile.id,
    { name: 'Registration fee', amount: 5000 },
    'test',
  );
  assert.deepEqual(first.fee, {
    total: 35000,
    paid: 0,
    waiting: 5000,
    notAskedYet: 30000,
    asked: 5000,
    locked: 0,
  });
  assert.deepEqual(Object.fromEntries(f.agreements), {
    total: 35000,
    registration: 5000,
    success: 30000,
  });
  const second = await f.service.createAsk(
    staff(),
    profile.id,
    { name: 'Second instalment', amount: 10000, dueOn: '2027-01-15' },
    'test',
  );
  assert.deepEqual(
    second.asks.map((ask) => [ask.name, ask.stage, ask.status, ask.dueOn, ask.canChange]),
    [
      ['Registration fee', 'registration', 'open', null, true],
      ['Second instalment', 'success', 'open', '2027-01-15', true],
    ],
  );
  assert.deepEqual(
    second.instalments.map((item) => [item.position, item.name, item.status]),
    [
      [1, 'Registration fee', 'open'],
      [2, 'Second instalment', 'open'],
    ],
  );
  assert.equal(second.requests[0]?.name, 'Second instalment');
  // The total changes the rest; the first ask stays the fee before matching.
  await f.service.setTotalFee(staff(), profile.id, { amount: 40000 }, 'test');
  assert.deepEqual(Object.fromEntries(f.agreements), {
    total: 40000,
    registration: 5000,
    success: 35000,
  });
});

await test('asks: the amount fits in what is not asked yet, counting a changed ask as free', async () => {
  const { service } = await withTotal(20000);
  const first = await service.createAsk(
    staff(),
    profile.id,
    { name: 'Registration fee', amount: 5000 },
    'test',
  );
  await assert.rejects(
    service.createAsk(staff(), profile.id, { name: 'Second', amount: 15001 }, 'test'),
    (error: unknown) =>
      code(409, 'ASK_OVER_REMAINING')(error) &&
      (error as AppError).details?.remaining === 15000,
  );
  const id = first.asks[0]!.id;
  assert.equal(
    (await service.changeAsk(staff(), profile.id, id, { name: 'All of it', amount: 20000 }, 't'))
      .fee.notAskedYet,
    0,
  );
  await assert.rejects(
    service.changeAsk(staff(), profile.id, id, { name: 'All of it', amount: 20001 }, 't'),
    code(409, 'ASK_OVER_REMAINING'),
  );
  await assert.rejects(
    service.changeAsk(staff(), profile.id, 'missing', { name: 'X', amount: 1 }, 't'),
    code(404, 'PAYMENT_ASK_NOT_FOUND'),
  );
});

await test('asks: once reported or paid an ask is locked; the total never goes below paid or asked', async () => {
  const { service, requests } = await withTotal(30000);
  const plan = await service.createAsk(
    staff(),
    profile.id,
    { name: 'Registration fee', amount: 5000 },
    'test',
  );
  await service.createAsk(staff(), profile.id, { name: 'Second', amount: 10000 }, 'test');
  const id = plan.asks[0]!.id;
  for (const status of ['claimed', 'confirmed'] as const) {
    requests.find((item) => item.instalmentId === id)!.status = status;
    await assert.rejects(
      service.changeAsk(staff(), profile.id, id, { name: 'Renamed', amount: 5000 }, 't'),
      code(409, 'PAYMENT_ASK_LOCKED'),
    );
    await assert.rejects(
      service.cancelAsk(staff(), profile.id, id, 't'),
      code(409, 'PAYMENT_ASK_LOCKED'),
    );
  }
  await assert.rejects(
    service.setTotalFee(staff(), profile.id, { amount: 4999 }, 't'),
    (error: unknown) =>
      code(409, 'TOTAL_BELOW_PAID')(error) && (error as AppError).details?.minimum === 5000,
  );
  await assert.rejects(
    service.setTotalFee(staff(), profile.id, { amount: 14999 }, 't'),
    (error: unknown) =>
      code(409, 'TOTAL_BELOW_ASKED')(error) && (error as AppError).details?.minimum === 15000,
  );
  assert.equal(
    (await service.setTotalFee(staff(), profile.id, { amount: 15000 }, 't')).fee.notAskedYet,
    0,
  );
});

await test('asks: the first cannot be cancelled while a later one exists; cancelled alone, its agreements go', async () => {
  const f = await withTotal(30000);
  const plan = await f.service.createAsk(
    staff(),
    profile.id,
    { name: 'Registration fee', amount: 5000 },
    'test',
  );
  const later = await f.service.createAsk(
    staff(),
    profile.id,
    { name: 'Second', amount: 10000 },
    'test',
  );
  const [first, second] = later.asks;
  await assert.rejects(
    f.service.cancelAsk(staff(), profile.id, first!.id, 't'),
    code(409, 'FIRST_ASK_HAS_LATER'),
  );
  await f.service.cancelAsk(staff(), profile.id, second!.id, 't');
  const none = await f.service.cancelAsk(staff(), profile.id, plan.asks[0]!.id, 't');
  assert.deepEqual(none.asks, []);
  assert.equal(none.fee.notAskedYet, 30000);
  assert.deepEqual(Object.fromEntries(f.agreements), { total: 30000 });
  // The next ask is the fee before matching again.
  const next = await f.service.createAsk(
    staff(),
    profile.id,
    { name: 'Registration fee', amount: 8000 },
    't',
  );
  assert.equal(next.asks[0]?.stage, 'registration');
  assert.equal(f.agreements.get('registration'), 8000);
});

await test('asks: before the match unless the client is already matched; no flag is taken', async () => {
  const f = await withTotal(30000);
  const before = await f.service.createAsk(
    staff(),
    profile.id,
    { name: 'Registration fee', amount: 5000 },
    't',
  );
  assert.equal(before.asks[0]?.beforeMatch, true);
  f.state.matched = true;
  const after = await f.service.createAsk(
    staff(),
    profile.id,
    { name: 'Success fee', amount: 25000 },
    't',
  );
  assert.deepEqual(
    after.asks.map((ask) => [ask.beforeMatch, ask.stage]),
    [
      [true, 'registration'],
      [false, 'success'],
    ],
  );

  // Matched without a first fee (let through by an admin): the first ask is after-match money, all of it `success`.
  const g = await withTotal(20000);
  g.state.matched = true;
  const only = await g.service.createAsk(
    staff(),
    profile.id,
    { name: 'Success fee', amount: 20000 },
    't',
  );
  assert.deepEqual(
    only.asks.map((ask) => [ask.beforeMatch, ask.stage]),
    [[false, 'success']],
  );
  assert.deepEqual(Object.fromEntries(g.agreements), { total: 20000, success: 20000 });
});

await test('asks: a change tells the client (plan_changed); nothing changed is silent; a new total is agreement_set', async () => {
  const { service, events } = await withTotal(30000);
  assert.deepEqual(events, ['payment.agreement_set']);
  const plan = await service.createAsk(
    staff(),
    profile.id,
    { name: 'Registration fee', amount: 5000 },
    't',
  );
  const id = plan.asks[0]!.id;
  events.length = 0;
  await service.changeAsk(staff(), profile.id, id, { name: 'Registration fee', amount: 5000 }, 't');
  assert.deepEqual(events, []);
  await service.changeAsk(
    staff(),
    profile.id,
    id,
    { name: 'Registration fee', amount: 5000, dueOn: '2027-01-10' },
    't',
  );
  assert.deepEqual(events, ['payment.plan_changed']);
  events.length = 0;
  await service.setTotalFee(staff(), profile.id, { amount: 30000 }, 't');
  assert.deepEqual(events, []);
  await service.setTotalFee(staff(), profile.id, { amount: 32000 }, 't');
  assert.deepEqual(events, ['payment.agreement_set']);
});

await test('asks: a client may have at most 20 live asks', async () => {
  const { service } = await withTotal(100);
  for (let i = 0; i < 20; i++)
    await service.createAsk(staff(), profile.id, { name: `Part ${i + 1}`, amount: 1 }, 't');
  await assert.rejects(
    service.createAsk(staff(), profile.id, { name: 'One more', amount: 1 }, 't'),
    code(409, 'PAYMENT_ASK_LIMIT'),
  );
});
