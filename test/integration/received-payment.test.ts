import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { CandidateRepository } from '../../src/db/raw/repository/candidate-repository.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { PaymentRepository } from '../../src/db/raw/repository/payment-repository.js';
import { PaymentDbService } from '../../src/db/service/payment-db-service.js';
import { PaymentService } from '../../src/service/payment-service.js';

// One form for a payment staff received, old or new (owner, 26 December 2026): the total, what it is for, the amount and
// how it was paid; the date and the receipt may be left out. On real PostgreSQL.

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('a payment staff received, in one form, on real PostgreSQL', async (t) => {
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
     VALUES ($1, $2, $3, $4, $5, $6, 'Ask client', 'assisted', now(), $5, ARRAY['identity'])`,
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
  const candidates = new CandidateRepository();
  const readiness = () =>
    db.transaction(agencyId, (tx) => candidates.readiness(tx, agencyId, clientId));
  const old = {
    submissionId: randomUUID(),
    total: 50_000,
    name: 'Registration fee',
    amount: 20_000,
    method: 'bank' as const,
    paidOn: '2026-01-03',
    note: 'Old payment, book no. 23',
  };

  await t.test('an old bank payment: total, ask and payment at once, with no receipt', async () => {
    const saved = await payment.recordReceived(agent, clientId, old, 't');
    const { ledger } = saved;
    assert.deepEqual(
      [ledger.fee.total, ledger.fee.paid, ledger.fee.notAskedYet],
      [50_000, 20_000, 30_000],
    );
    assert.deepEqual(
      ledger.asks.map((ask) => [ask.name, ask.stage, ask.status]),
      [['Registration fee', 'registration', 'paid']],
    );
    const [row] = ledger.payments;
    assert.deepEqual(
      [row?.method, row?.paidOn, row?.note, row?.invoice, row?.receipt?.number],
      ['bank', '2026-01-03', old.note, null, 'R-000001'],
    );
    assert.equal(ledger.claims.length, 0, 'nothing is left to check');
    assert.equal((await readiness()).feePaid, true);
    // Saved again after a lost answer: the same payment, not a second one.
    const again = await payment.recordReceived(agent, clientId, old, 't');
    assert.equal(again.paymentId, saved.paymentId);
    assert.equal(again.ledger.payments.length, 1);
    // The note is for the office; the client is not asked for money they already paid.
    const own = await payment.ledger(owner, { kind: 'own' });
    assert.equal(own.payments[0]?.note, null);
    const asked = await operator.query(
      `SELECT 1 FROM matrimony.event_outbox WHERE agency_id = $1 AND event->>'type' = 'payment.request_created'`,
      [agencyId],
    );
    assert.equal(asked.rows.length, 0);
  });

  await t.test('an open ask is paid by bKash; amounts, dates and roles are checked', async () => {
    const asked = await payment.createAsk(
      agent,
      clientId,
      { name: 'Second part', amount: 10_000 },
      't',
    );
    const requestId = asked.asks[1]!.requestId;
    const input = { requestId, amount: 10_000, method: 'bkash' as const };
    const send = (extra: object, who: typeof agent = agent) =>
      payment.recordReceived(
        who,
        clientId,
        { submissionId: randomUUID(), ...input, ...extra },
        't',
      );
    await assert.rejects(send({ amount: 9_000 }), { code: 'CLAIM_AMOUNT_MISMATCH' });
    await assert.rejects(send({ paidOn: '2999-01-01' }), { code: 'INVALID_REQUEST' });
    await assert.rejects(send({}, owner), { code: 'ROLE_FORBIDDEN' });
    await assert.rejects(send({ requestId: undefined, name: 'Too much', amount: 25_000 }), {
      code: 'ASK_OVER_REMAINING',
    });
    // A total that is refused leaves nothing behind.
    await assert.rejects(send({ total: 5_000 }), { code: 'TOTAL_BELOW_PAID' });
    const paid = await send({});
    assert.equal(paid.ledger.fee.paid, 30_000);
    assert.equal(paid.ledger.payments.length, 2);
    await assert.rejects(send({}), { code: 'CLAIM_REQUEST_CLOSED' });
    // A mistake is put right with a reversal, as for any payment of the flow.
    const reversed = await payment.reversePayment(
      agent,
      clientId,
      paid.paymentId,
      { reason: 'Wrong client' },
      't',
    );
    assert.equal(reversed.fee.paid, 20_000);
  });
});
