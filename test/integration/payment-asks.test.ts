import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { parseSettings } from '../../src/bo/agency-settings.js';
import { Database } from '../../src/db/config/database.js';
import { AttentionRepository } from '../../src/db/raw/repository/attention-repository.js';
import { CandidateRepository } from '../../src/db/raw/repository/candidate-repository.js';
import { CoupleMatchRepository } from '../../src/db/raw/repository/couple-match-repository.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { PaymentRepository } from '../../src/db/raw/repository/payment-repository.js';
import { PaymentDbService } from '../../src/db/service/payment-db-service.js';
import { PaymentService } from '../../src/service/payment-service.js';

// "Ask as you go" (owner, 18 December 2026; docs/features/payment-asks.md), on real PostgreSQL. This suite replaces
// the flexible-instalments suite (7 and 16 December 2026): the up-front plan, the open step and the before/after flag
// are gone, and their routes now refuse with 409 USE_PAYMENT_ASKS (asserted below).

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('payment asks on real PostgreSQL: total, asks, the gate, change and cancel, refund, the agenda, inbox, isolation', async (t) => {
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
  const agreements = async () =>
    (
      await operator.query(
        `SELECT stage, amount::int AS amount FROM matrimony.client_agreements WHERE profile_id = $1 ORDER BY stage`,
        [clientId],
      )
    ).rows.map((row) => [row.stage, row.amount]);
  const inbox = async () =>
    (
      await operator.query(
        `SELECT payload->>'what' AS what, payload->>'name' AS name, (payload->>'count')::int AS count
           FROM matrimony.notifications
          WHERE agency_id = $1 AND recipient_account_id = $2 AND template_key = 'client.update'
          ORDER BY created_at, id`,
        [agencyId, owner.accountId],
      )
    ).rows.map((row) => [row.what, row.name, row.count]);

  await t.test('a total first; the first ask opens at once and is the gate before matching', async () => {
    await assert.rejects(
      payment.createAsk(agent, clientId, { name: 'Registration fee', amount: 5000 }, 't'),
      { code: 'TOTAL_FEE_NOT_SET' },
    );
    await payment.setTotalFee(agent, clientId, { amount: 32000 }, 't');
    assert.deepEqual(await agreements(), [['total', 32000]]);
    assert.equal((await readiness()).agreementRecorded, false, 'a total alone is not a first fee');
    const first = await payment.createAsk(
      agent,
      clientId,
      { name: 'Registration fee', amount: 5000 },
      't',
    );
    assert.deepEqual(
      first.asks.map((ask) => [ask.name, ask.stage, ask.status, ask.beforeMatch]),
      [['Registration fee', 'registration', 'open', true]],
    );
    assert.deepEqual(await agreements(), [
      ['registration', 5000],
      ['success', 27000],
      ['total', 32000],
    ]);
    assert.equal((await readiness()).feePaid, false);
    await payment.recordOfficePayment(
      agent,
      clientId,
      first.asks[0]!.requestId,
      { amount: 5000 },
      't',
    );
    assert.equal((await readiness()).feePaid, true);
  });

  await t.test('later asks: several open at once, each with its name; never more than the total', async () => {
    await payment.createAsk(
      agent,
      clientId,
      { name: 'Second instalment', amount: 7000, dueOn: '2020-01-01' },
      't',
    );
    const both = await payment.createAsk(
      agent,
      clientId,
      { name: 'Before the wedding', amount: 10000 },
      't',
    );
    assert.deepEqual(
      both.asks.map((ask) => [ask.name, ask.stage, ask.status]),
      [
        ['Registration fee', 'registration', 'paid'],
        ['Second instalment', 'success', 'open'],
        ['Before the wedding', 'success', 'open'],
      ],
    );
    assert.deepEqual(both.fee, {
      total: 32000,
      paid: 5000,
      waiting: 17000,
      notAskedYet: 10000,
      asked: 22000,
      locked: 5000,
    });
    const open = both.requests.filter((row) => row.stage === 'success' && row.status === 'open');
    assert.deepEqual(open.map((row) => row.name).sort(), ['Before the wedding', 'Second instalment']);
    await assert.rejects(
      payment.createAsk(agent, clientId, { name: 'Too much', amount: 10001 }, 't'),
      { code: 'ASK_OVER_REMAINING', details: { remaining: 10000 } },
    );
  });

  await t.test('an open ask changes with its window; a cancelled one closes and leaves the numbering', async () => {
    const ledger = await payment.ledger(agent, { kind: 'client', profileId: clientId });
    const second = ledger.asks[1]!;
    const third = ledger.asks[2]!;
    const changed = await payment.changeAsk(
      agent,
      clientId,
      second.id,
      { name: 'Second instalment', amount: 9000, dueOn: '2020-01-01' },
      't',
    );
    assert.equal(changed.requests.find((row) => row.id === second.requestId)?.amount, 9000);
    await payment.cancelAsk(agent, clientId, second.id, 't');
    const window = await operator.query(
      `SELECT status, cancel_reason FROM matrimony.payment_requests WHERE id = $1`,
      [second.requestId],
    );
    assert.deepEqual(window.rows[0], { status: 'cancelled', cancel_reason: 'ask_cancelled' });
    const rows = await operator.query(
      `SELECT id, position, removed_at IS NOT NULL AS removed FROM matrimony.fee_instalments
        WHERE profile_id = $1 ORDER BY created_at`,
      [clientId],
    );
    assert.deepEqual(
      rows.rows.map((row) => [row.position, row.removed]),
      [
        [1, false],
        [2, true],
        [2, false],
      ],
      'kept, marked removed, and the next one takes its place',
    );
    assert.equal(rows.rows[2].id, third.id);
    await assert.rejects(payment.cancelAsk(agent, clientId, second.id, 't'), {
      code: 'PAYMENT_ASK_NOT_FOUND',
    });
    // The paid first ask is locked, and the total cannot drop below what is paid or asked.
    await assert.rejects(
      payment.changeAsk(agent, clientId, ledger.asks[0]!.id, { name: 'X', amount: 5000 }, 't'),
      { code: 'PAYMENT_ASK_LOCKED' },
    );
    await assert.rejects(payment.setTotalFee(agent, clientId, { amount: 4999 }, 't'), {
      code: 'TOTAL_BELOW_PAID',
      details: { minimum: 5000 },
    });
    await assert.rejects(payment.setTotalFee(agent, clientId, { amount: 14999 }, 't'), {
      code: 'TOTAL_BELOW_ASKED',
      details: { minimum: 15000 },
    });
  });

  await t.test('the client is told: an ask made, an ask changed or cancelled, a new total', async () => {
    // Lines written in one transaction share a time, so they are compared as a set.
    const sorted = (lines: unknown[][]) => lines.map((line) => JSON.stringify(line)).sort();
    assert.deepEqual(
      sorted(await inbox()),
      sorted([
        ['agreement_set', null, 32000],
        ['payment_requested', 'Registration fee', 5000],
        ['payment_requested', 'Second instalment', 7000],
        ['payment_requested', 'Before the wedding', 10000],
        ['payment_plan_changed', null, null],
        ['payment_plan_changed', null, null],
      ]),
    );
  });

  await t.test('a refund takes the ask off the list and makes its amount "not asked yet" again', async () => {
    const ledger = await payment.ledger(agent, { kind: 'client', profileId: clientId });
    const ask = ledger.asks.find((item) => item.name === 'Before the wedding')!;
    const paid = await payment.recordOfficePayment(
      agent,
      clientId,
      ask.requestId,
      { amount: 10000 },
      't',
    );
    const paymentId = paid.payments.find((row) => row.amount === 10000)!.id;
    const refunded = await payment.reversePayment(
      admin,
      clientId,
      paymentId,
      { reason: 'Refund agreed', refund: true },
      't',
    );
    assert.deepEqual(
      refunded.asks.map((item) => item.name),
      ['Registration fee'],
    );
    assert.equal(refunded.fee.notAskedYet, 27000);
  });

  await t.test('an ask past its due date is on the agenda until it is reported or cancelled', async () => {
    const attention = new AttentionRepository();
    const limits = parseSettings(null).attention;
    const due = async () =>
      (
        await db.transaction(agencyId, (tx) =>
          attention.items(tx, agencyId, agent.accountId, limits),
        )
      ).filter((item) => item.kind === 'instalment_due').length;
    assert.equal(await due(), 0, 'the overdue one was cancelled');
    const late = await payment.createAsk(
      agent,
      clientId,
      { name: 'Late part', amount: 1000, dueOn: '2020-02-01' },
      't',
    );
    assert.equal(await due(), 1);
    await payment.recordOfficePayment(
      agent,
      clientId,
      late.asks.at(-1)!.requestId,
      { amount: 1000 },
      't',
    );
    assert.equal(await due(), 0);
  });

  await t.test('a match never opens a window for a client asked as they go', async () => {
    const wants = await db.transaction(agencyId, (tx) =>
      new CoupleMatchRepository().wantsSuccessRequest(tx, agencyId, clientId),
    );
    assert.equal(wants, false);
  });

  await t.test('the retired plan routes are refused without writing anything', async () => {
    const before = await operator.query(
      'SELECT count(*)::int AS n FROM matrimony.fee_instalments WHERE profile_id = $1',
      [clientId],
    );
    assert.throws(() => payment.retiredPlanRoute(agent), { code: 'USE_PAYMENT_ASKS' });
    await assert.rejects(payment.setAgreement(agent, clientId, 'success', 1, 't'), {
      code: 'USE_PAYMENT_ASKS',
    });
    const after = await operator.query(
      'SELECT count(*)::int AS n FROM matrimony.fee_instalments WHERE profile_id = $1',
      [clientId],
    );
    assert.equal(after.rows[0]?.n, before.rows[0]?.n);
  });

  await t.test(
    'another agency sees no asks; the runtime cannot delete one, nor another agency\'s agreement',
    async () => {
      const seen = await db.transaction(otherAgency, (tx) =>
        tx.query('SELECT count(*)::int AS n FROM matrimony.fee_instalments'),
      );
      assert.equal(seen.rows[0]?.n, 0);
      await assert.rejects(
        db.transaction(agencyId, (tx) =>
          tx.query('DELETE FROM matrimony.fee_instalments WHERE profile_id = $1', [clientId]),
        ),
        /permission denied/,
      );
      // Migration 103 lets the runtime delete a derived agreement; RLS still keeps it to its own agency.
      const deleted = await db.transaction(otherAgency, (tx) =>
        tx.query('DELETE FROM matrimony.client_agreements WHERE profile_id = $1', [clientId]),
      );
      assert.equal(deleted.rowCount, 0);
      assert.equal((await agreements()).length, 3);
    },
  );

  await t.test('migration 103: a first ask may be "after the match" (the old check is gone)', async () => {
    const check = await operator.query(
      `SELECT 1 FROM pg_constraint WHERE conname = 'fee_instalments_first_before_match'`,
    );
    assert.equal(check.rows.length, 0);
  });
});
