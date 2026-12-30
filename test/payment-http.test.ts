import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Redis } from 'ioredis';
import { pino } from 'pino';
import { buildApp } from '../src/controller/app.js';
import { AppError } from '../src/exception/app-error.js';
import type { ProfileActor } from '../src/service/profile-service.js';
import {
  account,
  accountId,
  agency,
  authFor,
  config,
  unusedAccess,
  unusedCandidates,
  unusedClients,
  unusedConnections,
  unusedCvs,
  unusedInvitations,
  unusedLive,
  unusedMatches,
  unusedPhotos,
  unusedProfiles,
  unusedReviews,
} from './fixtures.js';

await test('payment foundation routes validate and authorize writes and keep bank details out of public responses', async (t) => {
  let role: ProfileActor['role'] = 'admin';
  let writes = 0;
  const unused = async () => {
    throw new Error('Unexpected payment call');
  };
  const redis = {
    defineCommand: () => {},
    rateLimit: (...args: unknown[]) =>
      (args.at(-1) as (err: null, value: number[]) => void)(null, [1, 60000]),
  } as unknown as Redis;
  const wallets = { bkash: { number: '01712345678', kind: 'personal' as const }, nagad: null };
  const bank = {
    id: accountId,
    accountName: 'Test agency',
    bank: 'Test bank',
    branch: 'Test branch',
    accountNumber: '0001',
    routingNumber: '0002',
  };
  const app = await buildApp({
    config,
    redis,
    logger: pino({ level: 'silent' }),
    ready: async () => {},
    profiles: unusedProfiles,
    reviews: unusedReviews,
    clients: unusedClients,
    candidates: unusedCandidates,
    matches: unusedMatches,
    connections: unusedConnections,
    invitations: unusedInvitations,
    cvs: unusedCvs,
    live: unusedLive,
    photos: unusedPhotos,
    registrations: { signInMethods: async () => null },
    identities: {
      tenant: async () => ({
        id: agency,
        hostname: 'localhost',
        name: 'Test',
        locale: 'bn',
        publicConfig: { branches: [], successStories: [] },
      }),
    },
    auth: authFor(async () => ({ ...account, role })),
    access: unusedAccess,
    payments: {
      setTotalFee: async (actor, profileId, input) => {
        writes++;
        assert.equal(actor.role, 'admin');
        assert.equal(profileId, accountId);
        assert.deepEqual(input, { amount: 150000 });
        return { requests: [], asks: [], receivingAccountConfigured: false } as never;
      },
      createAsk: async (actor, profileId, input) => {
        writes++;
        assert.equal(actor.role, 'admin');
        assert.equal(profileId, accountId);
        assert.deepEqual(input, { name: 'Registration fee', amount: 5000 });
        return { requests: [], asks: [], receivingAccountConfigured: false } as never;
      },
      changeAsk: async (actor, profileId, askId, input) => {
        writes++;
        assert.equal(actor.role, 'admin');
        assert.equal(profileId, accountId);
        assert.equal(askId, accountId);
        assert.deepEqual(input, { name: 'Second instalment', amount: 7000, dueOn: '2027-01-15' });
        return { requests: [], asks: [], receivingAccountConfigured: false } as never;
      },
      cancelAsk: async (actor, profileId, askId) => {
        writes++;
        assert.equal(actor.role, 'admin');
        assert.equal(profileId, accountId);
        assert.equal(askId, accountId);
        return { requests: [], asks: [], receivingAccountConfigured: false } as never;
      },
      retiredPlanRoute: () => {
        throw new AppError(409, 'USE_PAYMENT_ASKS');
      },
      getReceivingAccount: async () => ({ banks: [bank], wallets, hasQr: true }),
      saveReceivingBanks: async () => {
        writes++;
        return { banks: [bank], wallets, hasQr: true };
      },
      saveReceivingWallets: async (actor, input) => {
        assert.equal(actor.role, 'admin');
        assert.deepEqual(input, wallets);
        return { banks: [bank], wallets: input, hasQr: true };
      },
      saveReceivingQr: async (_actor, bytes) => {
        writes++;
        assert.ok(Buffer.isBuffer(bytes));
      },
      receivingQrFile: async () => Buffer.from('test image'),
      ledger: unused,
      setAgreement: unused,
      record: unused,
      reversePayment: unused,
      recordOfficePayment: unused,
      recordReceived: unused,
      attachInvoice: unused,
      invoiceFile: unused,
      voidPayment: unused,
      deletePayment: unused,
      changeAmount: unused,
      submitClaim: async (actor, id, fields, bytes, contentType, _trace, target) => {
        assert.deepEqual(
          target,
          actor.role === 'agent' ? { kind: 'client', profileId: accountId } : { kind: 'own' },
        );
        assert.equal(id, accountId);
        assert.equal(fields.txnRef, 'লেনদেন-৪২');
        assert.equal(bytes.toString(), 'test receipt');
        assert.equal(contentType, 'image/png');
        return { id } as never;
      },
      claimReceiptFile: unused,
      pendingClaims: async (actor, offset) => {
        assert.equal(actor.role, 'agent');
        assert.equal(offset, 50);
        return { items: [], count: 0 };
      },
      pendingClaimCount: async (actor) => {
        assert.equal(actor.role, 'agent');
        return { count: 0 };
      },
      decideClaim: async (actor, id, decision) => {
        assert.equal(actor.role, 'agent');
        assert.equal(id, accountId);
        assert.equal(decision.submissionId, accountId);
        return { paymentId: decision.kind === 'confirm' ? accountId : null };
      },
    },
  });
  t.after(() => app.close());
  const client = `/api/v1/staff/clients/${accountId}`;
  const planUrl = `${client}/fee-plan`;
  const partsUrl = `${client}/instalments`;
  const openUrl = `${partsUrl}/${accountId}/open`;
  const totalUrl = `${client}/total-fee`;
  const asksUrl = `${client}/payment-asks`;
  const askUrl = `${asksUrl}/${accountId}`;
  const bankUrl = '/api/v1/admin/settings/receiving-account';
  const qrUrl = '/api/v1/me/payments/receiving-account/qr';
  const headers = {
    host: 'localhost',
    authorization: 'Bearer test-access',
    origin: 'http://localhost',
  };
  const call = (method: 'GET' | 'PUT' | 'POST', url: string, payload?: Record<string, unknown>) =>
    app.inject({ method, url, headers, payload });
  // "Ask as you go" (18 December 2026): the total on its own, then one ask at a time.
  assert.equal((await call('PUT', totalUrl, { amount: 0 })).statusCode, 400);
  assert.equal((await call('PUT', totalUrl, { amount: 1.5 })).statusCode, 400);
  assert.equal((await call('PUT', totalUrl, { amount: 150000, extra: 1 })).statusCode, 400);
  assert.equal((await call('PUT', totalUrl, { amount: 150000 })).statusCode, 200);
  assert.equal((await call('POST', asksUrl, { name: '', amount: 5000 })).statusCode, 400);
  assert.equal((await call('POST', asksUrl, { name: 'X', amount: 0 })).statusCode, 400);
  assert.equal(
    (await call('POST', asksUrl, { name: 'X', amount: 1, dueOn: '15-01-2027' })).statusCode,
    400,
  );
  // Before or after the match is decided by the server; the flag is refused.
  assert.equal(
    (await call('POST', asksUrl, { name: 'X', amount: 1, beforeMatch: true })).statusCode,
    400,
  );
  assert.equal(
    (await call('POST', asksUrl, { name: ' Registration fee ', amount: 5000 })).statusCode,
    201,
  );
  assert.equal(
    (await call('PUT', askUrl, { name: 'Second instalment', amount: 7000, dueOn: '2027-01-15' }))
      .statusCode,
    200,
  );
  assert.equal(
    (await call('PUT', `${asksUrl}/not-a-uuid`, { name: 'X', amount: 1 })).statusCode,
    400,
  );
  assert.equal((await call('POST', `${askUrl}/cancel`)).statusCode, 200);
  // The retired plan routes answer 409 USE_PAYMENT_ASKS (the older agent app still calls them).
  for (const [method, url, payload] of [
    ['PUT', planUrl, { beforeMatch: 50000, afterMatch: 100000 }],
    ['PUT', partsUrl, { instalments: [{ name: 'Registration fee', amount: 5000 }] }],
    ['POST', openUrl, undefined],
  ] as const) {
    const refused = await call(method, url, payload);
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.json().error.code, 'USE_PAYMENT_ASKS');
  }
  assert.equal(writes, 4);
  assert.deepEqual((await call('GET', bankUrl)).json(), {
    banks: [bank],
    wallets,
    hasQr: true,
  });
  const banksUrl = `${bankUrl}/banks`;
  assert.equal((await call('PUT', banksUrl, { banks: [bank] })).statusCode, 200);
  assert.equal((await call('PUT', banksUrl, { banks: [bank, bank] })).statusCode, 400);
  assert.equal((await call('PUT', banksUrl, { banks: [{ ...bank, bank: ' ' }] })).statusCode, 400);
  const walletsUrl = `${bankUrl}/wallets`;
  assert.equal((await call('PUT', walletsUrl, wallets)).statusCode, 200);
  assert.equal((await call('PUT', walletsUrl, { bkash: null })).statusCode, 400);
  const upload = await app.inject({
    method: 'PUT',
    url: `${bankUrl}/qr`,
    headers: { ...headers, 'content-type': 'image/png' },
    payload: Buffer.from('test image'),
  });
  assert.equal(upload.statusCode, 204);
  role = 'agent';
  assert.equal((await call('PUT', banksUrl, { banks: [bank] })).statusCode, 403);
  assert.equal((await call('PUT', walletsUrl, wallets)).statusCode, 403);
  role = 'member';
  assert.equal((await call('PUT', totalUrl, { amount: 150000 })).statusCode, 403);
  assert.equal((await call('POST', asksUrl, { name: 'X', amount: 1 })).statusCode, 403);
  assert.equal((await call('PUT', askUrl, { name: 'X', amount: 1 })).statusCode, 403);
  assert.equal((await call('POST', `${askUrl}/cancel`)).statusCode, 403);
  assert.equal((await call('PUT', planUrl, { beforeMatch: 1, afterMatch: 0 })).statusCode, 403);
  assert.equal((await call('POST', openUrl)).statusCode, 403);
  const qr = await call('GET', qrUrl);
  assert.equal(qr.statusCode, 200);
  assert.equal(qr.headers['cache-control'], 'private, no-store');
  const claimUrl = `/api/v1/me/payment-requests/${accountId}/claims`;
  const claim = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const fields = { method: 'bank_transfer', txnRef: 'লেনদেন-৪২', submissionId: accountId };
  const submit = (encoded: string, limit = false) =>
    app.inject({
      method: 'POST',
      url: claimUrl,
      headers: { ...headers, 'content-type': 'image/png', 'x-payment-claim': encoded },
      payload: limit ? Buffer.alloc(5 * 1024 * 1024 + 1) : Buffer.from('test receipt'),
    });
  assert.equal((await submit(claim(fields))).statusCode, 200);
  assert.equal((await submit(claim({ ...fields, unrelated: true }))).statusCode, 400);
  // bKash and Nagad need the number the money came from and a transaction ID that can be one.
  assert.equal((await submit(claim({ ...fields, method: 'bkash' }))).statusCode, 400);
  assert.equal((await submit(claim({ ...fields, txnRef: 'bad\0reference' }))).statusCode, 400);
  assert.equal((await submit('x'.repeat(1025))).json().error.code, 'CLAIM_FIELDS_INVALID');
  assert.equal(
    (await submit(Buffer.from([0xff]).toString('base64url'))).json().error.code,
    'CLAIM_FIELDS_INVALID',
  );
  assert.equal((await submit(claim(fields), true)).statusCode, 413);
  assert.equal(
    (await app.inject({ method: 'POST', url: claimUrl, headers })).json().error.code,
    'CLAIM_RECEIPT_REQUIRED',
  );
  role = 'guardian';
  assert.equal((await call('GET', qrUrl)).statusCode, 403);
  assert.equal((await submit(claim(fields))).statusCode, 403);
  const queue = '/api/v1/staff/payment-claims';
  const decide = (action: 'confirm' | 'reject', payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `${queue}/${accountId}/${action}`, headers, payload });
  assert.equal((await call('GET', queue)).statusCode, 403);
  assert.equal((await decide('confirm', { submissionId: accountId, amount: 123 })).statusCode, 403);
  role = 'agent';
  assert.deepEqual((await call('GET', `${queue}?status=pending&offset=50`)).json(), {
    items: [],
    count: 0,
  });
  assert.deepEqual((await call('GET', `${queue}/count`)).json(), { count: 0 });
  assert.equal((await call('GET', `${queue}?offset=-1`)).statusCode, 400);
  assert.equal(
    (await decide('confirm', { submissionId: accountId, amount: 12.5 })).statusCode,
    400,
  );
  assert.equal(
    (await decide('confirm', { submissionId: accountId, amount: 123, creditedOn: '2026-02-30' }))
      .statusCode,
    400,
  );
  assert.deepEqual((await decide('confirm', { submissionId: accountId, amount: 123 })).json(), {
    paymentId: accountId,
  });
  assert.equal((await decide('reject', { submissionId: accountId, reason: '  ' })).statusCode, 400);
  assert.deepEqual(
    (await decide('reject', { submissionId: accountId, reason: 'Wrong amount' })).json(),
    { paymentId: null },
  );
  const staffUpload = await app.inject({
    method: 'POST',
    url: `/api/v1/staff/clients/${accountId}/payment-requests/${accountId}/claims`,
    headers: { ...headers, 'content-type': 'image/png', 'x-payment-claim': claim(fields) },
    payload: Buffer.from('test receipt'),
  });
  assert.equal(staffUpload.statusCode, 200);
  const publicTenant = await app.inject({
    method: 'GET',
    url: '/api/v1/public/tenant',
    headers: { host: 'localhost' },
  });
  assert.equal(publicTenant.statusCode, 200);
  assert.equal(publicTenant.body.includes('accountNumber'), false);
  // The total, a new ask, a change, a cancel, the banks and the QR upload; nothing refused was written.
  assert.equal(writes, 6);
});
