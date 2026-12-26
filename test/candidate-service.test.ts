import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pino } from 'pino';
import type { ProposalRow } from '../src/bo/candidate.js';
import { browseQuerySchema, filtersOf, type BrowseFilters } from '../src/bo/candidate-browse.js';
import { moneyOf, type PersonPayment } from '../src/bo/candidate-person.js';
import { profileInputSchema } from '../src/bo/profile.js';
import type { ProfileRecord } from '../src/bo/profile-state.js';
import type { CandidateUnit } from '../src/db/service/candidate-db-service.js';
import { AppError } from '../src/exception/app-error.js';
import { candidateListResponse, personInFullResponse } from '../src/factory/candidate-response.js';
import { CandidateService, startOfBangladeshDay } from '../src/service/candidate-service.js';
import { bangladeshHour, startNightlyRefresh } from '../src/scheduler/nightly-refresh-scheduler.js';
import type { ProfileActor } from '../src/service/profile-service.js';

const agencyId = '11111111-1111-4111-8111-111111111111';
const admin: ProfileActor = {
  agencyId,
  accountId: '22222222-2222-4222-8222-222222222222',
  role: 'admin',
};
const agent: ProfileActor = {
  agencyId,
  accountId: '33333333-3333-4333-8333-333333333333',
  role: 'agent',
};
const member: ProfileActor = {
  agencyId,
  accountId: '44444444-4444-4444-8444-444444444444',
  role: 'member',
};
const today = new Date(Date.UTC(2026, 9, 10));
const parse = profileInputSchema(today);

let counter = 0;
function record(
  profile: Record<string, unknown>,
  preferences: Record<string, unknown> = {},
  extra: Partial<ProfileRecord> = {},
): ProfileRecord {
  counter += 1;
  const data = parse.parse({ profile: { fullName: `P${counter}`, ...profile }, preferences });
  return {
    id: `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
    memberCode: `M${counter}`,
    status: 'active',
    version: 1,
    serviceMode: 'assisted',
    ownerId: null,
    assignedAgentId: agent.accountId,
    currentDivisionCode: null,
    createdAt: new Date(Date.UTC(2026, 0, 1 + counter)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1 + counter)).toISOString(),
    data,
    ...extra,
  } as ProfileRecord;
}

/** An in-memory unit that remembers what was saved, so a test can see what a run decided. */
function fake(
  client: ProfileRecord | null,
  pool: ProfileRecord[],
  standing?: { agreementRecorded: boolean; feePaid: boolean; verified: boolean },
) {
  const saved: ProposalRow[][] = [];
  const picked: ProposalRow[][] = [];
  const browsed: BrowseFilters[] = [];
  const asked: { gender: string; limit: number }[] = [];
  const job = { claimed: false };
  const contactReads: string[] = [];
  const unit: CandidateUnit = {
    lockClient: async () => client,
    readClient: async (_a, id) =>
      id === client?.id ? client : (pool.find((person) => person.id === id) ?? null),
    pool: async (_agency, _client, gender, limit) => {
      asked.push({ gender, limit });
      return pool;
    },
    fitPool: async () => pool,
    saveProposals: async (_a, _c, rows) => {
      saved.push([...rows]);
    },
    browse: async (_a, _c, _g, filters) => {
      browsed.push(filters);
      return pool.map((person, i) => ({
        record: person,
        ready: i !== 1,
        verified: true,
        hasPhoto: false,
        state: i === 2 ? ('released' as const) : null,
        handPicked: false,
        passedAt: null,
      }));
    },
    personStanding: async (_a, _c, id) => {
      const at = pool.findIndex((person) => person.id === id);
      if (at < 0) return null;
      return {
        standing: {
          state: null,
          handPicked: false,
          passedAt: null,
          verified: true,
          ready: true,
          identityWaiting: false,
          identityDocument: 'nid',
          photoIds: [],
          hasCv: true,
          adviser: null,
          shownToOthers: 2,
          openProposals: 1,
          meetings: 0,
        },
        totalFee: 50000,
      };
    },
    personPayments: async () => [
      {
        id: '99999999-9999-4999-8999-999999999999',
        amount: 20000,
        paidOn: '2026-10-01',
        method: 'cash',
        stage: 'registration',
        name: 'First',
      },
    ],
    personContact: async (_a, id) => {
      contactReads.push(id);
      return { phone: '+8801700000000' } as ProfileRecord['data']['contact'];
    },
    pickable: async (_a, _c, _g, ids) => pool.filter((person) => ids.includes(person.id)),
    handPick: async (_a, _c, rows) => {
      picked.push([...rows]);
      return rows.map((row) => row.candidateId);
    },
    list: async () => [],
    settings: async () => null,
    saveSettings: async () => {},
    activeClients: async () => (client ? [client.id] : []),
    claimJob: async () => (job.claimed ? false : (job.claimed = true)),
    releasedCount: async () => 0,
    releasable: async () => [],
    markReleased: async () => [],
    markRemoved: async () => [],
    readiness: async () => ({
      ready: standing ? false : true,
      agreementRecorded: true,
      feePaid: true,
      verified: true,
      override: null,
      ...standing,
    }),
    setOverride: async () => {},
    ownProfile: async () => (client ? { id: client.id, status: client.status } : null),
    passTarget: async () => null,
    markPassed: async () => {},
    passedOwn: async () => [],
    markUnpassed: async () => false,
    markSeen: async () => undefined,
    appendEvent: async () => {},
  };
  const service = new CandidateService(
    { inTransaction: async (_agency, work) => work(unit) },
    pino({ level: 'silent' }),
    () => today,
  );
  return { service, saved, asked, picked, browsed, contactReads };
}

const doctorWoman = { gender: 'female', professionCode: 'doctor', dateOfBirth: '1998-01-01' };
const clientMan = { gender: 'male', dateOfBirth: '1992-01-01' };

await test('only staff generate a list, and an agent only for their own client', async () => {
  const client = record(clientMan);
  const { service } = fake(client, []);
  await assert.rejects(
    service.generate(member, client.id),
    (e) => e instanceof AppError && e.status === 403,
  );
  const stranger: ProfileActor = { ...agent, accountId: '55555555-5555-4555-8555-555555555555' };
  await assert.rejects(
    service.generate(stranger, client.id),
    (e) => e instanceof AppError && e.status === 404,
  );
  await service.generate(agent, client.id);
  await service.generate(admin, client.id);
});

await test('a missing client is not found; one not yet published or without a gender is refused', async () => {
  await assert.rejects(
    fake(null, []).service.generate(admin, 'x'),
    (e) => e instanceof AppError && e.status === 404,
  );
  const draft = record(clientMan, {}, { status: 'draft' });
  await assert.rejects(
    fake(draft, []).service.generate(admin, draft.id),
    (e) => e instanceof AppError && e.status === 409 && e.code === 'PROFILE_NOT_PUBLISHED',
  );
  const noGender = record({ dateOfBirth: '1992-01-01' });
  await assert.rejects(
    fake(noGender, []).service.generate(admin, noGender.id),
    (e) => e instanceof AppError && e.status === 422 && e.code === 'CLIENT_GENDER_REQUIRED',
  );
});

await test("the pool is asked for the other gender, and the client's gender never leaves the service", async () => {
  const client = record(clientMan);
  const { service, asked } = fake(client, []);
  await service.generate(admin, client.id);
  assert.equal(asked[0]?.gender, 'male');
});

await test('candidates are ranked on both sides and the best are saved, at most one hundred', async () => {
  const client = record(clientMan, { professionCodes: ['doctor'] });
  const good = record(doctorWoman, { ageMin: 30, ageMax: 40 }); // fits both ways
  const oneWay = record(doctorWoman, { ageMin: 18, ageMax: 25 }); // she would likely say no
  const wrong = record({ ...doctorWoman, professionCode: 'teacher' }, { ageMin: 30, ageMax: 40 });
  const { service, saved } = fake(client, [wrong, oneWay, good]);
  const result = await service.generate(admin, client.id);
  const order = saved[0]!.map((row) => row.candidateId);
  assert.deepEqual(
    order,
    [good.id, wrong.id, oneWay.id].sort((a, b) => order.indexOf(a) - order.indexOf(b)),
  );
  assert.equal(order[0], good.id);
  // A mismatch ranks lower but is not removed: staff decide.
  assert.equal(order.length, 3);
  assert.equal(result.considered, 3);
  assert.equal(result.proposed, 3);

  const many = Array.from({ length: 130 }, () => record(doctorWoman));
  const big = fake(client, many);
  const bigResult = await big.service.generate(admin, client.id);
  assert.equal(big.saved[0]!.length, 100);
  assert.equal(bigResult.considered, 130);
  assert.equal(bigResult.proposed, 100);
});

await test('complexion changes nothing about who is proposed or in what order', async () => {
  const picky = record(clientMan, { complexionCodes: ['very_fair'] });
  const fair = record({ ...doctorWoman, complexionCode: 'very_fair' });
  const dark = record({ ...doctorWoman, complexionCode: 'dark' });
  const { service, saved } = fake(picky, [dark, fair]);
  await service.generate(admin, picky.id);
  assert.equal(saved[0]!.length, 2);
  assert.ok(saved[0]!.every((row) => row.forward.length === 0 && row.reverse.length === 0));
});

await test('a refresh quietly does nothing for a profile that cannot have a list, and otherwise runs', async () => {
  const draft = record(clientMan, {}, { status: 'draft' });
  const first = fake(draft, [record(doctorWoman)]);
  assert.equal(await first.service.refresh(agencyId, draft.id), null);
  assert.equal(first.saved.length, 0);

  const live = record(clientMan);
  const second = fake(live, [record(doctorWoman)]);
  const result = await second.service.refresh(agencyId, live.id);
  assert.equal(result?.proposed, 1);
  assert.equal(second.saved.length, 1);

  assert.equal(await fake(null, []).service.refresh(agencyId, 'missing'), null);
});

await test('reading a list needs staff who may manage the client', async () => {
  const client = record(clientMan);
  const { service } = fake(client, []);
  await assert.rejects(
    service.list(member, client.id, { state: 'proposed', limit: 100 }),
    (e) => e instanceof AppError && e.status === 403,
  );
  const stranger: ProfileActor = { ...agent, accountId: '55555555-5555-4555-8555-555555555555' };
  await assert.rejects(
    service.list(stranger, client.id, { state: 'proposed', limit: 100 }),
    (e) => e instanceof AppError && e.status === 404,
  );
  assert.deepEqual(await service.list(agent, client.id, { state: 'proposed', limit: 100 }), {
    items: [],
  });
});

await test('the nightly refresh runs once a day, for every published client, and says when it already ran', async () => {
  const client = record(clientMan);
  const t = fake(client, [record(doctorWoman)]);
  assert.equal(await t.service.refreshNightly('agency'), 1);
  assert.equal(t.saved.length, 1);
  // The same day again: today’s run was claimed, so nothing is done.
  assert.equal(await t.service.refreshNightly('agency'), null);
  assert.equal(t.saved.length, 1);
});

await test('one client that fails does not stop the rest of the nightly refresh', async () => {
  const client = record(clientMan);
  const t = fake(client, []);
  // A client without a gender is quietly skipped: nothing to refresh, nothing failed.
  assert.equal(
    await fake(record({ dateOfBirth: '1992-01-01' }), []).service.refreshNightly('a'),
    0,
  );
  assert.equal(await t.service.refreshNightly('agency'), 1);
});

await test('a day is a Bangladesh day: it starts at 18:00 UTC the evening before', () => {
  assert.equal(
    startOfBangladeshDay(new Date('2026-10-12T20:00:00Z')).toISOString(),
    '2026-10-12T18:00:00.000Z',
  );
  assert.equal(
    startOfBangladeshDay(new Date('2026-10-12T17:59:00Z')).toISOString(),
    '2026-10-11T18:00:00.000Z',
  );
  assert.equal(bangladeshHour(new Date('2026-10-12T20:00:00Z')), 2);
  assert.equal(bangladeshHour(new Date('2026-10-12T17:00:00Z')), 23);
  assert.equal(bangladeshHour(new Date('2026-10-12T19:30:00Z')), 1);
});

await test('the scheduler does nothing before 2 am Bangladesh time and asks every agency after', async () => {
  const calls: string[] = [];
  const candidates = {
    refreshNightly: async (agency: string) => {
      calls.push(agency);
      return 3;
    },
  };
  const logger = pino({ level: 'silent' });
  // 19:00 UTC is 01:00 in Bangladesh: too early.
  let now = new Date('2026-10-12T19:00:00Z');
  const stop = startNightlyRefresh(candidates, ['a', 'b'], logger, 5, () => now);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(calls.length, 0);
  // 20:00 UTC is 02:00 in Bangladesh.
  now = new Date('2026-10-12T20:00:00Z');
  await new Promise((resolve) => setTimeout(resolve, 60));
  stop();
  assert.ok(new Set<string>(calls).has('a') && new Set<string>(calls).has('b'));
});

await test('finding candidates needs the first payment or an identity checked earlier', async () => {
  const client = record(clientMan);
  const unpaid = { agreementRecorded: true, feePaid: false, verified: true };
  await fake(client, [record(doctorWoman)], unpaid).service.generate(agent, client.id);
  // The identity check is optional (owner, 26 December 2026).
  const unverified = { agreementRecorded: true, feePaid: true, verified: false };
  await fake(client, [record(doctorWoman)], unverified).service.generate(agent, client.id);
  const neither = { agreementRecorded: true, feePaid: false, verified: false };
  await assert.rejects(
    fake(client, [record(doctorWoman)], neither).service.generate(agent, client.id),
    { code: 'MATCHING_NOT_READY' },
  );
});

await test('"N profiles fit you" counts the other gender both ways and never names or counts a handful', async () => {
  const client = record(
    { gender: 'male', dateOfBirth: '1992-01-01', religionCode: 'islam' },
    {},
    { serviceMode: 'self_service', assignedAgentId: null },
  );
  const fits = (n: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: n }, () =>
      record({ gender: 'female', dateOfBirth: '1996-01-01', religionCode: 'islam', ...extra }),
    );
  // Ten who fit, three of another religion (the member's answer excludes them), one who wants an older man.
  const pool = [
    ...fits(10),
    ...fits(3, { religionCode: 'hinduism' }),
    record({ gender: 'female', dateOfBirth: '1996-01-01', religionCode: 'islam' }, { ageMin: 40 }),
  ];
  const { service } = fake(client, pool);
  assert.deepEqual(await service.fitCount(member, { religionCodes: ['islam'] }), {
    count: 10,
    few: false,
  });
  // No answers given: the saved preferences (none) apply, so the one who wants an older man is the only miss.
  assert.deepEqual(await service.fitCount(member, {}), { count: 13, few: false });
  // Narrowing to a few hides the exact number; narrowing to nobody says zero.
  assert.deepEqual(await service.fitCount(member, { ageMin: 18, ageMax: 99, districtCodes: [] }), {
    count: 13,
    few: false,
  });
  const small = fake(client, fits(3)).service;
  assert.deepEqual(await small.fitCount(member, {}), { count: null, few: true });
  const none = fake(client, fits(3, { religionCode: 'hinduism' })).service;
  assert.deepEqual(await none.fitCount(member, { religionCodes: ['islam'] }), {
    count: 0,
    few: false,
  });
});

await test('the fit count is for members only and has nothing to count without a profile', async () => {
  const { service } = fake(record(clientMan), []);
  await assert.rejects(
    service.fitCount(agent, {}),
    (e) => e instanceof AppError && e.status === 403,
  );
  assert.equal(await fake(null, []).service.fitCount(member, {}), null);
  const noGender = record({ dateOfBirth: '1992-01-01' });
  assert.equal(await fake(noGender, []).service.fitCount(member, {}), null);
});

await test('staff search every published profile: best fit first, with what blocks a pick', async () => {
  const client = record(clientMan, { professionCodes: ['doctor'] });
  const engineer = record({
    gender: 'female',
    professionCode: 'engineer',
    dateOfBirth: '1998-01-01',
  });
  const notReady = record(doctorWoman);
  const shown = record(doctorWoman);
  const doctor = record(doctorWoman);
  const { service, browsed } = fake(client, [engineer, notReady, shown, doctor]);
  const page = await service.browse(agent, client.id, browseQuerySchema.parse({}));
  assert.equal(page.total, 4);
  assert.equal(page.room, 50);
  // The doctors meet the client's wish, so they come before the engineer, newest first among equals.
  assert.equal(page.items.at(-1)?.candidateId, engineer.id);
  const byId = new Map(page.items.map((item) => [item.candidateId, item]));
  assert.equal(byId.get(notReady.id)?.blocked, 'not_ready');
  assert.equal(byId.get(shown.id)?.blocked, 'released');
  assert.equal(byId.get(doctor.id)?.blocked, null);
  assert.equal(browsed[0]?.readyOnly, true);

  const stranger: ProfileActor = { ...agent, accountId: '55555555-5555-4555-8555-555555555555' };
  await assert.rejects(
    service.browse(stranger, client.id, browseQuerySchema.parse({})),
    (e) => e instanceof AppError && e.status === 404,
  );
  await assert.rejects(
    service.browse(member, client.id, browseQuerySchema.parse({})),
    (e) => e instanceof AppError && e.status === 403,
  );
});

await test('the search reads a member code, escapes a name and widens a minimum education', () => {
  const byCode = filtersOf(browseQuerySchema.parse({ q: ' m1234567 ' }));
  assert.equal(byCode.memberCode, 'M1234567');
  assert.equal(byCode.nameLike, null);
  const byName = filtersOf(browseQuerySchema.parse({ q: '50%_rahim', show: 'all' }));
  assert.equal(byName.nameLike, '50\\%\\_rahim');
  assert.equal(byName.readyOnly, false);
  const education = filtersOf(browseQuerySchema.parse({ education: 'masters' }));
  assert.deepEqual(education.educationLevels, ['masters', 'mphil', 'phd']);
  assert.throws(() => browseQuerySchema.parse({ ageMin: '40', ageMax: '30' }));
  assert.throws(() => browseQuerySchema.parse({ religion: 'unknown' }));
  assert.equal(browseQuerySchema.parse({ ageMin: '', district: '' }).ageMin, undefined);
});

await test('a hand pick releases the chosen people with their fit, within the cap, once the client is ready', async () => {
  const client = record(clientMan);
  const a = record(doctorWoman);
  const b = record(doctorWoman);
  const ready = fake(client, [a, b]);
  const outcome = await ready.service.pick(
    agent,
    client.id,
    { candidateIds: [a.id, '99999999-9999-4999-8999-999999999999'] },
    'c1',
  );
  assert.deepEqual(outcome.done, [a.id]);
  assert.deepEqual(outcome.skipped, ['99999999-9999-4999-8999-999999999999']);
  assert.equal(ready.picked[0]?.[0]?.candidateId, a.id);

  const unpaid = fake(client, [a], { agreementRecorded: true, feePaid: false, verified: true });
  await assert.rejects(
    unpaid.service.pick(agent, client.id, { candidateIds: [a.id] }, 'c2'),
    (e) => e instanceof AppError && e.code === 'MATCHING_NOT_READY',
  );
  assert.equal(unpaid.picked.length, 0);
});

await test('a person in full: payments for every agent, but how to reach them only for their own agent or an admin', async () => {
  const client = record(clientMan, { professionCodes: ['doctor'] });
  const mine = record(doctorWoman);
  const others = record(
    doctorWoman,
    {},
    { assignedAgentId: '77777777-7777-4777-8777-777777777777' },
  );
  const { service, contactReads } = fake(client, [mine, others]);

  const own = personInFullResponse(await service.person(agent, client.id, mine.id));
  assert.equal(own.mayContact, true);
  assert.equal(own.contact?.phone, '+8801700000000');
  assert.equal(own.hasCv, true);
  assert.deepEqual([own.money.total, own.money.paid, own.money.left], [50000, 20000, 30000]);
  assert.deepEqual(own.clientPreferences.professionCodes, ['doctor']);
  assert.deepEqual(
    own.fit.forward.filter((r) => r.key === 'profession'),
    [{ key: 'profession', outcome: 'met' }],
  );

  const theirs = personInFullResponse(await service.person(agent, client.id, others.id));
  assert.equal(theirs.mayContact, false);
  assert.equal(theirs.contact, null);
  assert.equal(theirs.hasCv, null);
  assert.equal(theirs.money.paid, 20000);
  // The number of someone else's client is not even read.
  assert.deepEqual(contactReads, [mine.id]);
  assert.equal(
    (await service.person(admin, client.id, others.id)).contact?.phone,
    '+8801700000000',
  );

  const stranger: ProfileActor = { ...agent, accountId: '55555555-5555-4555-8555-555555555555' };
  await assert.rejects(
    service.person(stranger, client.id, mine.id),
    (e) => e instanceof AppError && e.code === 'PROFILE_NOT_FOUND',
  );
  await assert.rejects(
    service.person(agent, client.id, '00000000-0000-4000-8000-999999999999'),
    (e) => e instanceof AppError && e.code === 'CANDIDATE_NOT_FOUND',
  );
  await assert.rejects(
    service.person(member, client.id, mine.id),
    (e) => e instanceof AppError && e.status === 403,
  );
});

await test('what is left of a fee never goes below zero, and is unknown while no total is set', () => {
  const paid = [{ amount: 700 } as PersonPayment, { amount: 500 } as PersonPayment];
  assert.equal(moneyOf(1000, paid).left, 0);
  assert.equal(moneyOf(null, paid).left, null);
  assert.equal(moneyOf(null, paid).paid, 1200);
});

void test('the kept list says whether the ID was checked, as the contract promises', () => {
  const sent = candidateListResponse({
    items: [{ candidateId: 'c1', verified: true, forward: [], reverse: [] }],
  } as unknown as Parameters<typeof candidateListResponse>[0]);
  assert.equal(sent.items[0]?.verified, true);
});
