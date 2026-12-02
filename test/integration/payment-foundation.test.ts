import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import sharp from 'sharp';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { CoupleMatchRepository } from '../../src/db/raw/repository/couple-match-repository.js';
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
  const account = async (role: 'member' | 'admin') => {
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
  const payment = new PaymentService(
    new PaymentDbService(db, repo, events),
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
  );
  const settings = new SettingsService(new SettingsDbService(db, new SettingsRepository(), events));

  const first = { beforeMatch: 50000, afterMatch: 100000 };
  const saves = await Promise.all([
    payment.setFeePlan(admin, self, first, 'test'),
    payment.setFeePlan(admin, self, { ...first, beforeMatch: 60000 }, 'test'),
  ]);
  assert.equal(saves[0].requests[0]?.id, saves[1].requests[0]?.id);
  const requests = await db.transaction(agencyId, (tx) => repo.requests(tx, agencyId, self));
  assert.equal(requests.length, 1);
  const beforeMatch = requests[0]!.amount;
  assert.deepEqual(
    await db.transaction(otherAgency, (tx) => repo.requests(tx, agencyId, self)),
    [],
  );

  const matched = new CoupleMatchRepository();
  await db.transaction(agencyId, async (tx) => {
    await matched.profile(tx, agencyId, self);
    assert.equal(await matched.setSuccessFee(tx, agencyId, self, 70000, admin.accountId), true);
  });
  const amounts = await db.transaction(agencyId, (tx) => repo.agreements(tx, agencyId, self));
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
  const data = await db.transaction(agencyId, (tx) =>
    privacy.collect(tx, agencyId, self, member.accountId),
  );
  assert.equal(data.paymentRequests[0]?.referenceCode, requests[0]?.referenceCode);
  assert.equal('receivingAccount' in data, false);

  await payment.setFeePlan(admin, assisted, first, 'test');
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
    await tx.query("SELECT * FROM matrimony.erase_due_members($1, now() + interval '1 day', 10)", [
      agencyId,
    ]);
    await tx.query("SELECT * FROM matrimony.erase_due_clients($1, now() + interval '1 day', 10)", [
      agencyId,
    ]);
    for (const profileId of [self, assisted]) {
      assert.equal((await repo.requests(tx, agencyId, profileId))[0]?.status, 'cancelled');
    }
    const outbox = await tx.query(
      "SELECT id FROM matrimony.event_outbox WHERE agency_id = $1 AND event->>'type' = 'payment.request_cancelled'",
      [agencyId],
    );
    assert.equal(outbox.rows.length, 2);
  });
});
