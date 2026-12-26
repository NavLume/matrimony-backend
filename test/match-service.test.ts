import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchQuerySchema, hiddenFilters, type MatchItem } from '../src/bo/matches.js';
import type { VisibleField } from '../src/bo/release.js';
import type { MatchUnit } from '../src/db/service/match-db-service.js';
import { AppError } from '../src/exception/app-error.js';
import { MatchService } from '../src/service/match-service.js';
import type { ProfileActor } from '../src/service/profile-service.js';

const agencyId = '11111111-1111-4111-8111-111111111111';
const member: ProfileActor = {
  agencyId,
  accountId: '22222222-2222-4222-8222-222222222222',
  role: 'member',
};
const agent: ProfileActor = { ...member, role: 'agent' };
const OWN = '33333333-3333-4333-8333-333333333333';
const query = (over: Record<string, unknown> = {}) => matchQuerySchema.parse(over);

type Start = {
  own?: { id: string; status: string } | null;
  visible?: VisibleField[] | null;
  codeSearch?: boolean;
  rows?: MatchItem[];
  photoKey?: string | null;
  /** The owner chose blurred photos and no proposal is accepted. */
  blurred?: boolean;
  total?: number;
  /** The state of the connection with the person looked at. */
  link?: 'accepted' | 'pending' | null;
};

function fake(start: Start = {}) {
  const personCalls: (readonly VisibleField[])[] = [];
  const seen: {
    visible: readonly VisibleField[];
    filters: unknown;
    limit: number;
    after: unknown;
  }[] = [];
  const unit: MatchUnit = {
    ownProfile: async () => (start.own === undefined ? { id: OWN, status: 'active' } : start.own),
    guardedProfile: async () => null,
    settings: async () =>
      start.visible === null
        ? null
        : {
            cap: 50,
            visibleFields: start.visible ?? ['fullName', 'age'],
            allowCodeSearch: start.codeSearch ?? false,
          },
    releasedTotal: async () => start.total ?? (start.rows ?? []).length,
    page: async (_a, _c, visible, filters, page) => {
      seen.push({ visible, filters, limit: page.limit, after: page.after });
      return start.rows ?? [];
    },
    person: async (_a, _c, id, visible) => {
      personCalls.push(visible);
      if (start.link === undefined) return null;
      return {
        item: { ...row(1), candidateId: id },
        link: start.link
          ? {
              id: 'c1',
              status: start.link,
              direction: 'sent' as const,
              iShared: false,
              theyShared: false,
              iUseAdviser: false,
              theyUseAdviser: false,
            }
          : null,
      };
    },
    sharedContact: async () => null,
    fullDetails: async () => ({
      weightKg: 70,
      complexionCode: 'fair',
      bloodGroup: 'a_pos',
      sectCode: 'sunni',
      countryCode: 'bangladesh',
      currentCity: 'Dhaka',
      birthPlace: null,
      languages: null,
      educationHistory: [],
      pastJobs: [],
      homeInfo: null,
      institutionName: 'University',
      fieldOfStudy: 'Finance',
      graduationYear: 2019,
      jobTitle: 'Officer',
      employerName: 'Bank',
      fatherName: 'F',
      fatherOccupation: null,
      motherName: 'M',
      motherOccupation: null,
      siblingCount: 2,
      siblings: [],
      relatives: [],
      nationalityCode: 'BD',
      fatherEducation: null,
      fatherLifeStatus: null,
      motherEducation: null,
      motherLifeStatus: null,
      religiousPracticeCode: 'practicing',
      dietaryPreferenceCode: null,
      smokingCode: 'never',
      childrenCode: 'none',
      relocationCode: null,
      preferences: null,
    }),
    viewablePhoto: async () => {
      const storageKey = start.photoKey === undefined ? 'k/1' : start.photoKey;
      return storageKey === null
        ? null
        : { storageKey, blurred: start.blurred === true, viewerCode: 'M0000001' };
    },
  };
  const service = new MatchService({ inTransaction: async (_agency, work) => work(unit) });
  return { service, seen, personCalls };
}

const row = (n: number): MatchItem => ({
  candidateId: `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  memberCode: `M${n}`,
  position: `2026-10-10T08:00:0${n}.000000Z`,
  verified: false,
  verifiedChecks: [],
  managedBy: 'self',
  connection: null,
  fullName: `P${n}`,
});

const refused = (status: number, code?: string) => (e: unknown) =>
  e instanceof AppError && e.status === status && (code === undefined || e.code === code);

await test('only a member sees their matches', async () => {
  const { service } = fake();
  await assert.rejects(service.page(agent, query()), refused(403));
  await assert.rejects(service.photoKey(agent, OWN), refused(403));
});

await test('a member with no profile, or one not published, gets an empty window and their status', async () => {
  assert.deepEqual(await fake({ own: null }).service.page(member, query()), {
    items: [],
    next: null,
    profileStatus: null,
    releasedTotal: 0,
    visibleFields: [],
    canSearchByCode: false,
  });
  const waiting = await fake({
    own: { id: OWN, status: 'pending_review' },
    rows: [row(1)],
  }).service.page(member, query());
  assert.deepEqual(waiting, {
    items: [],
    next: null,
    profileStatus: 'pending_review',
    releasedTotal: 0,
    visibleFields: [],
    canSearchByCode: false,
  });
});

await test('the staff-chosen fields (or the defaults) are the only ones asked for', async () => {
  const chosen = fake({ visible: ['fullName', 'photo'] });
  await chosen.service.page(member, query());
  assert.deepEqual(chosen.seen[0]?.visible, ['fullName', 'photo']);
  const defaults = fake({ visible: null });
  await defaults.service.page(member, query());
  // The name is not in the defaults: names stay hidden until a proposal is accepted.
  assert.ok(!defaults.seen[0]!.visible.includes('fullName'));
  assert.ok(defaults.seen[0]!.visible.includes('age'));
  assert.ok(!defaults.seen[0]!.visible.includes('hobbies'));
});

await test('a filter on a field the member may not see is refused', async () => {
  const { service, seen } = fake({ visible: ['fullName', 'age'] });
  await assert.rejects(
    service.page(member, query({ district: 'dhaka' })),
    (e) =>
      refused(400, 'FILTER_NOT_AVAILABLE')(e) &&
      JSON.stringify((e as AppError).details) ===
        JSON.stringify({ fields: [{ path: 'district', code: 'notAvailable' }] }),
  );
  assert.equal(seen.length, 0);
  // Age is allowed here. A member code is searched only once staff turn it on.
  await assert.rejects(
    service.page(member, query({ ageMin: 25, q: 'M1' })),
    (e) =>
      refused(400, 'FILTER_NOT_AVAILABLE')(e) &&
      JSON.stringify((e as AppError).details) ===
        JSON.stringify({ fields: [{ path: 'q', code: 'notAvailable' }] }),
  );
  await service.page(member, query({ ageMin: 25 }));
  assert.equal(seen.length, 1);
  const allowed = fake({ visible: ['fullName', 'age'], codeSearch: true });
  const page = await allowed.service.page(member, query({ q: 'M1' }));
  assert.equal(page.canSearchByCode, true);
  assert.equal(allowed.seen.length, 1);
  assert.equal((await service.page(member, query({}))).canSearchByCode, false);
  assert.deepEqual(hiddenFilters({ profession: 'doctor', religion: 'islam' }, ['religionCode']), [
    'profession',
  ]);
});

await test('pages: one more than the limit tells there is a next page, with a usable cursor', async () => {
  const rows = [row(1), row(2), row(3)];
  const { service } = fake({ rows, total: 9 });
  const first = await service.page(member, query({ limit: 2 }));
  assert.equal(first.items.length, 2);
  assert.ok(first.next);
  assert.equal(first.releasedTotal, 9);
  const last = await fake({ rows: [row(1), row(2)] }).service.page(member, query({ limit: 2 }));
  assert.equal(last.next, null);
  await assert.rejects(
    service.page(member, query({ after: 'garbage' })),
    refused(400, 'INVALID_REQUEST'),
  );
});

await test('a photo is only given for a released profile, and only when staff allow photos', async () => {
  assert.deepEqual(await fake({ visible: ['photo'] }).service.photoKey(member, OWN), {
    storageKey: 'k/1',
    blurred: false,
    viewerCode: 'M0000001',
  });
  // When the owner chose blurred photos and nothing is accepted yet, the picture must be sent blurred.
  assert.equal(
    (await fake({ visible: ['photo'], blurred: true }).service.photoKey(member, OWN)).blurred,
    true,
  );
  await assert.rejects(
    fake({ visible: ['fullName'] }).service.photoKey(member, OWN),
    refused(404, 'PHOTO_NOT_FOUND'),
  );
  await assert.rejects(
    fake({ visible: ['photo'], photoKey: null }).service.photoKey(member, OWN),
    refused(404, 'PHOTO_NOT_FOUND'),
  );
  await assert.rejects(
    fake({ own: null }).service.photoKey(member, OWN),
    refused(404, 'PHOTO_NOT_FOUND'),
  );
  await assert.rejects(
    fake({ own: { id: OWN, status: 'draft' } }).service.photoKey(member, OWN),
    refused(404, 'PHOTO_NOT_FOUND'),
  );
});

await test('a connected person shows everything they saved', async () => {
  const connected = fake({ visible: ['fullName'], link: 'accepted' });
  const full = await connected.service.detail(member, 'p1');
  assert.equal(full.details?.employerName, 'Bank');
  assert.equal(full.visibleFields.length, 15);
  // The first read uses the staff choice, the second all the fields.
  assert.deepEqual(connected.personCalls[0], ['fullName']);
  assert.equal(connected.personCalls[1]?.length, 15);
});

await test('before acceptance a released profile shows the full biodata, but the name and photo as staff chose', async () => {
  for (const link of ['pending', null] as const) {
    const other = fake({ visible: ['age'], link });
    const seen = await other.service.detail(member, 'p1');
    assert.equal(seen.details?.employerName, 'Bank');
    assert.equal(seen.visibleFields.includes('fullName'), false);
    assert.equal(seen.visibleFields.includes('photo'), false);
    assert.equal(seen.visibleFields.length, 13);
    assert.equal(other.personCalls[1]?.length, 13);
  }
  // A name or photo staff switched on stays on.
  const named = fake({ visible: ['fullName', 'photo'], link: null });
  const seen = await named.service.detail(member, 'p1');
  assert.equal(seen.visibleFields.length, 15);
});

await test('the answer for a profile carries the full details', async () => {
  const { profileDetailResponse } = await import('../src/factory/match-response.js');
  const connected = fake({ visible: ['fullName'], link: 'accepted' });
  const answer = profileDetailResponse(await connected.service.detail(member, 'p1'));
  assert.equal(answer.details?.employerName, 'Bank');
});
