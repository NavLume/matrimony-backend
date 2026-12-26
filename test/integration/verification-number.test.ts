import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { pino } from 'pino';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { VerificationRepository } from '../../src/db/raw/repository/verification-repository.js';
import { VerificationDbService } from '../../src/db/service/verification-db-service.js';
import { VerificationService } from '../../src/service/verification-service.js';

// Needs only PostgreSQL. The database must be the isolated test one.
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('an identity number with no file, on real PostgreSQL', async (t) => {
  await migrate(databaseUrl, false);
  const operator = new Pool({ connectionString: databaseUrl, max: 2 });
  await operator.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'scaffold_test_app') THEN
    CREATE ROLE scaffold_test_app LOGIN PASSWORD 'test-only' NOSUPERUSER NOBYPASSRLS; END IF; END $$;
    GRANT matrimony_runtime TO scaffold_test_app;`);
  const runtimeUrl = new URL(databaseUrl);
  runtimeUrl.username = 'scaffold_test_app';
  runtimeUrl.password = 'test-only';
  const db = new Database(new Pool({ connectionString: runtimeUrl.href, max: 2 }));
  t.after(async () => {
    await db.close();
    await operator.end();
  });

  const agencyId = randomUUID();
  await operator.query(
    'INSERT INTO matrimony.agencies (id,slug,hostname,name) VALUES ($1,$2,$3,$2)',
    [agencyId, `number-${agencyId}`, `number-${agencyId}.localhost`],
  );
  const staff = async (role: 'admin' | 'agent') => {
    const accountId = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.accounts (agency_id,id,role,display_name,status,auth_issuer,auth_subject,email)
       VALUES ($1,$2,$3,'Synthetic account','active','local',($2::uuid)::text,$4)`,
      [agencyId, accountId, role, `${accountId}@example.com`],
    );
    return { agencyId, accountId, role };
  };
  const admin = await staff('admin');
  const agent = await staff('agent');
  const client = async () => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.member_profiles
        (agency_id,id,member_code,created_by_account_id,assigned_agent_id,service_mode,status,full_name)
       VALUES ($1,$2,$3,$4,$4,'assisted','active','Synthetic biodata')`,
      [agencyId, id, `N${id.slice(0, 8)}`, agent.accountId],
    );
    return id;
  };
  const service = new VerificationService(
    new VerificationDbService(db, new VerificationRepository(), new EventRepository()),
    {
      put: async () => assert.fail('no file is stored'),
      get: async () => null,
      delete: async () => assert.fail('there is no file to delete'),
    },
    pino({ enabled: false }),
  );
  const input = { docType: 'birth_certificate' as const, number: '12345678901234567' };
  const stored = async (id: string) =>
    (
      await operator.query(
        `SELECT status, document_number FROM matrimony.profile_verifications
          WHERE profile_id=$1 ORDER BY submitted_at`,
        [id],
      )
    ).rows;

  await t.test('it waits, is approved by someone else, and the number is kept', async () => {
    const id = await client();
    await service.submitNumber(agent, id, input, 'c1');
    assert.equal((await service.waiting(agent)).length, 1);
    const state = await service.approve(admin, id, [], 'c2');
    assert.ok(state.verified);
    assert.deepEqual(await stored(id), [{ status: 'approved', document_number: input.number }]);
  });

  await t.test('a turned-down number is not kept, and another may be sent', async () => {
    const id = await client();
    await service.submitNumber(agent, id, input, 'c3');
    await service.reject(admin, id, 'Not the same person', 'c4');
    await service.submitNumber(agent, id, { docType: 'nid', number: '1234567890' }, 'c5');
    assert.deepEqual(await stored(id), [
      { status: 'rejected', document_number: null },
      { status: 'pending', document_number: '1234567890' },
    ]);
  });

  await t.test('erasing the person removes the number, kept or waiting', async () => {
    const kept = await client();
    await service.submitNumber(agent, kept, input, 'c6');
    await service.approve(admin, kept, [], 'c7');
    const waiting = await client();
    await service.submitNumber(agent, waiting, input, 'c8');
    await operator.query(
      'UPDATE matrimony.member_profiles SET erased_at=now() WHERE id = ANY($1::uuid[])',
      [[kept, waiting]],
    );
    assert.deepEqual(await stored(kept), [{ status: 'approved', document_number: null }]);
    assert.deepEqual(await stored(waiting), [{ status: 'withdrawn', document_number: null }]);
  });
});
