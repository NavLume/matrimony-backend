import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSettings, settingsInputSchema } from '../src/bo/agency-settings.js';
import { profileInputSchema, type ProfileData } from '../src/bo/profile.js';
import type { ProfileRecord } from '../src/bo/profile-state.js';
import {
  fillSlots,
  rankForTrial,
  systemMayPick,
  trialPhoto,
  trialPickSchema,
  trialSlotSchema,
  type TrialPerson,
  type TrialPickRow,
  type TrialPoolEntry,
  type TrialSlot,
} from '../src/bo/trial.js';
import type { WorkflowEvent } from '../src/bo/event.js';
import type { JourneyStateFacts } from '../src/bo/journey.js';
import type { TrialUnit } from '../src/db/service/trial-db-service.js';
import { AppError } from '../src/exception/app-error.js';
import type { ProfileActor } from '../src/service/profile-service.js';
import { TrialService } from '../src/service/trial-service.js';

const today = new Date('2026-12-06T08:00:00Z');
const agencyId = '11111111-1111-4111-8111-111111111111';
const member: ProfileActor = { agencyId, accountId: 'member-account', role: 'member' };
const admin: ProfileActor = { agencyId, accountId: 'admin-account', role: 'admin' };
const otherAgent: ProfileActor = { agencyId, accountId: 'other-agent', role: 'agent' };
const CLIENT = 'client-profile';

const dataOf = (
  profile: Record<string, unknown>,
  preferences: Record<string, unknown> = {},
): ProfileData =>
  profileInputSchema(today).parse({ profile: { fullName: 'Someone', ...profile }, preferences });

const own = dataOf(
  { gender: 'male', dateOfBirth: '1995-01-01', religionCode: 'islam' },
  { religionCodes: ['islam'] },
);

const entry = (
  id: string,
  visibility: TrialPoolEntry['visibility'],
  more: Partial<TrialPoolEntry> = {},
  religionCode = 'islam',
): TrialPoolEntry => ({
  id,
  createdAt: '2026-11-01T00:00:00.000Z',
  data: dataOf({ gender: 'female', dateOfBirth: '1998-01-01', religionCode }),
  visibility,
  hasPhoto: true,
  verified: false,
  ...more,
});

// ---------------------------------------------------------------------------------------------
// The rules

await test('the system picks only people who agreed to be seen and have an approved photo', () => {
  assert.equal(systemMayPick(entry('a', 1)), true);
  assert.equal(systemMayPick(entry('b', 2)), true);
  assert.equal(systemMayPick(entry('c', null)), true, 'not asked counts as answer 2');
  assert.equal(systemMayPick(entry('d', 3)), false, 'only the adviser chooses answer 3');
  assert.equal(systemMayPick(entry('e', 4)), false);
  assert.equal(systemMayPick(entry('f', 1, { hasPhoto: false })), false);
});

await test('a clear fit comes first, then a photo that may be shown clearly, then the fit order', () => {
  const ranked = rankForTrial(
    own,
    [entry('miss', 1, {}, 'hinduism'), entry('blurred', 2), entry('clear', 1)],
    today,
  );
  assert.deepEqual(
    ranked.map((row) => row.id),
    ['clear', 'blurred', 'miss'],
  );
});

await test('a verified person comes before an unverified one of the same fit', () => {
  const ranked = rankForTrial(
    own,
    [entry('plain', 1), entry('checked', 1, { verified: true })],
    today,
  );
  assert.deepEqual(
    ranked.map((row) => row.id),
    ['checked', 'plain'],
  );
});

await test('empty slots are filled in order, never twice with one person, and kept picks stay', () => {
  const taken = new Map<TrialSlot, string>([[2, 'kept']]);
  const picks = fillSlots(taken, [
    entry('kept', 1),
    entry('private', 4),
    entry('first', 1),
    entry('second', 2),
    entry('third', 2),
  ]);
  assert.deepEqual(picks, [
    { slot: 1, candidateId: 'first' },
    { slot: 3, candidateId: 'second' },
  ]);
  assert.deepEqual(fillSlots(new Map(), []), [], 'nobody to pick: the cards stay empty');
});

await test('a photo is clear for a verified viewer unless the adviser chose answer 4', () => {
  for (const visibility of [1, 2, 3, null] as const)
    assert.equal(trialPhoto({ visibility, hasPhoto: true }, true), 'clear', String(visibility));
  assert.equal(trialPhoto({ visibility: 4, hasPhoto: true }, true), 'blurred');
  assert.equal(trialPhoto({ visibility: 1, hasPhoto: true }, false), 'blurred');
  assert.equal(trialPhoto({ visibility: 1, hasPhoto: false }, true), 'none');
});

await test('the adviser names a person by id or by member code, never both, and a slot is 1 to 3', () => {
  assert.equal(
    trialPickSchema.parse({ memberCode: ' m1234567 ' }).memberCode,
    'M1234567',
    'typed in any case',
  );
  assert.ok(trialPickSchema.parse({ candidateId: '22222222-2222-4222-8222-222222222222' }));
  for (const body of [
    {},
    { memberCode: 'M123' },
    { candidateId: 'x' },
    { candidateId: '22222222-2222-4222-8222-222222222222', memberCode: 'M1234567' },
    { memberCode: 'M1234567', extra: 1 },
  ])
    assert.equal(trialPickSchema.safeParse(body).success, false, JSON.stringify(body));
  assert.equal(trialSlotSchema.parse('2'), 2);
  for (const slot of ['0', '4', 'x']) assert.equal(trialSlotSchema.safeParse(slot).success, false);
});

await test('the trial is on unless the admin turns it off, and an older settings page keeps it', () => {
  assert.equal(parseSettings({}).trial.enabled, true, 'on by default (owner, 7 December 2026)');
  assert.equal(parseSettings({ trial: { enabled: 'yes' } }).trial.enabled, true);
  assert.equal(parseSettings({ trial: { enabled: true } }).trial.enabled, true);
  assert.equal(parseSettings({ trial: { enabled: false } }).trial.enabled, false);
  const base = {
    attention: { reviewDays: 2, unansweredDays: 5, noCandidatesDays: 3, noMeetingDays: 7 },
    messaging: { enabled: false, perMemberDaily: 3, dailyLimit: 300 },
    assignment: { mode: 'automatic' },
  };
  assert.equal(settingsInputSchema.parse(base).trial, undefined);
  assert.equal(settingsInputSchema.safeParse({ ...base, trial: { enabled: 1 } }).success, false);
});

// ---------------------------------------------------------------------------------------------
// The service, with an in-memory unit

const facts = (more: Partial<JourneyStateFacts> = {}): JourneyStateFacts => ({
  data: own,
  profileStatus: 'active',
  hasAccount: true,
  verified: true,
  override: false,
  verificationStatus: 'approved',
  beforeMatch: 3000,
  afterMatch: 7000,
  agreedTotal: true,
  paidBefore: 0,
  paidAfter: 0,
  pendingPayment: false,
  openBefore: 0,
  hasPublishedFile: false,
  fileStatus: null,
  hasPublishedPhoto: true,
  photoReview: null,
  visibility: 2,
  trialEnabled: true,
  hasReleased: false,
  hasConnection: false,
  hasMeeting: false,
  matched: false,
  ...more,
});

function world(options: { facts?: JourneyStateFacts; pool?: TrialPoolEntry[] } = {}) {
  const pool = options.pool ?? [
    entry('p1', 1),
    entry('p2', 2),
    entry('p3', 2),
    entry('p4', 1, {}, 'hinduism'),
    entry('p5', 3),
  ];
  const statuses = new Map(pool.map((row) => [row.id, 'active']));
  const picks = new Map<TrialSlot, { candidateId: string; by: string | null }>();
  const views: { viewedId: string; photo: string }[] = [];
  const events: WorkflowEvent[] = [];
  const released: { candidateId: string; by: string }[] = [];
  let ownStatus = 'active';
  const refused = new Set<string>();
  const client: ProfileRecord = {
    id: CLIENT,
    memberCode: 'M0000001',
    status: 'active',
    serviceMode: 'self_service',
    ownerId: member.accountId,
    assignedAgentId: 'own-agent',
    version: 1,
    currentDivisionCode: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    data: own,
  };
  const person = (row: TrialPoolEntry): TrialPerson => ({
    id: row.id,
    memberCode: `M${row.id.padStart(7, '0')}`,
    fullName: `Name of ${row.id}`,
    dateOfBirth: row.data.profile.dateOfBirth,
    highestDegreeCode: 'bachelors',
    visibility: row.visibility,
    status: statuses.get(row.id) ?? 'closed',
    gender: row.data.profile.gender,
    hasPhoto: row.hasPhoto,
    verified: row.verified,
  });
  const unit: TrialUnit = {
    pool: async () => pool.filter((row) => statuses.get(row.id) === 'active'),
    picks: async () =>
      [...picks.entries()]
        .sort(([a], [b]) => a - b)
        .map(([slot, pick]): TrialPickRow => ({
          slot,
          candidateId: pick.candidateId,
          pickedBy: pick.by ? { id: pick.by, name: 'Admin' } : null,
          pickedAt: '2026-12-06T08:00:00.000Z',
          live: statuses.get(pick.candidateId) === 'active',
        })),
    setPick: async (_agency, _client, slot, candidateId, by) => {
      picks.set(slot, { candidateId, by });
    },
    people: async (_agency, ids) =>
      pool.filter((row) => ids.includes(row.id)).map((row) => person(row)),
    details: async (_agency, ids) =>
      new Map(pool.filter((row) => ids.includes(row.id)).map((row) => [row.id, row.data])),
    byCode: async (_agency, code) =>
      pool.find((row) => person(row).memberCode === code)?.id ?? null,
    viewer: async () => ({ memberCode: 'M0000001', verified: true }),
    logViews: async (_agency, _viewer, rows) => {
      views.push(...rows);
    },
    viewedDays: async () => new Map([['p1', 2]]),
    photoKey: async (_agency, id) => `${agencyId}/${id}/photo.webp`,
    releaseToClient: async (_agency, _client, candidateId, by) => {
      if (refused.has(candidateId)) return 'refused';
      released.push({ candidateId, by });
      return 'released';
    },
    ownProfile: async () => ({ id: CLIENT, status: ownStatus }),
    lockClient: async () => client,
    fitPool: async () =>
      pool.map((row) => ({ ...client, id: row.id, data: row.data }) as ProfileRecord),
    stateFacts: async () => options.facts ?? facts(),
    appendEvent: async (event) => {
      events.push(event);
    },
  };
  const service = new TrialService({ inTransaction: (_agency, work) => work(unit) }, () => today);
  return {
    service,
    picks,
    views,
    events,
    statuses,
    released,
    refused,
    ownStatus: (status: string) => (ownStatus = status),
  };
}

const rejects = (status: number, code: string) => (error: unknown) =>
  error instanceof AppError && error.status === status && error.code === code;

await test('a member sees nothing while the trial is off, before the biodata is sent, or before preferences', async () => {
  const off = world({ facts: facts({ trialEnabled: false }) });
  assert.deepEqual(await off.service.member(member), {
    trial: { enabled: false, open: false, cards: [], locked: [], more: null },
    lockedPhotoKeys: [],
  });
  const draft = world({ facts: facts({ verified: false, profileStatus: 'draft' }) });
  assert.deepEqual((await draft.service.member(member)).trial, {
    enabled: true,
    open: false,
    cards: [],
    locked: [],
    more: null,
  });
  const noPreferences = world({ facts: facts({ data: dataOf({ gender: 'male' }) }) });
  assert.equal((await noPreferences.service.member(member)).trial.open, false);
  assert.equal(noPreferences.picks.size, 0, 'nothing is picked for a member who cannot see it');
  await assert.rejects(off.service.member(admin), rejects(403, 'FORBIDDEN'));
});

await test('the cards open before the identity check, with every photo blurred until then', async () => {
  const { service } = world({ facts: facts({ verified: false, profileStatus: 'pending_review' }) });
  const { trial } = await service.member(member);
  assert.equal(trial.cards.length, 3);
  assert.ok(trial.cards.every((card) => card.photo !== 'clear'));
  assert.ok(trial.cards.some((card) => card.photo === 'blurred'));
});

await test('the cards stay once the fee is paid', async () => {
  const paid = world({ facts: facts({ paidBefore: 3000 }) });
  assert.equal((await paid.service.member(member)).trial.cards.length, 3);
});

await test('an open trial shows three cards with public-card facts, a locked row, and records each view', async () => {
  const { service, views, picks } = world();
  const { trial, lockedPhotoKeys } = await service.member(member);
  assert.equal(trial.open, true);
  assert.deepEqual(
    trial.cards.map((card) => Object.keys(card).sort()),
    Array(3).fill([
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
    ]),
    'no name, member code, id or anything else of the person',
  );
  assert.deepEqual(
    trial.cards.map((card) => card.photo),
    ['clear', 'clear', 'clear'],
  );
  assert.deepEqual(trial.cards[0]!.ageBand, { min: 25, max: 29 });
  assert.deepEqual(
    [...picks.values()].map((pick) => pick.candidateId),
    ['p1', 'p2', 'p3'],
  );
  assert.equal(views.length, 3);
  // The locked row: the next fit the system may show (p4); p5 answered 3 and is never shown.
  assert.equal(trial.locked.length, 1);
  assert.equal(trial.locked[0]!.photo, null, 'the process makes the blurred picture');
  assert.equal('slot' in trial.locked[0]!, false);
  assert.deepEqual(lockedPhotoKeys, [`${agencyId}/p4/photo.webp`]);
  // p4 (a mismatch) and p5 (answer 3) still fit-count only where they fit: p5 fits, p4 does not.
  assert.deepEqual(trial.more, { count: null, few: true });
  // A second read keeps the same three and records the views again.
  await service.member(member);
  assert.deepEqual(
    [...picks.values()].map((pick) => pick.candidateId),
    ['p1', 'p2', 'p3'],
  );
  assert.equal(views.length, 6);
});

await test('a picked person who leaves the site is replaced by the system', async () => {
  const pool = [entry('p1', 1), entry('p2', 2), entry('p3', 2), entry('p6', 2)];
  const { service, statuses, picks } = world({ pool });
  await service.member(member);
  statuses.set('p2', 'matched');
  await service.member(member);
  assert.equal(picks.get(2)!.candidateId, 'p6');
});

await test('a card photo follows the same rule and is refused once the trial is closed', async () => {
  const { service } = world();
  await service.member(member);
  assert.deepEqual(await service.photoKey(member, 1), {
    storageKey: `${agencyId}/p1/photo.webp`,
    blurred: false,
    viewerCode: 'M0000001',
  });
  assert.equal((await service.photoKey(member, 2)).blurred, false);
  const closedTrial = world({ facts: facts({ verified: false }) });
  await assert.rejects(closedTrial.service.photoKey(member, 1), rejects(404, 'PHOTO_NOT_FOUND'));
});

await test('the adviser sees the picks with names and suggestions, and swaps a card at any time', async () => {
  const { service, picks, events } = world();
  const view = await service.staff(admin, CLIENT);
  assert.equal(view.picks.length, 3);
  assert.equal(view.picks[0]!.memberCode, 'M00000p1');
  assert.equal(view.picks[0]!.pickedBy, null, 'the system picked it');
  assert.equal(view.picks[0]!.viewedDays, 2);
  assert.deepEqual(
    view.suggestions.map((row) => row.candidateId),
    ['p4'],
    'a mismatch may be suggested, never someone who answered 3 or 4',
  );
  await assert.rejects(
    service.setPick(admin, CLIENT, 2, { memberCode: 'M00000p5' }, 'corr'),
    rejects(422, 'CANDIDATE_NOT_ELIGIBLE'),
    'answers 3 and 4 are only counted, not even the adviser shows them',
  );
  const after = await service.setPick(admin, CLIENT, 2, { memberCode: 'M00000p4' }, 'corr');
  assert.equal(picks.get(2)!.candidateId, 'p4');
  assert.equal(after.picks[1]!.pickedBy?.id, admin.accountId);
  assert.equal(events.at(-1)?.type, 'trial.pick_changed');
  // The same person again changes nothing and records nothing.
  await service.setPick(admin, CLIENT, 2, { memberCode: 'M00000p4' }, 'corr');
  assert.equal(events.length, 1);
  await assert.rejects(
    service.setPick(admin, CLIENT, 3, { memberCode: 'M00000p4' }, 'corr'),
    rejects(409, 'TRIAL_PICK_TAKEN'),
  );
  await assert.rejects(
    service.setPick(admin, CLIENT, 3, { memberCode: 'M9999999' }, 'corr'),
    rejects(404, 'CANDIDATE_NOT_FOUND'),
  );
});

await test('only staff who look after the client may see or swap, and only while the trial is on', async () => {
  const { service } = world();
  await assert.rejects(service.staff(otherAgent, CLIENT), rejects(404, 'PROFILE_NOT_FOUND'));
  await assert.rejects(
    service.setPick(otherAgent, CLIENT, 1, { memberCode: 'M00000p5' }, 'corr'),
    rejects(404, 'PROFILE_NOT_FOUND'),
  );
  await assert.rejects(service.staff(member, CLIENT), rejects(403, 'ROLE_FORBIDDEN'));
  const off = world({ facts: facts({ trialEnabled: false }) });
  assert.deepEqual(await off.service.staff(admin, CLIENT), {
    enabled: false,
    open: false,
    picks: [],
    suggestions: [],
  });
  await assert.rejects(
    off.service.setPick(admin, CLIENT, 1, { memberCode: 'M00000p5' }, 'corr'),
    rejects(409, 'TRIAL_OFF'),
  );
});

await test('a paid member opens a card: the person joins their window and the id comes back', async () => {
  const paid = world({ facts: facts({ paidBefore: 3000 }) });
  await paid.service.member(member);
  const opened = await paid.service.open(member, 2, 'test');
  const pick = (await paid.picks.get(2))!;
  assert.equal(opened.candidateId, pick.candidateId);
  assert.deepEqual(paid.released, [{ candidateId: pick.candidateId, by: member.accountId }]);
  assert.equal(paid.events.at(-1)?.type, 'candidates.released');
  paid.refused.add(paid.picks.get(1)!.candidateId);
  await assert.rejects(paid.service.open(member, 1, 'test'), rejects(409, 'PROFILE_NOT_AVAILABLE'));
});

await test('before the fee is paid a card cannot be opened, and staff cannot use the member route', async () => {
  const unpaid = world();
  await unpaid.service.member(member);
  await assert.rejects(unpaid.service.open(member, 1, 'test'), rejects(409, 'SEARCH_NOT_ACTIVE'));
  const draft = world({ facts: facts({ paidBefore: 3000 }) });
  await draft.service.member(member);
  draft.ownStatus('draft');
  await assert.rejects(draft.service.open(member, 1, 'test'), rejects(409, 'BIODATA_NOT_LIVE'));
  assert.deepEqual(draft.released, []);
  assert.deepEqual(unpaid.released, []);
  await assert.rejects(
    unpaid.service.open({ ...member, role: 'agent' }, 1, 'test'),
    rejects(403, 'FORBIDDEN'),
  );
});
