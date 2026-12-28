import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchAnswersSchema,
  matchLinkInputSchema,
  matchLinkState,
  type MatchAnswers,
  type MatchLink,
} from '../src/bo/match-link.js';
import type { ProfileData } from '../src/bo/profile.js';
import type { MatchLinkUnit } from '../src/db/service/match-link-db-service.js';
import type { MatchLinkRow } from '../src/db/raw/repository/match-link-repository.js';
import { AppError } from '../src/exception/app-error.js';
import { MatchLinkProcess } from '../src/process/match-link-process.js';
import { MatchLinkService } from '../src/service/match-link-service.js';

const AGENCY = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const LINK = '55555555-5555-4555-8555-555555555555';
const TOKEN = 'abcdefghjk23';
const NOW = new Date('2026-12-28T06:00:00Z');
const actor = (role: 'admin' | 'agent' | 'member', accountId: string) => ({
  agencyId: AGENCY,
  accountId,
  role,
});
const code = (expected: string) => (error: unknown) =>
  error instanceof AppError && error.code === expected;
const ANSWERS: MatchAnswers = {
  seeking: 'bride',
  age: 30,
  ageMin: 24,
  ageMax: 29,
  religionCode: 'islam',
  districtCode: 'dhaka',
};

function fake(start: Partial<MatchLinkRow> = {}) {
  const row: MatchLinkRow = {
    id: LINK,
    label: 'A person in a group',
    createdBy: AGENT,
    adviser: 'Farhana',
    expiresAt: '2027-01-04T06:00:00.000Z',
    closedAt: null,
    openedAt: null,
    locale: 'bn',
    shared: false,
    answerCount: 0,
    answers: null,
    shown: [],
    ...start,
  };
  const state = {
    row,
    people: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'],
    hidden: new Set<string>(),
    events: [] as string[],
    tokens: [] as string[],
    opened: 0,
    visits: [] as Record<string, unknown>[],
    expiresAt: null as Date | null,
    listedFor: undefined as string | null | undefined,
  };
  const link = (): MatchLink => ({
    id: LINK,
    label: row.label,
    locale: 'bn',
    path: `/bn/m/${TOKEN}`,
    createdBy: { id: row.createdBy, name: 'Farhana' },
    createdAt: NOW.toISOString(),
    expiresAt: row.expiresAt,
    state: matchLinkState(row, NOW),
    openedAt: row.openedAt,
    answeredAt: null,
    answers: row.answers,
    shown: row.shown.length,
    lead: null,
    visits: null,
  });
  const unit = {
    list: async (_a: string, madeBy: string | null) => {
      state.listedFor = madeBy;
      return [link()];
    },
    one: async (_a: string, id: string) => (id === LINK ? link() : null),
    insert: async (
      _a: string,
      input: { token: string; expiresAt: Date; parentId?: string; createdBy: string },
    ) => {
      state.tokens.push(input.token);
      state.expiresAt = input.expiresAt;
      if (input.parentId) {
        state.visits.push({ ...input });
        return `visit-${state.visits.length}`;
      }
      return state.tokens.length === 1 ? null : LINK; // the first token is taken
    },
    close: async () => {
      row.closedAt = NOW.toISOString();
    },
    forgetOld: async () => {},
    lockByToken: async (_a: string, token: string) => (token === TOKEN ? { ...row } : null),
    markOpened: async () => {
      row.openedAt = NOW.toISOString();
    },
    countOpening: async () => {
      state.opened += 1;
    },
    saveAnswers: async (_a: string, id: string, answers: MatchAnswers, shown: string[]) => {
      if (id !== LINK) return void Object.assign(state.visits.at(-1)!, { answers, shown });
      Object.assign(row, { answers, shown, answerCount: row.answerCount + 1 });
    },
    fits: async (_a: string, answers: MatchAnswers, limit: number) => {
      const all = answers.seeking === 'bride' ? state.people : [];
      return { ids: all.slice(0, limit), total: all.length };
    },
    stillShown: async (_a: string, ids: string[]) => ids.filter((id) => !state.hidden.has(id)),
    details: async (_a: string, ids: string[]) =>
      new Map(
        ids.map((id) => [
          id,
          {
            profile: {
              fullName: `Name of ${id}`,
              dateOfBirth: '2000-05-05',
              currentDistrictCode: id === 'p1' ? 'dhaka' : 'cumilla',
              religionCode: 'islam',
            },
            preferences: {},
          } as unknown as ProfileData,
        ]),
      ),
    photoKey: async (_a: string, id: string) => `photos/${id}`,
    appendEvent: async (event: { type: string }) => {
      state.events.push(event.type);
    },
  } as unknown as MatchLinkUnit;
  const service = new MatchLinkService({ inTransaction: (_agency, work) => work(unit) }, () => NOW);
  return { state, service };
}

void test('the answers are checked: real codes, adult ages, the lower age first', () => {
  assert.ok(matchAnswersSchema.safeParse(ANSWERS).success);
  assert.ok(!matchAnswersSchema.safeParse({ ...ANSWERS, age: 17 }).success);
  assert.ok(!matchAnswersSchema.safeParse({ ...ANSWERS, ageMin: 30, ageMax: 25 }).success);
  assert.ok(!matchAnswersSchema.safeParse({ ...ANSWERS, religionCode: 'x' }).success);
  assert.ok(!matchAnswersSchema.safeParse({ ...ANSWERS, name: 'Rafi' }).success);
  assert.ok(!matchLinkInputSchema.safeParse({ label: ' ' }).success);
});

void test('staff make a link with a fresh token; an agent reads only their own, an admin all, a member none', async () => {
  const { state, service } = fake();
  const link = await service.create(
    actor('agent', AGENT),
    { label: 'Rafi', locale: 'bn', shared: false },
    'c',
  );
  assert.equal(link.id, LINK);
  assert.equal(state.tokens.length, 2);
  for (const token of state.tokens) assert.match(token, /^[a-z2-9]{12}$/);
  assert.deepEqual(state.events, ['match_link.created']);
  await service.list(actor('agent', AGENT));
  assert.equal(state.listedFor, AGENT);
  await service.list(actor('admin', ADMIN));
  assert.equal(state.listedFor, null);
  await assert.rejects(service.list(actor('member', OTHER)), code('ROLE_FORBIDDEN'));
});

void test('only its maker or an admin stops a link, and it then opens for nobody', async () => {
  const { service } = fake();
  await assert.rejects(service.close(actor('agent', OTHER), LINK, 'c'), code('NOT_FOUND'));
  assert.equal((await service.close(actor('admin', ADMIN), LINK, 'c')).state, 'closed');
  await assert.rejects(service.open(AGENCY, TOKEN), code('NOT_FOUND'));
});

void test('an unknown and an expired link give the same answer', async () => {
  await assert.rejects(fake().service.open(AGENCY, 'zzzzzzzzzzzz'), code('NOT_FOUND'));
  const old = fake({ expiresAt: NOW.toISOString() });
  await assert.rejects(old.service.answer(AGENCY, TOKEN, ANSWERS), code('NOT_FOUND'));
});

void test('the answers show three people without a name, why they fit, and how many more there are', async () => {
  const { service, state } = fake();
  const before = await service.open(AGENCY, TOKEN);
  assert.deepEqual([before.adviser, before.seeking, before.cards.length], ['Farhana', null, 0]);
  assert.ok(state.row.openedAt);
  const view = await service.answer(AGENCY, TOKEN, ANSWERS);
  assert.equal(view.cards.length, 3);
  assert.deepEqual(view.cards[0]!.fits, ['age', 'district', 'religion']);
  assert.deepEqual(view.cards[1]!.fits, ['age', 'religion']);
  assert.deepEqual(view.more, { count: 6, few: false });
  assert.deepEqual(view.otherKeys, ['photos/p4', 'photos/p5', 'photos/p6']);
  assert.ok(!JSON.stringify(view).includes('Name of'));
});

void test('the same link keeps the same people; one who is hidden later is no longer shown', async () => {
  const { service, state } = fake();
  await service.answer(AGENCY, TOKEN, ANSWERS);
  state.people.unshift('new1', 'new2');
  await service.answer(AGENCY, TOKEN, ANSWERS); // the same answers use nothing up
  assert.equal(state.row.answerCount, 1);
  assert.deepEqual(state.row.shown, ['p1', 'p2', 'p3']);
  state.hidden.add('p2');
  assert.equal((await service.open(AGENCY, TOKEN)).cards.length, 2);
});

void test('the answers may change twice, then no more', async () => {
  const { service } = fake();
  await service.answer(AGENCY, TOKEN, ANSWERS);
  await service.answer(AGENCY, TOKEN, { ...ANSWERS, age: 31 });
  const last = await service.answer(AGENCY, TOKEN, { ...ANSWERS, age: 32 });
  assert.equal(last.answersLeft, 0);
  await assert.rejects(
    service.answer(AGENCY, TOKEN, { ...ANSWERS, age: 33 }),
    code('MATCH_LINK_USED_UP'),
  );
});

void test('nobody fits: no cards and zero more', async () => {
  const view = await fake().service.answer(AGENCY, TOKEN, { ...ANSWERS, seeking: 'groom' });
  assert.deepEqual([view.cards.length, view.otherKeys.length, view.more.count], [0, 0, 0]);
});

void test('the storage key of a photo never reaches the visitor, also when the picture is gone', async () => {
  const process = new MatchLinkProcess(fake().service, {
    get: async () => null,
  } as unknown as ConstructorParameters<typeof MatchLinkProcess>[1]);
  const view = await process.answer(AGENCY, TOKEN, ANSWERS);
  assert.equal(view.cards[0]!.photo, null);
  assert.deepEqual(view.others, []);
  assert.ok(!JSON.stringify(view).includes('photos/'));
});

void test('a link for many lasts longer, and each visitor gets a visit and a token of their own', async () => {
  const made = fake();
  await made.service.create(
    actor('agent', AGENT),
    { label: 'Email list', locale: 'bn', shared: true },
    'c',
  );
  assert.equal(made.state.expiresAt!.toISOString(), '2027-01-27T06:00:00.000Z');

  const { service, state } = fake({ shared: true });
  for (let i = 0; i < 2; i++) {
    const empty = await service.open(AGENCY, TOKEN);
    assert.deepEqual([empty.shared, empty.seeking, empty.answersLeft], [true, null, 3]);
  }
  assert.equal(state.opened, 2);
  const first = await service.visit(AGENCY, TOKEN, ANSWERS);
  const second = await service.visit(AGENCY, TOKEN, { ...ANSWERS, seeking: 'groom' });
  assert.deepEqual([first.cards.length, second.cards.length], [3, 0]);
  assert.deepEqual([first.shared, first.answersLeft], [false, 2]);
  assert.match(first.visit!, /^[a-z2-9]{12}$/);
  assert.notEqual(first.visit, second.visit);
  // The visits belong to the same agent and end with the link; the link itself keeps no answers.
  for (const visit of state.visits)
    assert.deepEqual([visit.parentId, visit.createdBy], [LINK, AGENT]);
  assert.equal((state.visits[0]!.expiresAt as Date).toISOString(), state.row.expiresAt);
  assert.equal(state.row.answers, null);
});

void test('a link for many takes no answers itself, and one for a person makes no visits', async () => {
  await assert.rejects(
    fake({ shared: true }).service.answer(AGENCY, TOKEN, ANSWERS),
    code('NOT_FOUND'),
  );
  await assert.rejects(fake().service.visit(AGENCY, TOKEN, ANSWERS), code('NOT_FOUND'));
  const closed = fake({ shared: true, closedAt: NOW.toISOString() });
  await assert.rejects(closed.service.visit(AGENCY, TOKEN, ANSWERS), code('NOT_FOUND'));
});
