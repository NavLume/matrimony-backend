import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { CoupleMatchRepository } from '../../src/db/raw/repository/couple-match-repository.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { PaymentRepository } from '../../src/db/raw/repository/payment-repository.js';
import { CoupleMatchDbService } from '../../src/db/service/couple-match-db-service.js';
import { PaymentDbService } from '../../src/db/service/payment-db-service.js';
import { AppError } from '../../src/exception/app-error.js';
import { CoupleMatchService } from '../../src/service/couple-match-service.js';
import { PaymentService } from '../../src/service/payment-service.js';
import type { ProfileActor } from '../../src/service/profile-service.js';

// Needs only PostgreSQL. The database must be the isolated test one.
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

const refused = (status: number, code: string) => (error: unknown) =>
  error instanceof AppError && error.status === status && error.code === code;

await test('"May we share your story?" on real PostgreSQL (Phase 7, migration 092)', async (t) => {
  await migrate(databaseUrl, false);
  const operator = new Pool({ connectionString: databaseUrl, max: 2 });
  await operator.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'scaffold_test_app') THEN
    CREATE ROLE scaffold_test_app LOGIN PASSWORD 'test-only' NOSUPERUSER NOBYPASSRLS; END IF; END $$;
    GRANT matrimony_runtime TO scaffold_test_app;`);
  const runtimeUrl = new URL(databaseUrl);
  runtimeUrl.username = 'scaffold_test_app';
  runtimeUrl.password = 'test-only';
  const db = new Database(new Pool({ connectionString: runtimeUrl.href, max: 4 }));
  t.after(async () => {
    await db.close();
    await operator.end();
  });

  const agencyId = randomUUID();
  const otherAgency = randomUUID();
  for (const id of [agencyId, otherAgency])
    await operator.query(
      'INSERT INTO matrimony.agencies (id, slug, hostname, name) VALUES ($1, $2, $3, $2)',
      [id, `sa-${id.slice(0, 8)}`, `sa-${id.slice(0, 8)}.localhost`],
    );
  const account = async (role: ProfileActor['role'], agency = agencyId): Promise<ProfileActor> => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.accounts (id, agency_id, role, display_name, status, email, auth_issuer, auth_subject)
       VALUES ($1, $2, $3, $3::text, 'active', $4, 'https://test.example', ($1::uuid)::text)`,
      [id, agency, role, `${id}@example.com`],
    );
    return { agencyId: agency, accountId: id, role };
  };
  const admin = await account('admin');
  const profileOf = async (owner: ProfileActor, name: string) => {
    const id = randomUUID();
    // A verified profile must record that its identity was checked.
    await operator.query(
      `INSERT INTO matrimony.member_profiles
         (agency_id, id, member_code, created_by_account_id, owner_account_id, full_name, status, verified_at, verified_by, verified_checks)
       VALUES ($1, $2, $3, $4, $4, $5, 'matched', now(), $6, ARRAY['identity'])`,
      [agencyId, id, `S${id.slice(0, 7).toUpperCase()}`, owner.accountId, name, admin.accountId],
    );
    return id;
  };
  const ayesha = await account('member');
  const rahim = await account('member');
  const ayeshaProfile = await profileOf(ayesha, 'Ayesha');
  const rahimProfile = await profileOf(rahim, 'Rahim');
  const interest = (
    await operator.query<{ id: string }>(
      `INSERT INTO matrimony.interests
         (agency_id, sender_profile_id, recipient_profile_id, initiated_by_account_id, status, responded_at, responded_by_account_id)
       VALUES ($1, $2, $3, $4, 'accepted', now(), $5) RETURNING id`,
      [agencyId, ayeshaProfile, rahimProfile, ayesha.accountId, rahim.accountId],
    )
  ).rows[0]!.id;
  const matchId = (
    await operator.query<{ id: string }>(
      `INSERT INTO matrimony.couple_matches (agency_id, interest_id, profile_a, profile_b, matched_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [agencyId, interest, ayeshaProfile, rahimProfile, admin.accountId],
    )
  ).rows[0]!.id;

  const matches = new CoupleMatchService(
    new CoupleMatchDbService(db, new CoupleMatchRepository(), new EventRepository()),
  );
  const payment = new PaymentService(
    new PaymentDbService(db, new PaymentRepository(), new EventRepository()),
    { put: async () => {}, get: async () => null, delete: async () => {} },
    { error: () => {} },
  );
  const story = async () =>
    (
      await operator.query<{
        status: string;
        consent_a: boolean;
        consent_b: boolean;
        names: unknown;
      }>(
        `SELECT status, consent_a_at IS NOT NULL AS consent_a, consent_b_at IS NOT NULL AS consent_b, names
           FROM matrimony.success_stories WHERE agency_id = $1 AND match_id = $2`,
        [agencyId, matchId],
      )
    ).rows[0];

  await t.test('not asked before the after-match fee is paid in full', async () => {
    assert.deepEqual(await matches.storyAnswer(ayesha), { asked: false, answer: null });
    // "Ask as you go" (18 December 2026): after the match the agent asks for the after-match fee.
    await payment.setTotalFee(admin, ayeshaProfile, { amount: 20000 }, 't');
    await payment.createAsk(admin, ayeshaProfile, { name: 'Success fee', amount: 20000 }, 't');
    assert.deepEqual(await matches.storyAnswer(ayesha), { asked: false, answer: null });
    await assert.rejects(matches.answerStory(ayesha, true, 't'), refused(409, 'STORY_NOT_ASKED'));
    assert.equal(await story(), undefined);
  });

  await t.test(
    'once paid it is asked; yes starts a draft story with this side’s consent',
    async () => {
      const ledger = await payment.ledger(admin, { kind: 'client', profileId: ayeshaProfile });
      const request = ledger.requests.find((row) => row.stage === 'success')!;
      await payment.recordOfficePayment(admin, ayeshaProfile, request.id, { amount: 20000 }, 't');
      assert.deepEqual(await matches.storyAnswer(ayesha), { asked: true, answer: null });

      assert.deepEqual(await matches.answerStory(ayesha, true, 't'), { asked: true, answer: true });
      assert.deepEqual(await matches.storyAnswer(ayesha), { asked: true, answer: true });
      const draft = await story();
      assert.equal(draft?.status, 'draft');
      assert.equal(draft?.consent_a, true);
      assert.equal(draft?.consent_b, false);
      assert.deepEqual(draft?.names, { en: 'Ayesha & Rahim' });
    },
  );

  await t.test('the other side is not asked until their own fee is paid', async () => {
    assert.deepEqual(await matches.storyAnswer(rahim), { asked: false, answer: null });
    await assert.rejects(matches.answerStory(rahim, true, 't'), refused(409, 'STORY_NOT_ASKED'));
  });

  await t.test(
    'both yes lets an admin publish; a later no takes the consent away and hides it',
    async () => {
      await payment.setTotalFee(admin, rahimProfile, { amount: 15000 }, 't');
      await payment.createAsk(admin, rahimProfile, { name: 'Success fee', amount: 15000 }, 't');
      const ledger = await payment.ledger(admin, { kind: 'client', profileId: rahimProfile });
      const request = ledger.requests.find((row) => row.stage === 'success')!;
      await payment.recordOfficePayment(admin, rahimProfile, request.id, { amount: 15000 }, 't');
      await matches.answerStory(rahim, true, 't');
      assert.equal((await story())?.consent_b, true);

      const storyId = (
        await operator.query<{ id: string }>(
          'SELECT id FROM matrimony.success_stories WHERE agency_id = $1 AND match_id = $2',
          [agencyId, matchId],
        )
      ).rows[0]!.id;
      await matches.setStoryStatus(admin, storyId, 'published', 't');
      assert.equal((await story())?.status, 'published');

      assert.deepEqual(await matches.answerStory(rahim, false, 't'), {
        asked: true,
        answer: false,
      });
      const after = await story();
      assert.equal(after?.status, 'hidden');
      assert.equal(after?.consent_b, false);
      assert.equal(after?.consent_a, true, 'the other side keeps their own answer');
      assert.deepEqual(await matches.storyAnswer(rahim), { asked: true, answer: false });

      const rows = await operator.query(
        `SELECT count(*)::int AS n FROM matrimony.story_answers WHERE agency_id = $1 AND match_id = $2`,
        [agencyId, matchId],
      );
      assert.equal(rows.rows[0].n, 2, 'one answer per side, changed in place');
    },
  );

  await t.test('staff cannot answer for a member, and another agency sees no answers', async () => {
    await assert.rejects(matches.storyAnswer(admin), refused(403, 'ROLE_FORBIDDEN'));
    await assert.rejects(matches.answerStory(admin, true, 't'), refused(403, 'ROLE_FORBIDDEN'));
    const seen = await db.transaction(otherAgency, (tx) =>
      tx.query('SELECT count(*)::int AS n FROM matrimony.story_answers'),
    );
    assert.equal(seen.rows[0].n, 0);
  });

  await t.test('an undone match is not asked any more', async () => {
    await operator.query(
      `UPDATE matrimony.couple_matches SET undone_at = now(), undone_by = $3, undo_reason = 'integration test'
        WHERE agency_id = $1 AND id = $2`,
      [agencyId, matchId, admin.accountId],
    );
    assert.deepEqual(await matches.storyAnswer(ayesha), { asked: false, answer: null });
  });
});
