import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { CandidateRepository } from '../../src/db/raw/repository/candidate-repository.js';
import { CoupleMatchRepository } from '../../src/db/raw/repository/couple-match-repository.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { PaymentRepository } from '../../src/db/raw/repository/payment-repository.js';
import { PaymentDbService } from '../../src/db/service/payment-db-service.js';
import { PaymentService } from '../../src/service/payment-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('payment rules on real PostgreSQL: cash, reversal, release gate and the after-match request', async (t) => {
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
  for (const id of [agencyId, otherAgency]) {
    await operator.query(
      'INSERT INTO matrimony.agencies (id, slug, hostname, name) VALUES ($1, $2, $3, $2)',
      [id, `pay-${id.slice(0, 8)}`, `pay-${id.slice(0, 8)}.localhost`],
    );
  }
  const account = async (role: 'member' | 'admin' | 'agent') => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.accounts (id, agency_id, role, display_name, status, email, auth_issuer, auth_subject)
       VALUES ($1, $2, $3, $3::text, 'active', $4, 'https://test.example', ($1::uuid)::text)`,
      [id, agencyId, role, `${id}@example.com`],
    );
    return { agencyId, accountId: id, role };
  };
  const admin = await account('admin');
  const member = await account('member');
  const repo = new PaymentRepository();
  const events = new EventRepository();
  const files = new Map<string, Buffer>();
  const paymentDb = new PaymentDbService(db, repo, events);
  const storage = {
    put: async (key: string, bytes: Buffer) => {
      files.set(key, bytes);
    },
    get: async (key: string) => files.get(key) ?? null,
    delete: async (key: string) => {
      files.delete(key);
    },
  };
  const logger = { error: () => {} };
  const payment = new PaymentService(paymentDb, storage, logger);

  const agent = await account('agent');
  const agentProfile = async () => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.member_profiles (agency_id, id, member_code, created_by_account_id, assigned_agent_id, full_name, service_mode, verified_at, verified_by, verified_checks)
       VALUES ($1, $2, $3, $4, $5, 'Cash client', 'assisted', now(), $4, ARRAY['identity'])`,
      [agencyId, id, `P${id.slice(0, 8).toUpperCase()}`, admin.accountId, agent.accountId],
    );
    return id;
  };
  const clientId = await agentProfile();
  const candidates = new CandidateRepository();
  const state = () =>
    db.transaction(agencyId, (tx) => candidates.readiness(tx, agencyId, clientId));

  await t.test('a verified client with no before-match fee agreed is not ready', async () => {
    const unset = await agentProfile();
    const read = await db.transaction(agencyId, (tx) => candidates.readiness(tx, agencyId, unset));
    assert.equal(read.verified, true);
    assert.equal(read.agreementRecorded, false);
    assert.equal(read.feePaid, false, 'no agreed amount means the fee is not set, so not paid');
    assert.equal(read.ready, false);
  });

  await t.test(
    'a client who has not paid cannot be released, and the first ask opens it',
    async () => {
      // "Ask as you go" (18 December 2026): a total alone is not an agreement to pay before matching.
      await payment.setTotalFee(agent, clientId, { amount: 150000 }, 'test');
      assert.equal((await state()).agreementRecorded, false);
      await payment.createAsk(
        agent,
        clientId,
        { name: 'Registration fee', amount: 50000 },
        'test',
      );
      const before = await state();
      assert.equal(before.verified, true);
      assert.equal(before.agreementRecorded, true);
      assert.equal(before.feePaid, false);
      assert.equal(before.ready, false);

      // The old record route is closed.
      await assert.rejects(
        payment.record(
          agent,
          clientId,
          { stage: 'registration', amount: 1, paidOn: '2026-12-01', method: 'cash' },
          't',
        ),
        { code: 'USE_PAYMENT_FLOW' },
      );

      const ledger = await payment.ledger(agent, { kind: 'client', profileId: clientId });
      const request = ledger.requests.find((row) => row.stage === 'registration')!;
      await assert.rejects(
        payment.recordOfficePayment(agent, clientId, request.id, { amount: 49999 }, 't'),
        { code: 'CLAIM_AMOUNT_MISMATCH' },
      );
      await assert.rejects(
        payment.recordOfficePayment(
          agent,
          clientId,
          request.id,
          { amount: 50000, paidOn: '2099-01-01' },
          't',
        ),
        { code: 'INVALID_REQUEST' },
      );
      const otherAgent = await account('agent');
      await assert.rejects(
        payment.recordOfficePayment(otherAgent, clientId, request.id, { amount: 50000 }, 't'),
        { code: 'PROFILE_NOT_FOUND' },
      );
      await assert.rejects(
        payment.recordOfficePayment(member, clientId, request.id, { amount: 50000 }, 't'),
        { code: 'ROLE_FORBIDDEN' },
      );

      // Two agents pressing at once: one payment, one receipt number.
      const results = await Promise.allSettled([
        payment.recordOfficePayment(agent, clientId, request.id, { amount: 50000 }, 't'),
        payment.recordOfficePayment(admin, clientId, request.id, { amount: 50000 }, 't'),
      ]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      const paid = await payment.ledger(agent, { kind: 'client', profileId: clientId });
      assert.equal(paid.total.paid, 50000);
      assert.equal(paid.requests.find((row) => row.id === request.id)?.status, 'confirmed');
      const row = paid.payments[0]!;
      assert.equal(row.method, 'cash');
      assert.match(row.receipt!.number, /^R-\d{6}$/);
      assert.equal(paid.claims.length, 0, 'a cash claim has no receipt file and is not listed');
      const after = await state();
      assert.equal(after.feePaid, true);
      assert.equal(after.ready, true);

      // Nobody can edit or delete it; only a reversal corrects it.
      await assert.rejects(payment.voidPayment(admin, clientId, row.id, 'No', 't'), {
        code: 'PAYMENT_REVERSAL_REQUIRED',
      });
      await assert.rejects(
        payment.reversePayment(agent, clientId, row.id, { reason: 'x' } as never, 't'),
        /./,
      );
    },
  );

  await t.test(
    'a reversal needs a reason, reopens the request and holds release again; a refund closes it',
    async () => {
      const ledger = await payment.ledger(agent, { kind: 'client', profileId: clientId });
      const row = ledger.payments.find((p) => !p.voided)!;
      const requestId = ledger.requests.find((r) => r.stage === 'registration')!.id;
      await assert.rejects(
        payment.reversePayment(member, clientId, row.id, { reason: 'Entered twice' }, 't'),
        { code: 'ROLE_FORBIDDEN' },
      );
      const reversed = await payment.reversePayment(
        agent,
        clientId,
        row.id,
        { reason: 'Entered by mistake' },
        't',
      );
      assert.equal(reversed.requests.find((r) => r.id === requestId)?.status, 'open');
      assert.equal(reversed.total.paid, 0);
      assert.equal((await state()).feePaid, false);
      assert.equal((await state()).ready, false);
      await assert.rejects(
        payment.reversePayment(agent, clientId, row.id, { reason: 'Again' }, 't'),
        { code: 'PAYMENT_ALREADY_VOIDED' },
      );
      const log = await operator.query(
        `SELECT template_key, count(*)::int AS n FROM matrimony.notifications
        WHERE agency_id = $1 AND template_key = 'payment.reversed' GROUP BY 1`,
        [agencyId],
      );
      assert.equal(log.rows[0]?.n, 1, 'the admin is told, the agent who did it is not');

      // Paid again, then refunded: the request is closed, not open.
      await payment.recordOfficePayment(agent, clientId, requestId, { amount: 50000 }, 't');
      assert.equal((await state()).feePaid, true);
      const again = (
        await payment.ledger(agent, { kind: 'client', profileId: clientId })
      ).payments.find((p) => !p.voided)!;
      const refunded = await payment.reversePayment(
        admin,
        clientId,
        again.id,
        { reason: 'Client withdrew', refund: true },
        't',
      );
      assert.equal(refunded.requests.find((r) => r.id === requestId)?.status, 'cancelled');
      assert.equal((await state()).feePaid, false);
      const numbers = await operator.query(
        `SELECT receipt_no::int AS n FROM matrimony.client_payments WHERE agency_id = $1 ORDER BY receipt_no`,
        [agencyId],
      );
      assert.deepEqual(
        numbers.rows.map((r) => r.n),
        [1, 2, 3].slice(0, numbers.rows.length),
      );
    },
  );

  await t.test(
    'a match opens no window for a client asked as they go; an older two-part plan still gets its after-match request once',
    async () => {
      const matched = new CoupleMatchRepository();
      const wants = (profileId: string) =>
        db.transaction(agencyId, (tx) => matched.wantsSuccessRequest(tx, agencyId, profileId));
      assert.equal(await wants(clientId), false, 'a client with asks is asked by their agent');

      // An older two-part plan (agreements only, no asks), as written before 7 December 2026.
      const older = await agentProfile();
      await operator.query(
        `INSERT INTO matrimony.client_agreements (agency_id, profile_id, stage, amount, set_by)
         SELECT $1, $2, stage, amount, $3
           FROM (VALUES ('registration', 50000), ('success', 100000), ('total', 150000)) v(stage, amount)`,
        [agencyId, older, agent.accountId],
      );
      const open = (reference: string) =>
        db.transaction(agencyId, (tx) =>
          matched.openSuccessRequest(tx, agencyId, older, reference, agent.accountId),
        );
      assert.equal(await wants(older), true);
      const created = await open('MS-23456');
      assert.ok(created);
      assert.equal(await wants(older), false);
      assert.equal(await open('MS-23457'), null, 'only one live request per stage');
      const ledger = await payment.ledger(agent, { kind: 'client', profileId: older });
      const success = ledger.requests.find((r) => r.stage === 'success')!;
      assert.equal(success.amount, 100000);
      assert.equal(success.status, 'open');
      // Counted as asked, so nothing more can be asked of the older plan's total.
      assert.equal(ledger.fee.notAskedYet, 50000);
      await db.transaction(agencyId, (tx) =>
        matched.cancelOpenSuccessRequests(tx, agencyId, older, agent.accountId),
      );
      const undone = await payment.ledger(agent, { kind: 'client', profileId: older });
      assert.equal(undone.requests.find((r) => r.id === success.id)?.status, 'cancelled');

      // The old agreement route: the stages that follow the first ask are refused; the total keeps its rules.
      await assert.rejects(payment.setAgreement(agent, clientId, 'registration', 1, 't'), {
        code: 'USE_PAYMENT_ASKS',
      });
      await assert.rejects(payment.setAgreement(agent, clientId, 'total', 0, 't'), {
        code: 'INVALID_REQUEST',
      });
      // The first fee was refunded above: its ask is gone, so is the agreement to pay it, and the total may move.
      assert.equal((await state()).agreementRecorded, false);
      const moved = await payment.setAgreement(agent, clientId, 'total', 60000, 't');
      assert.deepEqual([moved.fee.total, moved.fee.notAskedYet, moved.asks.length], [60000, 60000, 0]);
    },
  );
});
