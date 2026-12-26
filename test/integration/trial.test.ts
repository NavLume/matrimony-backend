import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { pino } from 'pino';
import { migrate } from '../../scripts/migrate.js';
import { matchQuerySchema } from '../../src/bo/matches.js';
import { Database } from '../../src/db/config/database.js';
import { CandidateRepository } from '../../src/db/raw/repository/candidate-repository.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { JourneyRepository } from '../../src/db/raw/repository/journey-repository.js';
import { ChatRepository } from '../../src/db/raw/repository/chat-repository.js';
import { ConnectionRepository } from '../../src/db/raw/repository/connection-repository.js';
import { MatchRepository } from '../../src/db/raw/repository/match-repository.js';
import { TrialRepository } from '../../src/db/raw/repository/trial-repository.js';
import { CandidateDbService } from '../../src/db/service/candidate-db-service.js';
import { ChatDbService } from '../../src/db/service/chat-db-service.js';
import { ConnectionDbService } from '../../src/db/service/connection-db-service.js';
import { MatchDbService } from '../../src/db/service/match-db-service.js';
import { TrialDbService } from '../../src/db/service/trial-db-service.js';
import type { ProfileActor } from '../../src/service/profile-service.js';
import { CandidateService } from '../../src/service/candidate-service.js';
import { ChatService } from '../../src/service/chat-service.js';
import { ConnectionService } from '../../src/service/connection-service.js';
import { MatchService } from '../../src/service/match-service.js';
import { TrialService } from '../../src/service/trial-service.js';

// Needs only PostgreSQL. The database must be the isolated test one.
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('the trial before activation on real PostgreSQL (WP10)', async (t) => {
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
  const elsewhere = randomUUID();
  for (const id of [agencyId, elsewhere]) {
    const slug = `trial-${id}`;
    await operator.query(
      'INSERT INTO matrimony.agencies (id,slug,hostname,name) VALUES ($1,$2,$3,$2)',
      [id, slug, `${slug}.localhost`],
    );
  }
  const account = async (role: ProfileActor['role']): Promise<ProfileActor> => {
    const accountId = randomUUID();
    await operator.query(
      `INSERT INTO matrimony.accounts (agency_id,id,role,display_name,status,auth_issuer,auth_subject,email)
       VALUES ($1,$2,$3,'Synthetic account','active','local',($2::uuid)::text,$4)`,
      [agencyId, accountId, role, `${accountId}@example.com`],
    );
    return { agencyId, accountId, role };
  };
  const [member, agent, otherAgent] = [
    await account('member'),
    await account('agent'),
    await account('agent'),
  ];
  let codes = 0;
  const profile = async (options: {
    owner?: string;
    gender: 'male' | 'female';
    visibility?: 1 | 2 | 3;
    photo?: boolean;
  }) => {
    const id = randomUUID();
    const code = `M${String(7_100_000 + (codes += 1) + Math.floor(Math.random() * 800_000))}`;
    const hidden = options.visibility === 3;
    await operator.query(
      `INSERT INTO matrimony.member_profiles
        (agency_id,id,member_code,owner_account_id,created_by_account_id,assigned_agent_id,service_mode,status,
         full_name,gender,date_of_birth,highest_degree_code,visibility_choice,website_hidden)
       VALUES ($1,$2,$3,$4,$5,$5,$6,'active','Synthetic biodata',$7,'1996-04-02','bachelors',$8,$9)`,
      [
        agencyId,
        id,
        code,
        options.owner ?? null,
        agent.accountId,
        options.owner ? 'self_service' : 'assisted',
        options.gender,
        options.visibility ?? null,
        hidden,
      ],
    );
    if (options.photo !== false) {
      await operator.query(
        `INSERT INTO matrimony.profile_photos (agency_id,profile_id,storage_key,mime_type,byte_size,uploaded_by_account_id,status,is_primary)
         VALUES ($1,$2,$3,'image/webp',100,$4,'published',true)`,
        [agencyId, id, `${agencyId}/${id}/photo`, agent.accountId],
      );
    }
    return { id, code };
  };

  const client = await profile({ owner: member.accountId, gender: 'male', photo: false });
  // The cards open once the member has given partner preferences (owner, 7 December 2026).
  await operator.query(
    `INSERT INTO matrimony.partner_preferences (agency_id, profile_id, age_min, age_max) VALUES ($1, $2, 22, 40)`,
    [agencyId, client.id],
  );
  const open = await profile({ gender: 'female', visibility: 1 });
  const usual = await profile({ gender: 'female', visibility: 2 });
  const notAsked = await profile({ gender: 'female' });
  const adviserOnly = await profile({ gender: 'female', visibility: 3 });
  const noPhoto = await profile({ gender: 'female', visibility: 1, photo: false });
  const sameGender = await profile({ gender: 'male', visibility: 1 });

  const service = new TrialService(
    new TrialDbService(
      db,
      new TrialRepository(),
      new CandidateRepository(),
      new JourneyRepository(),
      new EventRepository(),
    ),
  );
  const switchTrial = (enabled: boolean) =>
    operator.query(
      `UPDATE matrimony.agencies SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{trial}', $2::jsonb) WHERE id = $1`,
      [agencyId, JSON.stringify({ enabled })],
    );
  const picks = async () =>
    (
      await operator.query<{
        slot: number;
        candidate_profile_id: string;
        picked_by: string | null;
      }>(
        'SELECT slot, candidate_profile_id, picked_by FROM matrimony.trial_picks WHERE client_profile_id=$1 ORDER BY slot',
        [client.id],
      )
    ).rows;

  await t.test(
    'off when the admin switches it off, and before the biodata is sent: nothing is picked',
    async () => {
      const status = (value: string) =>
        operator.query('UPDATE matrimony.member_profiles SET status=$2 WHERE id=$1', [
          client.id,
          value,
        ]);
      await status('draft');
      assert.equal((await service.member(member)).trial.enabled, true, 'on by default');
      await switchTrial(false);
      assert.deepEqual((await service.member(member)).trial, {
        enabled: false,
        open: false,
        cards: [],
        locked: [],
        more: null,
      });
      await switchTrial(true);
      const draft = (await service.member(member)).trial;
      assert.equal(draft.enabled, true);
      assert.equal(draft.open, false);
      assert.equal((await picks()).length, 0);
      await status('active');
    },
  );

  await t.test(
    'before the identity check the three cards show, with every photo blurred',
    async () => {
      const { trial } = await service.member(member);
      assert.equal(trial.open, true);
      assert.deepEqual(
        trial.cards.map((card) => card.photo),
        ['blurred', 'blurred', 'blurred'],
      );
      await operator.query('DELETE FROM matrimony.trial_views WHERE viewer_profile_id=$1', [
        client.id,
      ]);
    },
  );

  await t.test(
    'a verified member sees three cards with a clear photo and public-card facts only',
    async () => {
      await operator.query(
        "UPDATE matrimony.member_profiles SET verified_at=now(), verified_by=$2, verified_checks=ARRAY['identity'] WHERE id=$1",
        [client.id, agent.accountId],
      );
      const { trial } = await service.member(member);
      assert.equal(trial.open, true);
      assert.equal(trial.cards.length, 3);
      for (const card of trial.cards)
        assert.deepEqual(Object.keys(card).sort(), [
          'ageBand',
          'countryCode',
          'districtCode',
          'educationCode',
          'photo',
          'professionCode',
          'religionCode',
          'slot',
          'verified',
          'wants',
        ]);
      const picked = new Set((await picks()).map((row) => row.candidate_profile_id));
      // The system picks only answers 1, 2 or not asked, with an approved photo, of the other gender.
      assert.deepEqual(picked, new Set([open.id, usual.id, notAsked.id]));
      assert.ok((await picks()).every((row) => row.picked_by === null));
      // Every photo is clear for a verified viewer (only answer 4 blurs, and the system never picks it).
      assert.deepEqual(
        trial.cards.map((card) => card.photo),
        ['clear', 'clear', 'clear'],
      );
      assert.ok(
        !picked.has(adviserOnly.id) && !picked.has(noPhoto.id) && !picked.has(sameGender.id),
      );
    },
  );

  await t.test('each read is logged once per person per day, counting repeats', async () => {
    await service.member(member);
    const views = await operator.query<{ times: number }>(
      'SELECT times FROM matrimony.trial_views WHERE viewer_profile_id=$1',
      [client.id],
    );
    assert.equal(views.rows.length, 3);
    assert.ok(views.rows.every((row) => row.times === 2));
  });

  await t.test(
    'the adviser swaps a card by member code, never to an answer-3 person, and it is recorded',
    async () => {
      const result = await service.setPick(
        agent,
        client.id,
        1,
        { memberCode: noPhoto.code },
        'corr-1',
      );
      assert.equal(result.picks.find((pick) => pick.slot === 1)?.candidateId, noPhoto.id);
      assert.equal(result.picks.find((pick) => pick.slot === 1)?.pickedBy?.id, agent.accountId);
      assert.equal(result.picks.find((pick) => pick.slot === 2)?.viewedDays, 1);
      const events = await operator.query(
        "SELECT 1 FROM matrimony.event_outbox WHERE agency_id=$1 AND event->>'subjectId'=$2 AND event->>'type'='trial.pick_changed'",
        [agencyId, client.id],
      );
      assert.equal(events.rows.length, 1);
      await assert.rejects(
        service.setPick(agent, client.id, 2, { candidateId: noPhoto.id }, 'corr-2'),
        { status: 409, code: 'TRIAL_PICK_TAKEN' },
      );
      // Answers 3 and 4 are only counted: not even the adviser puts them on a card.
      await assert.rejects(
        service.setPick(agent, client.id, 2, { memberCode: adviserOnly.code }, 'corr-5'),
        { status: 422, code: 'CANDIDATE_NOT_ELIGIBLE' },
      );
      await assert.rejects(
        service.setPick(agent, client.id, 2, { candidateId: sameGender.id }, 'corr-3'),
        { status: 422, code: 'CANDIDATE_NOT_ELIGIBLE' },
      );
      // The adviser may choose someone without a photo; the card says so.
      assert.equal((await service.member(member)).trial.cards[0]?.photo, 'none');
    },
  );

  await t.test('a picked person who leaves the search is replaced by the system', async () => {
    await operator.query("UPDATE matrimony.member_profiles SET status='paused' WHERE id=$1", [
      usual.id,
    ]);
    const extra = await profile({ gender: 'female', visibility: 2 });
    await service.member(member);
    const now = await picks();
    assert.equal(now.length, 3);
    assert.ok(!now.some((row) => row.candidate_profile_id === usual.id));
    // The swap freed "open" (answer 1), which ranks before "extra" (answer 2).
    assert.ok(now.some((row) => row.candidate_profile_id === open.id && row.picked_by === null));
    assert.ok(!now.some((row) => row.candidate_profile_id === extra.id));
  });

  await t.test('another agent cannot read or change this client', async () => {
    await assert.rejects(service.staff(otherAgent, client.id), {
      status: 404,
      code: 'PROFILE_NOT_FOUND',
    });
  });

  await t.test(
    'rows are invisible to another agency and the runtime cannot delete them',
    async () => {
      const seen = await db.transaction(elsewhere, async (tx) => {
        const a = await tx.query('SELECT count(*)::int AS n FROM matrimony.trial_picks');
        const b = await tx.query('SELECT count(*)::int AS n FROM matrimony.trial_views');
        return [a.rows[0].n, b.rows[0].n];
      });
      assert.deepEqual(seen, [0, 0]);
      await assert.rejects(
        db.transaction(agencyId, (tx) =>
          tx.query('DELETE FROM matrimony.trial_picks WHERE client_profile_id=$1', [client.id]),
        ),
        { code: '42501' },
      );
      await assert.rejects(
        db.transaction(agencyId, (tx) =>
          tx.query('UPDATE matrimony.trial_views SET viewer_profile_id=$1', [open.id]),
        ),
        { code: '42501' },
      );
    },
  );

  await t.test(
    'the database refuses one person twice and the client on their own card',
    async () => {
      const [first] = await picks();
      await assert.rejects(
        operator.query(
          'UPDATE matrimony.trial_picks SET candidate_profile_id=$2 WHERE client_profile_id=$1 AND slot<>$3 AND slot=(SELECT min(slot) FROM matrimony.trial_picks WHERE client_profile_id=$1 AND slot<>$3)',
          [client.id, first!.candidate_profile_id, first!.slot],
        ),
        { code: '23505' },
      );
      await assert.rejects(
        operator.query(
          'UPDATE matrimony.trial_picks SET candidate_profile_id=$1 WHERE client_profile_id=$1 AND slot=1',
          [client.id],
        ),
        { code: '23514' },
      );
    },
  );

  // Brief WP10: a member who is not activated must not get anything beyond the three trial cards, asked for directly
  // against the services (the same calls the routes make), not only through the page. Everything else a member can
  // read hangs on profiles staff released into their window, and staff cannot release before the member is ready.
  const events = new EventRepository();
  const matches = new MatchService(
    new MatchDbService(db, new MatchRepository(), new CandidateRepository()),
  );
  const connections = new ConnectionService(
    new ConnectionDbService(
      db,
      new ConnectionRepository(),
      new MatchRepository(),
      new CandidateRepository(),
      events,
    ),
  );
  const candidates = new CandidateService(
    new CandidateDbService(db, new CandidateRepository(), events),
    pino({ level: 'silent' }),
  );
  const chats = new ChatService(new ChatDbService(db, new ChatRepository(), events));

  await t.test(
    'a trial-open member reaches no full profile, photo, proposal or chat, and staff cannot open the window',
    async () => {
      assert.equal((await service.member(member)).trial.open, true, 'the trial is open now');
      const picked = (await picks()).map((row) => row.candidate_profile_id);
      assert.equal(picked.length, 3);
      assert.deepEqual(
        (await matches.page(member, matchQuerySchema.parse({ limit: 50 }))).items,
        [],
        'no match list before activation',
      );
      for (const id of picked) {
        await assert.rejects(matches.detail(member, id), {
          status: 404,
          code: 'PROFILE_NOT_FOUND',
        });
        await assert.rejects(matches.photoKey(member, id), {
          status: 404,
          code: 'PHOTO_NOT_FOUND',
        });
        await assert.rejects(connections.send(member, id, 'corr-x'), {
          status: 404,
          code: 'PROFILE_NOT_FOUND',
        });
      }
      assert.deepEqual(
        (await chats.list(member)).items,
        [],
        'no chat without an accepted proposal',
      );
      await assert.rejects(
        candidates.release(agent, client.id, { candidateIds: [picked[0]!] }, 'corr-y'),
        { status: 409, code: 'MATCHING_NOT_READY' },
      );
      const released = await operator.query(
        `SELECT count(*)::int AS n FROM matrimony.client_candidates WHERE client_profile_id=$1 AND state='released'`,
        [client.id],
      );
      assert.equal(released.rows[0].n, 0);
    },
  );

  await t.test(
    'activation keeps the same trial cards available to the member and the adviser',
    async () => {
      // The three picks stay after activation, unless the agency switches trial off.
      const before = await service.member(member);
      assert.equal(before.trial.open, true);
      assert.equal(before.trial.cards.length, 3);
      await operator.query(
        "UPDATE matrimony.member_profiles SET matching_override_at=now(), matching_override_reason='integration test' WHERE id=$1",
        [client.id],
      );
      assert.deepEqual(await service.member(member), before);
      assert.equal((await service.staff(agent, client.id)).open, true);
      await switchTrial(false);
      assert.deepEqual(await service.member(member), {
        trial: { enabled: false, open: false, cards: [], locked: [], more: null },
        lockedPhotoKeys: [],
      });
      assert.equal((await service.staff(agent, client.id)).open, false);
      await assert.rejects(
        service.setPick(agent, client.id, 1, { candidateId: open.id }, 'corr-4'),
        {
          status: 409,
          code: 'TRIAL_OFF',
        },
      );
    },
  );

  await t.test(
    'once activated and released, the same profile opens: the refusals above came from the gate',
    async () => {
      const [first] = (await picks()).map((row) => row.candidate_profile_id);
      // The person shown must be ready for matching too (13 November 2026 rule).
      await operator.query(
        "UPDATE matrimony.member_profiles SET matching_override_at=now(), matching_override_reason='integration test' WHERE id=$1",
        [first],
      );
      await candidates.generate(agent, client.id);
      await candidates.release(agent, client.id, { candidateIds: [first!] }, 'corr-z');
      const detail = await matches.detail(member, first!);
      assert.equal(detail.profile.candidateId, first);
      // A released profile shows the full biodata (15 December 2026); contact stays closed until accepted.
      assert.notEqual(detail.details, null, 'released: the full biodata opens');
      assert.equal(detail.contact, null);
    },
  );
});
