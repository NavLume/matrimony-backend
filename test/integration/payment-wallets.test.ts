import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import sharp from 'sharp';
import type { MemberPaymentLedger } from '../../src/bo/payment.js';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { PaymentRepository } from '../../src/db/raw/repository/payment-repository.js';
import { PaymentDbService } from '../../src/db/service/payment-db-service.js';
import { PaymentService } from '../../src/service/payment-service.js';

// bKash and Nagad beside the bank account (owner, 29 December 2026), on real PostgreSQL.

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('payments by bKash and Nagad, on real PostgreSQL', async (t) => {
  await migrate(databaseUrl, false);
  const operator = new Pool({ connectionString: databaseUrl });
  const runtimeUrl = new URL(databaseUrl);
  runtimeUrl.username = 'scaffold_test_app';
  runtimeUrl.password = 'test-only';
  const db = new Database(new Pool({ connectionString: runtimeUrl.href }));
  t.after(async () => {
    await db.close();
    await operator.end();
  });
  await operator.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'scaffold_test_app') THEN
    CREATE ROLE scaffold_test_app LOGIN PASSWORD 'test-only' NOSUPERUSER NOBYPASSRLS; END IF; END $$;
    GRANT matrimony_runtime TO scaffold_test_app;`);

  const agencyId = randomUUID();
  const otherAgency = randomUUID();
  for (const id of [agencyId, otherAgency])
    await operator.query(
      'INSERT INTO matrimony.agencies (id, slug, hostname, name) VALUES ($1, $2, $3, $2)',
      [id, `ask-${id.slice(0, 8)}`, `ask-${id.slice(0, 8)}.localhost`],
    );
  const account = async (role: 'admin' | 'agent' | 'member') => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.accounts (id, agency_id, role, display_name, status, email, auth_issuer, auth_subject)
       VALUES ($1, $2, $3, $3::text, 'active', $4, 'https://test.example', ($1::uuid)::text)`,
      [id, agencyId, role, `${id}@example.com`],
    );
    return { agencyId, accountId: id, role };
  };
  const admin = await account('admin');
  const agent = await account('agent');
  const owner = await account('member');
  const clientId = randomUUID();
  // A client who signs in (so the inbox lines can be checked), looked after by the agent, identity verified.
  await operator.query(
    `INSERT INTO matrimony.member_profiles (agency_id, id, member_code, owner_account_id, created_by_account_id, assigned_agent_id, full_name, service_mode, verified_at, verified_by, verified_checks)
     VALUES ($1, $2, $3, $4, $5, $6, 'Ask client', 'self_service', now(), $5, ARRAY['identity'])`,
    [
      agencyId,
      clientId,
      `P${clientId.slice(0, 8).toUpperCase()}`,
      owner.accountId,
      admin.accountId,
      agent.accountId,
    ],
  );
  const payment = new PaymentService(
    new PaymentDbService(db, new PaymentRepository(), new EventRepository()),
    { put: async () => {}, get: async () => null, delete: async () => {} },
    { error: () => {} },
  );
  const receipt = await sharp({
    create: { width: 64, height: 64, channels: 3, background: '#fff' },
  })
    .png()
    .toBuffer();
  const own = { kind: 'own' } as const;
  const ask = async (name: string, amount: number) => {
    const ledger = await payment.createAsk(agent, clientId, { name, amount }, 't');
    return ledger.asks.at(-1)!.requestId;
  };
  const report = (requestId: string, method: 'bkash' | 'nagad', txnRef: string) =>
    payment.submitClaim(
      owner,
      requestId,
      { method, txnRef, senderNumber: '01812345678', submissionId: randomUUID() },
      receipt,
      'image/png',
      't',
    );
  const confirm = (claim: { id: string; submissionId: string }, amount: number) =>
    payment.decideClaim(
      agent,
      claim.id,
      { kind: 'confirm', amount, submissionId: claim.submissionId },
      't',
    );
  await payment.setTotalFee(agent, clientId, { amount: 50_000 }, 't');

  await t.test('the client sees the numbers only while a payment is asked for', async () => {
    const wallets = {
      bkash: { number: '01712345678', kind: 'merchant' as const },
      nagad: { number: '01912345678', kind: 'personal' as const },
    };
    await assert.rejects(payment.saveReceivingWallets(agent, wallets, 't'), {
      code: 'ROLE_FORBIDDEN',
    });
    const configured = async () =>
      (
        (await payment.ledger(agent, { kind: 'client', profileId: clientId })) as {
          receivingAccountConfigured?: boolean;
        }
      ).receivingAccountConfigured;
    assert.equal(await configured(), false);
    await payment.saveReceivingWallets(admin, wallets, 't');
    assert.equal(await configured(), true, 'a wallet is enough, without a bank account');
    assert.deepEqual(await payment.getReceivingAccount(admin), {
      banks: [],
      wallets,
      hasQr: false,
    });
    const seen = async () =>
      ((await payment.ledger(owner, own)) as { receivingWallets?: unknown }).receivingWallets;
    assert.equal(await seen(), null);
    const requestId = await ask('Registration fee', 10_000);
    assert.deepEqual(await seen(), wallets);

    const claim = await report(requestId, 'bkash', 'BL7X2K9QA1');
    assert.deepEqual([claim.method, claim.senderNumber], ['bkash', '01812345678']);
    const paymentId = (await confirm(claim, 10_000)).paymentId;
    const [paid] = (await payment.ledger(owner, own)).payments;
    assert.deepEqual(
      [paid?.id, paid?.method, paid?.reference, paid?.senderNumber],
      [paymentId, 'bkash', 'BL7X2K9QA1', '01812345678'],
    );
  });

  await t.test('one transaction ID confirms one payment, until a mistake is reversed', async () => {
    const requestId = await ask('Second part', 5_000);
    const claim = await report(requestId, 'nagad', 'BL7X2K9QA1');
    assert.equal((await payment.pendingClaims(agent, 0)).items[0]?.txnRefUsed, true);
    await assert.rejects(confirm(claim, 5_000), { code: 'BANK_REFERENCE_USED' });

    const first = (await payment.ledger(owner, own)).payments[0]!;
    await payment.reversePayment(agent, clientId, first.id, { reason: 'Wrong part' }, 't');
    assert.equal((await payment.pendingClaims(agent, 0)).items[0]?.txnRefUsed, false);
    await confirm(claim, 5_000);

    // A refund gives the money back, so its ID stays used.
    const nagad = (await payment.ledger(owner, own)).payments.find((p) => p.method === 'nagad')!;
    await payment.reversePayment(
      agent,
      clientId,
      nagad.id,
      { reason: 'Money returned', refund: true },
      't',
    );
    const received = {
      submissionId: randomUUID(),
      name: 'Third part',
      amount: 3_000,
      method: 'nagad' as const,
    };
    await assert.rejects(
      payment.recordReceived(agent, clientId, { ...received, txnRef: 'BL7X2K9QA1' }, 't'),
      { code: 'BANK_REFERENCE_USED' },
    );
    // The refused save left nothing behind; the same form with the right ID goes through.
    const saved = await payment.recordReceived(
      agent,
      clientId,
      { ...received, txnRef: '7ABC1234', senderNumber: '01612345678' },
      't',
    );
    const row = saved.ledger.payments.find((p) => p.id === saved.paymentId);
    assert.deepEqual(
      [row?.method, row?.reference, row?.senderNumber],
      ['nagad', '7ABC1234', '01612345678'],
    );
    assert.equal(saved.ledger.asks.filter((item) => item.name === 'Third part').length, 1);
  });

  await t.test('the client picks one of several banks, and the claim keeps which one', async () => {
    const bank = (name: string, accountNumber: string) => ({
      id: randomUUID(),
      accountName: 'Test agency',
      bank: name,
      branch: 'Gulshan',
      accountNumber,
      routingNumber: '0002',
    });
    const [first, second] = [bank('First Bank', '0001-1111'), bank('Second Bank', '0002-2222')];
    await assert.rejects(payment.saveReceivingBanks(agent, [first], 't'), {
      code: 'ROLE_FORBIDDEN',
    });
    await payment.saveReceivingBanks(admin, [first, second], 't');
    const requestId = await ask('Bank part', 2_000);
    const ledger = (await payment.ledger(owner, own)) as MemberPaymentLedger;
    assert.deepEqual(ledger.receivingBanks, [first, second]);
    assert.equal(ledger.receivingAccount?.bank, 'First Bank');
    const send = (bankId?: string, previousSubmissionId?: string) =>
      payment.submitClaim(
        owner,
        requestId,
        { method: 'bank_transfer', bankId, submissionId: randomUUID(), previousSubmissionId },
        receipt,
        'image/png',
        't',
      );
    await assert.rejects(send(randomUUID()), { code: 'PAYMENT_BANK_GONE' });
    const paidTo = { id: second.id, bank: 'Second Bank', branch: 'Gulshan', accountEnd: '2222' };
    let claim = await send(second.id);
    assert.deepEqual(claim.paidTo, paidTo);
    // A phone app that knows only one bank leaves it out; a replacement may name it again.
    claim = await send(undefined, claim.submissionId);
    assert.equal(claim.paidTo, null);
    claim = await send(second.id, claim.submissionId);
    // The account is taken away; the claim and the payment still say where the money went.
    await payment.saveReceivingBanks(admin, [first], 't');
    const { paymentId } = await confirm(claim, 2_000);
    const row = (await payment.ledger(owner, own)).payments.find((p) => p.id === paymentId);
    assert.deepEqual(row?.paidTo, paidTo);

    const saved = await payment.recordReceived(
      agent,
      clientId,
      {
        submissionId: randomUUID(),
        name: 'Told us later',
        amount: 1_000,
        method: 'bank',
        bankId: first.id,
      },
      't',
    );
    assert.equal(
      saved.ledger.payments.find((p) => p.id === saved.paymentId)?.paidTo?.accountEnd,
      '1111',
    );
    assert.deepEqual(
      saved.ledger.bankChoices.map((b) => b.bank),
      ['First Bank'],
    );
  });

  await t.test('the number a client paid from goes when the client is erased', async () => {
    const numbers = () =>
      operator.query(
        `SELECT count(*)::int AS kept FROM matrimony.payment_claims
          WHERE agency_id = $1 AND sender_number IS NOT NULL`,
        [agencyId],
      );
    assert.ok((await numbers()).rows[0].kept > 0);
    // One claim is still waiting when the account goes.
    const open = (await payment.ledger(owner, own)).requests.find((r) => r.status === 'open')!;
    await report(open.id, 'bkash', 'WAITING123');
    await db.transaction(agencyId, async (tx) => {
      await tx.query('SELECT matrimony.request_member_deletion($1, $2)', [
        agencyId,
        owner.accountId,
      ]);
      await tx.query(
        "SELECT * FROM matrimony.erase_due_members($1, now() + interval '1 day', 10)",
        [agencyId],
      );
    });
    assert.equal((await numbers()).rows[0].kept, 0);
  });
});
