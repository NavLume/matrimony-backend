import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { NEWER_FIELDS, profileInputSchema } from '../src/bo/profile.js';
import {
  CONTACT_COLUMNS,
  PREFERENCE_COLUMNS,
  PROFILE_COLUMNS,
} from '../src/db/raw/query/profile-columns.js';
import { AppError } from '../src/exception/app-error.js';
import { ProfileService, type ProfileActor } from '../src/service/profile-service.js';
import { agency, otherAgency } from './fixtures.js';
import { FakeStore } from './fake-profile-store.js';

const schema = profileInputSchema(new Date(Date.UTC(2026, 9, 6)));
const parse = (input: unknown) => schema.parse(input);

const completeProfile = {
  fullName: 'Rahim Uddin',
  dateOfBirth: '1996-05-12',
  gender: 'male',
  maritalStatus: 'never_married',
  heightCm: 172,
  religionCode: 'islam',
  currentDistrictCode: 'dhaka',
  highestDegreeCode: 'bachelors',
  occupationCode: 'salaried',
};
const completeInput = (version?: number, profile: Record<string, unknown> = {}, contact = {}) =>
  parse({
    version,
    profile: { ...completeProfile, ...profile },
    contact: { phone: '+8801712345678', ...contact },
  });

function setup(memberCode?: () => string) {
  const store = new FakeStore();
  const service = new ProfileService(store.db, () => new Date('2026-10-06T10:00:00Z'), memberCode);
  const member: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'member' };
  return { store, service, member };
}

const rejects = (promise: Promise<unknown>, status: number, code: string) =>
  assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AppError, 'an AppError');
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });

await test('a member with no profile sees nothing yet', async () => {
  const { service, member } = setup();
  assert.deepEqual(await service.get(member), {
    profile: null,
    pendingReview: null,
    lastDecision: null,
  });
});

await test('agents and admins have no profile of their own and are refused everywhere', async () => {
  const { service, member } = setup();
  for (const role of ['agent', 'admin'] as const) {
    const actor = { ...member, role };
    await rejects(service.get(actor), 403, 'ROLE_FORBIDDEN');
    await rejects(service.save(actor, completeInput()), 403, 'ROLE_FORBIDDEN');
    await rejects(service.submit(actor, 1, 'c'), 403, 'ROLE_FORBIDDEN');
    await rejects(service.requestEdit(actor, completeInput(1), 'c'), 403, 'ROLE_FORBIDDEN');
    await rejects(service.cancelPending(actor, 'c'), 403, 'ROLE_FORBIDDEN');
  }
});

await test('the first save creates a draft owned by the member, with a member code', async () => {
  const { service, member, store } = setup();
  const state = await service.save(member, parse({ profile: { fullName: 'Rahim' } }));
  assert.equal(state.profile?.status, 'draft');
  assert.equal(state.profile?.version, 1);
  assert.match(state.profile!.memberCode, /^M\d{7}$|^M[0-9a-f-]{7}$/);
  assert.equal(state.profile?.data.profile.fullName, 'Rahim');
  assert.equal(store.profiles.size, 1);
  assert.equal(state.pendingReview, null);
});

await test('later saves need the current version and raise it', async () => {
  const { service, member } = setup();
  const first = await service.save(member, parse({ profile: { fullName: 'Rahim' } }));
  const second = await service.save(
    member,
    parse({ version: first.profile!.version, profile: { fullName: 'Rahim U' } }),
  );
  assert.equal(second.profile?.version, 2);
  assert.equal(second.profile?.data.profile.fullName, 'Rahim U');

  // A stale or missing version means another tab got there first.
  await rejects(
    service.save(member, parse({ version: 1, profile: { fullName: 'Stale' } })),
    409,
    'PROFILE_VERSION_CONFLICT',
  );
  await rejects(
    service.save(member, parse({ profile: { fullName: 'No version' } })),
    409,
    'PROFILE_VERSION_CONFLICT',
  );
  assert.equal((await service.get(member)).profile?.data.profile.fullName, 'Rahim U');
});

await test('a first save that claims a version refers to a profile that does not exist', async () => {
  const { service, member, store } = setup();
  await rejects(
    service.save(member, parse({ version: 3, profile: { fullName: 'X' } })),
    409,
    'PROFILE_VERSION_CONFLICT',
  );
  assert.equal(store.profiles.size, 0);
});

await test('a member code that is already taken is replaced by a fresh one', async () => {
  const codes = ['M0000001', 'M0000001', 'M0000002'];
  const { service, member, store } = setup(() => codes.shift()!);
  store.takenCodes.add('M0000001');
  const state = await service.save(member, parse({ profile: { fullName: 'A' } }));
  assert.equal(state.profile?.memberCode, 'M0000002');
  assert.equal(store.createCalls, 3);
});

await test('it gives up cleanly when no free member code can be found', async () => {
  const { service, member, store } = setup(() => 'M0000001');
  store.takenCodes.add('M0000001');
  await rejects(
    service.save(member, parse({ profile: { fullName: 'A' } })),
    503,
    'MEMBER_CODE_UNAVAILABLE',
  );
  assert.equal(store.createCalls, 5);
  assert.equal(store.profiles.size, 0);
});

await test('two first saves at once end in a conflict for the loser, not a duplicate profile', async () => {
  const { service, member, store } = setup();
  store.raceOnNextCreate = true;
  await rejects(
    service.save(member, parse({ profile: { fullName: 'A' } })),
    409,
    'PROFILE_VERSION_CONFLICT',
  );
  assert.equal(store.profiles.size, 1);
});

await test('submitting an incomplete profile says exactly what is missing and changes nothing', async () => {
  const { service, member, store } = setup();
  const draft = await service.save(member, parse({ profile: { fullName: 'Rahim' } }));
  await assert.rejects(service.submit(member, draft.profile!.version, 'c'), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 422);
    assert.equal(error.code, 'PROFILE_INCOMPLETE');
    const fields = (error.details as { fields: { path: string; code: string }[] }).fields;
    assert.ok(fields.some((f) => f.path === 'contact.phone' && f.code === 'required'));
    assert.ok(!fields.some((f) => f.path === 'profile.fullName'));
    return true;
  });
  assert.equal((await service.get(member)).profile?.status, 'draft');
  assert.equal(store.reviews.length, 0);
  assert.equal(store.events.length, 0);
});

await test('submitting a complete draft locks it, records the review and an event together', async () => {
  const { service, member, store } = setup();
  const draft = await service.save(member, completeInput());
  const state = await service.submit(member, draft.profile!.version, 'req-1');

  assert.equal(state.profile?.status, 'pending_review');
  assert.equal(state.pendingReview?.kind, 'initial_submission');
  assert.equal(state.pendingReview?.baseProfileVersion, state.profile?.version);
  assert.equal(state.pendingReview?.proposedChanges !== null, true);

  assert.equal(store.events.length, 1);
  assert.equal(store.events[0]?.type, 'profile.submitted');
  assert.equal(store.events[0]?.actorId, member.accountId);
  assert.equal(store.events[0]?.subjectId, state.profile?.id);
  assert.equal(store.events[0]?.correlationId, 'req-1');
});

await test('a submitted profile cannot be changed or submitted again until the review ends', async () => {
  const { service, member, store } = setup();
  const draft = await service.save(member, completeInput());
  const pending = await service.submit(member, draft.profile!.version, 'c');
  const version = pending.profile!.version;

  await rejects(
    service.save(member, completeInput(version, { aboutMe: 'x' })),
    409,
    'PROFILE_LOCKED',
  );
  await rejects(service.submit(member, version, 'c'), 409, 'PROFILE_LOCKED');
  await rejects(
    service.requestEdit(member, completeInput(version, { aboutMe: 'x' }), 'c'),
    409,
    'PROFILE_LOCKED',
  );
  assert.equal(store.reviews.length, 1);
});

await test('submitting needs the current version', async () => {
  const { service, member } = setup();
  const draft = await service.save(member, completeInput());
  await rejects(
    service.submit(member, draft.profile!.version + 5, 'c'),
    409,
    'PROFILE_VERSION_CONFLICT',
  );
  assert.equal((await service.get(member)).profile?.status, 'draft');
});

await test('submitting with no profile at all is a not-found', async () => {
  const { service, member } = setup();
  await rejects(service.submit(member, 1, 'c'), 404, 'PROFILE_NOT_FOUND');
});

await test('withdrawing a first submission returns it to an editable draft', async () => {
  const { service, member, store } = setup();
  const draft = await service.save(member, completeInput());
  await service.submit(member, draft.profile!.version, 'c');

  const state = await service.cancelPending(member, 'req-2');
  assert.equal(state.profile?.status, 'draft');
  assert.equal(state.pendingReview, null);
  assert.equal(store.reviews[0]?.status, 'cancelled');
  assert.equal(store.events.at(-1)?.type, 'profile.review_cancelled');

  const edited = await service.save(
    member,
    completeInput(state.profile!.version, { aboutMe: 'Edited' }),
  );
  assert.equal(edited.profile?.data.profile.aboutMe, 'Edited');
});

await test('there is nothing to withdraw when nothing is waiting', async () => {
  const { service, member, store } = setup();
  await rejects(service.cancelPending(member, 'c'), 404, 'PROFILE_NOT_FOUND');
  await service.save(member, completeInput());
  await rejects(service.cancelPending(member, 'c'), 404, 'NO_PENDING_REVIEW');
  assert.equal(store.events.length, 0);
});

await test('a rejected profile shows the reviewer note, can be edited and sent again', async () => {
  const { service, member, store } = setup();
  const draft = await service.save(member, completeInput());
  await service.submit(member, draft.profile!.version, 'c');
  store.decide(member.accountId, 'rejected', 'Please add a clearer description.');

  const rejected = await service.get(member);
  assert.equal(rejected.profile?.status, 'rejected');
  assert.equal(rejected.lastDecision?.status, 'rejected');
  assert.equal(rejected.lastDecision?.reviewerNotes, 'Please add a clearer description.');
  assert.equal(rejected.pendingReview, null);

  const edited = await service.save(
    member,
    completeInput(rejected.profile!.version, { aboutMe: 'Better' }),
  );
  assert.equal(edited.profile?.status, 'draft');
  const again = await service.submit(member, edited.profile!.version, 'c2');
  assert.equal(again.profile?.status, 'pending_review');
  assert.equal(store.reviews.length, 2);
});

await test('a rejected profile can be resubmitted as it is', async () => {
  const { service, member, store } = setup();
  const draft = await service.save(member, completeInput());
  await service.submit(member, draft.profile!.version, 'c');
  store.decide(member.accountId, 'rejected');
  const rejected = await service.get(member);
  const again = await service.submit(member, rejected.profile!.version, 'c');
  assert.equal(again.profile?.status, 'pending_review');
});

async function published() {
  const ctx = setup();
  const draft = await ctx.service.save(ctx.member, completeInput());
  await ctx.service.submit(ctx.member, draft.profile!.version, 'c');
  ctx.store.decide(ctx.member.accountId, 'approved');
  const state = await ctx.service.get(ctx.member);
  assert.equal(state.profile?.status, 'active');
  return { ...ctx, version: state.profile!.version };
}

await test('a published profile is never edited directly', async () => {
  const { service, member, version } = await published();
  await rejects(
    service.save(member, completeInput(version, { aboutMe: 'x' })),
    409,
    'PROFILE_EDIT_REQUIRES_REVIEW',
  );
});

await test('a change to a published profile becomes a review request with only what differs', async () => {
  const { service, member, store, version } = await published();
  const state = await service.requestEdit(
    member,
    completeInput(version, { heightCm: 175, aboutMe: 'Hello' }, { email: 'a@example.com' }),
    'req-3',
  );

  assert.equal(state.pendingReview?.kind, 'field_update');
  assert.equal(state.pendingReview?.baseProfileVersion, version);
  assert.deepEqual(state.pendingReview?.proposedChanges, {
    profile: { heightCm: 175, aboutMe: 'Hello' },
    contact: { email: 'a@example.com' },
  });
  // The published content stays exactly as approved until the change is approved.
  assert.equal(state.profile?.data.profile.heightCm, 172);
  assert.equal(state.profile?.data.profile.aboutMe, null);
  assert.equal(state.profile?.status, 'active');
  assert.equal(store.events.at(-1)?.type, 'profile.edit_requested');
});

await test('only one change request can wait at a time, and an empty one is refused', async () => {
  const { service, member, version } = await published();
  await rejects(service.requestEdit(member, completeInput(version), 'c'), 422, 'NO_CHANGES');
  await service.requestEdit(member, completeInput(version, { aboutMe: 'One' }), 'c');
  await rejects(
    service.requestEdit(member, completeInput(version, { aboutMe: 'Two' }), 'c'),
    409,
    'PROFILE_LOCKED',
  );
});

await test('a change request cannot empty a required field or use an old version', async () => {
  const { service, member, version } = await published();
  const emptied = parse({
    version,
    profile: { ...completeProfile, religionCode: null },
    contact: { phone: '+8801712345678' },
  });
  await rejects(service.requestEdit(member, emptied, 'c'), 422, 'PROFILE_INCOMPLETE');
  await rejects(
    service.requestEdit(member, completeInput(version + 1, { aboutMe: 'x' }), 'c'),
    409,
    'PROFILE_VERSION_CONFLICT',
  );
});

await test('withdrawing a change request leaves the published profile active and untouched', async () => {
  const { service, member, store, version } = await published();
  await service.requestEdit(member, completeInput(version, { aboutMe: 'Hello' }), 'c');
  const state = await service.cancelPending(member, 'c');
  assert.equal(state.profile?.status, 'active');
  assert.equal(state.profile?.version, version);
  assert.equal(state.pendingReview, null);
  assert.equal(store.reviews.at(-1)?.status, 'cancelled');
});

await test('changes can only be requested for a published profile', async () => {
  const { service, member } = setup();
  const draft = await service.save(member, completeInput());
  await rejects(
    service.requestEdit(member, completeInput(draft.profile!.version, { aboutMe: 'x' }), 'c'),
    409,
    'PROFILE_STATE_INVALID',
  );

  const live = await published();
  for (const status of ['paused', 'matched', 'closed'] as const) {
    live.store.setStatus(live.member.accountId, status);
    await rejects(
      live.service.requestEdit(live.member, completeInput(live.version, { aboutMe: 'x' }), 'c'),
      409,
      'PROFILE_STATE_INVALID',
    );
    await rejects(
      live.service.save(live.member, completeInput(live.version, { aboutMe: 'x' })),
      409,
      'PROFILE_EDIT_REQUIRES_REVIEW',
    );
  }
});

await test('each member sees only their own profile, and agencies are kept apart', async () => {
  const { service, member, store } = setup();
  const other: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'member' };
  const elsewhere: ProfileActor = {
    agencyId: otherAgency,
    accountId: member.accountId,
    role: 'member',
  };

  await service.save(member, parse({ profile: { fullName: 'Mine' } }));
  await service.save(other, parse({ profile: { fullName: 'Theirs' } }));
  assert.equal((await service.get(member)).profile?.data.profile.fullName, 'Mine');
  assert.equal((await service.get(other)).profile?.data.profile.fullName, 'Theirs');
  assert.equal((await service.get(elsewhere)).profile, null);
  assert.equal(store.profiles.size, 2);
});

await test('a request without the siblings or the contact number keeps the saved ones, and an empty one clears them', async () => {
  const { service, member } = setup();
  const siblings = [
    {
      name: 'Rafi',
      kind: 'brother',
      occupation: 'Banker',
      maritalStatus: 'married',
      seniority: 'elder',
      education: 'MBA',
    },
    { name: ' ', kind: null, occupation: '', maritalStatus: null },
  ];
  const first = await service.save(
    member,
    parse({ profile: { fullName: 'A', siblings }, contact: { contactPhone: '+8801712345678' } }),
  );
  assert.deepEqual(first.profile?.data.profile.siblings, [siblings[0]]);

  // An older app sends the whole form without the two.
  const older = await service.save(
    member,
    parse({ version: first.profile?.version, profile: { fullName: 'B' } }),
  );
  assert.equal(older.profile?.data.profile.fullName, 'B');
  assert.deepEqual(older.profile?.data.profile.siblings, [siblings[0]]);
  assert.equal(older.profile?.data.contact.contactPhone, '+8801712345678');

  const cleared = await service.save(
    member,
    parse({
      version: older.profile?.version,
      profile: { fullName: 'B', siblings: [] },
      contact: { contactPhone: null },
    }),
  );
  assert.deepEqual(cleared.profile?.data.profile.siblings, []);
  assert.equal(cleared.profile?.data.contact.contactPhone, null);
});

await test('an older app that knows only the date keeps a year-only birth date, and changes it to a whole one', async () => {
  const { service, member } = setup();
  let version: number | undefined;
  const save = async (profile: Record<string, unknown>) => {
    const state = await service.save(
      member,
      parse({ version, profile: { fullName: 'A', ...profile } }),
    );
    version = state.profile?.version;
    const saved = state.profile?.data.profile;
    return [saved?.dateOfBirth, saved?.dateOfBirthPrecision];
  };
  assert.deepEqual(await save({ dateOfBirth: '1994-07-01', dateOfBirthPrecision: 'year' }), [
    '1994-07-01',
    'year',
  ]);
  assert.deepEqual(await save({ dateOfBirth: '1994-07-01' }), ['1994-07-01', 'year']);
  assert.deepEqual(await save({ dateOfBirth: '1994-10-05' }), ['1994-10-05', 'day']);
  assert.deepEqual(await save({ dateOfBirth: '1994-07-01', dateOfBirthPrecision: 'day' }), [
    '1994-07-01',
    'day',
  ]);
  assert.deepEqual(await save({ dateOfBirth: null }), [null, 'day']);

  // 20 or 21 by the year: enough for a bride. The older app then says groom, and the year still decides, although
  // the date it sends back would pass as a whole one.
  const wide = profileInputSchema();
  const limit = `${new Date().getUTCFullYear() - 21}-07-01`;
  version = (
    await service.save(
      member,
      wide.parse({
        version,
        profile: {
          fullName: 'A',
          gender: 'female',
          dateOfBirth: limit,
          dateOfBirthPrecision: 'year',
        },
      }),
    )
  ).profile?.version;
  const now = new Date();
  // Only before 31 December, and after 1 July, do the two answers differ.
  const lastDay = now.getUTCMonth() === 11 && now.getUTCDate() === 31;
  if (now.getUTCMonth() >= 6 && !lastDay)
    await assert.rejects(
      service.save(
        member,
        wide.parse({ version, profile: { fullName: 'A', gender: 'male', dateOfBirth: limit } }),
      ),
      (error: unknown) => error instanceof AppError && error.status === 400,
    );
});

await test('relatives and the other answers of a paper biodata are optional, kept when left out and cleared when empty', async () => {
  const { service, member } = setup();
  const uncle = {
    relation: 'paternal_uncle',
    name: 'Karim',
    occupation: 'Banker',
    deceased: true,
    count: null,
  };
  const aunts = {
    relation: 'maternal_aunt',
    name: null,
    occupation: null,
    deceased: false,
    count: 6,
  };
  const family = {
    fatherEducation: 'BSc',
    fatherLifeStatus: 'deceased',
    motherEducation: 'LLB',
    motherLifeStatus: 'living',
  };
  const contact = {
    presentAddress: 'Flat 1, Road 2',
    birthRegistrationNumber: '20011234567890123',
  };
  const first = await service.save(
    member,
    parse({
      profile: {
        fullName: 'A',
        ...family,
        // A row with only a relation says nothing and is dropped.
        relatives: [uncle, { relation: 'maternal_aunt', count: 6 }, { relation: 'other' }],
      },
      contact,
    }),
  );
  assert.deepEqual(first.profile?.data.profile.relatives, [uncle, aunts]);

  const older = await service.save(
    member,
    parse({ version: first.profile?.version, profile: { fullName: 'B' } }),
  );
  const kept = older.profile!.data;
  assert.deepEqual(kept.profile.relatives, [uncle, aunts]);
  for (const [key, value] of Object.entries(family))
    assert.equal((kept.profile as Record<string, unknown>)[key], value, key);
  for (const [key, value] of Object.entries(contact))
    assert.equal((kept.contact as Record<string, unknown>)[key], value, key);

  const cleared = await service.save(
    member,
    parse({
      version: older.profile?.version,
      profile: { fullName: 'B', relatives: [], fatherEducation: '', motherLifeStatus: null },
      contact: { presentAddress: '', birthRegistrationNumber: null },
    }),
  );
  assert.deepEqual(cleared.profile?.data.profile.relatives, []);
  assert.equal(cleared.profile?.data.profile.fatherEducation, null);
  assert.equal(cleared.profile?.data.profile.motherLifeStatus, null);
  assert.equal(cleared.profile?.data.profile.motherEducation, 'LLB');
  assert.equal(cleared.profile?.data.contact.presentAddress, null);
  assert.equal(cleared.profile?.data.contact.birthRegistrationNumber, null);

  for (const wrong of [
    { relatives: [{ relation: 'neighbour', name: 'X' }] },
    { relatives: Array.from({ length: 61 }, () => ({ name: 'X' })) },
    { fatherLifeStatus: 'unknown' },
  ])
    assert.throws(() => parse({ profile: { fullName: 'A', ...wrong } }));
});

await test('the answers families write on their own biodata are optional, kept when left out and cleared when empty', async () => {
  const { service, member } = setup();
  const ssc = {
    degree: 'SSC',
    institution: 'A School',
    subject: 'Science',
    year: '2011',
    result: 'GPA 5',
  };
  const job = { title: 'Lecturer', employer: 'A College', years: '2018-2020' };
  const own = {
    nickname: 'Mim',
    languages: 'Bangla, English',
    healthInfo: 'Good',
    birthPlace: 'Dhaka',
    homeInfo: 'Own flat in Dhaka',
  };
  const first = await service.save(
    member,
    parse({
      profile: { fullName: 'A', ...own, educationHistory: [ssc, { degree: ' ' }], pastJobs: [job] },
      contact: { whatsappPhone: '+8801712345678' },
      preferences: { partnerNote: 'Kind and honest' },
    }),
  );
  assert.deepEqual(first.profile?.data.profile.educationHistory, [ssc]);

  const older = (
    await service.save(
      member,
      parse({ version: first.profile?.version, profile: { fullName: 'B' } }),
    )
  ).profile!;
  assert.deepEqual(older.data.profile.educationHistory, [ssc]);
  assert.deepEqual(older.data.profile.pastJobs, [job]);
  for (const [key, value] of Object.entries(own))
    assert.equal((older.data.profile as Record<string, unknown>)[key], value, key);
  assert.equal(older.data.contact.whatsappPhone, '+8801712345678');
  assert.equal(older.data.preferences.partnerNote, 'Kind and honest');

  const cleared = (
    await service.save(
      member,
      parse({
        version: older.version,
        profile: { fullName: 'B', educationHistory: [], pastJobs: null, homeInfo: '' },
        contact: { whatsappPhone: '' },
        preferences: { partnerNote: '' },
      }),
    )
  ).profile!;
  assert.deepEqual(cleared.data.profile.educationHistory, []);
  assert.deepEqual(cleared.data.profile.pastJobs, []);
  assert.equal(cleared.data.profile.homeInfo, null);
  assert.equal(cleared.data.profile.birthPlace, 'Dhaka');
  assert.equal(cleared.data.contact.whatsappPhone, null);
  assert.equal(cleared.data.preferences.partnerNote, null);

  for (const wrong of [
    { profile: { fullName: 'A', educationHistory: Array.from({ length: 11 }, () => ssc) } },
    { profile: { fullName: 'A', pastJobs: [{ salary: '1' }] } },
    { profile: { fullName: 'A' }, contact: { whatsappPhone: '123' } },
  ])
    assert.throws(() => parse(wrong));
});

await test('the validation schema and the database column list describe exactly the same fields', () => {
  // The newer ones are left out when a request leaves them out, so they are named here.
  const parsed = parse({
    profile: { fullName: 'A', dateOfBirthPrecision: 'day', ...NEWER_FIELDS.profile },
    contact: NEWER_FIELDS.contact,
    preferences: NEWER_FIELDS.preferences,
  });
  const keys = (specs: readonly { key: string }[]) => specs.map((s) => s.key).sort();
  assert.deepEqual(Object.keys(parsed.profile).sort(), keys(PROFILE_COLUMNS));
  assert.deepEqual(Object.keys(parsed.contact).sort(), keys(CONTACT_COLUMNS));
  assert.deepEqual(Object.keys(parsed.preferences).sort(), keys(PREFERENCE_COLUMNS));
});

await test('staff can see whether a client mobile number was reached, mark it, and a changed number is unconfirmed again', async () => {
  const { service } = setup();
  const admin: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'admin' };
  const agent: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'agent' };
  const otherAgent: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'agent' };
  const { id } = await service.createClient(admin, completeInput(), agent.accountId, 'r');

  assert.deepEqual(await service.phoneCheck(agent, id), {
    phone: '+8801712345678',
    confirmed: false,
    how: null,
    confirmedAt: null,
  });
  // An agent who does not look after the client cannot even see it.
  await rejects(service.phoneCheck(otherAgent, id), 404, 'PROFILE_NOT_FOUND');
  await rejects(service.confirmPhone(otherAgent, id), 404, 'PROFILE_NOT_FOUND');

  const confirmed = await service.confirmPhone(agent, id);
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.how, 'staff');

  // A new number has not been reached yet.
  const current = (await service.getClient(agent, id)).profile!;
  await service.saveClient(
    agent,
    id,
    completeInput(current.version, {}, { phone: '+8801811111111' }),
  );
  assert.equal((await service.phoneCheck(agent, id)).confirmed, false);
});

await test('staff read any profile in full for a candidate details view, without its contact', async () => {
  const { service, member } = setup();
  const admin: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'admin' };
  const looker: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'agent' };
  const otherAgent: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'agent' };
  const { id } = await service.createClient(admin, completeInput(), looker.accountId, 'r');

  // An agent who does not look after this profile still reads it (it is someone's candidate).
  const seen = await service.person(otherAgent, id);
  assert.equal(seen.id, id);
  assert.equal(seen.data.profile.fullName, completeProfile.fullName);
  assert.equal('contact' in seen.data, false, 'contact is never part of the details view');

  await rejects(service.person(member, id), 403, 'ROLE_FORBIDDEN');
  await rejects(service.person(otherAgent, randomUUID()), 404, 'PROFILE_NOT_FOUND');
});

await test('a member cannot ask about or mark a number', async () => {
  const { service, member } = setup();
  await rejects(service.phoneCheck(member, randomUUID()), 403, 'ROLE_FORBIDDEN');
  await rejects(service.confirmPhone(member, randomUUID()), 403, 'ROLE_FORBIDDEN');
});
