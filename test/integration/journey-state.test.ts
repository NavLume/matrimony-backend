import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import sharp from 'sharp';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { CoupleMatchRepository } from '../../src/db/raw/repository/couple-match-repository.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { JourneyRepository } from '../../src/db/raw/repository/journey-repository.js';
import { PaymentRepository } from '../../src/db/raw/repository/payment-repository.js';
import { CoupleMatchDbService } from '../../src/db/service/couple-match-db-service.js';
import { JourneyDbService } from '../../src/db/service/journey-db-service.js';
import { PaymentDbService } from '../../src/db/service/payment-db-service.js';
import { CoupleMatchService } from '../../src/service/couple-match-service.js';
import { JourneyService } from '../../src/service/journey-service.js';
import { PaymentService } from '../../src/service/payment-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('journey state uses real reviews, receipts and matching milestones', async (t) => {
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
  const elsewhere = randomUUID();
  for (const id of [agencyId, elsewhere]) {
    const slug = `journey-${id}`;
    await operator.query(
      'INSERT INTO matrimony.agencies (id,slug,hostname,name) VALUES ($1,$2,$3,$2)',
      [id, slug, `${slug}.localhost`],
    );
  }
  const account = async (role: 'member' | 'agent' | 'admin', agency = agencyId) => {
    const accountId = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.accounts (agency_id,id,role,display_name,status,auth_issuer,auth_subject,email)
       VALUES ($1,$2,$3,'Synthetic account','active','local',($2::uuid)::text,$4)`,
      [agency, accountId, role, `${accountId}@example.com`],
    );
    return { agencyId: agency, accountId, role };
  };
  const [member, agent, admin, otherAgent, otherAdmin] = await Promise.all([
    account('member'),
    account('agent'),
    account('admin'),
    account('agent'),
    account('admin', elsewhere),
  ]);
  const profile = async (owner: string | null, status = 'draft') => {
    const id = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.member_profiles
        (agency_id,id,member_code,owner_account_id,created_by_account_id,assigned_agent_id,service_mode,status,full_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Synthetic biodata')`,
      [
        agencyId,
        id,
        `J${id.slice(0, 8)}`,
        owner,
        admin.accountId,
        agent.accountId,
        owner ? 'self_service' : 'assisted',
        status,
      ],
    );
    return id;
  };
  const id = await profile(member.accountId);
  const assisted = await profile(null);
  const events = new EventRepository();
  const service = new JourneyService(new JourneyDbService(db, new JourneyRepository()));
  const matches = new CoupleMatchService(
    new CoupleMatchDbService(db, new CoupleMatchRepository(), events),
  );
  const files = new Map<string, Buffer>();
  const payment = new PaymentService(
    new PaymentDbService(db, new PaymentRepository(), events),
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
  const own = async () => (await service.get(member, { kind: 'own' })).state;
  const client = { kind: 'client' as const, profileId: id };
  const checkStage = async (stage: number) => {
    const state = await own();
    assert.equal(state.stage, stage);
    assert.deepEqual((await service.get(agent, client)).state, state);
    return state;
  };

  assert.equal((await service.get(admin, { kind: 'client', profileId: assisted })).state.stage, 0);
  const blank = await checkStage(1);
  assert.equal(blank.tracks.biodataAnswers.status, 'none');
  assert.equal(blank.tracks.visibility, 2, 'every profile starts on answer 2 (migration 093)');
  await assert.rejects(service.get(otherAgent, client), { status: 404, code: 'PROFILE_NOT_FOUND' });
  await assert.rejects(service.get(otherAdmin, client), { status: 404, code: 'PROFILE_NOT_FOUND' });

  const verification = randomUUID();
  await operator.query(
    `INSERT INTO matrimony.profile_verifications (agency_id,id,profile_id,doc_type,file_key,file_mime,file_size,submitted_by)
     VALUES ($1,$2,$3,'passport','synthetic-looking-key','image/png',100,$4)`,
    [agencyId, verification, id, member.accountId],
  );
  assert.equal((await own()).tracks.identity, 'checking');
  await operator.query(
    "UPDATE matrimony.profile_verifications SET status='rejected', decided_at=now(), decided_by=$3 WHERE agency_id=$1 AND id=$2",
    [agencyId, verification, admin.accountId],
  );
  assert.equal((await own()).tracks.identity, 'refused');
  await operator.query(
    "UPDATE matrimony.member_profiles SET verified_at=now(),verified_by=$3,verified_checks=ARRAY['identity'],gender='male' WHERE agency_id=$1 AND id=$2",
    [agencyId, id, admin.accountId],
  );
  await operator.query(
    'INSERT INTO matrimony.partner_preferences (agency_id,profile_id,age_min) VALUES ($1,$2,24)',
    [agencyId, id],
  );
  const verified = await checkStage(1);
  // The three matches (WP10, now "My matches") are on unless the agency switches them off (owner, 7 December 2026):
  // verified and preferences given, so they show.
  assert.equal(verified.trialEnabled, true);
  assert.equal(verified.trialOpen, true);
  await operator.query(
    `UPDATE matrimony.agencies SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{trial}', '{"enabled":false}') WHERE id = $1`,
    [agencyId],
  );
  assert.equal((await own()).trialOpen, false);
  await operator.query(
    `UPDATE matrimony.agencies SET settings = settings - 'trial' WHERE id = $1`,
    [agencyId],
  );
  assert.equal((await own()).trialOpen, true);
  assert.equal(verified.activated, false);
  assert.equal(verified.tracks.identity, 'verified');
  assert.equal(verified.tracks.preferences, 'answered');
  assert.equal(verified.tracks.biodataAnswers.status, 'in_progress');
  assert.deepEqual(verified.tracks.fee, { status: 'not_set' });
  await operator.query(
    `UPDATE matrimony.member_profiles SET date_of_birth='1997-07-03',marital_status='never_married',height_cm=170,
     religion_code='islam',current_district_code='dhaka',highest_degree_code='bachelors',occupation_code='salaried'
     WHERE agency_id=$1 AND id=$2`,
    [agencyId, id],
  );
  await operator.query(
    'INSERT INTO matrimony.profile_contacts (agency_id,profile_id,phone_e164) VALUES ($1,$2,$3)',
    [agencyId, id, '+8801700000011'],
  );
  assert.equal((await own()).tracks.biodataAnswers.status, 'complete');
  const file = await operator.query<{ id: string }>(
    `INSERT INTO matrimony.profile_cvs (agency_id,profile_id,storage_key,file_name,byte_size,status,uploaded_by_account_id)
     VALUES ($1,$2,$3,'test.pdf',100,'pending',$4) RETURNING id`,
    [agencyId, id, `${agencyId}/${id}/test.pdf`, member.accountId],
  );
  const fileId = file.rows[0]!.id;
  assert.equal((await own()).tracks.biodataFile, 'checking');
  await operator.query(
    "UPDATE matrimony.profile_cvs SET status='rejected',reviewed_by_account_id=$3,reviewed_at=now() WHERE agency_id=$1 AND id=$2",
    [agencyId, fileId, admin.accountId],
  );
  assert.equal((await own()).tracks.biodataFile, 'received');
  await operator.query(
    "UPDATE matrimony.profile_cvs SET status='published' WHERE agency_id=$1 AND id=$2",
    [agencyId, fileId],
  );
  assert.equal((await own()).tracks.biodataFile, 'approved');
  const photo = await operator.query<{ id: string }>(
    `INSERT INTO matrimony.profile_photos (agency_id,profile_id,storage_key,mime_type,byte_size,uploaded_by_account_id)
     VALUES ($1,$2,$3,'image/webp',100,$4) RETURNING id`,
    [agencyId, id, `${agencyId}/${id}/test-image`, member.accountId],
  );
  const photoId = photo.rows[0]!.id;
  const photoReview = await operator.query<{ id: string }>(
    `INSERT INTO matrimony.profile_reviews (agency_id,profile_id,kind,status,photo_id,submitted_by_account_id)
     VALUES ($1,$2,'photo_add','pending',$3,$4) RETURNING id`,
    [agencyId, id, photoId, member.accountId],
  );
  assert.equal((await own()).tracks.photo, 'checking');
  await operator.query(
    "UPDATE matrimony.profile_reviews SET status='rejected',reviewer_account_id=$3,reviewed_at=now() WHERE agency_id=$1 AND id=$2",
    [agencyId, photoReview.rows[0]!.id, admin.accountId],
  );
  assert.equal((await own()).tracks.photo, 'refused');
  await operator.query(
    "UPDATE matrimony.profile_photos SET status='published' WHERE agency_id=$1 AND id=$2",
    [agencyId, photoId],
  );
  assert.equal((await own()).tracks.photo, 'approved');

  // "Ask as you go" (18 December 2026): the total, then the first payment asked for.
  await payment.setTotalFee(agent, id, { amount: 20000 }, 'journey-test');
  const plan = await payment.createAsk(
    agent,
    id,
    { name: 'Registration fee', amount: 15000 },
    'journey-test',
  );
  const before = plan.requests.find((r) => r.stage === 'registration')!;
  assert.deepEqual((await checkStage(2)).tracks.fee, { status: 'due', amount: 15000 });
  const png = await sharp({ create: { width: 48, height: 48, channels: 3, background: '#fff' } })
    .png()
    .toBuffer();
  const submissionId = randomUUID();
  const claim = await payment.submitClaim(
    member,
    before.id,
    { method: 'bank_transfer', submissionId },
    png,
    'image/png',
    'journey-test',
  );
  assert.equal((await checkStage(2)).tracks.fee.status, 'checking');
  const confirmed = await payment.decideClaim(
    agent,
    claim.id,
    { kind: 'confirm', submissionId, amount: 15000 },
    'journey-test',
  );
  assert.ok(confirmed.paymentId);
  assert.equal((await checkStage(3)).tracks.fee.status, 'paid');
  await operator.query(
    "UPDATE matrimony.member_profiles SET status='pending_review' WHERE agency_id=$1 AND id=$2",
    [agencyId, id],
  );
  assert.equal((await checkStage(3)).tracks.biodataAnswers.status, 'sent');
  await operator.query(
    "UPDATE matrimony.member_profiles SET status='rejected' WHERE agency_id=$1 AND id=$2",
    [agencyId, id],
  );
  assert.equal((await checkStage(3)).tracks.biodataAnswers.status, 'needs_change');
  await operator.query(
    "UPDATE matrimony.member_profiles SET status='active' WHERE agency_id=$1 AND id=$2",
    [agencyId, id],
  );
  await checkStage(4);

  const partner = await profile(null, 'active');
  await operator.query(
    `INSERT INTO matrimony.client_candidates
     (agency_id,client_profile_id,candidate_profile_id,state,met_count,unmet_count,unknown_count,criteria,decided_at,decided_by)
     VALUES ($1,$2,$3,'released',0,0,0,'{}',now(),$4)`,
    [agencyId, id, partner, agent.accountId],
  );
  await checkStage(5);

  // WP11 (8 December 2026): the week's counts, never who. Released this week counts; an older release does not.
  const old = await profile(null, 'active');
  await operator.query(
    `INSERT INTO matrimony.client_candidates
     (agency_id,client_profile_id,candidate_profile_id,state,met_count,unmet_count,unknown_count,criteria,decided_at,decided_by)
     VALUES ($1,$2,$3,'released',0,0,0,'{}',now() - interval '10 days',$4)`,
    [agencyId, id, old, agent.accountId],
  );
  assert.deepEqual((await service.get(member, { kind: 'own' })).week, {
    sentToYou: 1,
    shownToFamilies: 0,
  });
  // The partner's biodata was shown to one family (the member's window); a trial view by another family adds one,
  // and the same family seen twice counts once.
  const viewer = await profile(null, 'active');
  await operator.query(
    `INSERT INTO matrimony.trial_views (agency_id,viewer_profile_id,viewed_profile_id,view_date,photo)
     VALUES ($1,$2,$3,(now() AT TIME ZONE 'Asia/Dhaka')::date,'blurred'),
            ($1,$4,$3,(now() AT TIME ZONE 'Asia/Dhaka')::date,'blurred')`,
    [agencyId, viewer, partner, id],
  );
  assert.deepEqual((await service.get(admin, { kind: 'client', profileId: partner })).week, {
    sentToYou: 0,
    shownToFamilies: 2,
  });

  const interest = randomUUID();
  await operator.query(
    `INSERT INTO matrimony.interests (agency_id,id,sender_profile_id,recipient_profile_id,initiated_by_account_id,status,responded_at,responded_by_account_id)
     VALUES ($1,$2,$3,$4,$5,'accepted',now(),$5)`,
    [agencyId, interest, id, partner, admin.accountId],
  );
  await checkStage(6);
  await operator.query(
    "INSERT INTO matrimony.meetings (agency_id,interest_id,scheduled_at,kind,created_by) VALUES ($1,$2,now(),'first_meeting',$3)",
    [agencyId, interest, agent.accountId],
  );
  await checkStage(7);
  await matches.markMatched(admin, interest, { fees: [] }, 'journey-test');
  await checkStage(8);
  // The match opens nothing: the agent asks for the rest after it.
  const next = await payment.createAsk(
    agent,
    id,
    { name: 'Success fee', amount: 5000 },
    'journey-test',
  );
  assert.equal(next.asks.at(-1)?.beforeMatch, false);
  const after = next.requests.find((r) => r.stage === 'success')!;
  await payment.recordOfficePayment(agent, id, after.id, { amount: 5000 }, 'journey-test');
  await checkStage(9);

  await payment.reversePayment(
    agent,
    id,
    confirmed.paymentId,
    { reason: 'Synthetic refund' },
    'journey-test',
  );
  const reversed = await checkStage(2);
  assert.equal(reversed.activated, false);
  assert.deepEqual(reversed.tracks.fee, { status: 'due', amount: 15000 });
});
