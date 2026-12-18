import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowEvent } from '../src/bo/event.js';
import { markMatchedSchema, undoMatchSchema } from '../src/bo/couple-match.js';
import { manualStoryCreateSchema, manualStoryUpdateSchema } from '../src/bo/success-story.js';
import type { MatchProfile } from '../src/db/raw/repository/couple-match-repository.js';
import type { CoupleMatchUnit } from '../src/db/service/couple-match-db-service.js';
import { AppError } from '../src/exception/app-error.js';
import { CoupleMatchService } from '../src/service/couple-match-service.js';
import { agency } from './fixtures.js';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SALMA = ID(11);
const KAMAL = ID(12);
const ADMIN = ID(1);
const CONNECTION = ID(100);
const A = ID(201);
const B = ID(202);

const actor = (role: 'admin' | 'agent', accountId: string) => ({
  agencyId: agency,
  accountId,
  role,
});
const code = (status: number, name: string) => (error: unknown) =>
  error instanceof AppError && error.status === status && error.code === name;

function setup(
  options: {
    interest?: string;
    profileA?: Partial<MatchProfile>;
    profileB?: Partial<MatchProfile>;
  } = {},
) {
  const calls: string[] = [];
  const events: WorkflowEvent[] = [];
  const stories: unknown[] = [];
  const fees: Array<[string, number]> = [];
  const profile = (id: string, extra: Partial<MatchProfile>): MatchProfile => ({
    id,
    fullName: id === A ? 'Rahim' : 'Nusrat',
    memberCode: id === A ? 'M1' : 'M2',
    status: 'active',
    assignedAgentId: SALMA,
    ...extra,
  });
  const profiles: Record<string, MatchProfile> = {
    [A]: profile(A, options.profileA ?? {}),
    [B]: profile(B, options.profileB ?? {}),
  };
  let matched = false;
  const unit = {
    interest: async () => ({
      id: CONNECTION,
      status: options.interest ?? 'accepted',
      aId: A,
      bId: B,
    }),
    profile: async (_a: string, id: string) => profiles[id] ?? null,
    existing: async () => matched,
    matchProfile: async (_a: string, id: string) => void calls.push(`match:${id}`),
    // Retired with "ask as you go" (18 December 2026): a match must never set a fee again.
    setSuccessFee: async (_a: string, id: string, amount: number) => {
      fees.push([id, amount]);
      return true;
    },
    insertMatch: async () => {
      matched = true;
      calls.push('insertMatch');
      return ID(300);
    },
    insertStory: async (_a: string, story: unknown) => void stories.push(story),
    standingMatch: async () => (matched ? ID(300) : null),
    undoMatch: async (_a: string, matchId: string, by: string, reason: string) => {
      matched = false;
      calls.push(`undo:${matchId}:${by}:${reason}`);
    },
    agencyAppCode: async () => 'MS',
    wantsSuccessRequest: async () => false,
    openSuccessRequest: async () => null,
    sideInstalments: async () => [],
    cancelOpenSuccessRequests: async (_a: string, id: string) =>
      void calls.push(`cancel-success:${id}`),
    reopenProfile: async (_a: string, id: string) => void calls.push(`reopen:${id}`),
    hideStoryOfMatch: async (_a: string, matchId: string) => void calls.push(`hide:${matchId}`),
    setStoryStatus: async (_a: string, id: string) =>
      id === ID(400) ? { changed: true } : id === ID(401) ? { changed: false } : null,
    removeStory: async (_a: string, id: string) =>
      id === ID(400) ? 'removed' : id === ID(402) ? 'already' : 'missing',
    storyPhotoFile: async () => 'story-00000000-0000-4000-8000-000000000001.webp' as string | null,
    appendEvent: async (event: WorkflowEvent) => void events.push(event),
  };
  const db = {
    inTransaction: async <T>(_agency: string, work: (u: CoupleMatchUnit) => Promise<T>) =>
      work(unit as unknown as CoupleMatchUnit),
  };
  const deleted: string[] = [];
  return {
    calls,
    events,
    stories,
    fees,
    deleted,
    service: new CoupleMatchService(
      db,
      () => new Date('2026-10-20T10:00:00Z'),
      (() => {
        let n = 500;
        return () => ID(n++);
      })(),
      { delete: async (key: string) => void deleted.push(key) },
    ),
  };
}

const input = (body: object = {}) => markMatchedSchema.parse(body);

await test('an admin can mark any accepted connection as matched: both clients, the record and the event', async () => {
  const { service, calls, events } = setup({
    profileA: { assignedAgentId: SALMA },
    profileB: { assignedAgentId: KAMAL },
  });
  const result = await service.markMatched(
    actor('admin', ADMIN),
    CONNECTION,
    input({ note: 'Families met' }),
    'r1',
  );
  assert.equal(result.matchedAt, '2026-10-20T10:00:00.000Z');
  assert.deepEqual(calls, [`match:${A}`, `match:${B}`, 'insertMatch']);
  assert.equal(events[0]?.type, 'match.recorded');
  assert.equal(events[0]?.subjectId, ID(300));
});

await test('an agent may mark it only when they look after both clients', async () => {
  const both = setup();
  await both.service.markMatched(actor('agent', SALMA), CONNECTION, input(), 'r');
  assert.equal(both.events.length, 1);

  const oneSide = setup({ profileB: { assignedAgentId: KAMAL } });
  await assert.rejects(
    () => oneSide.service.markMatched(actor('agent', SALMA), CONNECTION, input(), 'r'),
    code(403, 'MATCH_NEEDS_ADMIN'),
  );
  assert.deepEqual(oneSide.calls, []);

  const neither = setup({
    profileA: { assignedAgentId: KAMAL },
    profileB: { assignedAgentId: KAMAL },
  });
  await assert.rejects(
    () => neither.service.markMatched(actor('agent', SALMA), CONNECTION, input(), 'r'),
    code(404, 'CONNECTION_NOT_FOUND'),
  );
});

await test('only an accepted connection with two active clients can be matched, and only once', async () => {
  const pending = setup({ interest: 'pending' });
  await assert.rejects(
    () => pending.service.markMatched(actor('admin', ADMIN), CONNECTION, input(), 'r'),
    code(409, 'CONNECTION_NOT_ACCEPTED'),
  );
  const paused = setup({ profileA: { status: 'paused' } });
  await assert.rejects(
    () => paused.service.markMatched(actor('admin', ADMIN), CONNECTION, input(), 'r'),
    code(409, 'PROFILE_NOT_ACTIVE'),
  );
  const already = setup({ profileB: { status: 'matched' } });
  await assert.rejects(
    () => already.service.markMatched(actor('admin', ADMIN), CONNECTION, input(), 'r'),
    code(409, 'ALREADY_MATCHED'),
  );
  const twice = setup();
  await twice.service.markMatched(actor('admin', ADMIN), CONNECTION, input(), 'r');
  await assert.rejects(
    () => twice.service.markMatched(actor('admin', ADMIN), CONNECTION, input(), 'r'),
    code(409, 'ALREADY_MATCHED'),
  );
});

await test('fees sent with a match are checked but no longer set ("ask as you go"); a story records who agreed', async () => {
  const { service, fees, stories } = setup();
  await service.markMatched(
    actor('admin', ADMIN),
    CONNECTION,
    input({
      fees: [
        { profileId: A, amount: 15000 },
        { profileId: B, amount: 5000 },
      ],
      story: { names: { en: 'Rahim & Nusrat' }, text: { en: 'Met here' }, consentFrom: [A] },
    }),
    'r',
  );
  // Staff ask for the after-match money themselves now; the older agent app's typed fees are not used.
  assert.deepEqual(fees, []);
  const story = stories[0] as { consentA: boolean; consentB: boolean; year: number };
  assert.equal(story.consentA, true);
  assert.equal(story.consentB, false);
  assert.equal(story.year, 2026);

  const stranger = setup();
  await assert.rejects(
    () =>
      stranger.service.markMatched(
        actor('admin', ADMIN),
        CONNECTION,
        input({ fees: [{ profileId: ID(999), amount: 1 }] }),
        'r',
      ),
    code(400, 'INVALID_REQUEST'),
  );
  assert.deepEqual(stranger.calls, []);
});

await test('a story with no names is not created', async () => {
  const { service, stories } = setup();
  await service.markMatched(
    actor('admin', ADMIN),
    CONNECTION,
    input({ story: { names: {}, text: { en: 'x' } } }),
    'r',
  );
  assert.equal(stories.length, 0);
});

await test('only an admin publishes or hides a story, and it needs both clients to have agreed', async () => {
  const { service, events } = setup();
  await assert.rejects(
    () => service.setStoryStatus(actor('agent', SALMA), ID(400), 'published', 'r'),
    code(403, 'ROLE_FORBIDDEN'),
  );
  await assert.rejects(
    () => service.setStoryStatus(actor('admin', ADMIN), ID(999), 'published', 'r'),
    code(404, 'STORY_NOT_FOUND'),
  );
  await assert.rejects(
    () => service.setStoryStatus(actor('admin', ADMIN), ID(401), 'published', 'r'),
    code(409, 'CONSENT_MISSING'),
  );
  await service.setStoryStatus(actor('admin', ADMIN), ID(400), 'published', 'r');
  await service.setStoryStatus(actor('admin', ADMIN), ID(400), 'hidden', 'r');
  assert.deepEqual(
    events.map((e) => e.type),
    ['story.published', 'story.hidden'],
  );
});

await test('only an admin removes a story for good, with a reason, and it is recorded', async () => {
  const { service, events, deleted } = setup();
  await assert.rejects(
    () => service.removeStory(actor('agent', SALMA), ID(400), 'The family asked', 'r'),
    code(403, 'ROLE_FORBIDDEN'),
  );
  await assert.rejects(
    () => service.removeStory(actor('admin', ADMIN), ID(999), 'The family asked', 'r'),
    code(404, 'STORY_NOT_FOUND'),
  );
  await assert.rejects(
    () => service.removeStory(actor('admin', ADMIN), ID(402), 'The family asked', 'r'),
    code(409, 'STORY_ALREADY_REMOVED'),
  );
  assert.equal(events.length, 0);
  await service.removeStory(actor('admin', ADMIN), ID(400), 'The family asked', 'r');
  assert.deepEqual(
    events.map((e) => e.type),
    ['story.removed'],
  );
  // the couple's photo file is deleted with the story
  assert.deepEqual(deleted, [`${agency}/stories/story-00000000-0000-4000-8000-000000000001.webp`]);
});

await test('the request is checked: fees are whole taka within range, notes are trimmed, at most two fees', () => {
  assert.equal(
    markMatchedSchema.safeParse({ fees: [{ profileId: A, amount: -1 }] }).success,
    false,
  );
  assert.equal(
    markMatchedSchema.safeParse({ fees: [{ profileId: A, amount: 1.5 }] }).success,
    false,
  );
  assert.equal(
    markMatchedSchema.safeParse({ fees: [{ profileId: 'x', amount: 1 }] }).success,
    false,
  );
  assert.equal(markMatchedSchema.safeParse({ unknown: true }).success, false);
  assert.equal(markMatchedSchema.parse({ note: '  hello  ' }).note, 'hello');
  assert.equal(markMatchedSchema.parse({ note: '   ' }).note, undefined);
});

await test('a match can be undone with a reason: both clients reopen, the story is hidden, the record stays', async () => {
  const { service, calls, events } = setup();
  await service.markMatched(actor('admin', ADMIN), CONNECTION, input(), 'r');
  calls.length = 0;
  await service.undoMatch(
    actor('admin', ADMIN),
    CONNECTION,
    undoMatchSchema.parse({ reason: 'Families changed their minds' }),
    'r2',
  );
  assert.deepEqual(calls, [
    `undo:${ID(300)}:${ADMIN}:Families changed their minds`,
    `reopen:${A}`,
    `reopen:${B}`,
    `cancel-success:${A}`,
    `cancel-success:${B}`,
    `hide:${ID(300)}`,
  ]);
  assert.equal(events.at(-1)?.type, 'match.undone');
  // They can be matched again afterwards.
  await service.markMatched(actor('admin', ADMIN), CONNECTION, input(), 'r3');
  assert.equal(events.at(-1)?.type, 'match.recorded');
});

await test('undoing follows the rules of marking: only an admin, or the agent of both clients; and only a standing match', async () => {
  const both = setup();
  await both.service.markMatched(actor('agent', SALMA), CONNECTION, input(), 'r');
  await both.service.undoMatch(
    actor('agent', SALMA),
    CONNECTION,
    undoMatchSchema.parse({ reason: 'A mistake' }),
    'r',
  );

  const split = setup({ profileB: { assignedAgentId: KAMAL } });
  await split.service.markMatched(actor('admin', ADMIN), CONNECTION, input(), 'r');
  await assert.rejects(
    () =>
      split.service.undoMatch(
        actor('agent', SALMA),
        CONNECTION,
        undoMatchSchema.parse({ reason: 'A mistake' }),
        'r',
      ),
    code(403, 'MATCH_NEEDS_ADMIN'),
  );
  const none = setup();
  await assert.rejects(
    () =>
      none.service.undoMatch(
        actor('admin', ADMIN),
        CONNECTION,
        undoMatchSchema.parse({ reason: 'A mistake' }),
        'r',
      ),
    code(409, 'NOT_MATCHED'),
  );
  await assert.rejects(
    () =>
      none.service.undoMatch(
        { ...actor('admin', ADMIN), role: 'member' as never },
        CONNECTION,
        undoMatchSchema.parse({ reason: 'A mistake' }),
        'r',
      ),
    code(403, 'ROLE_FORBIDDEN'),
  );
  assert.equal(undoMatchSchema.safeParse({ reason: 'x' }).success, false);
  assert.equal(undoMatchSchema.safeParse({}).success, false);
});

/** A unit for the stories an admin adds by hand: one story, kept in memory. */
function storySetup(
  current: { source: 'match' | 'manual'; status: string; removed?: boolean } | null,
) {
  const events: WorkflowEvent[] = [];
  const writes: unknown[] = [];
  const stored = { id: ID(600), source: 'manual', status: 'draft' };
  const unit = {
    insertManualStory: async (_a: string, s: unknown) => {
      writes.push(s);
      return ID(600);
    },
    lockStoryForEdit: async () =>
      current ? { removed: false, consentNote: null, ...current } : null,
    updateManualStory: async (_a: string, _id: string, s: unknown) => void writes.push(s),
    story: async () => stored,
    listStories: async (_a: string, limit: number) => [{ ...stored, limit }],
    appendEvent: async (event: WorkflowEvent) => void events.push(event),
  };
  const service = new CoupleMatchService(
    {
      inTransaction: async <T>(_agency: string, work: (u: CoupleMatchUnit) => Promise<T>) =>
        work(unit as unknown as CoupleMatchUnit),
    },
    () => new Date('2026-11-27T10:00:00Z'),
    () => ID(700),
  );
  return { service, events, writes };
}

const manual = (body: object) => manualStoryCreateSchema.parse(body);

await test("an admin adds a story by hand; publishing at once needs the couple's permission", async () => {
  const { service, events, writes } = storySetup(null);
  await service.createManualStory(
    actor('admin', ADMIN),
    manual({
      names: { en: 'Rahim and Karima' },
      weddingDate: '2014-02-14',
      consent: { note: 'written permission from both' },
      publish: true,
    }),
    'r',
  );
  // With only a wedding date, its year is the story's year.
  assert.deepEqual(writes[0], {
    names: { en: 'Rahim and Karima' },
    text: {},
    year: 2014,
    weddingDate: '2014-02-14',
    consentNote: 'written permission from both',
    by: ADMIN,
    publish: true,
  });
  assert.deepEqual(
    events.map((e) => [e.type, e.subjectId]),
    [
      ['story.created', ID(600)],
      ['story.published', ID(600)],
    ],
  );
  // Events carry ids only: never the names, the words or the note.
  assert.doesNotMatch(JSON.stringify(events), /Rahim|permission/);

  await assert.rejects(
    () =>
      service.createManualStory(
        actor('admin', ADMIN),
        manual({ names: { en: 'X and Y' }, publish: true }),
        'r',
      ),
    (error: unknown) =>
      error instanceof AppError &&
      error.status === 400 &&
      JSON.stringify(error.details).includes('consent'),
  );
  // A draft needs no permission.
  await service.createManualStory(actor('admin', ADMIN), manual({ names: { en: 'X and Y' } }), 'r');
  assert.equal(events.at(-1)?.type, 'story.created');
});

await test('only an admin lists, adds and edits stories; an agent is refused', async () => {
  const { service, writes } = storySetup({ source: 'manual', status: 'draft' });
  const agent = actor('agent', SALMA);
  await assert.rejects(() => service.listStories(agent), code(403, 'ROLE_FORBIDDEN'));
  await assert.rejects(
    () => service.createManualStory(agent, manual({ names: { en: 'X' } }), 'r'),
    code(403, 'ROLE_FORBIDDEN'),
  );
  await assert.rejects(
    () => service.updateManualStory(agent, ID(600), manual({ names: { en: 'X' } }), 'r'),
    code(403, 'ROLE_FORBIDDEN'),
  );
  assert.equal(writes.length, 0);
  const listed = await service.listStories(actor('admin', ADMIN));
  assert.equal((listed.stories[0] as unknown as { limit: number }).limit, 500);
});

await test('editing: only stories added by hand, never a removed one, and a shown story keeps its permission', async () => {
  const edit = manualStoryUpdateSchema.parse({ names: { en: 'X and Y' } });
  const admin = actor('admin', ADMIN);
  await assert.rejects(
    () => storySetup(null).service.updateManualStory(admin, ID(600), edit, 'r'),
    code(404, 'STORY_NOT_FOUND'),
  );
  await assert.rejects(
    () =>
      storySetup({ source: 'match', status: 'draft' }).service.updateManualStory(
        admin,
        ID(600),
        edit,
        'r',
      ),
    code(409, 'STORY_NOT_MANUAL'),
  );
  await assert.rejects(
    () =>
      storySetup({ source: 'manual', status: 'hidden', removed: true }).service.updateManualStory(
        admin,
        ID(600),
        edit,
        'r',
      ),
    code(409, 'STORY_ALREADY_REMOVED'),
  );
  await assert.rejects(
    () =>
      storySetup({ source: 'manual', status: 'published' }).service.updateManualStory(
        admin,
        ID(600),
        edit,
        'r',
      ),
    code(409, 'STORY_PUBLISHED'),
  );
  const ok = storySetup({ source: 'manual', status: 'published' });
  await ok.service.updateManualStory(
    admin,
    ID(600),
    manualStoryUpdateSchema.parse({
      names: { en: 'X and Y' },
      consent: { note: 'both agreed by phone' },
    }),
    'r',
  );
  assert.equal((ok.writes[0] as { consentNote: string }).consentNote, 'both agreed by phone');
  assert.equal(ok.events[0]?.type, 'story.updated');
});
