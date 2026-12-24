import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { AttentionRepository } from '../../src/db/raw/repository/attention-repository.js';
import { CvRepository } from '../../src/db/raw/repository/cv-repository.js';
import { MatchRepository } from '../../src/db/raw/repository/match-repository.js';
import { CoupleMatchRepository } from '../../src/db/raw/repository/couple-match-repository.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { PaymentRepository } from '../../src/db/raw/repository/payment-repository.js';
import { CoupleMatchDbService } from '../../src/db/service/couple-match-db-service.js';
import { PaymentDbService } from '../../src/db/service/payment-db-service.js';
import { AppError } from '../../src/exception/app-error.js';
import { MatchRequestService } from '../../src/service/match-request-service.js';
import { PaymentService } from '../../src/service/payment-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

const code = (status: number, name: string) => (error: unknown) =>
  error instanceof AppError && error.status === status && error.code === name;

await test('match requests on real PostgreSQL: two sides, later, payment settles, constraints, isolation', async (t) => {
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
      'INSERT INTO matrimony.agencies (id, slug, hostname, name, app_code) VALUES ($1, $2, $3, $2, $4)',
      [
        id,
        `mr-${id.slice(0, 8)}`,
        `mr-${id.slice(0, 8)}.localhost`,
        `MR${id
          .slice(0, 4)
          .replace(/[^0-9A-Za-z]/g, '0')
          .toUpperCase()}`,
      ],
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
  const salma = await account('agent');
  const kamal = await account('agent');
  const client = async (name: string, agentId: string) => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.member_profiles (agency_id, id, member_code, created_by_account_id, assigned_agent_id, full_name, service_mode, status, verified_at, verified_by, verified_checks)
       VALUES ($1, $2, $3, $4, $5, $6, 'assisted', 'active', now(), $4, ARRAY['identity'])`,
      [agencyId, id, `R${id.slice(0, 7).toUpperCase()}`, admin.accountId, agentId, name],
    );
    return id;
  };
  const rahim = await client('Rahim', salma.accountId);
  const nusrat = await client('Nusrat', kamal.accountId);
  const interestId = (
    await operator.query<{ id: string }>(
      `INSERT INTO matrimony.interests
         (agency_id, sender_profile_id, recipient_profile_id, initiated_by_account_id, status, responded_at, responded_by_account_id)
       VALUES ($1, $2, $3, $4, 'accepted', now(), $5) RETURNING id`,
      [agencyId, rahim, nusrat, salma.accountId, kamal.accountId],
    )
  ).rows[0]!.id;

  const payment = new PaymentService(
    new PaymentDbService(db, new PaymentRepository(), new EventRepository()),
    { put: async () => {}, get: async () => null, delete: async () => {} },
    { error: () => {} },
  );
  const requests = new MatchRequestService(
    new CoupleMatchDbService(db, new CoupleMatchRepository(), new EventRepository()),
  );
  payment.onPaid((agency, profileId, correlationId) =>
    requests.settleProfile(agency, profileId, correlationId),
  );

  // "Ask as you go" (18 December 2026). Rahim: the first ask paid, then a second asked before the match. Nusrat: the
  // first ask paid and nothing else asked yet.
  await payment.setTotalFee(salma, rahim, { amount: 32000 }, 'test');
  await payment.setTotalFee(kamal, nusrat, { amount: 20000 }, 'test');
  for (const [actor, profileId] of [
    [salma, rahim],
    [kamal, nusrat],
  ] as const) {
    const first = await payment.createAsk(
      actor,
      profileId,
      { name: 'Registration fee', amount: 5000 },
      'test',
    );
    await payment.recordOfficePayment(
      actor,
      profileId,
      first.asks[0]!.requestId,
      { amount: 5000 },
      'test',
    );
  }
  const rahimPlan = await payment.createAsk(
    salma,
    rahim,
    { name: 'Before the wedding', amount: 7000 },
    'test',
  );
  assert.equal(rahimPlan.asks[1]?.beforeMatch, true, 'asked before the match: before the match');
  const openRequestOf = async (profileId: string, position: number) =>
    (
      await operator.query<{ id: string }>(
        `SELECT r.id FROM matrimony.payment_requests r
           JOIN matrimony.fee_instalments i ON i.agency_id = r.agency_id AND i.id = r.instalment_id
          WHERE i.profile_id = $1 AND i.position = $2 AND i.removed_at IS NULL AND r.status = 'open'`,
        [profileId, position],
      )
    ).rows[0]?.id;
  const repository = new CoupleMatchRepository();
  /** A "take it later" asked before it was retired, written as the old route did. */
  const legacyLater = async (profileId: string) => {
    const request = await db.transaction(agencyId, (tx) =>
      repository.matchRequest(tx, agencyId, interestId),
    );
    await db.transaction(agencyId, (tx) =>
      repository.setLater(tx, agencyId, request!.id, profileId, {
        dueOn: '2027-01-15',
        note: 'Paid after the wedding',
        by: salma.accountId,
        approvedBy: null,
      }),
    );
  };

  await t.test(
    'an agent of either side starts it; Rahim owes before the match, so it stays open',
    async () => {
      const view = await requests.start(
        kamal,
        interestId,
        { note: 'Families agreed' },
        'r1',
        nusrat,
      );
      assert.equal(view.request?.status, 'open');
      assert.equal(view.request?.startedBy, 'agent');
      assert.equal(view.sides[0].profileId, nusrat);
      assert.equal(view.sides[0].state, 'ready');
      assert.equal(view.sides[0].readyBy, 'nothing_owed');
      assert.equal(view.sides[1].state, 'waiting_payment');
      assert.equal(view.sides[1].owedBefore, 7000);
      assert.equal(view.sides[1].owedAfter, 0, 'nothing is asked for after the match yet');
      assert.equal(view.sides[0].notAskedYet, 15000, '20,000 less the 5,000 asked for');
      assert.equal(view.sides[1].notAskedYet, 20000, '32,000 less 5,000 and 7,000');
      assert.equal(view.sides[1].canAct, false);
      await assert.rejects(
        requests.start(salma, interestId, {}, 'r2'),
        code(409, 'MATCH_REQUEST_OPEN'),
      );
      const notices = await operator.query(
        `SELECT recipient_account_id, template_key FROM matrimony.notifications
        WHERE agency_id = $1 AND template_key = 'match.requested'`,
        [agencyId],
      );
      assert.deepEqual(
        notices.rows.map((row) => row.recipient_account_id),
        [salma.accountId],
      );
    },
  );

  await t.test('only one open request per proposal, even written directly', async () => {
    await assert.rejects(
      operator.query(
        `INSERT INTO matrimony.match_requests (agency_id, interest_id, started_by) VALUES ($1, $2, $3)`,
        [agencyId, interestId, admin.accountId],
      ),
      /match_requests_one_open/,
    );
  });

  await t.test(
    'asking "later" is retired; an older one can still be declined, the reason is stored and the side waits',
    async () => {
      await assert.rejects(
        requests.askLater(
          salma,
          interestId,
          rahim,
          { dueOn: '2027-01-15', note: 'Paid after the wedding' },
          'r3',
        ),
        code(409, 'TAKE_LATER_RETIRED'),
      );
      await legacyLater(rahim);
      const declined = await requests.decideLater(
        admin,
        interestId,
        rahim,
        { approve: false, reason: 'Collect it before' },
        'r4',
      );
      const side = declined.sides.find((item) => item.profileId === rahim)!;
      assert.equal(side.state, 'later_declined');
      assert.equal(side.later?.declineReason, 'Collect it before');
      await assert.rejects(
        operator.query(
          `UPDATE matrimony.match_request_sides SET decline_reason = NULL WHERE profile_id = $1`,
          [rahim],
        ),
        /check/i,
      );
      await requests.withdrawLater(salma, interestId, rahim);
    },
  );

  await t.test(
    'the agenda: a waiting "later" for admins at once, a silent side after 3 days for its agent',
    async () => {
      const attention = new AttentionRepository();
      const agenda = (agentId: string | null) =>
        db.transaction(agencyId, async (tx) =>
          (
            await attention.items(tx, agencyId, agentId, await attention.limits(tx, agencyId))
          ).filter((item) => item.kind.startsWith('match_')),
        );
      await legacyLater(rahim);
      const forAdmin = await agenda(null);
      assert.deepEqual(
        forAdmin.map((item) => [item.kind, item.client.id, item.with?.fullName]),
        [['match_later_pending', rahim, 'Nusrat']],
      );
      assert.deepEqual(await agenda(salma.accountId), [], 'an agent never lists a "later"');

      await operator.query(
        `UPDATE matrimony.match_requests SET started_at = now() - interval '4 days' WHERE interest_id = $1`,
        [interestId],
      );
      assert.deepEqual(
        (await agenda(salma.accountId)).map((item) => item.kind),
        [],
        'a side waiting for the admin is not silent',
      );
      await requests.withdrawLater(salma, interestId, rahim);
      assert.deepEqual(
        (await agenda(salma.accountId)).map((item) => [item.kind, item.client.id]),
        [['match_side_silent', rahim]],
      );
      assert.deepEqual(await agenda(kamal.accountId), [], "Nusrat's side is ready");
      assert.equal((await agenda(null)).length, 1, 'the admin sees it too');
      await operator.query(
        `UPDATE matrimony.match_requests SET started_at = now() - interval '2 days' WHERE interest_id = $1`,
        [interestId],
      );
      assert.deepEqual(await agenda(salma.accountId), [], 'not before 3 days');
    },
  );

  await t.test('another agency cannot see the request', async () => {
    const rows = await db.transaction(otherAgency, (tx) =>
      tx.query('SELECT id FROM matrimony.match_requests WHERE interest_id = $1', [interestId]),
    );
    assert.equal(rows.rows.length, 0);
    await assert.rejects(
      requests.view({ ...admin, agencyId: otherAgency }, interestId),
      code(404, 'CONNECTION_NOT_FOUND'),
    );
  });

  await t.test(
    'paying the ask made before the match records it; the match opens nothing, and an ask made after it is "after"',
    async () => {
      await payment.recordOfficePayment(
        salma,
        rahim,
        (await openRequestOf(rahim, 2))!,
        { amount: 7000 },
        'r6',
      );
      const view = await requests.view(salma, interestId, rahim);
      assert.equal(view.request?.status, 'matched');
      assert.ok(view.matchedAt);
      const statuses = await operator.query<{ status: string }>(
        `SELECT status FROM matrimony.member_profiles WHERE id = ANY($1::uuid[])`,
        [[rahim, nusrat]],
      );
      assert.deepEqual(
        statuses.rows.map((row) => row.status),
        ['matched', 'matched'],
      );
      assert.equal(await openRequestOf(nusrat, 2), undefined, 'the match asks for nothing');
      const after = await payment.createAsk(
        salma,
        rahim,
        { name: 'After the wedding', amount: 20000 },
        'r8',
      );
      assert.deepEqual(
        after.asks.map((ask) => [ask.name, ask.beforeMatch, ask.stage, ask.status]),
        [
          ['Registration fee', true, 'registration', 'paid'],
          ['Before the wedding', true, 'success', 'paid'],
          ['After the wedding', false, 'success', 'open'],
        ],
      );
      assert.equal(after.fee.notAskedYet, 0);
      const asked = await requests.view(salma, interestId, rahim);
      assert.equal(asked.sides[0].notAskedYet, 0, 'the same figure as the Payments tab');
      assert.ok(await openRequestOf(rahim, 3), "Rahim's after-match ask is open");
      const match = await operator.query(
        `SELECT id FROM matrimony.couple_matches WHERE interest_id = $1 AND undone_at IS NULL`,
        [interestId],
      );
      assert.equal(match.rows.length, 1);
      const told = await operator.query<{ recipient_account_id: string }>(
        `SELECT recipient_account_id FROM matrimony.notifications
        WHERE agency_id = $1 AND template_key = 'match.recorded_staff' ORDER BY recipient_account_id`,
        [agencyId],
      );
      assert.deepEqual(
        told.rows.map((row) => row.recipient_account_id).sort(),
        [salma.accountId, kamal.accountId].sort(),
      );
      assert.equal(await requests.settleAll(agencyId, 'round'), 0, 'nothing left to settle');
      const ready = await operator.query(
        `SELECT 1 FROM matrimony.notifications WHERE agency_id = $1 AND template_key = 'match.side_ready'`,
        [agencyId],
      );
      assert.equal(ready.rows.length, 0, 'Nusrat was ready at the start; the request line said so');
    },
  );

  await t.test(
    'a matched couple keep each other (profile, biodata file, chat) and only each other',
    async () => {
      // Karim had an accepted proposal with Rahim too; after Rahim's match he must drop out.
      const karim = await client('Karim', kamal.accountId);
      const karimInterest = (
        await operator.query<{ id: string }>(
          `INSERT INTO matrimony.interests
             (agency_id, sender_profile_id, recipient_profile_id, initiated_by_account_id, status, responded_at, responded_by_account_id)
           VALUES ($1, $2, $3, $4, 'accepted', now(), $5) RETURNING id`,
          [agencyId, karim, rahim, kamal.accountId, salma.accountId],
        )
      ).rows[0]!.id;
      const matches = new MatchRepository();
      const cvs = new CvRepository();
      const seen = await db.transaction(agencyId, async (tx) => ({
        connected: await matches.connections(
          tx,
          agencyId,
          rahim,
          'connected',
          ['fullName'],
          { limit: 20, after: null },
          new Date(),
        ),
        nusrat: await matches.viewable(tx, agencyId, rahim, nusrat),
        karim: await matches.viewable(tx, agencyId, rahim, karim),
        cvNusrat: await cvs.accepted(tx, agencyId, rahim, nusrat),
        cvKarim: await cvs.accepted(tx, agencyId, rahim, karim),
      }));
      assert.deepEqual(
        seen.connected.map((row) => [row.profile.candidateId, row.matchedAt !== null]),
        [[nusrat, true]],
      );
      assert.equal(seen.nusrat, true);
      assert.equal(seen.karim, false);
      assert.equal(seen.cvNusrat, true);
      assert.equal(seen.cvKarim, false);

      // The hourly job ends Karim's chat with Rahim, never the couple's own.
      for (const [interest, a, b] of [
        [interestId, rahim, nusrat],
        [karimInterest, karim, rahim],
      ] as const)
        await operator.query(
          `INSERT INTO matrimony.chat_conversations
             (agency_id, interest_id, profile_a, profile_b, requested_by, status, accepted_at)
           VALUES ($1, $2, $3, $4, $3, 'active', now())`,
          [agencyId, interest, a, b],
        );
      await db.transaction(agencyId, (tx) =>
        tx.query('SELECT matrimony.end_unavailable_chats($1)', [agencyId]),
      );
      const chats = await operator.query<{ interest_id: string; status: string }>(
        `SELECT interest_id, status FROM matrimony.chat_conversations WHERE agency_id = $1`,
        [agencyId],
      );
      const statusOf = (id: string) => chats.rows.find((row) => row.interest_id === id)?.status;
      assert.equal(statusOf(interestId), 'active');
      assert.equal(statusOf(karimInterest), 'ended');
    },
  );
});
