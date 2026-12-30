import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { LeadReportRepository } from '../../src/db/raw/repository/lead-report-repository.js';
import { LeadReportDbService } from '../../src/db/service/lead-report-db-service.js';
import { LeadReportService } from '../../src/service/lead-report-service.js';

// What people choose after the free biodata download (owner, 30 December 2026), on real PostgreSQL.

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('the choices after a biodata download, on real PostgreSQL', async (t) => {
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
      [id, `cho-${id.slice(0, 8)}`, `cho-${id.slice(0, 8)}.localhost`],
    );
  const reports = new LeadReportService(new LeadReportDbService(db, new LeadReportRepository()));
  const admin = (id: string) => ({ agencyId: id, accountId: randomUUID(), role: 'admin' as const });

  for (const choice of ['find', 'find', 'improve', 'file_only', 'registered'] as const)
    await reports.recordBiodataChoice(agencyId, choice);
  let made = 0;
  const reference = () => `TEST-222${'ABCDEFGH'[made++]}`;
  const enquiry = (askedFrom: string) =>
    operator.query(
      `INSERT INTO matrimony.website_leads (agency_id, kind, reference, name, phone_e164, intent, asked_from)
       VALUES ($1, 'consultation', $2, 'Example', '+8801700000001', 'call', $3)`,
      [agencyId, reference(), askedFrom],
    );
  await enquiry('biodata_maker');
  await enquiry('biodata_help');
  await enquiry('match_link');
  await assert.rejects(enquiry('elsewhere'), /website_leads_asked_from_check/);

  const { biodataResults } = await reports.funnel(admin(agencyId), {});
  assert.deepEqual(biodataResults, {
    find: 2,
    improve: 1,
    fileOnly: 1,
    registered: 1,
    findNumbers: 1,
    improveNumbers: 1,
  });
  // Another agency sees none of it.
  const other = await reports.funnel(admin(otherAgency), {});
  assert.ok(Object.values(other.biodataResults).every((n) => n === 0));
});
