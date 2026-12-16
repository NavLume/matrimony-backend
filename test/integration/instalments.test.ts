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

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('instalments on real PostgreSQL: named parts, several open at once, the gate, the agenda, isolation', async (t) => {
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
      [id, `ins-${id.slice(0, 8)}`, `ins-${id.slice(0, 8)}.localhost`],
    );
  const account = async (role: 'admin' | 'agent') => {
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
  const clientId = randomUUID();
  await operator.query(
    `INSERT INTO matrimony.member_profiles (agency_id, id, member_code, created_by_account_id, assigned_agent_id, full_name, service_mode, verified_at, verified_by, verified_checks)
     VALUES ($1, $2, $3, $4, $5, 'Instalment client', 'assisted', now(), $4, ARRAY['identity'])`,
    [
      agencyId,
      clientId,
      `P${clientId.slice(0, 8).toUpperCase()}`,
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

  const plan = await payment.setInstalments(
    agent,
    clientId,
    {
      instalments: [
        { name: 'Registration fee', amount: 5000 },
        { name: 'Second part', amount: 7000, dueOn: '2020-01-01' },
        { name: 'After the wedding', amount: 20000 },
      ],
    },
    'test',
  );
  assert.deepEqual(
    plan.instalments.map((item) => [item.name, item.status]),
    [
      ['Registration fee', 'open'],
      ['Second part', 'not_open'],
      ['After the wedding', 'not_open'],
    ],
  );
  assert.equal(plan.total.agreed, 32000);
  const agreements = await operator.query(
    `SELECT stage, amount::int AS amount FROM matrimony.client_agreements WHERE profile_id = $1 ORDER BY stage`,
    [clientId],
  );
  assert.deepEqual(
    agreements.rows.map((row) => [row.stage, row.amount]),
    [
      ['registration', 5000],
      ['success', 27000],
      ['total', 32000],
    ],
  );

  await t.test('before or after the match is stored; the first can never be after', async () => {
    assert.deepEqual(
      plan.instalments.map((item) => item.beforeMatch),
      [true, false, false],
    );
    const ticked = await payment.setInstalments(
      agent,
      clientId,
      {
        instalments: plan.instalments.map((item, index) => ({
          id: item.id,
          name: item.name,
          amount: item.amount,
          dueOn: item.dueOn,
          ...(index === 1 ? { beforeMatch: true } : {}),
        })),
      },
      'test',
    );
    assert.deepEqual(
      ticked.instalments.map((item) => item.beforeMatch),
      [true, true, false],
    );
    await assert.rejects(
      db.transaction(agencyId, (tx) =>
        tx.query(
          'UPDATE matrimony.fee_instalments SET before_match = false WHERE profile_id = $1 AND position = 1',
          [clientId],
        ),
      ),
      /fee_instalments_first_before_match/,
    );
  });

  await t.test('the first instalment is the gate before matching', async () => {
    assert.equal((await readiness()).feePaid, false);
    const first = plan.instalments[0]!;
    await payment.recordOfficePayment(agent, clientId, first.requestId!, { amount: 5000 }, 'test');
    assert.equal((await readiness()).feePaid, true);
  });

  await t.test('two later instalments can be open at the same time', async () => {
    await payment.openInstalment(agent, clientId, plan.instalments[1]!.id, 'test');
    const both = await payment.openInstalment(agent, clientId, plan.instalments[2]!.id, 'test');
    assert.deepEqual(
      both.instalments.map((item) => item.status),
      ['paid', 'open', 'open'],
    );
    const open = both.requests.filter((row) => row.stage === 'success' && row.status === 'open');
    assert.equal(open.length, 2);
    assert.deepEqual(open.map((row) => row.name).sort(), ['After the wedding', 'Second part']);
  });

  await t.test('a match never opens a request for a client with instalments', async () => {
    const wants = await db.transaction(agencyId, (tx) =>
      new CoupleMatchRepository().wantsSuccessRequest(tx, agencyId, clientId),
    );
    assert.equal(wants, false);
  });

  await t.test(
    'an instalment past its due date is on the agenda until it is reported',
    async () => {
      const attention = new AttentionRepository();
      const limits = parseSettings(null).attention;
      const items = await db.transaction(agencyId, (tx) =>
        attention.items(tx, agencyId, agent.accountId, limits),
      );
      assert.equal(items.filter((item) => item.kind === 'instalment_due').length, 1);
      const second = plan.instalments[1]!;
      const ledger = await payment.ledger(agent, { kind: 'client', profileId: clientId });
      const requestId = ledger.instalments.find((item) => item.id === second.id)!.requestId!;
      await payment.recordOfficePayment(agent, clientId, requestId, { amount: 7000 }, 'test');
      const after = await db.transaction(agencyId, (tx) =>
        attention.items(tx, agencyId, agent.accountId, limits),
      );
      assert.equal(after.filter((item) => item.kind === 'instalment_due').length, 0);
    },
  );

  await t.test(
    'another agency sees no instalments, and the runtime role cannot delete one',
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
    },
  );
});
