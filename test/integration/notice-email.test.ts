import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { NoticeEmailRepository } from '../../src/db/raw/repository/notice-email-repository.js';
import { NoticeEmailDbService } from '../../src/db/service/notice-email-db-service.js';

// Emails about inbox lines (migration 113), on real PostgreSQL with the runtime role: who is emailed about what, that a
// line goes once, the gap between two emails, the daily limit, a failed email, and that agencies stay apart.

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('notice emails on real PostgreSQL', async (t) => {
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
      `INSERT INTO matrimony.agencies (id, slug, hostname, name) VALUES ($1, $2, $3, $2)`,
      [id, `mail-${id.slice(0, 8)}`, `mail-${id.slice(0, 8)}.localhost`],
    );
  const account = async (role: string, options: { verified?: boolean; status?: string } = {}) => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.accounts
        (id, agency_id, role, display_name, status, email, email_verified_at, auth_issuer, auth_subject)
       VALUES ($1, $2, $3, $3::text, $4, $5, CASE WHEN $6::boolean THEN now() END, 'https://test.example', ($1::uuid)::text)`,
      [
        id,
        agencyId,
        role,
        options.status ?? 'active',
        `${id}@example.com`,
        options.verified ?? true,
      ],
    );
    return id;
  };
  const admin = await account('admin');
  const agent = await account('agent');
  const member = await account('member');
  const profile = async (agentId: string | null) => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.member_profiles
        (agency_id, id, member_code, created_by_account_id, assigned_agent_id, service_mode, status, full_name)
       VALUES ($1, $2, $3, $4, $5, 'assisted', 'draft', 'Synthetic')`,
      [agencyId, id, `N${id.slice(0, 8)}`, admin, agentId],
    );
    return id;
  };
  const withAgent = await profile(agent);
  const withoutAgent = await profile(null);
  const line = async (
    to: string,
    template: string,
    payload: Record<string, unknown> = {},
    extra: { read?: boolean; hoursOld?: number } = {},
  ) =>
    operator.query(
      `INSERT INTO matrimony.notifications
        (agency_id, recipient_account_id, event_key, template_key, payload, read_at, created_at)
       VALUES ($1, $2, gen_random_uuid()::text, $3, $4::jsonb, CASE WHEN $5::boolean THEN now() END,
               now() - make_interval(hours => $6::int))`,
      [agencyId, to, template, JSON.stringify(payload), extra.read ?? false, extra.hoursOld ?? 0],
    );
  /** The gap and the daily limit start again. */
  const forgetEmails = () =>
    operator.query(`DELETE FROM matrimony.outbound_emails WHERE agency_id = $1`, [agencyId]);
  const service = new NoticeEmailDbService(db, new NoticeEmailRepository());
  const waiting = async () => (await service.waiting(agencyId, 50)).sort();

  await t.test(
    'lines of no interest, read, old, or to an unproven address wait for nobody',
    async () => {
      await line(member, 'chat.message');
      await line(member, 'client.update', { what: 'photo_added' });
      await line(member, 'interest.received', {}, { read: true });
      await line(member, 'interest.received', {}, { hoursOld: 30 });
      // An agent answers for a client with no login: that is not one of the agent's emails.
      await line(agent, 'interest.received');
      await line(await account('member', { verified: false }), 'interest.received');
      await line(await account('member', { status: 'disabled' }), 'interest.received');
      assert.deepEqual(await waiting(), []);
    },
  );

  await t.test(
    'a review goes to the agent; to an admin only when no agent looks after it',
    async () => {
      await line(agent, 'profile.review_requested', { forProfileId: withAgent });
      await line(admin, 'profile.review_requested', { forProfileId: withAgent });
      assert.deepEqual(await waiting(), [agent]);
      await line(admin, 'profile.review_requested', { forProfileId: withoutAgent });
      await line(admin, 'lead.new', { what: 'AB12-CD34' });
      assert.deepEqual(await waiting(), [admin, agent].sort());
      const taken = await service.claim(agencyId, admin);
      assert.deepEqual(taken!.lines.map((entry) => entry.template).sort(), [
        'lead.new',
        'profile.review_requested',
      ]);
      await service.claim(agencyId, agent);
    },
  );

  await t.test('a member’s lines go once, then the next email waits for the gap', async () => {
    await line(member, 'candidates.released');
    await line(member, 'client.update', { what: 'payment_requested' });
    assert.deepEqual(await waiting(), [member]);
    const taken = await service.claim(agencyId, member);
    assert.equal(taken!.email, `${member}@example.com`);
    assert.equal(taken!.lines.length, 2);
    assert.equal(await service.claim(agencyId, member), null);
    await service.sent(agencyId, member, ['matches_ready', 'payment_asked']);
    assert.equal(await service.sentToday(agencyId), 1);

    await line(member, 'interest.received');
    assert.deepEqual(await waiting(), [], 'held back by the gap');
    await operator.query(
      `UPDATE matrimony.outbound_emails SET created_at = now() - interval '31 minutes' WHERE agency_id = $1`,
      [agencyId],
    );
    assert.deepEqual(await waiting(), [member]);
  });

  await t.test('a failed email gives its lines back, to be tried after the gap', async () => {
    const taken = await service.claim(agencyId, member);
    await service.failed(agencyId, member, ['proposal_received'], taken!.ids);
    assert.deepEqual(await waiting(), []);
    await forgetEmails();
    assert.deepEqual(await waiting(), [member]);
    assert.equal(await service.sentToday(agencyId), 0);
  });

  await t.test('a member gets at most five in a day', async () => {
    // Kept inside today in Bangladesh, whatever the hour this runs at, and outside the gap by the clock being moved.
    await operator.query(
      `INSERT INTO matrimony.outbound_emails (agency_id, account_id, kinds, status, created_at)
       SELECT $1, $2, ARRAY['matches_ready'], 'sent',
              date_trunc('day', now() AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka'
         FROM generate_series(1, 5)`,
      [agencyId, member],
    );
    assert.deepEqual(await waiting(), []);
    await forgetEmails();
    assert.deepEqual(await waiting(), [member]);
  });

  await t.test('another agency sees and takes nothing', async () => {
    assert.deepEqual(await service.waiting(otherAgency, 50), []);
    assert.equal(await service.claim(otherAgency, member), null);
  });
});
