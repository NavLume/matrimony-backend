import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import sharp from 'sharp';
import { migrate } from '../../scripts/migrate.js';
import type { ClaimInput } from '../../src/bo/payment.js';
import { Database } from '../../src/db/config/database.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { PaymentRepository } from '../../src/db/raw/repository/payment-repository.js';
import { PrivacyRepository } from '../../src/db/raw/repository/privacy-repository.js';
import { SettingsRepository } from '../../src/db/raw/repository/settings-repository.js';
import { PaymentDbService } from '../../src/db/service/payment-db-service.js';
import { SettingsDbService } from '../../src/db/service/settings-db-service.js';
import { PaymentService } from '../../src/service/payment-service.js';
import { SettingsService } from '../../src/service/settings-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('payment foundation on real PostgreSQL, with the runtime role and tenant policies', async (t) => {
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
  const seedProfile = async (owner: string | null) => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.member_profiles (agency_id, id, member_code, owner_account_id, created_by_account_id, full_name, service_mode)
       VALUES ($1, $2, $3, $4, $5, 'Test client', $6)`,
      [
        agencyId,
        id,
        `P${id.slice(0, 8).toUpperCase()}`,
        owner,
        admin.accountId,
        owner ? 'self_service' : 'assisted',
      ],
    );
    return id;
  };
  const self = await seedProfile(member.accountId);
  const assisted = await seedProfile(null);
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
  const settings = new SettingsService(new SettingsDbService(db, new SettingsRepository(), events));

  // "Ask as you go" (18 December 2026): a total fee, then the first payment asked for.
  const first = { total: 150000, beforeMatch: 50000 };
  const openFirst = async (profileId: string) => {
    await payment.setTotalFee(admin, profileId, { amount: first.total }, 'test');
    return payment.createAsk(
      admin,
      profileId,
      { name: 'Registration fee', amount: first.beforeMatch },
      'test',
    );
  };
  // Two asks at once that together exceed the total: the profile lock lets exactly one through.
  await payment.setTotalFee(admin, self, { amount: 100000 }, 'test');
  const saves = await Promise.allSettled([
    payment.createAsk(admin, self, { name: 'Registration fee', amount: 60000 }, 'test'),
    payment.createAsk(admin, self, { name: 'Registration fee', amount: 60000 }, 'test'),
  ]);
  assert.deepEqual(saves.map((save) => save.status).sort(), ['fulfilled', 'rejected']);
  const refused = saves.find((save) => save.status === 'rejected') as PromiseRejectedResult;
  assert.equal((refused.reason as { code?: string }).code, 'ASK_OVER_REMAINING');
  const requests = await db.transaction(agencyId, (tx) => repo.requests(tx, agencyId, self));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.stage, 'registration');
  const beforeMatch = requests[0]!.amount;
  assert.deepEqual(
    await db.transaction(otherAgency, (tx) => repo.requests(tx, agencyId, self)),
    [],
  );

  // A new total moves the rest (the derived `success` agreement); the first ask stays the fee before matching.
  await payment.setTotalFee(admin, self, { amount: beforeMatch + 70000 }, 'test');
  const amounts = await db.transaction(agencyId, (tx) => repo.agreements(tx, agencyId, self));
  assert.equal(amounts.get('registration'), beforeMatch);
  assert.equal(amounts.get('success'), 70000);
  assert.equal(amounts.get('total'), beforeMatch + 70000);

  const details = {
    accountName: 'Test',
    bank: 'Test',
    branch: 'Test',
    accountNumber: '001',
    routingNumber: '002',
  };
  await payment.saveReceivingAccount(admin, details, 'test');
  const qr = await sharp({ create: { width: 128, height: 128, channels: 3, background: '#fff' } })
    .png()
    .toBuffer();
  await payment.saveReceivingQr(admin, qr, 'test');
  const current = await settings.get(admin);
  await settings.save(
    admin,
    { ...current, attention: { ...current.attention, reviewDays: 6 } },
    'test',
  );
  assert.deepEqual(await payment.getReceivingAccount(admin), { details, hasQr: true });
  assert.deepEqual(await payment.receivingQrFile(member), await payment.receivingQrFile(admin));

  const privacy = new PrivacyRepository();
  const requestId = requests[0]!.id;
  const claimInput = {
    method: 'bank_transfer' as const,
    txnRef: 'লেনদেন-৪২',
    submissionId: randomUUID(),
  };
  const send = (input: ClaimInput = claimInput, receipt = qr, request = requestId) =>
    payment.submitClaim(member, request, input, receipt, 'image/png', 'test');
  const rejectsWith = (code: string) => ({ code });
  await t.test('validates receipts, dates, roles and request ownership', async () => {
    await assert.rejects(send(claimInput, Buffer.alloc(0)), rejectsWith('CLAIM_RECEIPT_REQUIRED'));
    await assert.rejects(
      send(claimInput, Buffer.alloc(5 * 1024 * 1024 + 1)),
      rejectsWith('CLAIM_RECEIPT_TOO_LARGE'),
    );
    await assert.rejects(
      send(claimInput, Buffer.from('not a receipt at all')),
      rejectsWith('CLAIM_RECEIPT_INVALID'),
    );
    await assert.rejects(
      send({ ...claimInput, paidOn: '2099-01-01' }),
      rejectsWith('INVALID_REQUEST'),
    );
    await assert.rejects(
      send(claimInput, qr, randomUUID()),
      rejectsWith('PAYMENT_REQUEST_NOT_FOUND'),
    );
    await assert.rejects(
      payment.submitClaim(
        { ...member, role: 'guardian' },
        requestId,
        claimInput,
        qr,
        'image/png',
        'test',
      ),
      rejectsWith('ROLE_FORBIDDEN'),
    );
    await assert.rejects(
      payment.submitClaim(
        member,
        requestId,
        claimInput,
        Buffer.from('%PDF-1.7\n1 0 obj << /S /JavaScript /JS (app.alert(1)) >> endobj\n%%EOF'),
        'application/pdf',
        'test',
      ),
      rejectsWith('CLAIM_RECEIPT_ACTIVE_CONTENT'),
    );
    assert.equal((await payment.ledger(member, { kind: 'own' })).claims.length, 0);
  });

  let activeKey: string;
  await t.test(
    'commits one claim, replaces proof safely, guards the legacy route and scopes reads',
    async () => {
      const [a, b] = await Promise.all([send(), send()]);
      assert.equal(a.id, b.id);
      assert.equal(a.amount, beforeMatch);
      assert.equal(a.txnRef, 'লেনদেন-৪২');
      const before = await db.transaction(agencyId, (tx) =>
        repo.claimReceipt(tx, agencyId, self, a.id),
      );
      assert.ok(before);
      const replacement = {
        ...claimInput,
        submissionId: randomUUID(),
        previousSubmissionId: a.submissionId,
      };
      const replacements = await Promise.allSettled([
        send(replacement),
        send({ ...replacement, submissionId: randomUUID() }),
      ]);
      const successes = replacements.filter((result) => result.status === 'fulfilled');
      const failures = replacements.filter((result) => result.status === 'rejected');
      assert.equal(successes.length, 1);
      assert.equal(failures.length, 1);
      assert.equal(failures[0]?.reason.code, 'CLAIM_CHANGED');
      const updated = successes[0]!.value;
      assert.equal(updated.id, a.id);
      assert.equal(files.has(before.key), false);
      const current = await db.transaction(agencyId, (tx) =>
        repo.claimReceipt(tx, agencyId, self, a.id),
      );
      assert.ok(current && files.has(current.key));
      activeKey = current.key;
      assert.equal(files.size, 2, 'only the receiving QR and latest receipt remain');
      assert.equal((await payment.ledger(member, { kind: 'own' })).requests[0]?.status, 'claimed');
      assert.equal(
        (await payment.ledger(admin, { kind: 'client', profileId: self })).claims[0]?.id,
        a.id,
      );
      assert.equal(
        (await payment.claimReceiptFile(admin, { kind: 'client', profileId: self }, a.id)).mime,
        'image/png',
      );
      const otherMember = await account('member');
      const otherProfile = await seedProfile(otherMember.accountId);
      await assert.rejects(
        payment.submitClaim(otherMember, requestId, claimInput, qr, 'image/png', 'test'),
        rejectsWith('PAYMENT_REQUEST_NOT_FOUND'),
      );
      await assert.rejects(
        payment.claimReceiptFile(otherMember, { kind: 'own' }, a.id),
        rejectsWith('CLAIM_RECEIPT_NOT_FOUND'),
      );
      const otherRequest = (await openFirst(otherProfile)).requests[0]!;
      for (const status of ['confirmed', 'cancelled']) {
        await operator.query(
          `UPDATE matrimony.payment_requests SET status = $3,
               cancel_reason = CASE WHEN $3 = 'cancelled' THEN 'test' ELSE NULL END
             WHERE agency_id = $1 AND id = $2`,
          [agencyId, otherRequest.id, status],
        );
        await assert.rejects(
          payment.submitClaim(otherMember, otherRequest.id, claimInput, qr, 'image/png', 'test'),
          rejectsWith('CLAIM_REQUEST_CLOSED'),
        );
      }
      assert.deepEqual(
        await db.transaction(otherAgency, (tx) => repo.claims(tx, agencyId, self)),
        [],
      );
      await assert.rejects(
        payment.record(
          admin,
          self,
          { amount: a.amount, stage: 'registration', paidOn: a.paidOn, method: 'bank' },
          'test',
        ),
        rejectsWith('USE_PAYMENT_FLOW'),
      );
      const openLedger = await payment.ledger(member, { kind: 'own' });
      assert.equal(openLedger.total.paid, 0);
      const eventCounts = await operator.query(
        `SELECT event->>'type' AS type FROM matrimony.event_outbox
       WHERE agency_id = $1 AND event->>'subjectId' = $2 ORDER BY event->>'type'`,
        [agencyId, a.id],
      );
      assert.deepEqual(
        eventCounts.rows.map((row) => row.type),
        ['payment.claim_created', 'payment.claim_replaced'],
      );
      const inbox = await operator.query(
        "SELECT recipient_account_id FROM matrimony.notifications WHERE agency_id = $1 AND template_key = 'payment.claim_received'",
        [agencyId],
      );
      assert.deepEqual(inbox.rows, [{ recipient_account_id: admin.accountId }]);
    },
  );

  await t.test('recovers a committed replacement after the database response is lost', async () => {
    const prior = (await payment.ledger(member, { kind: 'own' })).claims[0]!;
    const previousKey = activeKey;
    const input = {
      ...claimInput,
      submissionId: randomUUID(),
      previousSubmissionId: prior.submissionId,
    };
    let transactions = 0;
    const interrupted = new PaymentService(
      {
        inTransaction: async (agency, work) => {
          const number = ++transactions;
          const result = await paymentDb.inTransaction(agency, work);
          if (number === 2) throw new Error('Lost commit acknowledgement');
          return result;
        },
      },
      storage,
      logger,
    );
    const image = await sharp(qr).jpeg().withMetadata({ orientation: 1 }).toBuffer();
    await assert.rejects(
      interrupted.submitClaim(member, requestId, input, image, 'image/jpeg', 'test'),
      /Lost commit acknowledgement/,
    );
    const retried = await payment.submitClaim(
      member,
      requestId,
      input,
      image,
      'image/jpeg',
      'test',
    );
    assert.equal(retried.id, prior.id);
    assert.equal(retried.submissionId, input.submissionId);
    const current = await db.transaction(agencyId, (tx) =>
      repo.claimReceipt(tx, agencyId, self, prior.id),
    );
    assert.ok(current && files.has(current.key));
    activeKey = current.key;
    assert.equal(files.has(previousKey), false);
    const saved = await sharp(files.get(activeKey)!).metadata();
    assert.equal(saved.exif, undefined);
    assert.equal(saved.width, 128);
  });

  const data = await db.transaction(agencyId, (tx) =>
    privacy.collect(tx, agencyId, self, member.accountId),
  );
  assert.equal(data.paymentRequests[0]?.referenceCode, requests[0]?.referenceCode);
  assert.equal(data.paymentClaims[0]?.txnRef, 'লেনদেন-৪২');
  assert.equal('receiptKey' in data.paymentClaims[0]!, false);
  assert.equal('receivingAccount' in data, false);

  const assistedLedger = await openFirst(assisted);
  const assistedRequest = assistedLedger.requests[0]!.id;
  const rejectedKey = `${agencyId}/rejected.png`;
  const confirmedKey = `${agencyId}/confirmed.png`;
  for (const [status, key] of [
    ['rejected', rejectedKey],
    ['confirmed', confirmedKey],
  ]) {
    await operator.query(
      `INSERT INTO matrimony.payment_claims (agency_id, request_id, status, receipt_key, receipt_mime, receipt_size,
       txn_ref, claimed_amount, paid_on) VALUES ($1, $2, $3, $4, 'image/png', 100, 'private', 200, current_date)`,
      [agencyId, assistedRequest, status, key],
    );
  }
  await db.transaction(agencyId, async (tx) => {
    await tx.query('SELECT matrimony.request_member_deletion($1, $2)', [
      agencyId,
      member.accountId,
    ]);
    await tx.query('SELECT matrimony.schedule_client_erasure($1, $2, $3, $4)', [
      agencyId,
      assisted,
      admin.accountId,
      'Test erasure',
    ]);
    const memberFiles = await tx.query(
      "SELECT * FROM matrimony.erase_due_members($1, now() + interval '1 day', 10)",
      [agencyId],
    );
    const assistedFiles = await tx.query(
      "SELECT * FROM matrimony.erase_due_clients($1, now() + interval '1 day', 10)",
      [agencyId],
    );
    assert.ok(memberFiles.rows.some((row) => row.erased_file_key === activeKey));
    assert.ok(assistedFiles.rows.some((row) => row.erased_file_key === rejectedKey));
    assert.ok(!assistedFiles.rows.some((row) => row.erased_file_key === confirmedKey));
    const retained = await tx.query(
      `SELECT status, receipt_key, receipt_mime, receipt_size, txn_ref, claimed_amount, paid_on
       FROM matrimony.payment_claims WHERE agency_id = $1 ORDER BY status`,
      [agencyId],
    );
    assert.equal(retained.rows[0]?.receipt_key, confirmedKey);
    assert.deepEqual(
      retained.rows.slice(1),
      Array.from({ length: 2 }, () => ({
        status: 'erased',
        receipt_key: null,
        receipt_mime: null,
        receipt_size: null,
        txn_ref: null,
        claimed_amount: null,
        paid_on: null,
      })),
    );
    for (const profileId of [self, assisted]) {
      assert.equal((await repo.requests(tx, agencyId, profileId))[0]?.status, 'cancelled');
    }
    const outbox = await tx.query(
      "SELECT id FROM matrimony.event_outbox WHERE agency_id = $1 AND event->>'type' = 'payment.request_cancelled'",
      [agencyId],
    );
    assert.equal(outbox.rows.length, 2);
  });

  await t.test(
    'staff return or confirm exact claims and issue gapless receipts under concurrency',
    async () => {
      const agent = await account('agent');
      const stranger = await account('agent');
      const claimant = { ...(await account('member')), role: 'member' as const };
      const assign = async (owner: string | null) => {
        const profileId = await seedProfile(owner);
        await operator.query(
          'UPDATE matrimony.member_profiles SET assigned_agent_id = $3 WHERE agency_id = $1 AND id = $2',
          [agencyId, profileId, agent.accountId],
        );
        const ledger = await openFirst(profileId);
        return { profileId, request: ledger.requests[0]! };
      };
      const memberPlan = await assign(claimant.accountId);
      const assistedPlans = await Promise.all([assign(null), assign(null)]);
      const sendMember = (amount: number) =>
        payment.submitClaim(
          claimant,
          memberPlan.request.id,
          { method: 'bank_transfer', amount, submissionId: randomUUID() },
          qr,
          'image/png',
          'test',
        );
      const sendStaff = (plan: typeof memberPlan) =>
        payment.submitClaim(
          agent,
          plan.request.id,
          { method: 'bangla_qr', submissionId: randomUUID() },
          qr,
          'image/png',
          'test',
          { kind: 'client', profileId: plan.profileId },
        );
      const approve = (
        claim: Awaited<ReturnType<typeof sendStaff>>,
        bankRef: string,
        expected = first.beforeMatch,
      ) => ({
        kind: 'confirm' as const,
        amount: expected,
        submissionId: claim.submissionId,
        bankRef,
      });
      await assert.rejects(sendStaff(memberPlan), rejectsWith('CLAIM_MEMBER_MUST_SUBMIT'));
      const incorrect = await sendMember(first.beforeMatch - 1);
      await assert.rejects(
        payment.decideClaim(agent, incorrect.id, approve(incorrect, 'mismatch'), 'test'),
        rejectsWith('CLAIM_AMOUNT_MISMATCH'),
      );
      await assert.rejects(
        payment.decideClaim(
          stranger,
          incorrect.id,
          {
            kind: 'reject',
            submissionId: incorrect.submissionId,
            reason: 'Not my decision',
          },
          'test',
        ),
        rejectsWith('PROFILE_NOT_FOUND'),
      );
      const reason = 'The amount on the receipt does not match the instalment.';
      await payment.decideClaim(
        agent,
        incorrect.id,
        { kind: 'reject', submissionId: incorrect.submissionId, reason },
        'test',
      );
      const reopened = await payment.ledger(claimant, { kind: 'own' });
      assert.equal(reopened.claims[0]?.decisionNote, reason);
      assert.equal(reopened.requests[0]?.status, 'open');
      assert.equal(reopened.total.paid, 0);

      const memberClaim = await sendMember(first.beforeMatch);
      const returnedBySender = await sendStaff(assistedPlans[0]!);
      await payment.decideClaim(
        agent,
        returnedBySender.id,
        {
          kind: 'reject',
          submissionId: returnedBySender.submissionId,
          reason: 'The receipt is unclear.',
        },
        'test',
      );
      const [staffA, staffB] = await Promise.all(assistedPlans.map(sendStaff));
      assert.equal((await payment.pendingClaimCount(agent)).count, 3);
      assert.equal((await payment.pendingClaims(admin, 0)).items.length, 3);
      assert.deepEqual(await payment.pendingClaims(stranger, 0), { items: [], count: 0 });
      assert.deepEqual(await payment.pendingClaims({ ...admin, agencyId: otherAgency }, 0), {
        items: [],
        count: 0,
      });

      const outcomes = await Promise.allSettled([
        payment.decideClaim(agent, staffA!.id, approve(staffA!, 'BANK-A'), 'test'),
        payment.decideClaim(admin, staffA!.id, approve(staffA!, 'BANK-A'), 'test'),
        payment.decideClaim(agent, staffB!.id, approve(staffB!, 'BANK-B'), 'test'),
      ]);
      assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 2);
      const refusal = outcomes.find((result) => result.status === 'rejected');
      assert.equal(refusal?.reason.code, 'CLAIM_ALREADY_DECIDED');
      await assert.rejects(
        payment.decideClaim(agent, memberClaim.id, approve(memberClaim, ' bank a '), 'test'),
        rejectsWith('BANK_REFERENCE_USED'),
      );
      // Force a failure after reserving a number and writing the payment, before the transaction commits.
      const rolledBack = new PaymentService(
        {
          inTransaction: (tenant, work) =>
            paymentDb.inTransaction(tenant, (unit) =>
              work({
                ...unit,
                notifyClaimDecision: async () => {
                  throw new Error('Abort confirmation');
                },
              }),
            ),
        },
        storage,
        logger,
      );
      await assert.rejects(
        rolledBack.decideClaim(agent, memberClaim.id, approve(memberClaim, 'BANK-C'), 'test'),
        /Abort confirmation/,
      );
      assert.equal((await payment.pendingClaimCount(agent)).count, 1);
      const done = await payment.decideClaim(
        agent,
        memberClaim.id,
        approve(memberClaim, 'BANK-C'),
        'test',
      );
      const confirmed = await payment.ledger(claimant, { kind: 'own' });
      assert.equal(confirmed.requests[0]?.status, 'confirmed');
      assert.equal(confirmed.payments[0]?.receipt?.number, 'R-000003');
      assert.equal(confirmed.total.paid, first.beforeMatch);
      assert.equal((await payment.pendingClaimCount(agent)).count, 0);
      const paymentId = done.paymentId;
      assert.ok(paymentId);
      const numbers = await operator.query(
        `SELECT p.receipt_no::int AS number, p.method, b.payment_id = p.id AS linked
       FROM matrimony.client_payments p JOIN matrimony.bank_credits b ON (b.agency_id, b.id) = (p.agency_id, p.bank_credit_id)
       WHERE p.agency_id = $1 ORDER BY p.receipt_no`,
        [agencyId],
      );
      assert.deepEqual(numbers.rows, [
        { number: 1, method: 'bangla_qr', linked: true },
        { number: 2, method: 'bangla_qr', linked: true },
        { number: 3, method: 'bank', linked: true },
      ]);
      for (const legacy of [
        () => payment.voidPayment(admin, memberPlan.profileId, paymentId, 'Test refusal', 'test'),
        () =>
          payment.changeAmount(
            admin,
            memberPlan.profileId,
            paymentId,
            { amount: 1, reason: 'Test refusal' },
            'test',
          ),
        () => payment.deletePayment(admin, memberPlan.profileId, paymentId, 'Test refusal', 'test'),
      ])
        await assert.rejects(legacy(), rejectsWith('PAYMENT_REVERSAL_REQUIRED'));
      const notifications = await operator.query(
        `SELECT template_key FROM matrimony.notifications WHERE agency_id = $1 AND recipient_account_id = $2
        AND template_key IN ('payment.claim_rejected', 'payment.claim_confirmed') ORDER BY template_key`,
        [agencyId, claimant.accountId],
      );
      assert.deepEqual(
        notifications.rows.map((row) => row.template_key),
        ['payment.claim_confirmed', 'payment.claim_rejected'],
      );
    },
  );
});
